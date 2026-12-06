import { createHash } from 'node:crypto';
import { ACQUISITION_SOURCES } from '../catalog.js';
import { PROTOCOL_VERSION, ProtocolError, validateProtocol } from '../protocol/index.js';
import { fromResourceId, toResourceId } from './ids.js';

const KINDS = new Set(['discover', 'navigate', 'deploy', 'collect', 'craft', 'smelt', 'kill']);
const OCCUPIED = new Set(['active', 'converted']);
const PUBLIC_EVIDENCE = new Set(['public_api', 'skill_receipt']);
const isId = value => typeof value === 'string' && /^[a-zA-Z0-9_.:/@-]{1,160}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const time = value => Number.isSafeInteger(value) && value >= 0;
const copy = value => structuredClone(value);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const emptyChanges = () => ({ facts: [], evidence: [], reservations: [] });
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const invalid = path => { throw new ProtocolError('invalid_semantics', path); };

function inputSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') invalid('$.snapshot');
  const ledger = snapshot.ledger ?? snapshot;
  if (!ledger || !Array.isArray(ledger.facts) || !Array.isArray(ledger.evidence)
    || !Array.isArray(ledger.reservations) || !ledger.snapshot?.scope) invalid('$.snapshot.ledger');
  const scope = validateProtocol('FactSnapshot', ledger.snapshot).scope;
  return { root: snapshot, ledger, scope: copy(scope), operations: snapshot.operations ?? [] };
}

function known(fact, at) {
  return fact?.knowledge === 'known' && (fact.expiresAt === null || fact.expiresAt > at);
}

function evidenceMap(snapshot, proposed = []) {
  const result = new Map(snapshot.ledger.evidence.map(entry => [entry.id, entry]));
  for (const value of proposed) {
    const entry = validateProtocol('Evidence', value);
    const previous = result.get(entry.id);
    if (previous && !same(previous, entry)) invalid('$.evidence');
    result.set(entry.id, entry);
  }
  return result;
}

function requirePublicEvidence(ids, entries, { scope, sequence, now, operationId = null, nodeId = null,
  publicOnly = true } = {}) {
  if (!Array.isArray(ids) || ids.length === 0) return false;
  const resolved = ids.map(id => entries.get(id));
  if (resolved.some(entry => !entry || !same(entry.scope, scope) || entry.eventSequence > sequence
    || entry.observedAt > now || (publicOnly ? entry.origin !== 'public_api' : !PUBLIC_EVIDENCE.has(entry.origin)))) {
    return false;
  }
  for (const entry of resolved) {
    let reference;
    try { reference = JSON.parse(entry.reference); } catch { reference = null; }
    if (reference?.outcome === 'unknown') return false;
    if (operationId !== null && reference?.operationId && reference.operationId !== operationId) return false;
    if (nodeId !== null && reference?.nodeId && reference.nodeId !== nodeId) return false;
  }
  return true;
}

function normalizeLeafInputs(leaf) {
  if (!KINDS.has(leaf?.kind)) invalid('$.leaf.kind');
  const executions = ['craft', 'collect'].includes(leaf.kind) ? leaf.count : 1;
  if (!positive(executions)) invalid('$.leaf.count');
  const outputTotal = leaf.outputCount ?? leaf.count ?? 1;
  const perExecution = leaf.kind === 'collect' ? 1 : leaf.kind === 'smelt' ? outputTotal
    : leaf.kind === 'craft' ? outputTotal / executions : 1;
  if (!positive(perExecution)) invalid('$.leaf.outputCount');

  const inputs = [];
  if (leaf.kind === 'collect') {
    const item = fromResourceId(leaf.item);
    const block = fromResourceId(leaf.source?.block ?? leaf.item);
    const source = (ACQUISITION_SOURCES[item] ?? []).find(entry => entry.block === block);
    if (source?.requiredTool) inputs.push({ item: toResourceId(source.requiredTool), quantity: 1, consumed: false });
  } else if (leaf.kind === 'deploy') {
    inputs.push({ item: toResourceId(fromResourceId(leaf.item)), quantity: 1, consumed: true });
  } else if (Array.isArray(leaf.inputs)) {
    for (const input of leaf.inputs) {
      if (!isId(input?.item) || !positive(input.quantity) || typeof input.consumed !== 'boolean') {
        invalid('$.leaf.inputs');
      }
      inputs.push({ ...copy(input), item: toResourceId(fromResourceId(input.item)) });
    }
  } else if (leaf.inputs && typeof leaf.inputs === 'object') {
    for (const [item, total] of Object.entries(leaf.inputs)) {
      const per = total / executions;
      if (!positive(per)) invalid('$.leaf.inputs');
      inputs.push({ item: toResourceId(fromResourceId(item)), quantity: total, consumed: true });
    }
  }

  const totals = new Map();
  for (const input of inputs) {
    const previous = totals.get(input.item);
    totals.set(input.item, {
      item: input.item,
      quantity: (previous?.quantity ?? 0) + input.quantity,
      consumed: (previous?.consumed ?? false) || input.consumed,
    });
  }
  for (const input of totals.values()) if (!positive(input.quantity)) invalid('$.leaf.inputs');
  return [...totals.values()].sort((left, right) => left.item.localeCompare(right.item));
}

