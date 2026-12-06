import { ProtocolError } from '../protocol/index.js';

const clone = value => structuredClone(value);
const PROJECTION_KEY = { stage_plan: 'stage', exception_replan: 'exception', goal_reselect: 'macro' };

export function selectProjection(input, kind) {
  const key = PROJECTION_KEY[kind];
  const selected = input.projection?.[key];
  if (!selected || typeof selected !== 'object' || Array.isArray(selected)) {
    throw new ProtocolError('invalid_semantics', '$.projection');
  }
  return { stage: null, exception: null, macro: null, [key]: clone(selected) };
}

export function factKnowledge(fact, at, activeInvalidations) {
  if (fact.kind === 'event') return fact.knowledge;
  if (fact.knowledge !== 'known') return fact.knowledge;
  if (fact.expiresAt !== null && at >= fact.expiresAt) return 'stale';
  if (activeInvalidations?.has(fact.id)) return 'stale';
  return 'known';
}

export function buildResources({ facts, reservations, itemSubjects, relatedNodeIds, activeInvalidations, at, view }) {
  const related = relatedNodeIds instanceof Set ? relatedNodeIds : new Set(relatedNodeIds);
  const occupied = reservation => ['active', 'converted'].includes(reservation.status);
  const result = [];
  for (const subject of [...itemSubjects].sort()) {
    const subjectFacts = facts.filter(fact => fact.subject === subject
      && ['inventory', 'in_process'].includes(fact.kind));
    const inventory = subjectFacts.filter(fact => fact.kind === 'inventory');
    const processing = subjectFacts.filter(fact => fact.kind === 'in_process');
    const knowledgeList = subjectFacts.map(fact => factKnowledge(fact, at, activeInvalidations));
    const knowledge = !subjectFacts.length ? 'unknown'
      : knowledgeList.includes('unknown') ? 'unknown'
        : knowledgeList.includes('stale') ? 'stale' : 'known';
    const factIds = [...new Set(subjectFacts.map(fact => fact.id))].sort();
    const evidenceIds = [...new Set(subjectFacts.flatMap(fact => fact.evidenceIds))].sort();
    if (knowledge !== 'known') {
      result.push({ subject, knowledge, availableQuantity: null, inProcessQuantity: null,
        reservedQuantity: null, factIds, evidenceIds });
      continue;
    }
    let availableQuantity = 0;
    for (const fact of inventory) {
      const held = reservations.filter(reservation => occupied(reservation) && reservation.factId === fact.id);
      const deducted = held.filter(reservation => view === 'macro' || !related.has(reservation.ownerNodeId))
        .reduce((total, reservation) => total + reservation.quantity, 0);
      availableQuantity += Math.max(0, (fact.quantity ?? 0) - deducted);
    }
    const counted = view === 'macro' ? processing : processing.filter(fact => related.has(fact.ownerId));
    const inProcessQuantity = counted.reduce((total, fact) => total + (fact.quantity ?? 0), 0);
    const reservedQuantity = inventory.reduce((total, fact) => total
      + reservations.filter(reservation => occupied(reservation) && reservation.factId === fact.id)
        .reduce((sum, reservation) => sum + reservation.quantity, 0), 0);
    result.push({ subject, knowledge, availableQuantity, inProcessQuantity, reservedQuantity,
      factIds, evidenceIds });
  }
  return result;
}

export function compactProjection(projection) {
  const compact = clone(projection);
  const shorten = text => typeof text === 'string' && text.length > 300 ? `${text.slice(0, 297)}...` : text;
  if (compact.stage) compact.stage.routeSummary = shorten(compact.stage.routeSummary);
  // Failure/retry conditions and resource conflicts carry decision semantics.
  // They must survive packing intact, even when a request cannot fit.
  return compact;
}

export function compactCandidate(candidate) {
  const compact = clone(candidate);
  // Some callers describe route differences only in this field. Keep them intact.
  return compact;
}

export function compactRetained(retained) {
  return retained.filter(entry => !String(entry).startsWith('optional:'));
}
