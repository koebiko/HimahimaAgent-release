import { validateProtocol, PROTOCOL_VERSION } from '../protocol/index.js';
import { deepFreeze } from '../protocol/schemas.js';

export const equalScope = (left, right) => ['worldId', 'sessionId', 'runId'].every(key => left[key] === right[key]);
export const requireState = (condition, code) => { if (!condition) throw new Error(code); };
const copy = value => structuredClone(value);
const occupied = reservation => ['active', 'converted'].includes(reservation.status);
const known = (fact, at) => fact.knowledge === 'known' && (fact.expiresAt === null || fact.expiresAt > at);
const stockKey = fact => JSON.stringify([fact.kind, fact.subject, fact.location,
  fact.kind === 'in_process' ? fact.facilityBindingId : null]);

export function createLedger(scope) {
  return { snapshot: { schemaVersion: PROTOCOL_VERSION, id: 'ledger:snapshot', scope: copy(scope),
    factRevision: 0, eventSequence: 0, factIds: [], reservationIds: [], evidenceIds: [] },
  facts: [], evidence: [], reservations: [] };
}

export function validateLedger(ledger) {
  const snapshot = validateProtocol('FactSnapshot', ledger.snapshot);
  for (const [type, entries, ids] of [['Fact', ledger.facts, snapshot.factIds],
    ['Evidence', ledger.evidence, snapshot.evidenceIds], ['Reservation', ledger.reservations, snapshot.reservationIds]]) {
    requireState(new Set(entries.map(entry => entry.id)).size === entries.length
      && JSON.stringify(entries.map(entry => entry.id)) === JSON.stringify(ids), 'ledger_membership');
    for (const entry of entries) {
      validateProtocol(type, entry);
      if (entry.scope) requireState(equalScope(entry.scope, snapshot.scope)
        && entry.eventSequence <= snapshot.eventSequence, 'ledger_scope_sequence');
    }
  }
  const stock = new Set();
  const events = new Set();
  const bindings = new Set();
  for (const fact of ledger.facts) {
    requireState(fact.evidenceIds.every(id => ledger.evidence.some(entry => entry.id === id)), 'missing_evidence');
    if (['inventory', 'in_process', 'facility', 'location'].includes(fact.kind)) {
      const key = stockKey(fact);
      requireState(!stock.has(key), 'duplicate_stock'); stock.add(key);
    }
    if (fact.kind === 'event') {
      for (const evidenceId of fact.evidenceIds) {
        const key = JSON.stringify([fact.eventType, fact.subject, fact.facilityBindingId, fact.location, evidenceId]);
        if (events.has(key)) requireState(false, `duplicate_event_evidence:${key}:${fact.id}`);
        events.add(key);
      }
    }
    if (fact.kind === 'facility' && fact.facilityBindingId !== null) {
      requireState(fact.location !== null && !bindings.has(fact.facilityBindingId), 'facility_binding_conflict');
      bindings.add(fact.facilityBindingId);
    }
  }
  for (const reservation of ledger.reservations) {
    requireState(ledger.facts.some(fact => fact.id === reservation.factId), 'reservation_fact_missing');
  }
}

export function reservationsBacked(ledger, ownerNodeId, at) {
  return ledger.reservations.filter(entry => occupied(entry) && entry.ownerNodeId === ownerNodeId).every(entry => {
    const fact = ledger.facts.find(value => value.id === entry.factId);
    const total = ledger.reservations.filter(value => occupied(value) && value.factId === entry.factId)
      .reduce((sum, value) => sum + value.quantity, 0);
    return fact && known(fact, at) && Number.isSafeInteger(total) && total <= fact.quantity;
  });
}