export function leafInputRequirements(leaf) {
  return normalizeLeafInputs(leaf);
}

export function reserveLeafInputs(snapshot, leaf, node, sequence, now) {
  if (!Number.isSafeInteger(sequence) || sequence < 0 || !time(now)) invalid('$.reservationTime');
  if (!isId(node?.id)) invalid('$.node.id');
  const context = inputSnapshot(snapshot);
  const requirements = normalizeLeafInputs(leaf);
  if (!requirements.length) {
    return { status: 'ready', reason: null, requirements, shortages: [],
      reservations: [], changes: emptyChanges() };
  }

  const planned = [];
  const shortages = [];
  for (const requirement of requirements) {
    const owned = context.ledger.reservations.filter(entry => entry.status === 'active'
      && entry.ownerNodeId === node.id && context.ledger.facts.some(fact =>
        fact.id === entry.factId && fact.kind === 'inventory' && fact.subject === requirement.item));
    const ownedQuantity = owned.reduce((total, entry) => total + entry.quantity, 0);
    if (!Number.isSafeInteger(ownedQuantity)) invalid('$.reservations');
    if (ownedQuantity > requirement.quantity) {
      return { status: 'blocked', reason: 'owner_reservation_conflict', requirements, shortages: [],
        reservations: copy(owned), changes: emptyChanges() };
    }
    let needed = requirement.quantity - ownedQuantity;
    if (needed === 0) continue;

    const candidates = context.ledger.facts
      .filter(fact => fact.kind === 'inventory' && fact.subject === requirement.item && known(fact, now))
      .sort((left, right) => left.id.localeCompare(right.id))
      .map(fact => {
        const otherReserved = context.ledger.reservations.filter(entry => OCCUPIED.has(entry.status)
          && entry.factId === fact.id && entry.ownerNodeId !== node.id)
          .reduce((total, entry) => total + entry.quantity, 0);
        return { fact, available: Math.max(0, fact.quantity - otherReserved) };
      });
    const available = candidates.reduce((total, candidate) => total + candidate.available, 0);
    if (available < needed) {
      shortages.push({ item: requirement.item, required: requirement.quantity,
        alreadyReserved: ownedQuantity, available, missing: needed - available });
      continue;
    }

    let allocationOffset = ownedQuantity;
    for (const candidate of candidates) {
      if (needed === 0) break;
      const quantity = Math.min(needed, candidate.available);
      if (quantity === 0) continue;
      const leafIdentity = leaf.instanceKey ?? leaf.key ?? leaf.methodId
        ?? JSON.stringify([leaf.kind, leaf.item, leaf.source ?? null, leaf.facility ?? null]);
      const id = `reservation:${hash([context.scope.runId, node.id, sequence, candidate.fact.id,
        requirement.item, leafIdentity, allocationOffset++]).slice(0, 40)}`;
      planned.push(validateProtocol('Reservation', {
        schemaVersion: PROTOCOL_VERSION, id, ownerNodeId: node.id, factId: candidate.fact.id,
        quantity, status: 'active', operationId: null,
      }));
      needed -= quantity;
    }
  }

  if (shortages.length) {
    return { status: 'blocked', reason: shortages.some(entry => entry.available === 0)
      ? 'inventory_unavailable' : 'insufficient_inventory',
    requirements, shortages, reservations: [], changes: emptyChanges() };
  }
  return {
    status: 'ready',
    reason: null,
    requirements,
    shortages: [],
    reservations: copy(planned),
    changes: { facts: [], evidence: [], reservations: copy(planned) },
  };
}

