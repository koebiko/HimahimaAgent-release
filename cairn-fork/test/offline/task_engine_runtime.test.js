import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, appendFileSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { HANDOFF_EXAMPLES } from '../../src/competition/task-engine/protocol/examples.js';
import { validateProtocol } from '../../src/competition/task-engine/protocol/index.js';

let runtimeModule;
try { runtimeModule = await import('../../src/competition/task-engine/runtime/index.js'); } catch (error) {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
}

const original = HANDOFF_EXAMPLES[0].records;
const scope = original.RunSnapshot[0].scope;
const versions = original.RunSnapshot[0].versions;
const budget = { ...original.RunSnapshot[0].budget, maxAttempts: 10 };
const wrap = fields => ({ schemaVersion: '1.0.0', ...fields });
const item = (subject, quantity = 1) => ({ kind: 'item', item: subject, quantity, scope: 'current' });
const node = (id, completion = item(id), extra = {}) => ({ ...structuredClone(original.TaskNode[0]),
  id, instanceKey: `${scope.runId}:${id}:binding-v1`, completion, budget: { ...budget }, ...extra });
const evidence = (id, sequence, at = 1000) => wrap({ id, scope, eventSequence: sequence,
  origin: 'public_api', reference: `public://${id}`, observedAt: at });
const fact = (id, subject, quantity, sequence, extra = {}) => wrap({ id, scope, eventSequence: sequence,
  kind: 'inventory', subject, knowledge: 'known', quantity, ownerId: null, location: null,
  facilityBindingId: null, operationId: null, evidenceIds: [`evidence:${sequence}`], observedAt: 1000,
  expiresAt: null, ...extra });

function fixture(context) {
  assert.ok(runtimeModule, 'M2 runtime module must exist');
  const directory = mkdtempSync(path.join(tmpdir(), 'task-runtime-'));
  const opened = [];
  context.after(() => { for (const runtime of opened) runtime.close(); rmSync(directory, { recursive: true, force: true }); });
  const options = { directory, scope, versions, achievementId: original.RunSnapshot[0].achievementId,
    stageId: original.RunSnapshot[0].stageId, budget, now: () => 1000 };
  const open = (extra = {}) => { const runtime = runtimeModule.openTaskRuntime({ ...options, ...extra });
    opened.push(runtime); return runtime; };
  return { directory, open };
}

function expand(runtime, nodes, reservations = []) {
  const current = runtime.snapshot().run;
  const expansion = { ...structuredClone(original.PlanExpansion[0]), id: `expansion:${current.planRevision + 1}`,
    planRevision: current.planRevision + 1, factRevision: current.factRevision,
    nodeIds: nodes.map(entry => entry.id), rootNodeIds: nodes.filter(entry => entry.parentId === null).map(entry => entry.id),
    frontierNodeIds: nodes.filter(entry => !entry.dependencyIds.length).map(entry => entry.id),
    reservationIds: reservations.map(entry => entry.id), budget: current.budget, status: 'ready' };
  runtime.expand({ expansion, nodes: nodes.map(entry => ({ ...entry, planRevision: expansion.planRevision })), reservations });
}

function observe(runtime, facts, extra = {}) {
  const sequence = runtime.snapshot().run.eventSequence + 1;
  runtime.observe({ evidence: [evidence(`evidence:${sequence}`, sequence)],
    facts: facts.map(entry => ({ ...entry, eventSequence: sequence, evidenceIds: [`evidence:${sequence}`] })), ...extra });
}

function intent(runtime, nodeId, id = 'operation:1') {
  const snapshot = runtime.snapshot();
  return wrap({ id, scope, eventSequence: snapshot.run.eventSequence + 1, nodeId,
    methodId: snapshot.nodes.find(entry => entry.id === nodeId).methodId, planRevision: snapshot.run.planRevision,
    budget: snapshot.nodes.find(entry => entry.id === nodeId).budget, requestedAt: 1000 });
}

