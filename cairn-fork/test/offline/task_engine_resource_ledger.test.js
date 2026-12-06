import test from 'node:test';
import assert from 'node:assert/strict';
import { createLedger, applyLedger } from '../../src/competition/task-engine/ledger/index.js';
import {
  leafInputRequirements,
  reserveLeafInputs,
  releaseKnownConsumedReservations,
  publicFurnaceWindowToInProcess,
} from '../../src/competition/task-engine/bridge/resource-ledger.js';
import { PROTOCOL_VERSION, validateProtocol } from '../../src/competition/task-engine/protocol/index.js';

const scope = { worldId: 'world', sessionId: 'session', runId: 'run' };
const at = 1_000;
const sequence = 2;

function evidence(id, observedAt = at, extras = {}) {
  return validateProtocol('Evidence', {
    schemaVersion: PROTOCOL_VERSION, id, scope, eventSequence: sequence, origin: 'public_api',
    reference: JSON.stringify({ eventId: id, query: extras.query ?? 'inventory', outcome: 'known',
      operationId: extras.operationId ?? null, nodeId: extras.nodeId ?? null }),
    observedAt,
  });
}

function fact({ id, kind, subject, quantity, ownerId = null, location = null,
  facilityBindingId = null, operationId = null, evidenceIds, observedAt = at, expiresAt = null }) {
  return validateProtocol('Fact', {
    schemaVersion: PROTOCOL_VERSION, id, scope, eventSequence: sequence, kind, subject,
    knowledge: 'known', quantity, ownerId, location, facilityBindingId, operationId,
    evidenceIds, observedAt, expiresAt,
  });
}

function node(id = 'node:smelt', methodId = 'method:smelt') {
  return { id, methodId };
}

function snapshotWith(facts, reservations = [], extra = {}) {
  const ledger = createLedger(scope);
  ledger.facts = structuredClone(facts);
  ledger.evidence = structuredClone(extra.evidence ?? []);
  ledger.reservations = structuredClone(reservations);
  ledger.snapshot.eventSequence = sequence;
  ledger.snapshot.factRevision = 1;
  ledger.snapshot.factIds = ledger.facts.map(entry => entry.id);
  ledger.snapshot.evidenceIds = ledger.evidence.map(entry => entry.id);
  ledger.snapshot.reservationIds = ledger.reservations.map(entry => entry.id);
  return {
    ...structuredClone(extra.root ?? {}),
    ledger,
    nodes: structuredClone(extra.nodes ?? [node()]),
    operations: structuredClone(extra.operations ?? []),
  };
}

function inventory(id, subject, quantity, evidenceId) {
  return fact({ id, kind: 'inventory', subject, quantity, evidenceIds: [evidenceId] });
}

test('leaf reservations include consumed and nonconsumed actual inputs and are owner-idempotent', () => {
  const leaf = { kind: 'collect', item: 'cobblestone', count: 2,
    source: { block: 'stone', dimension: 'minecraft:overworld', pos: [1, 64, 0] } };
  assert.deepEqual(leafInputRequirements(leaf), [{
    item: 'minecraft:wooden_pickaxe', quantity: 1, consumed: false,
  }]);
  const facts = [
    inventory('fact:pickaxe', 'minecraft:wooden_pickaxe', 1, 'evidence:inventory'),
  ];
  const first = reserveLeafInputs(snapshotWith(facts), leaf, node(), sequence, at + 100);
  assert.equal(first.status, 'ready');
  assert.equal(first.changes.reservations.length, 1);
  assert.equal(first.changes.reservations[0].status, 'active');

  const second = reserveLeafInputs(snapshotWith(facts, first.changes.reservations),
    leaf, node(), sequence, at + 100);
  assert.equal(second.status, 'ready');
  assert.deepEqual(second.changes.reservations, []);
});

test('leaf reservations are atomic and account for another owner without double spending', () => {
  const leaf = { kind: 'craft', item: 'stick', count: 1,
    inputs: { planks: 2, coal: 1 } };
  const facts = [
    inventory('fact:planks', 'minecraft:planks', 2, 'evidence:inventory'),
    inventory('fact:coal', 'minecraft:coal', 1, 'evidence:inventory'),
  ];
  const occupied = {
    schemaVersion: PROTOCOL_VERSION, id: 'reservation:other', ownerNodeId: 'node:other',
    factId: 'fact:coal', quantity: 1, status: 'active', operationId: null,
  };
  const result = reserveLeafInputs(snapshotWith(facts, [occupied]), leaf, node(), sequence, at + 100);
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'inventory_unavailable');
  assert.deepEqual(result.changes.reservations, []);
  assert.deepEqual(result.shortages.map(entry => entry.item), ['minecraft:coal']);
});

