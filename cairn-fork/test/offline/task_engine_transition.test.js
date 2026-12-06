import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { HANDOFF_EXAMPLES } from '../../src/competition/task-engine/protocol/examples.js';
import { openTaskRuntime, restoreTaskRuntime } from '../../src/competition/task-engine/runtime/index.js';

const records = HANDOFF_EXAMPLES[0].records;
const templateRun = records.RunSnapshot[0];
const scope = templateRun.scope;
const versions = templateRun.versions;
const budget = { ...templateRun.budget, maxAttempts: 10 };
const wrap = fields => ({ schemaVersion: '1.0.0', ...fields });
const item = subject => ({ kind: 'item', item: subject, quantity: 1, scope: 'current' });
const node = (id, stageId = templateRun.stageId, extra = {}) => ({ ...structuredClone(records.TaskNode[0]),
  id, stageId, instanceKey: `${scope.runId}:${id}:transition-test`, completion: item(id),
  budget: { ...budget }, ...extra });
const evidence = (id, sequence, observedAt = 1000) => wrap({ id, scope, eventSequence: sequence,
  origin: 'public_api', reference: `public://${id}`, observedAt });
const inventory = (id, subject, quantity, sequence, evidenceId) => wrap({ id, scope, eventSequence: sequence,
  kind: 'inventory', subject, knowledge: 'known', quantity, ownerId: null,
  location: null, facilityBindingId: null, operationId: null, evidenceIds: [evidenceId], observedAt: 1000,
  expiresAt: null });
const operationEvent = (id, eventType, subject, sequence, evidenceIds, operationId) => wrap({
  id, scope, eventSequence: sequence, kind: 'event', eventType, subject,
  knowledge: 'known', quantity: 1, ownerId: null, location: null,
  facilityBindingId: null, operationId, evidenceIds, observedAt: 1000, expiresAt: null,
});

function fixture(context) {
  const tempBase = path.resolve(tmpdir());
  const directory = mkdtempSync(path.join(tempBase, 'task-transition-'));
  const absoluteDirectory = path.resolve(directory);
  assert.equal(path.dirname(absoluteDirectory), tempBase);
  assert.ok(path.basename(absoluteDirectory).startsWith('task-transition-'));
  const opened = [];
  const options = { directory, scope, versions, achievementId: templateRun.achievementId,
    stageId: templateRun.stageId, budget, now: () => 1000 };
  const open = (extra = {}) => {
    const runtime = openTaskRuntime({ ...options, ...extra });
    opened.push(runtime);
    return runtime;
  };
  const restore = () => {
    const runtime = restoreTaskRuntime({ directory, scope, versions, now: () => 1000 });
    opened.push(runtime);
    return runtime;
  };
  context.after(() => {
    for (const runtime of opened) runtime.close();
    assert.equal(path.dirname(absoluteDirectory), tempBase);
    assert.ok(path.basename(absoluteDirectory).startsWith('task-transition-'));
    rmSync(absoluteDirectory, { recursive: true, force: true });
  });
  return { directory, open, restore, options };
}

function expand(runtime, nodes, reservations = []) {
  const current = runtime.snapshot().run;
  const revision = current.planRevision + 1;
  const expansion = { ...structuredClone(records.PlanExpansion[0]), id: `expansion:${revision}`,
    stageId: current.stageId, planRevision: revision, factRevision: current.factRevision,
    nodeIds: nodes.map(entry => entry.id), rootNodeIds: nodes.filter(entry => entry.parentId === null).map(entry => entry.id),
    frontierNodeIds: nodes.filter(entry => entry.dependencyIds.length === 0).map(entry => entry.id),
    reservationIds: reservations.map(entry => entry.id), budget: current.budget, status: 'ready' };
  runtime.expand({ expansion, nodes: nodes.map(entry => ({ ...entry, planRevision: revision })), reservations });
}

function observe(runtime, fact) {
  const sequence = runtime.snapshot().run.eventSequence + 1;
  const evidenceId = `evidence:${sequence}`;
  const facts = Array.isArray(fact) ? fact : [fact];
  runtime.observe({ evidence: [evidence(evidenceId, sequence)],
    facts: facts.map(entry => ({ ...entry, eventSequence: sequence, evidenceIds: [evidenceId] })) });
}