test('M2 restores goals, deadlines, progress and matching ledger sequence after checkpoint and replay', context => {
  const { open } = fixture(context);
  let runtime = open();
  expand(runtime, [node('pickaxe', item('iron_pickaxe'))]);
  runtime.checkpoint();
  observe(runtime, [fact('stock:pickaxe', 'iron_pickaxe', 1, 0)]);
  assert.deepEqual(runtime.progress().completedNodeIds, ['pickaxe']);
  const sequence = runtime.snapshot().run.eventSequence;
  runtime.close();
  assert.throws(() => open({ budget: { ...budget, runDeadlineAt: 999999, deadlineAt: 999999 } }),
    /restore_budget_mismatch/);
  runtime = open({ budget: undefined });
  const snapshot = runtime.snapshot();
  assert.equal(snapshot.run.budget.runDeadlineAt, budget.runDeadlineAt);
  assert.equal(snapshot.run.achievementId, original.RunSnapshot[0].achievementId);
  assert.equal(snapshot.run.eventSequence, sequence + 1);
  assert.equal(snapshot.ledger.snapshot.eventSequence, sequence + 1);
  assert.deepEqual(runtime.progress().completedNodeIds, ['pickaxe']);
  assert.deepEqual(runtime.progress().readyNodeIds, []);
  validateProtocol('RunSnapshot', snapshot.run);
  validateProtocol('FactSnapshot', snapshot.ledger.snapshot);
});

test('M2 persists intent before dispatch and refuses blind retry after restart', context => {
  const { open } = fixture(context);
  let runtime = open();
  expand(runtime, [node('pickaxe')]);
  runtime.begin(intent(runtime, 'pickaxe'));
  runtime.close();
  runtime = open({ budget: undefined });
  assert.deepEqual(runtime.snapshot().run.reconcileOperationIds, ['operation:1']);
  assert.throws(() => runtime.begin(intent(runtime, 'pickaxe', 'operation:2')), /reconcile_required/);
  assert.throws(() => runtime.reconcile({ operationId: 'operation:1', outcome: 'no_effect', evidenceIds: [] }), /evidence/);
  observe(runtime, [fact('stock:pickaxe', 'pickaxe', 0, 0)]);
  runtime.reconcile({ operationId: 'operation:1', outcome: 'no_effect', evidenceIds: [`evidence:${runtime.snapshot().run.eventSequence}`] });
  runtime.begin(intent(runtime, 'pickaxe', 'operation:2'));
  assert.equal(runtime.snapshot().run.budget.attemptsUsed, 2);
});

test('M2 rejects cycles, identity collisions and incompatible restores without changing state', context => {
  const { open } = fixture(context);
  const runtime = open();
  const before = runtime.snapshot();
  assert.throws(() => expand(runtime, [node('first', item('first'), { dependencyIds: ['second'] }),
    node('second', item('second'), { dependencyIds: ['first'] })]), /cycle/);
  assert.deepEqual(runtime.snapshot(), before);
  expand(runtime, [node('first')]);
  assert.throws(() => expand(runtime, [node('other', item('other'), { instanceKey: node('first').instanceKey })]), /identity/);
  assert.throws(() => open(), /writer/);
  runtime.close();
  assert.throws(() => open({ scope: { ...scope, worldId: 'another-world' } }), /scope/);
  assert.throws(() => open({ versions: { ...versions, catalog: 'other' } }), /version/);
});

test('M2 invalidates only affected current conditions, retaining history and independent progress', context => {
  const { open } = fixture(context);
  const runtime = open();
  expand(runtime, [node('wood'), node('tool', item('tool'), { dependencyIds: ['wood'] }),
    node('history', { kind: 'event', eventType: 'crafted', subject: 'tool', quantity: 1, scope: 'run', sourceConstraint: null })]);
  observe(runtime, [fact('wood-stock', 'wood', 1, 0), fact('tool-stock', 'tool', 1, 0),
    fact('craft-event', 'tool', 1, 0, { kind: 'event', eventType: 'crafted' })]);
  observe(runtime, [fact('wood-stock', 'wood', 0, 0)]);
  assert.deepEqual(runtime.progress().completedNodeIds, ['tool', 'history']);
  assert.deepEqual(runtime.progress().readyNodeIds, ['wood']);
  assert.equal(runtime.snapshot().nodes.find(entry => entry.id === 'history').evidenceIds.length, 1);
});

test('M2 handles a torn final journal record but rejects complete corruption', context => {
  const { directory, open } = fixture(context);
  let runtime = open();
  expand(runtime, [node('first')]);
  runtime.close();
  appendFileSync(path.join(directory, 'events.jsonl'), '{"interrupted":');
  runtime = open();
  assert.deepEqual(runtime.snapshot().run.nodeIds, ['first']);
  runtime.close();
  appendFileSync(path.join(directory, 'events.jsonl'), '{"bad":true}\n');
  assert.throws(() => open(), /journal/);
});