test('receipt release covers only publicly confirmed consumed reservations', () => {
  const owner = node();
  const leaf = { kind: 'craft', item: 'stick', count: 1,
    inputs: [{ item: 'planks', quantity: 1, consumed: true },
      { item: 'wooden_pickaxe', quantity: 1, consumed: false }] };
  const reservations = [
    { schemaVersion: PROTOCOL_VERSION, id: 'reservation:planks', ownerNodeId: owner.id,
      factId: 'fact:planks', quantity: 1, status: 'active', operationId: null },
    { schemaVersion: PROTOCOL_VERSION, id: 'reservation:pickaxe', ownerNodeId: owner.id,
      factId: 'fact:pickaxe', quantity: 1, status: 'active', operationId: null },
  ];
  const facts = [
    inventory('fact:planks', 'minecraft:planks', 1, 'evidence:inventory'),
    inventory('fact:pickaxe', 'minecraft:wooden_pickaxe', 1, 'evidence:inventory'),
  ];
  const receipt = {
    schemaVersion: PROTOCOL_VERSION, id: 'receipt:success', scope, eventSequence: sequence,
    operationId: 'operation:craft', nodeId: owner.id, status: 'success',
    effectFactIds: [], evidenceIds: ['evidence:craft'], residualFactIds: [], error: null,
    recovery: 'none', startedAt: at, endedAt: at + 10,
  };
  const result = releaseKnownConsumedReservations(snapshotWith(facts, reservations, {
    evidence: [evidence('evidence:craft')],
  }), receipt, leaf, owner, { sequence, now: at + 10 });
  assert.equal(result.status, 'ready');
  assert.deepEqual(result.releasedIds, ['reservation:planks']);
  assert.deepEqual(result.retainedReservationIds, ['reservation:pickaxe']);

  const noEffect = releaseKnownConsumedReservations(snapshotWith(facts, reservations, {
    evidence: [evidence('evidence:craft')],
  }), { ...receipt, status: 'failed', recovery: 'retry_allowed',
    error: { code: 'effect_not_satisfied', category: 'game', message: 'No resource effect.' } },
  leaf, owner, { sequence, now: at + 10, outcome: 'no_effect' });
  assert.equal(noEffect.status, 'ready');
  assert.deepEqual(noEffect.releasedIds, ['reservation:planks']);
  assert.deepEqual(noEffect.retainedReservationIds, ['reservation:pickaxe']);

  const unknown = releaseKnownConsumedReservations(snapshotWith(facts, reservations, {
    evidence: [evidence('evidence:craft')],
  }), { ...receipt, status: 'unknown', recovery: 'reconcile_required' },
  leaf, owner, { sequence, now: at + 10 });
  assert.equal(unknown.status, 'held');
  assert.equal(unknown.reason, 'receipt_unknown');
  assert.deepEqual(unknown.changes.reservations, []);

  const wip = fact({ id: 'fact:wip', kind: 'in_process', subject: 'minecraft:planks', quantity: 1,
    ownerId: owner.id, operationId: 'operation:craft', facilityBindingId: 'facility:craft',
    location: { dimension: 'minecraft:overworld', coordinates: [0, 64, 0] },
    evidenceIds: ['evidence:craft'] });
  assert.equal(wip.operationId, 'operation:craft');
  const inProcess = releaseKnownConsumedReservations(snapshotWith(facts, reservations, {
    evidence: [evidence('evidence:craft')],
  }), receipt, leaf, owner, { sequence, now: at + 10, facts: [wip] });
  assert.equal(inProcess.status, 'held');
  assert.equal(inProcess.reason, 'in_process');
  assert.deepEqual(inProcess.changes.reservations, []);
});