function operation(runtime, nodeId, id = 'operation:transition-test') {
  const snapshot = runtime.snapshot();
  const target = snapshot.nodes.find(entry => entry.id === nodeId);
  return wrap({ id, scope, eventSequence: snapshot.run.eventSequence + 1, nodeId,
    methodId: target.methodId, planRevision: snapshot.run.planRevision, budget: target.budget, requestedAt: 1000 });
}

function transition(runtime, extra = {}) {
  const snapshot = runtime.snapshot();
  return runtime.transition({ achievementId: 'achievement:next', stageId: 'stage:next',
    expectedPlanRevision: snapshot.run.planRevision, reason: 'superseded',
    budget: { ...snapshot.run.budget, deadlineAt: Math.min(snapshot.run.budget.runDeadlineAt, 160000) },
    reservationDispositions: [], ...extra });
}

test('transition archives the old graph and preserves run identity, history, deadline and consumed allowance', context => {
  const { open, restore } = fixture(context);
  const runtime = open();
  expand(runtime, [node('old-stage-node')]);
  runtime.consumeModelRequest({ id: 'request:transition-test', nodeId: 'old-stage-node', problemFingerprint: 'fingerprint:1' });
  const intent = operation(runtime, 'old-stage-node');
  runtime.begin(intent);
  const receiptSequence = runtime.snapshot().run.eventSequence + 1;
  const receiptEvidence = evidence(`receipt-evidence:${receiptSequence}`, receiptSequence);
  runtime.receive(wrap({ id: 'receipt:transition-test', scope, eventSequence: receiptSequence,
    operationId: intent.id, nodeId: intent.nodeId, status: 'success', effectFactIds: [],
    evidenceIds: [receiptEvidence.id], residualFactIds: [], error: null, recovery: 'none', startedAt: 1000, endedAt: 1000 }),
  { evidence: [receiptEvidence] });
  observe(runtime, inventory('stock:old-stage', 'old-stage-node', 1, 0, 'placeholder'));
  const before = runtime.snapshot();
  const originalScope = structuredClone(before.run.scope);
  const originalDeadline = before.run.budget.runDeadlineAt;
  const originalAttempts = before.run.budget.attemptsUsed;
  const originalModelCalls = before.run.budget.modelCallsUsed;

  const after = transition(runtime, { reason: 'completed' });

  assert.equal(after.run.id, before.run.id);
  assert.deepEqual(after.run.scope, originalScope);
  assert.equal(after.run.stageId, 'stage:next');
  assert.equal(after.run.achievementId, 'achievement:next');
  assert.equal(after.run.budget.runDeadlineAt, originalDeadline);
  assert.equal(after.run.budget.deadlineAt, 160000);
  assert.equal(after.run.budget.attemptsUsed, originalAttempts);
  assert.equal(after.run.budget.modelCallsUsed, originalModelCalls);
  assert.ok(after.run.budget.deadlineAt <= originalDeadline);
  assert.deepEqual(after.nodes, []);
  assert.equal(after.archivedStages.length, 1);
  assert.equal(after.archivedStages[0].nodes[0].id, 'old-stage-node');
  assert.equal(after.archivedStages[0].reason, 'completed');
  assert.ok(after.ledger.facts.some(entry => entry.id === 'stock:old-stage'));
  assert.equal(after.run.eventSequence, before.run.eventSequence + 1);
  assert.throws(() => runtime.transition({ achievementId: templateRun.achievementId, stageId: templateRun.stageId,
    expectedPlanRevision: after.run.planRevision, reason: 'superseded', budget: { ...after.run.budget },
    reservationDispositions: [] }), /archived_stage_reactivation_unsupported/);
  assert.deepEqual(runtime.snapshot(), after);
  runtime.close();

  const restored = restore();
  assert.equal(restored.snapshot().run.id, before.run.id);
  assert.equal(restored.snapshot().run.achievementId, 'achievement:next');
  assert.equal(restored.snapshot().run.stageId, 'stage:next');
  assert.deepEqual(restored.snapshot().run.budget, after.run.budget);
  assert.equal(restored.snapshot().archivedStages.length, 1);
  assert.ok(restored.snapshot().ledger.facts.some(entry => entry.id === 'stock:old-stage'));
  restored.close();
});