export function releaseKnownConsumedReservations(snapshot, receipt, leaf, node, options = {}) {
  const { outcome = receipt?.status === 'success' ? 'completed' : null,
    evidence = [], facts = [], reservationChanges = [],
    sequence = receipt?.eventSequence, now = Date.now() } = options;
  if (!isId(receipt?.operationId) || !isId(receipt?.nodeId) || !isId(node?.id)
    || receipt.nodeId !== node.id || !Number.isSafeInteger(sequence) || !time(now)) {
    invalid('$.receipt');
  }
  const context = inputSnapshot(snapshot);
  const requirements = normalizeLeafInputs(leaf);
  const consumedItems = new Set(requirements.filter(input => input.consumed).map(input => input.item));
  const entries = evidenceMap(context, evidence);
  const proposedFacts = facts.map(entry => validateProtocol('Fact', entry));
  const proposedReservations = reservationChanges.map(entry => validateProtocol('Reservation', entry));
  const ownedActive = context.ledger.reservations.filter(reservation => reservation.status === 'active'
    && reservation.ownerNodeId === node.id && [null, receipt.operationId].includes(reservation.operationId));
  const candidates = ownedActive.filter(reservation => {
    const fact = context.ledger.facts.find(entry => entry.id === reservation.factId);
    return fact?.kind === 'inventory' && consumedItems.has(fact.subject);
  });
  const retained = reason => ({
    status: 'held', reason, releasedIds: [], retainedReservationIds: ownedActive.map(entry => entry.id),
    changes: emptyChanges(),
  });

  if (receipt.status === 'unknown' || receipt.recovery === 'reconcile_required') {
    return retained('receipt_unknown');
  }
  if (!['completed', 'no_effect'].includes(outcome)) return retained('receipt_outcome_unconfirmed');
  if (outcome === 'completed' && (receipt.status !== 'success' || receipt.recovery !== 'none')) {
    return retained('completion_unconfirmed');
  }
  if (outcome === 'no_effect' && (!['failed', 'cancelled', 'unsupported'].includes(receipt.status)
    || receipt.residualFactIds.length !== 0)) {
    return retained('no_effect_unconfirmed');
  }
  if ([...context.ledger.facts, ...proposedFacts].some(fact => fact.kind === 'in_process'
    && (fact.operationId === receipt.operationId
      || (fact.ownerId === node.id && fact.operationId === receipt.operationId)))
    || proposedReservations.some(entry => entry.status === 'converted'
      && entry.ownerNodeId === node.id && entry.operationId === receipt.operationId)) {
    return retained('in_process');
  }
  if (!requirePublicEvidence(receipt.evidenceIds, entries, { scope: context.scope, sequence, now,
    operationId: receipt.operationId, nodeId: node.id, publicOnly: false })) {
    return retained('public_confirmation_missing');
  }
  if (!candidates.length) {
    return { status: 'ready', reason: 'no_consumed_reservation', releasedIds: [],
      retainedReservationIds: ownedActive.map(entry => entry.id), changes: emptyChanges() };
  }
  const released = candidates.map(entry => validateProtocol('Reservation', {
    ...copy(entry), status: 'released',
  }));
  return {
    status: 'ready',
    reason: outcome,
    releasedIds: released.map(entry => entry.id),
    retainedReservationIds: ownedActive.filter(entry => !released.some(value => value.id === entry.id))
      .map(entry => entry.id),
    changes: { facts: [], evidence: [], reservations: released },
  };
}

function windowStacks(window) {
  if (!window || typeof window !== 'object' || !isId(window.window)
    || !['input', 'fuel', 'output'].every(key => Array.isArray(window.sections?.[key]))
    || typeof window.info?.burning !== 'boolean') invalid('$.window');
  const sections = {};
  for (const key of ['input', 'fuel']) {
    const totals = new Map();
    for (const stack of window.sections[key]) {
      const name = stack?.name ?? stack?.item ?? stack?.type;
      const count = stack?.count ?? stack?.quantity;
      if (!isId(name) || !positive(count)) invalid(`$.window.sections.${key}`);
      const item = toResourceId(fromResourceId(name));
      totals.set(item, (totals.get(item) ?? 0) + count);
    }
    sections[key] = new Map([...totals].sort(([left], [right]) => left.localeCompare(right)));
  }
  return sections;
}