export function applyLedger(ledger, changes, { sequence, at, nodeIds, operations }) {
  const priorFacts = copy(ledger.facts);
  const priorReservations = copy(ledger.reservations);
  for (const [type, name] of [['Evidence', 'evidence'], ['Fact', 'facts']]) {
    for (const input of changes[name] ?? []) {
      const entry = copy(validateProtocol(type, input));
      requireState(equalScope(entry.scope, ledger.snapshot.scope) && entry.eventSequence === sequence, 'ledger_scope_sequence');
      requireState(entry.observedAt <= at, 'future_observation');
      const index = ledger[name].findIndex(previous => previous.id === entry.id);
      if (index >= 0) {
        const previous = ledger[name][index];
        requireState(type !== 'Evidence', 'duplicate_evidence');
        requireState(previous.kind !== 'event', 'immutable_event');
        requireState(previous.kind === entry.kind && previous.subject === entry.subject
          && stockKey(previous) === stockKey(entry) && previous.facilityBindingId === entry.facilityBindingId
          && previous.ownerId === entry.ownerId && previous.operationId === entry.operationId, 'fact_identity_changed');
        requireState(entry.observedAt >= previous.observedAt, 'stale_observation');
        ledger[name][index] = entry;
      } else ledger[name].push(entry);
    }
  }
  const touched = new Set();
  const convertedFrom = new Map();
  const convertedInto = new Map();
  for (const input of changes.reservations ?? []) {
    const entry = copy(validateProtocol('Reservation', input));
    requireState(!touched.has(entry.id), 'duplicate_reservation'); touched.add(entry.id);
    requireState(nodeIds.includes(entry.ownerNodeId), 'reservation_owner_missing');
    const previous = priorReservations.find(value => value.id === entry.id);
    const target = ledger.facts.find(value => value.id === entry.factId);
    requireState(target && ['inventory', 'in_process'].includes(target.kind), 'reservation_fact_missing');
    if (previous) {
      requireState(previous.ownerNodeId === entry.ownerNodeId && previous.quantity === entry.quantity, 'reservation_identity_changed');
      requireState(previous.status !== 'released' || JSON.stringify(previous) === JSON.stringify(entry), 'reservation_already_released');
      requireState(!(previous.status === 'converted' && entry.status === 'active'), 'reservation_conversion_reversed');
    } else requireState(entry.status === 'active', 'reservation_conversion_missing');
    if (entry.status === 'converted' && previous?.status === 'active') {
      const source = priorFacts.find(value => value.id === previous.factId);
      const remaining = ledger.facts.find(value => value.id === previous.factId);
      const oldTarget = priorFacts.find(value => value.id === target.id);
      const operation = operations.find(value => value.id === entry.operationId);
      const sourceTotal = (convertedFrom.get(previous.factId) ?? 0) + entry.quantity;
      const targetTotal = (convertedInto.get(target.id) ?? 0) + entry.quantity;
      requireState(operation?.nodeId === entry.ownerNodeId && target.kind === 'in_process'
        && target.operationId === operation.id && target.ownerId === entry.ownerNodeId
        && source?.subject === target.subject && known(source, at) && known(remaining, at) && known(target, at)
        && Number.isSafeInteger(sourceTotal) && Number.isSafeInteger(targetTotal)
        && source.quantity - remaining.quantity >= sourceTotal
        && target.quantity - (oldTarget?.quantity ?? 0) >= targetTotal, 'reservation_conversion_unproven');
      convertedFrom.set(previous.factId, sourceTotal);
      convertedInto.set(target.id, targetTotal);
    } else if (previous) requireState(entry.factId === previous.factId
      && entry.operationId === previous.operationId, 'reservation_identity_changed');
    if (entry.status === 'active') requireState(target.kind === 'inventory', 'reserve_inventory_only');
    if (occupied(entry)) {
      requireState(known(target, at), 'reservation_stock_unknown');
      const reserved = ledger.reservations.filter(value => value.id !== entry.id
        && value.factId === entry.factId && occupied(value)).reduce((total, value) => total + value.quantity, 0);
      requireState(Number.isSafeInteger(reserved + entry.quantity) && reserved + entry.quantity <= target.quantity,
        'reservation_insufficient_stock');
    }
    const index = ledger.reservations.findIndex(value => value.id === entry.id);
    if (index < 0) ledger.reservations.push(entry); else ledger.reservations[index] = entry;
  }
  ledger.snapshot.eventSequence = sequence;
  if (['facts', 'evidence', 'reservations'].some(name => changes[name]?.length)) ledger.snapshot.factRevision++;
  ledger.snapshot.factIds = ledger.facts.map(entry => entry.id);
  ledger.snapshot.reservationIds = ledger.reservations.map(entry => entry.id);
  ledger.snapshot.evidenceIds = ledger.evidence.map(entry => entry.id);
  validateLedger(ledger);
}

