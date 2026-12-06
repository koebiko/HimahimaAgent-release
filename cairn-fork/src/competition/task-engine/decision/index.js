import { createHash } from 'node:crypto';
import { ProtocolError, validateProtocol } from '../protocol/index.js';
import { parseModelReply } from './model-reply.js';

export { DECISION_PROMPT_VERSION } from './prompts/index.js';

export function shouldPlanStage(stage) {
  return stage?.needsChoice === true && stage.validRoute === false
    && stage.dependenciesExpanded === true && stage.capabilitiesAvailable === true
    && stage.rulesCanChoose === false && stage.cheapObservationAvailable === false
    && stage.hasLegalCandidates === true;
}

export function shouldReplanException(exception) {
  return exception?.present === true && exception.verified === true && exception.category === 'game'
    && exception.recoveryExhausted === true && exception.parentAlternativeAvailable === false
    && exception.hasEffectiveRevision === true;
}

export function shouldReselectGoal(macro) {
  return typeof macro?.event === 'string' && macro.event.length > 0
    && macro.rulesCanChoose === false && macro.hasLegalCandidates === true;
}

export function shouldReplanPlanning(planning) {
  return planning?.budgetExhausted === true && Number.isSafeInteger(planning.expansions)
    && planning.expansions > 0 && planning.hasLegalCandidates === true;
}

function selectKind(signals) {
  if (shouldReplanPlanning(signals?.planning)) return 'exception_replan';
  if (signals?.exploration?.searchExhausted === true
    && signals.exploration.knownEmpty === true && signals.exploration.hasLegalCandidates === true) {
    return 'exception_replan';
  }
  if (signals?.exception?.present === true && signals.exception.category !== 'game') return null;
  if (shouldReselectGoal(signals?.macro)) return 'goal_reselect';
  if (signals?.deterministicProgress === true) return null;
  if (shouldReplanException(signals?.exception)) return 'exception_replan';
  return shouldPlanStage(signals?.stage) ? 'stage_plan' : null;
}

function gate(state, at, checkCalls = true) {
  if (!state || state.safe !== true || state.idle !== true || state.stopped !== false
    || state.reconcileRequired !== false) return 'unsafe_or_busy';
  const budget = state.budget;
  if (!budget || !Number.isFinite(at) || !Number.isSafeInteger(budget.deadlineAt)
    || !Number.isSafeInteger(budget.runDeadlineAt)
    || at >= Math.min(budget.deadlineAt, budget.runDeadlineAt)) return 'deadline';
  if (checkCalls && (!Number.isSafeInteger(budget.modelCallsUsed) || !Number.isSafeInteger(budget.maxModelCalls)
    || budget.modelCallsUsed < 0 || budget.modelCallsUsed >= budget.maxModelCalls)) return 'model_budget_exhausted';
  return null;
}

function sameProblem(before, after) {
  return before.planRevision === after.planRevision && before.semanticKey === after.semanticKey;
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
  }
  return value;
}

function fingerprint(context, modelRequest) {
  const candidates = context.candidates.map(candidate => {
    const { budget, ...proposal } = candidate.proposal;
    const goal = candidate.goal && Object.fromEntries(Object.entries(candidate.goal)
      .filter(([field]) => field !== 'eligibilityEvidenceIds'));
    return { ...candidate, goal, requiredCapabilities: [...candidate.requiredCapabilities].sort(),
      proposal: { ...proposal, deadlineAt: budget.deadlineAt } };
  }).sort((left, right) => left.id.localeCompare(right.id));
  const visibleMessages = modelRequest.messages.map(message => {
    if (message.role !== 'user') return message;
    const { remainingSeconds, ...semantic } = JSON.parse(message.content);
    return { role: message.role, content: semantic };
  });
  return createHash('sha256').update(JSON.stringify(stable({ scope: context.scope, kind: context.kind,
    visibleMessages,
    problem: context.problemFingerprint, completion: context.completion, candidates,
    constraints: { sourceConstraints: context.constraints.sourceConstraints,
      safetyRules: [...context.constraints.safetyRules].sort(),
      forbiddenCandidateIds: [...context.constraints.forbiddenCandidateIds].sort() } }))).digest('hex');
}