test('transition rejects a stale plan revision without changing the event state', context => {
  const { open } = fixture(context);
  const runtime = open();
  expand(runtime, [node('current-node')]);
  const before = runtime.snapshot();
  assert.throws(() => transition(runtime, { expectedPlanRevision: before.run.planRevision - 1 }), /plan_revision/);
  assert.throws(() => transition(runtime, { budget: { ...before.run.budget,
    runDeadlineAt: before.run.budget.runDeadlineAt + 1 } }), /run_deadline_changed/);
  assert.deepEqual(runtime.snapshot(), before);
  runtime.close();
});

test('transition refuses active operations and unknown outcomes until reconciliation', context => {
  const { open } = fixture(context);
  const runtime = open();
  expand(runtime, [node('active-node')]);
  runtime.begin(operation(runtime, 'active-node', 'operation:active'));
  const active = runtime.snapshot();
  assert.throws(() => transition(runtime), /operation_in_flight/);
  assert.equal(runtime.snapshot().run.eventSequence, active.run.eventSequence);

  const sequence = runtime.snapshot().run.eventSequence + 1;
  runtime.receive(wrap({ id: 'receipt:unknown', scope, eventSequence: sequence, operationId: 'operation:active',
    nodeId: 'active-node', status: 'unknown', effectFactIds: [], evidenceIds: [], residualFactIds: [],
    error: { code: 'timeout', category: 'infrastructure', message: 'Outcome needs reconciliation' },
    recovery: 'reconcile_required', startedAt: 1000, endedAt: 1000 }));
  const unknown = runtime.snapshot();
  assert.throws(() => transition(runtime), /reconcile_required/);
  assert.deepEqual(runtime.snapshot(), unknown);
  runtime.close();
});

test('reservation transfer retains the archived owner and keeps replacement owner valid for the ledger', context => {
  const { open } = fixture(context);
  const runtime = open();
  expand(runtime, [node('old-owner')]);
  observe(runtime, inventory('stock:ore', 'iron_ore', 4, 0, 'placeholder'));
  const oldReservation = wrap({ id: 'reservation:old', ownerNodeId: 'old-owner', factId: 'stock:ore',
    quantity: 4, status: 'active', operationId: null });
  runtime.reserve([oldReservation]);
  observe(runtime, [wrap({ id: 'wip:old-owner', scope, eventSequence: 0, kind: 'in_process', subject: 'iron_ore',
    knowledge: 'known', quantity: 2, ownerId: 'old-owner', location: null, facilityBindingId: 'furnace:old',
    operationId: 'operation:old-stage', evidenceIds: ['placeholder'], observedAt: 1000, expiresAt: null }),
  wrap({ id: 'event:smelted-old-stage', scope, eventSequence: 0, kind: 'event', eventType: 'smelted',
    subject: 'iron_ingot', knowledge: 'known', quantity: 1, ownerId: null, location: null,
    facilityBindingId: 'furnace:old', operationId: null, evidenceIds: ['placeholder'], observedAt: 1000, expiresAt: null })]);
  const replacement = wrap({ id: 'reservation:new', ownerNodeId: 'future-owner', factId: 'stock:ore',
    quantity: 2, status: 'active', operationId: null });

  const snapshot = runtime.snapshot();
  assert.throws(() => runtime.transition({ achievementId: 'achievement:next', stageId: 'stage:next',
    expectedPlanRevision: snapshot.run.planRevision, reason: 'superseded', budget: { ...snapshot.run.budget },
    reservationDispositions: [] }), /reservation_dispositions_incomplete/);
  assert.deepEqual(runtime.snapshot(), snapshot);
  const after = runtime.transition({ achievementId: 'achievement:next', stageId: 'stage:next',
    expectedPlanRevision: snapshot.run.planRevision, reason: 'superseded',
    budget: { ...snapshot.run.budget }, reservationDispositions: [{ reservationId: oldReservation.id,
      disposition: 'transfer', replacement }] });

  assert.equal(after.archivedStages[0].nodes[0].id, 'old-owner');
  assert.ok(after.reservationOwnerRefs.some(entry => entry.nodeId === 'future-owner'
    && entry.stageId === 'stage:next'));
  assert.deepEqual(after.ledger.reservations.map(({ id, ownerNodeId, status }) => ({ id, ownerNodeId, status })), [
    { id: 'reservation:old', ownerNodeId: 'old-owner', status: 'released' },
    { id: 'reservation:new', ownerNodeId: 'future-owner', status: 'active' },
  ]);
  assert.ok(after.ledger.facts.some(entry => entry.id === 'wip:old-owner' && entry.ownerId === 'old-owner'));
  assert.ok(after.ledger.facts.some(entry => entry.id === 'event:smelted-old-stage' && entry.eventType === 'smelted'));

  expand(runtime, [node('future-owner', 'stage:next')], [replacement]);
  assert.deepEqual(runtime.progress().readyNodeIds, ['future-owner']);
  assert.ok(runtime.snapshot().ledger.reservations.some(entry => entry.ownerNodeId === 'old-owner'
    && entry.status === 'released'));
  runtime.close();
});