test('furnace window conversion needs matching owner, binding, operation, stock transition, and public evidence', () => {
  const owner = node();
  const operation = {
    schemaVersion: PROTOCOL_VERSION, id: 'operation:smelt', scope, eventSequence: 1,
    nodeId: owner.id, methodId: owner.methodId, planRevision: 1,
    budget: { runDeadlineAt: 9_000, deadlineAt: 8_000, maxAttempts: 2, attemptsUsed: 0,
      maxModelCalls: 0, modelCallsUsed: 0 },
    requestedAt: 900,
  };
  const binding = 'facility:blast';
  const location = { dimension: 'minecraft:overworld', coordinates: [3, 64, 2] };
  const facility = fact({ id: 'fact:facility', kind: 'facility', subject: 'minecraft:blast_furnace',
    quantity: null, location, facilityBindingId: binding, evidenceIds: ['evidence:facility'] });
  const beforeOre = inventory('fact:ore', 'minecraft:raw_iron', 4, 'evidence:before');
  const beforeCoal = inventory('fact:coal', 'minecraft:coal', 1, 'evidence:before');
  const reservations = [
    { schemaVersion: PROTOCOL_VERSION, id: 'reservation:ore', ownerNodeId: owner.id,
      factId: 'fact:ore', quantity: 4, status: 'active', operationId: null },
    { schemaVersion: PROTOCOL_VERSION, id: 'reservation:coal', ownerNodeId: owner.id,
      factId: 'fact:coal', quantity: 1, status: 'active', operationId: null },
  ];
  const afterOre = { ...beforeOre, quantity: 0, eventSequence: sequence,
    evidenceIds: ['evidence:after'], observedAt: at + 20 };
  const afterCoal = { ...beforeCoal, quantity: 0, eventSequence: sequence,
    evidenceIds: ['evidence:after'], observedAt: at + 20 };
  const input = {
    leaf: { kind: 'smelt', item: 'iron_ingot', count: 4, outputCount: 4, methodId: owner.methodId,
      inputs: { raw_iron: 4, coal: 1 },
      facility: { type: 'blast_furnace', dimension: 'minecraft:overworld',
        pos: [3, 64, 2], bindingId: binding } },
    node: owner,
    operation,
    window: { window: 'blast_furnace',
      sections: { input: [{ name: 'raw_iron', count: 4 }],
        fuel: [{ name: 'coal', count: 1 }], output: [] },
      info: { burning: true } },
    windowEventId: 'observation:window',
    observedAt: at + 30,
    sequence,
    now: at + 40,
    inventoryTransitions: [
      { beforeFact: beforeOre, afterFact: afterOre },
      { beforeFact: beforeCoal, afterFact: afterCoal },
    ],
    evidence: [
      evidence('evidence:facility', at - 10, { query: 'find_blocks' }),
      evidence('evidence:before', at + 10, { operationId: operation.id, nodeId: owner.id }),
      evidence('evidence:after', at + 20, { operationId: operation.id, nodeId: owner.id }),
    ],
  };
  const snapshot = snapshotWith([facility, beforeOre, beforeCoal], reservations, {
    evidence: input.evidence.slice(0, 1), nodes: [owner], operations: [operation],
  });
  snapshot.ledger.evidence = input.evidence;
  snapshot.ledger.snapshot.evidenceIds = snapshot.ledger.evidence.map(entry => entry.id);
  const result = publicFurnaceWindowToInProcess(snapshot, input);
  assert.equal(result.status, 'ready');
  assert.equal(result.changes.reservations.length, 2);
  assert.ok(result.changes.reservations.every(entry => entry.status === 'converted'));
  assert.deepEqual(result.changes.facts.filter(entry => entry.kind === 'in_process')
    .map(entry => [entry.subject, entry.quantity, entry.ownerId, entry.operationId]),
  [['minecraft:coal', 1, owner.id, operation.id], ['minecraft:raw_iron', 4, owner.id, operation.id]]);

  const wrongOwner = publicFurnaceWindowToInProcess(snapshot, {
    ...input, operation: { ...operation, nodeId: 'node:other' },
  });
  assert.equal(wrongOwner.status, 'blocked');
  assert.equal(wrongOwner.reason, 'operation_owner_mismatch');

  const wrongBinding = publicFurnaceWindowToInProcess(snapshot, {
    ...input, leaf: { ...input.leaf,
      facility: { ...input.leaf.facility, bindingId: 'facility:other' } },
  });
  assert.equal(wrongBinding.status, 'blocked');
  assert.equal(wrongBinding.reason, 'facility_binding_unverified');

  const noWindowSource = publicFurnaceWindowToInProcess(snapshot, {
    ...input, window: { ...input.window, sections: { input: [], fuel: [], output: [] } },
  });
  assert.equal(noWindowSource.status, 'blocked');
  assert.equal(noWindowSource.reason, 'window_material_missing');
});