export function queryLedger(ledger, input, at = Date.now()) {
  const query = validateProtocol('LedgerQuery', input);
  requireState(equalScope(query.scope, ledger.snapshot.scope), 'query_scope_mismatch');
  requireState(query.factRevision === ledger.snapshot.factRevision, 'query_revision_mismatch');
  const facts = ledger.facts.filter(fact => query.subjects.includes(fact.subject) && query.kinds.includes(fact.kind)
    && (fact.kind !== 'event' || !query.eventTypes.length || query.eventTypes.includes(fact.eventType)))
    .map(fact => {
      const knowledge = fact.knowledge === 'known' && !known(fact, at) ? 'stale' : fact.knowledge;
      const others = ledger.reservations.filter(entry => entry.factId === fact.id && occupied(entry)
        && entry.ownerNodeId !== query.ownerNodeId).reduce((total, entry) => total + entry.quantity, 0);
      const privateStock = fact.kind === 'in_process' && fact.ownerId !== query.ownerNodeId;
      return { ...copy(fact), knowledge, availableQuantity: knowledge === 'known' && fact.quantity !== null
        ? privateStock ? 0 : Math.max(0, fact.quantity - others) : null };
    }).filter(fact => query.includeStale || fact.knowledge !== 'stale');
  return deepFreeze({ snapshot: copy(ledger.snapshot), facts,
    reservations: copy(ledger.reservations.filter(entry => facts.some(fact => fact.id === entry.factId))) });
}

export function evaluateCondition(ledger, condition, ownerNodeId, at) {
  if (['all', 'any'].includes(condition.kind)) {
    const results = condition.conditions.map(child => evaluateCondition(ledger, child, ownerNodeId, at));
    const satisfied = condition.kind === 'all' ? results.every(result => result.satisfied) : results.some(result => result.satisfied);
    return { satisfied, evidenceIds: [...new Set(results.filter(result => result.satisfied).flatMap(result => result.evidenceIds))] };
  }
  const facts = ledger.facts.filter(fact => known(fact, at) && (condition.kind === 'item'
    ? fact.kind === 'inventory' && fact.subject === condition.item
    : condition.kind === 'location' ? fact.kind === 'location' && fact.subject === condition.locationTag
      && fact.location?.dimension === condition.dimension
      : fact.kind === 'event' && fact.subject === condition.subject && fact.eventType === condition.eventType));
  const matching = facts.filter(fact => {
    if (condition.kind !== 'event' || !condition.sourceConstraint) return true;
    const constraint = condition.sourceConstraint;
    return fact.facilityBindingId === constraint.bindingId && ledger.facts.some(facility => facility.kind === 'facility'
      && facility.facilityBindingId === constraint.bindingId && facility.subject === constraint.facilityType
      && JSON.stringify(facility.location) === JSON.stringify(fact.location));
  });
  const quantity = matching.reduce((total, fact) => {
    const reserved = condition.kind === 'item' ? ledger.reservations.filter(entry => occupied(entry)
      && entry.factId === fact.id && entry.ownerNodeId !== ownerNodeId).reduce((sum, entry) => sum + entry.quantity, 0) : 0;
    return total + Math.max(0, (fact.quantity ?? 0) - reserved);
  }, 0);
  return { satisfied: condition.kind === 'location' ? matching.length > 0 : quantity >= condition.quantity,
    evidenceIds: [...new Set(matching.flatMap(fact => fact.evidenceIds))] };
}