test('pause and resume persist without stopping or cancelling the run', context => {
  const { open, restore } = fixture(context);
  let runtime = open();
  expand(runtime, [node('paused-stage-node')]);
  const intent = operation(runtime, 'paused-stage-node', 'operation:before-pause');
  runtime.begin(intent);
  const receiptSequence = runtime.snapshot().run.eventSequence + 1;
  runtime.receive(wrap({ id: 'receipt:before-pause', scope, eventSequence: receiptSequence,
    operationId: intent.id, nodeId: intent.nodeId, status: 'failed', effectFactIds: [], evidenceIds: [],
    residualFactIds: [], error: { code: 'unknown_fact', category: 'observation', message: 'Fixture failure' },
    recovery: 'none', startedAt: 1000, endedAt: 1000 }));
  const methodId = runtime.snapshot().nodes[0].methodId;
  runtime.setNodeState({ nodeId: 'paused-stage-node', status: 'blocked', excludedCandidateIds: [methodId] });
  assert.equal(runtime.snapshot().run.budget.attemptsUsed, 1);
  runtime.pause();
  assert.equal(runtime.snapshot().paused, true);
  assert.equal(runtime.snapshot().stopped, false);
  assert.deepEqual(runtime.progress().readyNodeIds, []);
  runtime.close();

  runtime = restore();
  assert.equal(runtime.snapshot().paused, true);
  assert.equal(runtime.snapshot().run.achievementId, templateRun.achievementId);
  assert.equal(runtime.snapshot().run.stageId, templateRun.stageId);
  assert.equal(runtime.snapshot().run.budget.attemptsUsed, 1);
  assert.equal(runtime.snapshot().nodes[0].attempts.length, 1);
  assert.deepEqual(runtime.snapshot().nodes[0].excludedCandidateIds, [methodId]);
  runtime.resume();
  assert.equal(runtime.snapshot().paused, false);
  assert.equal(runtime.snapshot().stopped, false);
  assert.equal(runtime.progress().recoveryRequired, true);
  runtime.close();
});

test('module snapshots use versioned sequence CAS and can commit atomically with a transition', context => {
  const { open, restore } = fixture(context);
  let runtime = open();
  runtime.commitModuleState({ moduleId: 'module:primary', version: '1', expectedEventSequence: 0,
    value: { opaque: [0] } });
  const stored = runtime.snapshot();
  assert.equal(stored.moduleStates['module:primary'].eventSequence, stored.run.eventSequence);
  assert.deepEqual(stored.moduleStates['module:primary'].value, { opaque: [0] });
  assert.throws(() => runtime.commitModuleState({ moduleId: 'module:primary', version: '1',
    expectedEventSequence: 0, value: { opaque: [1] } }), /module_state_sequence_conflict/);
  assert.throws(() => runtime.commitModuleState({ moduleId: 'module:primary', version: '2',
    expectedEventSequence: stored.run.eventSequence, value: { opaque: [1] } }), /module_state_version_mismatch/);
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => runtime.commitModuleState({ moduleId: 'module:primary', version: '1',
    expectedEventSequence: stored.run.eventSequence, value: cyclic }), /module_state_not_json/);
  assert.deepEqual(runtime.snapshot(), stored);

  const migrated = runtime.commitModuleState({ moduleId: 'module:primary', version: '2', expectedVersion: '1',
    expectedEventSequence: stored.run.eventSequence, value: { opaque: ['migrated'] } });
  assert.equal(migrated.moduleStates['module:primary'].version, '2');
  const beforeTransition = runtime.snapshot();
  const after = transition(runtime, { moduleStateUpdates: [
    { moduleId: 'module:primary', version: '2', expectedEventSequence: beforeTransition.run.eventSequence,
      value: { opaque: [1] } },
    { moduleId: 'module:secondary', version: 'v1', expectedEventSequence: beforeTransition.run.eventSequence,
      value: { opaque: ['snapshot'] } },
  ] });
  assert.equal(after.run.eventSequence, beforeTransition.run.eventSequence + 1);
  assert.equal(after.moduleStates['module:primary'].eventSequence, after.run.eventSequence);
  assert.equal(after.moduleStates['module:secondary'].eventSequence, after.run.eventSequence);
  runtime.close();

  runtime = restore();
  assert.equal(runtime.snapshot().run.achievementId, 'achievement:next');
  assert.equal(runtime.snapshot().run.stageId, 'stage:next');
  assert.deepEqual(runtime.snapshot().moduleStates['module:primary'].value, { opaque: [1] });
  assert.deepEqual(runtime.snapshot().moduleStates['module:secondary'].value, { opaque: ['snapshot'] });
  runtime.close();
});