export { fixture, expand, observe, intent, node, fact, evidence, scope, budget, wrap };

test('M2 blocked batch settlement is idempotent and does not mark collection completed', context => {
  const { open } = fixture(context);
  const runtime = open();
  const completion = { kind: 'event', eventType: 'collected_batch', subject: 'batch:wood',
    quantity: 1, scope: 'run', sourceConstraint: null };
  expand(runtime, [node('collect', completion)]);
  runtime.begin(intent(runtime, 'collect'));
  runtime.receive(wrap({ id: 'receipt:blocked', scope, eventSequence: runtime.snapshot().run.eventSequence + 1,
    operationId: 'operation:1', nodeId: 'collect', status: 'unknown', effectFactIds: [], evidenceIds: [],
    residualFactIds: [], recovery: 'reconcile_required', error: null, startedAt: 1000, endedAt: 1000 }));
  const sequence = runtime.snapshot().run.eventSequence + 1;
  const blockedFact = fact('blocked:wood', 'batch:wood', 1, sequence,
    { kind: 'event', eventType: 'operation_blocked', operationId: 'operation:1' });
  const settlement = { operationId: 'operation:1', outcome: 'blocked', evidenceIds: [`evidence:${sequence}`],
    changes: { evidence: [evidence(`evidence:${sequence}`, sequence)], facts: [blockedFact] } };
  runtime.reconcile(settlement);
  const before = runtime.snapshot();
  runtime.reconcile(settlement);
  assert.deepEqual(runtime.snapshot(), before);
  assert.equal(runtime.snapshot().nodes[0].status, 'blocked');
  assert.throws(() => runtime.reconcile({ ...settlement, outcome: 'completed' }), /reconciliation_identity_changed/);
});

test('M2 verifies success receipts and applies their facts atomically with persisted budgets', context => {
  const { open } = fixture(context);
  const runtime = open();
  expand(runtime, [node('parent'), node('child', item('child'), { parentId: 'parent' })]);
  runtime.consumeModelRequest({ id: 'request:1', nodeId: 'child', problemFingerprint: 'problem:1' });
  assert.throws(() => runtime.consumeModelRequest({ id: 'request:2', nodeId: 'child', problemFingerprint: 'problem:1' }), /budget|duplicate/);
  runtime.begin(intent(runtime, 'child'));
  const sequence = runtime.snapshot().run.eventSequence + 1;
  const receipt = wrap({ id: 'receipt:1', scope, eventSequence: sequence, operationId: 'operation:1', nodeId: 'child',
    status: 'success', effectFactIds: [], evidenceIds: [`evidence:${sequence}`], residualFactIds: [], error: null,
    recovery: 'none', startedAt: 1000, endedAt: 1000 });
  runtime.receive(receipt, { evidence: [evidence(`evidence:${sequence}`, sequence)] });
  assert.equal(runtime.snapshot().nodes.find(entry => entry.id === 'child').status, 'pending');
  assert.equal(runtime.snapshot().nodes.find(entry => entry.id === 'parent').budget.attemptsUsed, 1);
  assert.equal(runtime.snapshot().nodes.find(entry => entry.id === 'parent').budget.modelCallsUsed, 1);
  const before = runtime.snapshot();
  runtime.receive(receipt);
  assert.deepEqual(runtime.snapshot(), before);
  runtime.begin(intent(runtime, 'child', 'operation:2'));
  const nextSequence = runtime.snapshot().run.eventSequence + 1;
  runtime.receive({ ...receipt, id: 'receipt:2', operationId: 'operation:2', eventSequence: nextSequence,
    effectFactIds: ['child-stock'], evidenceIds: [`evidence:${nextSequence}`] },
  { evidence: [evidence(`evidence:${nextSequence}`, nextSequence)], facts: [fact('child-stock', 'child', 1, nextSequence)] });
  assert.deepEqual(runtime.progress().completedNodeIds, ['child']);
  runtime.stop();
  assert.throws(() => runtime.begin(intent(runtime, 'parent', 'operation:3')), /cancelled/);
});