test('inventory deltas without a reservation-backed public window cannot become in-process stock', () => {
  const owner = node();
  const operation = {
    schemaVersion: PROTOCOL_VERSION, id: 'operation:smelt', scope, eventSequence: 1,
    nodeId: owner.id, methodId: owner.methodId, planRevision: 1,
    budget: { runDeadlineAt: 9_000, deadlineAt: 8_000, maxAttempts: 2, attemptsUsed: 0,
      maxModelCalls: 0, modelCallsUsed: 0 },
    requestedAt: 900,
  };
  const binding = 'facility:furnace';
  const facility = fact({ id: 'fact:facility', kind: 'facility', subject: 'minecraft:furnace',
    quantity: null, location: { dimension: 'minecraft:overworld', coordinates: [1, 64, 0] },
    facilityBindingId: binding, evidenceIds: ['evidence:facility'] });
  const before = inventory('fact:ore', 'minecraft:raw_iron', 4, 'evidence:before');
  const after = { ...before, quantity: 0, observedAt: at + 20, evidenceIds: ['evidence:after'] };
  const result = publicFurnaceWindowToInProcess(snapshotWith([facility, before], [], {
    evidence: [evidence('evidence:facility'), evidence('evidence:before'), evidence('evidence:after')],
    nodes: [owner],
    operations: [operation],
  }), {
    leaf: { kind: 'smelt', item: 'iron_ingot', count: 4, outputCount: 4, methodId: owner.methodId,
      inputs: { raw_iron: 4, coal: 1 },
      facility: { type: 'furnace', dimension: 'minecraft:overworld', pos: [1, 64, 0], bindingId: binding } },
    node: owner,
    operation,
    window: { window: 'furnace',
      sections: { input: [{ name: 'raw_iron', count: 4 }], fuel: [], output: [] },
      info: { burning: true } },
    windowEventId: 'observation:window',
    observedAt: at + 30,
    sequence,
    now: at + 40,
    inventoryTransitions: [{ beforeFact: before, afterFact: after }],
  });
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'wip_reservation_missing');
  assert.deepEqual(result.changes, { facts: [], evidence: [], reservations: [] });
});

test('reservation and release changes apply through the M3 ledger invariants', () => {
  const evidenceEntry = evidence('evidence:inventory');
  const facts = [inventory('fact:coal', 'minecraft:coal', 1, evidenceEntry.id)];
  const snapshot = snapshotWith(facts, [], { evidence: [evidenceEntry] });
  const leaf = { kind: 'craft', item: 'torch', count: 1, inputs: { coal: 1 } };
  const owner = node('node:craft', 'method:craft');
  const reserved = reserveLeafInputs(snapshot, leaf, owner, sequence, at + 10);
  assert.equal(reserved.status, 'ready');
  applyLedger(snapshot.ledger, reserved.changes, {
    sequence, at: at + 10, nodeIds: [owner.id], operations: [],
  });
  assert.equal(snapshot.ledger.reservations[0].status, 'active');
  const receipt = {
    schemaVersion: PROTOCOL_VERSION, id: 'receipt:craft', scope, eventSequence: sequence,
    operationId: 'operation:craft', nodeId: owner.id, status: 'success',
    effectFactIds: [], evidenceIds: [evidenceEntry.id], residualFactIds: [], error: null,
    recovery: 'none', startedAt: at, endedAt: at + 10,
  };
  const released = releaseKnownConsumedReservations(snapshot, receipt, leaf, owner, {
    sequence, now: at + 10,
  });
  assert.equal(released.status, 'ready');
  applyLedger(snapshot.ledger, released.changes, {
    sequence, at: at + 10, nodeIds: [owner.id], operations: [],
  });
  assert.equal(snapshot.ledger.reservations[0].status, 'released');
});