test('intent and module state commit atomically and restore together', context => {
  const { open, restore } = fixture(context);
  let runtime = open();
  expand(runtime, [node('intent-atomic-node')]);
  const intent = operation(runtime, 'intent-atomic-node', 'operation:intent-atomic');
  const before = runtime.snapshot();
  const cyclic = {};
  cyclic.self = cyclic;

  assert.throws(() => runtime.begin(intent, [{
    moduleId: 'module:intent-atomic', version: '1',
    expectedEventSequence: before.run.eventSequence, value: cyclic,
  }]), /module_state_not_json/);
  assert.deepEqual(runtime.snapshot(), before);

  const committed = runtime.begin(intent, [{
    moduleId: 'module:intent-atomic', version: '1',
    expectedEventSequence: before.run.eventSequence, value: { phase: 'dispatched' },
  }]);
  assert.equal(committed.run.eventSequence, before.run.eventSequence + 1);
  assert.equal(committed.operations[0].eventSequence, committed.run.eventSequence);
  assert.equal(committed.moduleStates['module:intent-atomic'].eventSequence, committed.run.eventSequence);
  assert.deepEqual(committed.moduleStates['module:intent-atomic'].value, { phase: 'dispatched' });
  runtime.close();

  runtime = restore();
  assert.equal(runtime.snapshot().operations[0].id, intent.id);
  assert.equal(runtime.snapshot().moduleStates['module:intent-atomic'].eventSequence,
    committed.run.eventSequence);
  assert.deepEqual(runtime.snapshot().moduleStates['module:intent-atomic'].value, { phase: 'dispatched' });
  runtime.close();
});

test('receipt changes and module state fail atomically and restore consistently', context => {
  const { open, restore } = fixture(context);
  let runtime = open();
  expand(runtime, [node('receipt-atomic-node')]);
  const intent = operation(runtime, 'receipt-atomic-node', 'operation:receipt-atomic');
  runtime.begin(intent);
  const before = runtime.snapshot();
  const sequence = before.run.eventSequence + 1;
  const receiptEvidence = evidence(`receipt-atomic-evidence:${sequence}`, sequence);
  const receipt = wrap({ id: 'receipt:atomic', scope, eventSequence: sequence,
    operationId: intent.id, nodeId: intent.nodeId, status: 'success', effectFactIds: [],
    evidenceIds: [receiptEvidence.id], residualFactIds: [], error: null, recovery: 'none',
    startedAt: 1000, endedAt: 1000 });
  const cyclic = {};
  cyclic.self = cyclic;

  assert.throws(() => runtime.receive(receipt,
    { evidence: [receiptEvidence] },
    [{ moduleId: 'module:receipt-atomic', version: '1',
      expectedEventSequence: before.run.eventSequence, value: cyclic }]), /module_state_not_json/);
  assert.deepEqual(runtime.snapshot(), before);

  const committed = runtime.receive(receipt,
    { evidence: [receiptEvidence] },
    [{ moduleId: 'module:receipt-atomic', version: '1',
      expectedEventSequence: before.run.eventSequence, value: { outcome: 'recorded' } }]);
  assert.equal(committed.run.eventSequence, sequence);
  assert.equal(committed.receipts[0].eventSequence, sequence);
  assert.equal(committed.ledger.evidence[0].eventSequence, sequence);
  assert.equal(committed.moduleStates['module:receipt-atomic'].eventSequence, sequence);
  assert.deepEqual(committed.moduleStates['module:receipt-atomic'].value, { outcome: 'recorded' });
  runtime.close();

  runtime = restore();
  assert.equal(runtime.snapshot().receipts[0].id, receipt.id);
  assert.equal(runtime.snapshot().moduleStates['module:receipt-atomic'].eventSequence, sequence);
  assert.deepEqual(runtime.snapshot().moduleStates['module:receipt-atomic'].value, { outcome: 'recorded' });
  runtime.close();
});

