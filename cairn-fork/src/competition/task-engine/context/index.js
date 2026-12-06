import { PROTOCOL_VERSION, ProtocolError, validateProtocol } from '../protocol/index.js';
import { deepFreeze } from '../protocol/schemas.js';
import { equalScope } from '../ledger/index.js';
import { DECISION_PROMPT_VERSION } from '../decision/prompts/index.js';
import { captureSnapshot } from './snapshot.js';
import { buildRelevance } from './relevance.js';
import { selectProjection, buildResources, factKnowledge, compactProjection, compactCandidate,
  compactRetained } from './projections.js';
import { inputLimit, fitContext } from './budget.js';
import { semanticView, semanticKeyFromView, problemFingerprintFromView, digest } from './fingerprint.js';
import { createModelRequest } from './model-view.js';

const KINDS = new Set(['stage_plan', 'exception_replan', 'goal_reselect']);
const CANDIDATE_KINDS = {
  stage_plan: ['route', 'observation'],
  exception_replan: ['revision', 'observation'],
  goal_reselect: ['goal'],
};
const PROJECTION_KEY = { stage_plan: 'stage', exception_replan: 'exception', goal_reselect: 'macro' };
const clone = value => structuredClone(value);
const preparedState = new WeakMap();

const count = (value, path, minimum = 0) => {
  if (!Number.isSafeInteger(value) || value < minimum) throw new ProtocolError('invalid_semantics', path);
  return value;
};

function validateInput(input, kind) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ProtocolError('invalid_semantics', '$.decisionInput');
  }
  if (!input.completion || typeof input.completion !== 'object') {
    throw new ProtocolError('invalid_semantics', '$.decisionInput.completion');
  }
  if (!Array.isArray(input.sourceConstraints)) {
    throw new ProtocolError('invalid_semantics', '$.decisionInput.sourceConstraints');
  }
  if (!Array.isArray(input.safetyRules) || input.safetyRules.length === 0) {
    throw new ProtocolError('invalid_semantics', '$.decisionInput.safetyRules');
  }
  if (!Array.isArray(input.candidates) || input.candidates.length === 0) {
    throw new ProtocolError('invalid_semantics', '$.decisionInput.candidates');
  }
  if (!input.projection || typeof input.projection !== 'object'
    || !input.projection[PROJECTION_KEY[kind]]) {
    throw new ProtocolError('invalid_semantics', '$.decisionInput.projection');
  }
  if (typeof input.trigger !== 'string' || !input.trigger) {
    throw new ProtocolError('invalid_semantics', '$.decisionInput.trigger');
  }
  if (input.optionalDetails !== undefined && !Array.isArray(input.optionalDetails)) {
    throw new ProtocolError('invalid_semantics', '$.decisionInput.optionalDetails');
  }
}

function selectCandidates(raw, registry, kind) {
  const allowedKinds = CANDIDATE_KINDS[kind];
  const supported = [];
  const omitted = [];
  for (const entry of raw) {
    const candidate = entry?.candidate;
    const methodIds = entry?.methodIds;
    if (!candidate || typeof candidate !== 'object' || !Array.isArray(methodIds)) {
      omitted.push('candidate:invalid_entry');
      continue;
    }
    const candidateId = typeof candidate.id === 'string' ? candidate.id : 'candidate:unknown';
    if (!allowedKinds.includes(candidate.kind)) {
      omitted.push(`candidate:${candidateId}:kind_not_allowed_for_${kind}`);
      continue;
    }
    let supportedCandidate = true;
    for (const methodId of methodIds) {
      const method = registry.getMethod(methodId);
      if (!method) {
        supportedCandidate = false;
        omitted.push(`candidate:${candidateId}:unknown_method:${methodId}`);
        break;
      }
      let support;
      try {
        support = registry.checkSupport({ methodId });
      } catch {
        support = { status: 'unsupported' };
      }
      if (support.status !== 'supported') {
        supportedCandidate = false;
        omitted.push(`candidate:${candidateId}:unsupported_method:${methodId}`);
        break;
      }
    }
    if (supportedCandidate && methodIds.length === 0 && candidate.kind !== 'observation') {
      supportedCandidate = false;
      omitted.push(`candidate:${candidateId}:missing_method_route`);
    }
    if (supportedCandidate) supported.push({ candidate: clone(candidate), methodIds: [...methodIds] });
  }
  return { supported, omitted };
}