function facilityContext(snapshot, leaf, node, operation, window, observedAt) {
  if (leaf?.kind !== 'smelt' || !leaf.facility?.bindingId || !isId(leaf.facility.bindingId)
    || !leaf.facility.type || !leaf.facility.dimension || !Array.isArray(leaf.facility.pos)
    || leaf.facility.pos.length !== 3 || !leaf.facility.pos.every(Number.isFinite)) {
    return { reason: 'smelt_facility_contract_invalid' };
  }
  if (!isId(node?.id) || !isId(operation?.id) || operation.nodeId !== node.id
    || (node.methodId && operation.methodId !== node.methodId)
    || (leaf.methodId && node.methodId && leaf.methodId !== node.methodId)) {
    return { reason: 'operation_owner_mismatch' };
  }
  const operationRecord = snapshot.operations.find(entry => entry.id === operation.id);
  const nodeRecord = snapshot.root.nodes?.find(entry => entry.id === node.id);
  if (!operationRecord || !same(operationRecord, operation)
    || !nodeRecord || !same(nodeRecord, node) || operation.requestedAt > observedAt) {
    return { reason: 'operation_not_persisted' };
  }
  const expectedType = toResourceId(fromResourceId(leaf.facility.type));
  const facility = snapshot.ledger.facts.find(fact => fact.kind === 'facility'
    && fact.facilityBindingId === leaf.facility.bindingId);
  if (!facility || !known(facility, observedAt)) return { reason: 'facility_binding_unverified' };
  if (facility.subject !== expectedType
    || facility.location?.dimension !== toResourceId(fromResourceId(leaf.facility.dimension))
    || !same(facility.location?.coordinates, leaf.facility.pos)
    || !requirePublicEvidence(facility.evidenceIds, evidenceMap(snapshot), { scope: snapshot.scope,
      sequence: Math.max(snapshot.ledger.snapshot.eventSequence, operation.eventSequence),
      now: observedAt, publicOnly: true })) {
    return { reason: 'facility_binding_mismatch' };
  }
  if (toResourceId(fromResourceId(window.window)) !== expectedType) {
    return { reason: 'window_facility_mismatch' };
  }
  return { facility, facilityType: expectedType };
}

function validateInventoryTransition(snapshot, transition, entries, sequence, now) {
  const before = validateProtocol('Fact', transition?.beforeFact);
  const after = validateProtocol('Fact', transition?.afterFact);
  const current = snapshot.ledger.facts.find(fact => fact.id === before.id);
  if (!current || !same(current, before)) return 'pre_inventory_mismatch';
  if (before.kind !== 'inventory' || after.kind !== 'inventory' || before.id !== after.id
    || before.subject !== after.subject || !known(before, now) || !known(after, now)
    || !Number.isSafeInteger(after.quantity) || after.quantity > before.quantity
    || after.eventSequence !== sequence || after.observedAt < before.observedAt || after.observedAt > now) {
    return 'inventory_transition_invalid';
  }
  if (!requirePublicEvidence(before.evidenceIds, entries, { scope: snapshot.scope,
    sequence: Math.max(snapshot.ledger.snapshot.eventSequence, sequence), now, publicOnly: true })
    || !requirePublicEvidence(after.evidenceIds, entries, { scope: snapshot.scope, sequence, now,
      publicOnly: true })) {
    return 'inventory_evidence_missing';
  }
  return null;
}