test('completed reconciliation requires a new operation batch fact and commits module state atomically', context => {
  const { open, restore } = fixture(context);
  const completion = { kind: 'event', eventType: 'collected_batch', subject: 'batch:atomic-item',
    quantity: 1, scope: 'run', sourceConstraint: null };
  let runtime = open();
  expand(runtime, [node('completed-reconcile-node', templateRun.stageId, { completion })]);
  const intent = operation(runtime, 'completed-reconcile-node', 'operation:completed-reconcile');
  runtime.begin(intent);
  const receiptSequence = runtime.snapshot().run.eventSequence + 1;
  runtime.receive(wrap({ id: 'receipt:completed-reconcile', scope, eventSequence: receiptSequence,
    operationId: intent.id, nodeId: intent.nodeId, status: 'unknown', effectFactIds: [],
    evidenceIds: [], residualFactIds: [],
    error: { code: 'timeout', category: 'infrastructure', message: 'Outcome needs reconciliation' },
    recovery: 'reconcile_required', startedAt: 1000, endedAt: 1000 }));
  const before = runtime.snapshot();
  const sequence = before.run.eventSequence + 1;
  const observedEvidence = evidence(`evidence:completed-reconcile:${sequence}`, sequence);
  const completionFact = operationEvent('fact:completed-reconcile-batch', completion.eventType,
    completion.subject, sequence, [observedEvidence.id], intent.id);

  assert.throws(() => runtime.reconcile({ operationId: intent.id, outcome: 'completed',
    evidenceIds: [observedEvidence.id], changes: { evidence: [observedEvidence] } }),
  /reconciliation_completion_fact_required/);
  assert.deepEqual(runtime.snapshot(), before);

  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => runtime.reconcile({ operationId: intent.id, outcome: 'completed',
    evidenceIds: [observedEvidence.id], changes: { evidence: [observedEvidence], facts: [completionFact] },
    moduleStateUpdates: [{ moduleId: 'module:reconcile-completed', version: '1',
      expectedEventSequence: before.run.eventSequence, value: cyclic }] }),
  /module_state_not_json/);
  assert.deepEqual(runtime.snapshot(), before);

  const committed = runtime.reconcile({ operationId: intent.id, outcome: 'completed',
    evidenceIds: [observedEvidence.id], changes: { evidence: [observedEvidence], facts: [completionFact] },
    moduleStateUpdates: [{ moduleId: 'module:reconcile-completed', version: '1',
      expectedEventSequence: before.run.eventSequence, value: { outcome: 'completed' } }] });
  assert.equal(committed.run.eventSequence, sequence);
  assert.equal(committed.reconciliations[0].eventSequence, sequence);
  assert.equal(committed.moduleStates['module:reconcile-completed'].eventSequence, sequence);
  assert.ok(committed.run.completedNodeIds.includes('completed-reconcile-node'));
  runtime.close();

  runtime = restore();
  assert.equal(runtime.snapshot().reconciliations[0].outcome, 'completed');
  assert.equal(runtime.snapshot().moduleStates['module:reconcile-completed'].eventSequence, sequence);
  assert.deepEqual(runtime.snapshot().moduleStates['module:reconcile-completed'].value, { outcome: 'completed' });
  runtime.close();
});

