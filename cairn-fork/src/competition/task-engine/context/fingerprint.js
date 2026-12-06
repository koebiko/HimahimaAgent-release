import { createHash } from 'node:crypto';
import { factKnowledge } from './projections.js';

export function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]));
  }
  return value;
}

export function digest(value) {
  return createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
}

function methodView(method) {
  if (!method) return null;
  return {
    id: method.id,
    version: method.version,
    contentStatus: method.contentStatus,
    skillId: method.skillId,
    quantitySemantics: method.quantitySemantics,
    outputPerExecution: method.outputPerExecution,
    requiredCapabilities: [...method.requiredCapabilities].sort(),
    preconditions: method.preconditions,
    inputs: method.inputs.map(input => ({ item: input.item, quantity: input.quantity, consumed: input.consumed }))
      .sort((left, right) => left.item.localeCompare(right.item)),
    outputs: method.outputs.map(output => ({ item: output.item, quantity: output.quantity }))
      .sort((left, right) => left.item.localeCompare(right.item)),
    sourceConstraints: method.sourceConstraints,
  };
}

function candidateView(candidate) {
  const proposal = candidate.candidate.proposal;
  return {
    id: candidate.candidate.id,
    kind: candidate.candidate.kind,
    targetId: candidate.candidate.targetId,
    requiredCapabilities: [...candidate.candidate.requiredCapabilities].sort(),
    methodIds: [...candidate.methodIds].sort(),
    proposal: {
      completion: proposal.completion,
      exitCondition: proposal.exitCondition,
      sourceConstraints: proposal.sourceConstraints,
      retainResources: proposal.retainResources.map(resource => ({ item: resource.item, quantity: resource.quantity }))
        .sort((left, right) => left.item.localeCompare(right.item)),
      budget: {
        runDeadlineAt: proposal.budget.runDeadlineAt,
        deadlineAt: proposal.budget.deadlineAt,
        maxAttempts: proposal.budget.maxAttempts,
        maxModelCalls: proposal.budget.maxModelCalls,
      },
    },
    goal: candidate.candidate.goal === null ? null : {
      eligibility: candidate.candidate.goal.eligibility,
      score: candidate.candidate.goal.score,
      local: candidate.candidate.goal.local,
      server: candidate.candidate.goal.server,
      competition: candidate.candidate.goal.competition,
      costEstimate: candidate.candidate.goal.costEstimate,
      uncertainty: candidate.candidate.goal.uncertainty,
    },
  };
}

export function semanticView({ snapshot, input, candidates, relevance, kind, ownerNodeId, at, registry, policy }) {
  const invalidationTypes = new Set(Object.keys(policy?.invalidationEventTypes ?? {}));
  const activeEvents = new Set([...relevance.activeInvalidations.values()].flat().map(event => event.id));
  const facts = relevance.facts.map(fact => {
    if (fact.kind === 'event' && invalidationTypes.has(fact.eventType)) {
      if (!activeEvents.has(fact.id)) return null;
      return { id: fact.id, kind: fact.kind, subject: fact.subject, eventType: fact.eventType,
        facilityBindingId: fact.facilityBindingId };
    }
    const knowledge = factKnowledge(fact, at, relevance.activeInvalidations);
    return {
      id: fact.id,
      kind: fact.kind,
      subject: fact.subject,
      eventType: fact.eventType ?? null,
      knowledge,
      quantity: knowledge === 'known' ? fact.quantity : null,
      ownerId: fact.ownerId ?? null,
      facilityBindingId: fact.facilityBindingId ?? null,
      operationId: fact.operationId ?? null,
      location: fact.location === null ? null
        : { dimension: fact.location.dimension, coordinates: [...fact.location.coordinates] },
    };
  }).filter(Boolean).sort((left, right) => left.id.localeCompare(right.id));
  const reservations = relevance.reservations.map(reservation => ({
    id: reservation.id,
    ownerNodeId: reservation.ownerNodeId,
    factId: reservation.factId,
    quantity: reservation.quantity,
    status: reservation.status,
    operationId: reservation.operationId ?? null,
  })).sort((left, right) => left.id.localeCompare(right.id));
  const nodes = relevance.nodeIds.map(id => snapshot.nodes.find(node => node.id === id))
    .filter(Boolean).map(node => ({
      id: node.id,
      parentId: node.parentId,
      status: node.status,
      recovery: node.recovery,
      methodId: node.methodId,
      candidateMethodIds: [...node.candidateMethodIds].sort(),
      excludedCandidateIds: [...node.excludedCandidateIds].sort(),
      completion: node.completion,
    })).sort((left, right) => left.id.localeCompare(right.id));
  const methods = relevance.methodIds.map(id => methodView(registry.getMethod(id)))
    .filter(Boolean).sort((left, right) => left.id.localeCompare(right.id));
  const normalizedCandidates = candidates.map(candidateView)
    .sort((left, right) => left.id.localeCompare(right.id));
  return {
    scope: { worldId: snapshot.run.scope.worldId, sessionId: snapshot.run.scope.sessionId,
      runId: snapshot.run.scope.runId },
    achievementId: snapshot.run.achievementId,
    stageId: snapshot.run.stageId,
    kind,
    ownerNodeId,
    completion: input.completion,
    sourceConstraints: input.sourceConstraints,
    safetyRules: [...input.safetyRules].sort(),
    budgetContract: {
      runDeadlineAt: snapshot.run.budget.runDeadlineAt,
      deadlineAt: snapshot.run.budget.deadlineAt,
      maxAttempts: snapshot.run.budget.maxAttempts,
      maxModelCalls: snapshot.run.budget.maxModelCalls,
    },
    invalidationPolicy: Object.entries(policy?.invalidationEventTypes ?? {})
      .map(([eventType, factKind]) => ({ eventType, factKind }))
      .sort((left, right) => left.eventType.localeCompare(right.eventType)),
    facts,
    reservations,
    nodes,
    methods,
    candidates: normalizedCandidates,
  };
}

export function semanticKeyFromView(view) {
  return `sk:${digest(view)}`;
}

export function problemFingerprintFromView(view) {
  return `pf:${digest(view)}`;
}