export function publicFurnaceWindowToInProcess(snapshot, input) {
  if (!input || !Number.isSafeInteger(input.sequence) || !time(input.now)) invalid('$.furnaceWindow');
  const context = inputSnapshot(snapshot);
  const observedAt = input.observedAt ?? input.window?.observedAt;
  if (!time(observedAt) || observedAt > input.now || !isId(input.windowEventId)) {
    invalid('$.furnaceWindow.observation');
  }
  const facility = facilityContext(context, input.leaf, input.node, input.operation, input.window, observedAt);
  if (facility.reason) {
    return { status: 'blocked', reason: facility.reason, factIds: [], evidenceId: null,
      convertedReservationIds: [], retainedReservationIds: [], changes: emptyChanges() };
  }

  const requirements = normalizeLeafInputs(input.leaf).filter(entry => entry.consumed);
  const consumed = new Set(requirements.map(entry => entry.item));
  const reservations = context.ledger.reservations.filter(entry => entry.status === 'active'
    && entry.ownerNodeId === input.node.id && [null, input.operation.id].includes(entry.operationId)
    && context.ledger.facts.some(fact => fact.id === entry.factId
      && fact.kind === 'inventory' && consumed.has(fact.subject)));
  const converted = context.ledger.reservations.filter(entry => entry.status === 'converted'
    && entry.ownerNodeId === input.node.id && entry.operationId === input.operation.id
    && context.ledger.facts.some(fact => fact.id === entry.factId && consumed.has(fact.subject)));
  if (!reservations.length) {
    const facts = context.ledger.facts.filter(fact => fact.kind === 'in_process'
      && fact.ownerId === input.node.id && fact.operationId === input.operation.id
      && fact.facilityBindingId === input.leaf.facility.bindingId);
    return converted.length && facts.length
      ? { status: 'ready', reason: 'already_converted', factIds: facts.map(fact => fact.id),
        evidenceId: null, convertedReservationIds: converted.map(entry => entry.id),
        retainedReservationIds: [], changes: emptyChanges() }
      : { status: 'blocked', reason: 'wip_reservation_missing', factIds: [], evidenceId: null,
        convertedReservationIds: [], retainedReservationIds: [], changes: emptyChanges() };
  }

  const stacks = windowStacks(input.window);
  const reservationBySubject = new Map();
  for (const reservation of reservations) {
    const fact = context.ledger.facts.find(entry => entry.id === reservation.factId);
    reservationBySubject.set(fact.subject, (reservationBySubject.get(fact.subject) ?? 0) + reservation.quantity);
  }
  const loaded = new Map();
  for (const section of ['input', 'fuel']) {
    for (const [item, quantity] of stacks[section]) loaded.set(item, (loaded.get(item) ?? 0) + quantity);
  }
  for (const [item, quantity] of loaded) {
    if (!reservationBySubject.has(item) || reservationBySubject.get(item) !== quantity) {
      return { status: 'blocked', reason: 'window_material_unowned', factIds: [], evidenceId: null,
        convertedReservationIds: [], retainedReservationIds: reservations.map(entry => entry.id),
        changes: emptyChanges() };
    }
  }
  for (const [item, quantity] of reservationBySubject) {
    if (loaded.get(item) !== quantity) {
      return { status: 'blocked', reason: 'window_material_missing', factIds: [], evidenceId: null,
        convertedReservationIds: [], retainedReservationIds: reservations.map(entry => entry.id),
        changes: emptyChanges() };
    }
  }

  const proposedEvidence = input.evidence ?? [];
  const entries = evidenceMap(context, proposedEvidence);
  const transitions = new Map();
  for (const transition of input.inventoryTransitions ?? []) {
    const problem = validateInventoryTransition(context, transition, entries, input.sequence, input.now);
    if (problem) {
      return { status: 'blocked', reason: problem, factIds: [], evidenceId: null,
        convertedReservationIds: [], retainedReservationIds: reservations.map(entry => entry.id),
        changes: emptyChanges() };
    }
    if (transitions.has(transition.beforeFact.id)) {
      return { status: 'blocked', reason: 'duplicate_inventory_transition', factIds: [], evidenceId: null,
        convertedReservationIds: [], retainedReservationIds: reservations.map(entry => entry.id),
        changes: emptyChanges() };
    }
    transitions.set(transition.beforeFact.id, transition);
  }
  for (const reservation of reservations) {
    if (!transitions.has(reservation.factId)) {
      return { status: 'blocked', reason: 'inventory_transition_missing', factIds: [], evidenceId: null,
        convertedReservationIds: [], retainedReservationIds: reservations.map(entry => entry.id),
        changes: emptyChanges() };
    }
  }
  const consumedByFact = new Map();
  for (const reservation of reservations) {
    consumedByFact.set(reservation.factId, (consumedByFact.get(reservation.factId) ?? 0) + reservation.quantity);
  }
  for (const [factId, quantity] of consumedByFact) {
    const transition = transitions.get(factId);
    if (transition.beforeFact.quantity - transition.afterFact.quantity < quantity) {
      return { status: 'blocked', reason: 'inventory_quantity_mismatch', factIds: [], evidenceId: null,
        convertedReservationIds: [], retainedReservationIds: reservations.map(entry => entry.id),
        changes: emptyChanges() };
    }
  }

  const evidenceId = `evidence:public:furnace:${hash([context.scope.runId, input.windowEventId,
    input.operation.id, input.node.id, input.leaf.facility.bindingId]).slice(0, 40)}`;
  const evidence = validateProtocol('Evidence', {
    schemaVersion: PROTOCOL_VERSION, id: evidenceId, scope: context.scope, eventSequence: input.sequence,
    origin: 'public_api',
    reference: JSON.stringify({ eventId: input.windowEventId, query: 'window/view',
      queryKey: `window/view:${input.leaf.facility.bindingId}`, outcome: 'known',
      operationId: input.operation.id, nodeId: input.node.id,
      facilityBindingId: input.leaf.facility.bindingId,
      target: { dimension: facility.facility.location.dimension,
        pos: facility.facility.location.coordinates },
      observedAt }),
    observedAt,
  });
  if (entries.has(evidenceId) && !same(entries.get(evidenceId), evidence)) invalid('$.windowEvidence');

  const inProcessBySubject = new Map();
  const reservationChanges = [];
  for (const reservation of reservations) {
    const fact = context.ledger.facts.find(entry => entry.id === reservation.factId);
    const transition = transitions.get(reservation.factId);
    const current = inProcessBySubject.get(fact.subject);
    if (current) {
      current.quantity += reservation.quantity;
      current.evidenceIds = [...new Set([...current.evidenceIds, ...transition.afterFact.evidenceIds])];
      reservationChanges.push(validateProtocol('Reservation', {
        ...copy(reservation), status: 'converted', operationId: input.operation.id,
      }));
      continue;
    }
    const factId = `fact:in-process:${hash([context.scope.runId, input.operation.id, input.node.id,
      input.leaf.facility.bindingId, fact.subject]).slice(0, 40)}`;
    const existing = context.ledger.facts.find(entry => entry.id === factId);
    if (existing && (existing.kind !== 'in_process' || existing.subject !== fact.subject
      || existing.ownerId !== input.node.id || existing.operationId !== input.operation.id
      || existing.facilityBindingId !== input.leaf.facility.bindingId)) {
      return { status: 'blocked', reason: 'wip_identity_conflict', factIds: [], evidenceId,
        convertedReservationIds: [], retainedReservationIds: reservations.map(entry => entry.id),
        changes: emptyChanges() };
    }
    inProcessBySubject.set(fact.subject, {
      schemaVersion: PROTOCOL_VERSION, id: factId, scope: context.scope, eventSequence: input.sequence,
      kind: 'in_process', subject: fact.subject, knowledge: 'known',
      quantity: (existing?.quantity ?? 0) + reservation.quantity,
      ownerId: input.node.id, location: copy(facility.facility.location),
      facilityBindingId: input.leaf.facility.bindingId, operationId: input.operation.id,
      evidenceIds: [...new Set([evidenceId, ...transition.afterFact.evidenceIds])],
      observedAt, expiresAt: input.expiresAt === undefined ? null : input.expiresAt,
    });
    reservationChanges.push(validateProtocol('Reservation', {
      ...copy(reservation), status: 'converted', operationId: input.operation.id,
    }));
  }
  const inProcess = [...inProcessBySubject.values()]
    .sort((left, right) => left.subject.localeCompare(right.subject))
    .map(entry => validateProtocol('Fact', entry));

  const inventoryChanges = [...transitions.values()].map(entry => copy(entry.afterFact));
  const newEvidence = proposedEvidence.map(entry => validateProtocol('Evidence', entry))
    .filter(entry => !context.ledger.evidence.some(existing => same(existing, entry)));
  if (newEvidence.some(entry => !same(entry.scope, context.scope)
    || entry.eventSequence !== input.sequence || entry.observedAt > input.now)) invalid('$.evidence');
  if (!context.ledger.evidence.some(existing => same(existing, evidence))) newEvidence.push(evidence);
  const changedFacts = [...inventoryChanges, ...inProcess];
  const boundEvidenceIds = new Set([...context.ledger.evidence, ...newEvidence].map(entry => entry.id));
  const boundFactIds = new Set([...context.ledger.facts, ...changedFacts].map(entry => entry.id));
  if (changedFacts.some(entry => entry.evidenceIds.some(id => !boundEvidenceIds.has(id)))
    || reservationChanges.some(entry => !boundFactIds.has(entry.factId))) {
    return { status: 'blocked', reason: 'changes_unbound', factIds: [], evidenceId,
      convertedReservationIds: [], retainedReservationIds: reservations.map(entry => entry.id),
      changes: emptyChanges() };
  }
  return {
    status: 'ready',
    reason: null,
    evidenceId,
    factIds: inProcess.map(entry => entry.id),
    convertedReservationIds: reservationChanges.map(entry => entry.id),
    retainedReservationIds: context.ledger.reservations.filter(entry => entry.status === 'active'
      && entry.ownerNodeId === input.node.id && !reservationChanges.some(value => value.id === entry.id))
      .map(entry => entry.id),
    changes: { facts: changedFacts, evidence: newEvidence,
      reservations: reservationChanges },
  };
}