test('no-effect reconciliation requires an operation-bound public fact with caller evidence', context => {
  const { open, restore } = fixture(context);
  const completion = { kind: 'event', eventType: 'smelt_output_taken_batch', subject: 'batch:smelt-no-effect',
    quantity: 4, scope: 'run', sourceConstraint: null };
  let runtime = open();
  expand(runtime, [node('no-effect-reconcile-node', templateRun.stageId, { completion })]);
  const intent = operation(runtime, 'no-effect-reconcile-node', 'operation:no-effect-reconcile');
  runtime.begin(intent);
  const receiptSequence = runtime.snapshot().run.eventSequence + 1;
  runtime.receive(wrap({ id: 'receipt:no-effect-reconcile', scope, eventSequence: receiptSequence,
    operationId: intent.id, nodeId: intent.nodeId, status: 'unknown', effectFactIds: [],
    evidenceIds: [], residualFactIds: [],
    error: { code: 'timeout', category: 'infrastructure', message: 'Outcome needs reconciliation' },
    recovery: 'reconcile_required', startedAt: 1000, endedAt: 1000 }));
  const before = runtime.snapshot();
  const sequence = before.run.eventSequence + 1;
  const callerEvidence = ['pre', 'post', 'facility'].map(label =>
    evidence(`evidence:no-effect:${label}:${sequence}`, sequence));
  const evidenceIds = callerEvidence.map(entry => entry.id);
  const ordinaryBatchFact = operationEvent('fact:ordinary-batch', completion.eventType,
    completion.subject, sequence, evidenceIds, intent.id);

  assert.throws(() => runtime.reconcile({ operationId: intent.id, outcome: 'no_effect',
    evidenceIds, changes: { evidence: callerEvidence, facts: [ordinaryBatchFact] } }),
  /reconciliation_no_effect_conflicts/);
  assert.deepEqual(runtime.snapshot(), before);

  const noEffectFact = operationEvent('fact:no-effect', 'operation_no_effect',
    completion.subject, sequence, evidenceIds, intent.id);
  const committed = runtime.reconcile({ operationId: intent.id, outcome: 'no_effect',
    evidenceIds, changes: { evidence: callerEvidence, facts: [noEffectFact] },
    moduleStateUpdates: [{ moduleId: 'module:reconcile-no-effect', version: '1',
      expectedEventSequence: before.run.eventSequence, value: { outcome: 'no_effect' } }] });
  assert.equal(committed.run.eventSequence, sequence);
  assert.equal(committed.reconciliations[0].outcome, 'no_effect');
  assert.deepEqual(committed.reconciliations[0].evidenceIds, evidenceIds);
  assert.equal(committed.moduleStates['module:reconcile-no-effect'].eventSequence, sequence);
  assert.ok(!committed.run.completedNodeIds.includes('no-effect-reconcile-node'));
  runtime.close();

  runtime = restore();
  assert.equal(runtime.snapshot().reconciliations[0].outcome, 'no_effect');
  assert.deepEqual(runtime.snapshot().moduleStates['module:reconcile-no-effect'].value, { outcome: 'no_effect' });
  runtime.close();
});

test('format 1 state is explicitly migrated to format 2 and unknown formats fail closed', context => {
  const { directory, open } = fixture(context);
  let runtime = open();
  expand(runtime, [node('legacy-node')]);
  runtime.checkpoint();
  runtime.close();

  const checkpointPath = path.join(directory, 'checkpoint.json');
  const legacy = JSON.parse(readFileSync(checkpointPath, 'utf8'));
  legacy.format = 1;
  legacy.state.format = 1;
  delete legacy.state.archivedStages;
  delete legacy.state.reservationOwnerRefs;
  delete legacy.state.transitionHistory;
  delete legacy.state.moduleStates;
  delete legacy.state.paused;
  legacy.checksum = createHash('sha256').update(JSON.stringify(legacy.state)).digest('hex');
  unlinkSync(path.join(directory, 'events.jsonl'));
  writeFileSync(checkpointPath, JSON.stringify(legacy));

  runtime = open();
  assert.equal(runtime.snapshot().format, 2);
  assert.deepEqual(runtime.snapshot().archivedStages, []);
  assert.deepEqual(runtime.snapshot().nodes.map(entry => entry.id), ['legacy-node']);
  runtime.close();

  const current = JSON.parse(readFileSync(checkpointPath, 'utf8'));
  current.format = 99;
  current.state.format = 99;
  current.checksum = createHash('sha256').update(JSON.stringify(current.state)).digest('hex');
  unlinkSync(path.join(directory, 'events.jsonl'));
  writeFileSync(checkpointPath, JSON.stringify(current));
  assert.throws(() => open(), /format/);
});