async function requestModel(model, request, signal) {
  const controller = new AbortController();
  let timer;
  let abort;
  const boundary = new Promise((resolve, reject) => {
    abort = () => {
      controller.abort(signal?.reason);
      reject(new ProtocolError('cancelled'));
    };
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => {
      controller.abort(new Error('model_timeout'));
      reject(new ProtocolError('deadline'));
    }, request.timeoutMs);
  });
  try {
    if (signal?.aborted) { abort(); return await boundary; }
    return await Promise.race([boundary, Promise.resolve().then(() => {
      if (controller.signal.aborted) throw new ProtocolError('cancelled');
      return model.complete({ ...request, signal: controller.signal });
    })]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export function createDecisionCoordinator(options) {
  const { readState, prepareDecision, consumeModelCall, applyDecision, model,
    now = Date.now, requestTimeoutMs = 30000 } = options;
  if ([readState, prepareDecision, consumeModelCall, applyDecision, now, model?.complete]
    .some(callback => typeof callback !== 'function') || !Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0) {
    throw new ProtocolError('invalid_semantics', '$.decisionOptions');
  }
  const cycles = new Set();
  const problems = new Set();
  let busy = false;

  async function evaluate({ cycleId, signals, signal }) {
    if (signal?.aborted) return { status: 'blocked', reason: 'cancelled' };
    if (busy || cycles.has(cycleId)) return { status: 'blocked', reason: 'duplicate_cycle' };
    if (typeof cycleId !== 'string' || !cycleId) throw new ProtocolError('invalid_semantics', '$.cycleId');
    busy = true;
    try {
      const initial = await readState();
      const refusal = gate(initial, now(), false);
      if (refusal) return { status: 'blocked', reason: refusal };
      const kind = selectKind(signals);
      if (!kind) return { status: 'not_needed' };
      const prepared = await prepareDecision(kind);
      const context = validateProtocol('DecisionContext', prepared.context);
      if (!prepared.modelRequest?.messages || !prepared.modelRequest?.bindings) {
        throw new ProtocolError('invalid_semantics', '$.modelRequest');
      }
      const contextRefusal = gate({ ...initial, budget: context.budget }, now(), false);
      if (contextRefusal) return { status: 'blocked', reason: contextRefusal };
      if (context.kind !== kind || context.planRevision !== initial.planRevision
        || context.factRevision !== initial.factRevision || context.eventSequence !== initial.eventSequence) {
        return { status: 'blocked', reason: 'stale_context' };
      }
      const key = fingerprint(context, prepared.modelRequest);
      if (problems.has(key)) return { status: 'blocked', reason: 'duplicate_problem' };
      const before = await readState();
      if (signal?.aborted || gate(before, now()) || !sameProblem(initial, before)) {
        return { status: 'blocked', reason: 'stale_context' };
      }
      if (initial.budget.modelCallsUsed >= initial.budget.maxModelCalls) {
        return { status: 'blocked', reason: 'model_budget_exhausted' };
      }
      const deadlineAt = Math.min(context.budget.deadlineAt, context.budget.runDeadlineAt,
        initial.budget.deadlineAt, initial.budget.runDeadlineAt, before.budget.deadlineAt, before.budget.runDeadlineAt);
      if (deadlineAt <= now()) return { status: 'blocked', reason: 'deadline' };
      cycles.add(cycleId);
      problems.add(key);
      try {
        await consumeModelCall({ id: `decision:${key}`, problemFingerprint: `${kind}:${key}`,
          contextId: context.id, kind, cycleId });
      } catch (error) {
        return { status: 'infra_error', reason: 'budget_persistence_failed', error };
      }
      const ready = await readState();
      const timeoutMs = Math.min(requestTimeoutMs, deadlineAt - now(), ready.budget.deadlineAt - now());
      if (signal?.aborted || gate(ready, now(), false) || !sameProblem(initial, ready) || timeoutMs <= 0) {
        return { status: 'blocked', reason: 'stale_context' };
      }
      let decision;
      try {
        const raw = await requestModel(model, { messages: prepared.modelRequest.messages,
          context, bindings: prepared.modelRequest.bindings, timeoutMs }, signal);
        decision = parseModelReply(raw, { context, bindings: prepared.modelRequest.bindings });
      } catch (error) {
        return { status: 'blocked', reason: error.code ?? 'invalid_model_response', error };
      }
      let current = await readState();
      if (signal?.aborted || gate(current, now(), false) || now() >= deadlineAt || !sameProblem(initial, current)) {
        return { status: 'blocked', reason: 'stale_decision' };
      }
      if (current.factRevision !== context.factRevision || current.eventSequence !== context.eventSequence) {
        const refreshedPrepared = await prepareDecision(kind);
        const refreshed = validateProtocol('DecisionContext', refreshedPrepared.context);
        if (refreshed.planRevision !== context.planRevision || fingerprint(refreshed,refreshedPrepared.modelRequest) !== key) {
          return { status: 'blocked', reason: 'stale_decision' };
        }
        current = await readState();
        if (signal?.aborted || gate(current, now(), false) || now() >= deadlineAt || !sameProblem(initial, current)
          || current.factRevision !== refreshed.factRevision || current.eventSequence !== refreshed.eventSequence) {
          return { status: 'blocked', reason: 'stale_decision' };
        }
      }
      await applyDecision(decision, context);
      return { status: 'applied', decision };
    } finally {
      busy = false;
    }
  }

  return Object.freeze({ evaluate });
}