function requiredQueriesFor(facts, activeInvalidations, at, observedAfter) {
  return facts.filter(fact => fact.kind !== 'event').filter(fact =>
    factKnowledge(fact, at, activeInvalidations) !== 'known'
    || (observedAfter !== undefined && fact.observedAt < observedAfter))
    .map(fact => ({ factId: fact.id, kind: fact.kind, subject: fact.subject,
      bindingId: fact.facilityBindingId ?? null,
      reason: factKnowledge(fact, at, activeInvalidations) !== 'known' ? 'unreliable' : 'observation_barrier' }))
    .sort((left, right) => left.factId.localeCompare(right.factId));
}

export function createContextCompiler(options = {}) {
  const { readSnapshot, readDecisionInput, registry, countMessages, tokenizerId, policy, now = Date.now } = options;
  if ([readSnapshot, readDecisionInput, countMessages, now].some(callback => typeof callback !== 'function')
    || !registry || typeof registry.getMethod !== 'function' || typeof registry.checkSupport !== 'function'
    || typeof tokenizerId !== 'string' || tokenizerId.length === 0) {
    throw new ProtocolError('invalid_semantics', '$.contextOptions');
  }
  const limits = inputLimit(policy, tokenizerId.includes('utf8-bytes'));
  const limit = limits.hard;
  const maxPackingPasses = count(policy.maxPackingPasses, '$.policy.maxPackingPasses', 1);
  const policyVersion = `policy:${digest(policy)}`;

  async function prepare(request = {}) {
    const { kind, ownerNodeId } = request;
    if (!KINDS.has(kind) || typeof ownerNodeId !== 'string' || !ownerNodeId) {
      throw new ProtocolError('invalid_semantics', '$.request');
    }
    const at = now();
    if (!Number.isFinite(at)) throw new ProtocolError('invalid_semantics', '$.now');
    const snapshot = await captureSnapshot(readSnapshot);
    if (!snapshot.nodes.some(node => node.id === ownerNodeId)) {
      throw new ProtocolError('invalid_semantics', '$.ownerNodeId');
    }
    const input = clone(await readDecisionInput(kind, snapshot));
    validateInput(input, kind);
    const selection = selectCandidates(input.candidates, registry, kind);
    if (!selection.supported.length) throw new ProtocolError('unsupported_capability', '$.candidates');
    const relevance = buildRelevance({ snapshot, input, candidates: selection.supported,
      ownerNodeId, policy, registry });
    const view = semanticView({ snapshot, input, candidates: selection.supported, relevance,
      kind, ownerNodeId, at, registry, policy });
    const semanticKey = semanticKeyFromView(view);
    const problemFingerprint = problemFingerprintFromView(view);
    const related = new Set(relevance.nodeIds);
    const forbiddenCandidateIds = [...new Set(snapshot.nodes.filter(node => related.has(node.id))
      .flatMap(node => node.excludedCandidateIds))].sort();
    const candidates = selection.supported.filter(entry => !forbiddenCandidateIds.includes(entry.candidate.id));
    const droppedForbidden = selection.supported.filter(entry => forbiddenCandidateIds.includes(entry.candidate.id));
    if (!candidates.length) throw new ProtocolError('unsupported_capability', '$.candidates');
    const baseOmitted = [...selection.omitted,
      ...droppedForbidden.map(entry => `candidate:${entry.candidate.id}:forbidden_by_node`)];
    // Unstructured optional payloads stay in the journal, not in model messages.
    const chunks = [];
    if (input.optionalDetails?.length) baseOmitted.push(`optionalDetails:${input.optionalDetails.length}:internal_only`);
    const historyCount = relevance.facts.filter(fact => fact.kind === 'event').length;
    if (historyCount) baseOmitted.push(`eventHistory:${historyCount}:read_set_only`);
    const coreRetained = ['completion', 'sourceConstraints', 'safetyRules', 'resources',
      'candidates', 'projection', 'budget'];
    const evidenceIds = [...new Set([...relevance.facts.flatMap(fact => fact.evidenceIds),
      ...candidates.flatMap(entry => entry.candidate.goal?.eligibilityEvidenceIds ?? [])])].sort();
    const unknownFactIds = relevance.facts
      .filter(fact => factKnowledge(fact, at, relevance.activeInvalidations) === 'unknown')
      .map(fact => fact.id).sort();
    const inProcessFactIds = relevance.facts.filter(fact => fact.kind === 'in_process')
      .map(fact => fact.id).sort();
    const reservationIds = relevance.reservations.map(reservation => reservation.id).sort();
    const resources = buildResources({ facts: relevance.facts, reservations: relevance.reservations,
      itemSubjects: relevance.itemSubjects, relatedNodeIds: related,
      activeInvalidations: relevance.activeInvalidations, at, view: PROJECTION_KEY[kind] === 'stage'
        ? 'stage' : PROJECTION_KEY[kind] === 'macro' ? 'macro' : 'stage' });
    const projection = selectProjection(input, kind);

    const assemble = ({ includeOptional, compact }) => {
      const omitted = [...baseOmitted];
      const retained = compact ? compactRetained(coreRetained) : [...coreRetained];
      if (includeOptional && chunks.length) retained.push(...chunks);
      if (!includeOptional && chunks.length) omitted.push(`optionalDetails:${chunks.length}:over_budget`);
      if (compact) omitted.push('packing:critical_route_details_preserved');
      return {
        schemaVersion: PROTOCOL_VERSION,
        id: `context:${kind}:${semanticKey.slice(3, 43)}`,
        kind,
        trigger: input.trigger,
        promptVersion: DECISION_PROMPT_VERSION,
        scope: clone(snapshot.run.scope),
        planRevision: snapshot.run.planRevision,
        factRevision: snapshot.run.factRevision,
        eventSequence: snapshot.run.eventSequence,
        problemFingerprint,
        achievementId: snapshot.run.achievementId,
        stageId: snapshot.run.stageId,
        completion: clone(input.completion),
        evidenceIds,
        budget: clone(snapshot.run.budget),
        constraints: {
          sourceConstraints: clone(input.sourceConstraints),
          safetyRules: [...input.safetyRules],
          forbiddenCandidateIds: [...forbiddenCandidateIds],
          unknownFactIds: [...unknownFactIds],
          inProcessFactIds: [...inProcessFactIds],
          reservationIds: [...reservationIds],
        },
        resources,
        candidates: candidates.map(entry => {
          const candidate = compact ? compactCandidate(entry.candidate) : clone(entry.candidate);
          candidate.proposal.budget = clone(snapshot.run.budget);
          return candidate;
        }),
        projection: compact ? compactProjection(projection) : projection,
        diagnostics: {
          retained,
          omitted,
          inputTokens: 0,
          tokenCounting: tokenizerId.includes('utf8-bytes')
            ? 'UTF-8 bytes, conservative upper bound; not tokenizer token counts'
            : `injected tokenizer: ${tokenizerId}`,
          maxInputTokens: limit,
        },
      };
    };

    const fitted = await fitContext({ assemble, limit, targetLimit: limits.target, countMessages, maxPackingPasses,
      buildRequest: context => createModelRequest({ context,
        modelData: { ...input.modelData, subjects: [...new Set([...relevance.itemSubjects,
          ...Object.values(input.modelData?.optionTargets ?? {}).map(target => target.resource).filter(Boolean)])] }, capturedAt: at,
        snapshot: { ...snapshot, ledger: { ...snapshot.ledger, facts: relevance.facts.map(fact => ({
          ...fact, knowledge: factKnowledge(fact,at,relevance.activeInvalidations),
        })) } } }) });
    const context = validateProtocol('DecisionContext', fitted.context);
    const requiredQueries = requiredQueriesFor(relevance.facts, relevance.activeInvalidations, at, undefined);
    const audit = {
      readSet: {
        factIds: relevance.facts.map(fact => fact.id).sort(),
        methodIds: [...relevance.methodIds].sort(),
        nodeIds: [...relevance.nodeIds].sort(),
        reservationIds,
      },
      semanticKey,
      problemFingerprint,
      requiredQueries,
      retained: [...context.diagnostics.retained],
      omitted: [...context.diagnostics.omitted],
      tokenizerId,
      tokenCounting: context.diagnostics.tokenCounting,
      policyVersion,
      snapshot: { scope: clone(snapshot.run.scope), planRevision: snapshot.run.planRevision,
        factRevision: snapshot.run.factRevision, eventSequence: snapshot.run.eventSequence },
      inputTokens: context.diagnostics.inputTokens,
      maxInputTokens: limit,
      inputBytes: Buffer.byteLength(JSON.stringify(fitted.modelRequest.messages), 'utf8'),
      countingUnit: tokenizerId.includes('utf8-bytes') ? 'byte_upper_bound' : 'tokens',
    };
    const prepared = Object.freeze({ context, modelRequest: fitted.modelRequest, audit: deepFreeze(audit) });
    preparedState.set(prepared, { kind, ownerNodeId, input, policyVersion, limit });
    return prepared;
  }

  async function validateFreshness(prepared, { observedAfter } = {}) {
    const state = preparedState.get(prepared);
    if (!state) throw new ProtocolError('invalid_semantics', '$.prepared');
    if (observedAfter !== undefined) count(observedAfter, '$.observedAfter');
    const context = prepared.context;
    const at = now();
    if (!Number.isFinite(at)) throw new ProtocolError('invalid_semantics', '$.now');
    const result = (status, reason, facts = []) => Object.freeze({ status, reason,
      requiredFactIds: facts.map(fact => fact.id).sort() });
    const snapshot = await captureSnapshot(readSnapshot);
    if (!equalScope(snapshot.run.scope, context.scope)) return result('stale', 'scope_changed');
    if (snapshot.run.achievementId !== context.achievementId
      || snapshot.run.stageId !== context.stageId) return result('stale', 'goal_changed');
    if (at >= context.budget.deadlineAt || at >= context.budget.runDeadlineAt) {
      return result('stale', 'deadline');
    }
    if (snapshot.stopped) return result('stale', 'run_stopped');
    const owner = snapshot.nodes.find(node => node.id === state.ownerNodeId);
    if (!owner || owner.status === 'cancelled') return result('stale', 'owner_cancelled');
    if (snapshot.run.planRevision !== context.planRevision) return result('stale', 'plan_changed');

    const selection = selectCandidates(state.input.candidates, registry, state.kind);
    if (!selection.supported.length) return result('stale', 'no_supported_candidate');
    const relevance = buildRelevance({ snapshot, input: state.input, candidates: selection.supported,
      ownerNodeId: state.ownerNodeId, policy, registry });
    const mutable = relevance.facts.filter(fact => fact.kind !== 'event');
    const unreliable = mutable.filter(fact => factKnowledge(fact, at, relevance.activeInvalidations) !== 'known');
    const invalidated = unreliable.filter(fact => relevance.activeInvalidations.has(fact.id));
    const barrier = observedAfter === undefined ? []
      : mutable.filter(fact => fact.observedAt < observedAfter);
    const missingEvidence = mutable.filter(fact => !fact.evidenceIds.every(id =>
      snapshot.ledger.evidence.some(entry => entry.id === id)));
    const required = [...new Map([...unreliable, ...barrier, ...missingEvidence]
      .map(fact => [fact.id, fact])).values()];
    if (required.length) {
      return Object.freeze({
        status: 'needs_observation',
        reason: invalidated.length ? 'invalidated_fact'
          : unreliable.length ? 'facts_unreliable'
            : missingEvidence.length ? 'evidence_missing' : 'observation_barrier',
        requiredFactIds: required.map(fact => fact.id).sort(),
        requiredQueries: requiredQueriesFor(mutable, relevance.activeInvalidations, at, observedAfter),
      });
    }
    const view = semanticView({ snapshot, input: state.input, candidates: selection.supported,
      relevance, kind: state.kind, ownerNodeId: state.ownerNodeId, at, registry, policy });
    if (semanticKeyFromView(view) !== prepared.audit.semanticKey) return result('stale', 'semantic_change');
    return result('valid', 'fresh');
  }

  return Object.freeze({ prepare, validateFreshness });
}