test('M2 keeps recovery gated until relevant fresh public observations exist', context => {
  const { open } = fixture(context);
  let runtime = open();
  expand(runtime, [node('pickaxe')]);
  runtime.begin(intent(runtime, 'pickaxe'));
  runtime.close(); runtime = open({ budget: undefined });
  observe(runtime, [fact('unrelated', 'dirt', 1, 0)]);
  assert.throws(() => runtime.reconcile({ operationId: 'operation:1', outcome: 'no_effect',
    evidenceIds: [`evidence:${runtime.snapshot().run.eventSequence}`] }), /reconciliation_evidence/);
});

test('M2 rechecks expiring conditions at dispatch and respects original deadline', context => {
  let clock = 1000;
  const { open } = fixture(context);
  const runtime = open({ now: () => clock });
  expand(runtime, [node('wood'), node('tool', item('tool'), { dependencyIds: ['wood'] })]);
  observe(runtime, [fact('wood-stock', 'wood', 1, 0, { expiresAt: 1100 })]);
  clock = 1200;
  assert.throws(() => runtime.begin({ ...intent(runtime, 'tool'), requestedAt: clock }), /dependency_unsatisfied/);
  assert.deepEqual(runtime.progress().completedNodeIds, []);
  clock = budget.deadlineAt;
  assert.throws(() => runtime.begin({ ...intent(runtime, 'wood'), requestedAt: clock }), /deadline/);
});

test('M2 does not demand replaying immutable history to lift the restart refresh gate', context => {
  const { open } = fixture(context);
  let runtime = open();
  expand(runtime, [node('history', { kind: 'event', eventType: 'crafted', subject: 'tool', quantity: 1,
    scope: 'run', sourceConstraint: null }), node('next')]);
  observe(runtime, [fact('history:tool', 'tool', 1, 0, { kind: 'event', eventType: 'crafted' })]);
  runtime.close(); runtime = open();
  observe(runtime, [fact('next-stock', 'next', 0, 0)]);
  assert.equal(runtime.progress().recoveryRequired, false);
  assert.deepEqual(runtime.progress().readyNodeIds, ['next']);
});

test('M2 refuses a live or reused PID lease without deleting another owner lock', context => {
  const { directory, open } = fixture(context);
  const lock = path.join(directory, 'writer.lock');
  const content = JSON.stringify({ pid: process.pid, token: 'unrelated-owner' });
  writeFileSync(lock, content);
  assert.throws(() => open(), /writer_already_open/);
  assert.equal(readFileSync(lock, 'utf8'), content);
  unlinkSync(lock);
  open();
});

test('M2 accepts a sampled intent clock and keeps unknown receipts blocked until observation', context => {
  let clock = 1000;
  const { open } = fixture(context);
  const runtime = open({ now: () => clock });
  expand(runtime, [node('first'), node('waiting')]);
  runtime.setNodeState({ nodeId: 'waiting', status: 'waiting', waitingFor: item('signal') });
  const operation = intent(runtime, 'first');
  clock = 1001;
  runtime.begin(operation);
  const sequence = runtime.snapshot().run.eventSequence + 1;
  runtime.receive(wrap({ id: 'receipt:unknown', scope, eventSequence: sequence, operationId: operation.id, nodeId: 'first',
    status: 'unknown', effectFactIds: [], evidenceIds: [], residualFactIds: [],
    error: { code: 'timeout', category: 'infrastructure', message: 'Uncertain outcome' },
    recovery: 'reconcile_required', startedAt: 1000, endedAt: clock }));
  assert.deepEqual(runtime.progress().readyNodeIds, []);
  assert.throws(() => runtime.setNodeState({ nodeId: 'first', status: 'pending' }), /reconcile_required/);
  const observedSequence = runtime.snapshot().run.eventSequence + 1;
  runtime.observe({ evidence: [evidence(`evidence:${observedSequence}`, observedSequence, clock)],
    facts: [fact('first-stock', 'first', 1, observedSequence, { observedAt: clock }),
      fact('signal-stock', 'signal', 1, observedSequence, { observedAt: clock })] });
  runtime.reconcile({ operationId: operation.id, outcome: 'completed',
    evidenceIds: [`evidence:${runtime.snapshot().run.eventSequence}`] });
  assert.deepEqual(runtime.progress().completedNodeIds, ['first']);
  assert.deepEqual(runtime.progress().readyNodeIds, ['waiting']);
});
