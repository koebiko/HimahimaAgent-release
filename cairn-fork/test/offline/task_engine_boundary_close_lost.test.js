import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createExecutionBoundary } from '../../src/competition/task-engine/execution-boundary.js';
import { validateProtocol } from '../../src/competition/task-engine/protocol/index.js';
import { HANDOFF_EXAMPLES } from '../../src/competition/task-engine/protocol/examples.js';
import { executionFixture, operation, receipt, deferred, turn } from '../acceptance/task-engine/helpers.js';

// D block (docs/project/kill-collect-mine-design-2026-11-19.md §3): terminal lost
// closes for exhausted reconciliation budgets. Unknown effects are never guessed
// into the ledger; the lane is released; restored lost intents never revive.

const unknownPerform = env => {
  env.state.known = false;
  env.performWith(async intent => receipt(intent, { status: 'unknown', recovery: 'reconcile_required' }));
};

test('closeLost terminates an unresolved unknown as a terminal failed receipt and unblocks the lane', async () => {
  const env = executionFixture();
  unknownPerform(env);
  const boundary = createExecutionBoundary(env.options), intent = operation('operation:lost');
  const unknown = await boundary.execute({ intent, deadlineAt: 120000 });
  assert.equal(unknown.recovery, 'reconcile_required');
  const terminal = boundary.closeLost({ operationId: intent.id, reason: 'reconciliation_exhausted',
    evidenceIds: ['public:reobserve'] });
  validateProtocol('ExecutionReceipt', terminal);
  assert.equal(terminal.status, 'failed');
  assert.equal(terminal.error.code, 'reconciliation_exhausted');
  assert.equal(terminal.error.category, 'observation');
  assert.equal(terminal.recovery, 'terminal');
  assert.deepEqual(terminal.evidenceIds, ['public:reobserve']);
  assert.deepEqual(terminal.effectFactIds, []);
  assert.deepEqual(terminal.residualFactIds, []);
  // The lane is released: a fresh intent dispatches instead of reconcile_required.
  env.state.known = true;
  env.performWith(async intent2 => { env.state.effect = true; return receipt(intent2); });
  const next = await boundary.execute({ intent: operation('operation:next'), deadlineAt: 120000 });
  assert.equal(next.status, 'success');
  assert.equal(env.dispatched.length, 2);
  // The lost intent itself is terminal-complete: replay returns the same receipt.
  const replay = await boundary.execute({ intent, deadlineAt: 120000 });
  assert.equal(replay.id, terminal.id);
  assert.equal(env.dispatched.length, 2);
});

test('closeLost rejects unknown operationId, an active lane, and invalid reason or evidence', async () => {
  const env = executionFixture();
  unknownPerform(env);
  const boundary = createExecutionBoundary(env.options), intent = operation('operation:guard');
  assert.throws(() => boundary.closeLost({ operationId: 'operation:absent', reason: 'x', evidenceIds: ['public:a'] }),
    /invalid_semantics/);
  await boundary.execute({ intent, deadlineAt: 120000 });
  assert.throws(() => boundary.closeLost({ operationId: intent.id, reason: '', evidenceIds: ['public:a'] }),
    /invalid_semantics/);
  assert.throws(() => boundary.closeLost({ operationId: intent.id, reason: 'x', evidenceIds: [] }),
    /invalid_semantics/);
  assert.throws(() => boundary.closeLost({ operationId: intent.id, reason: 'x', evidenceIds: [7] }),
    /invalid_semantics/);
  // An in-flight write lane must not be lost-closed underneath an active dispatch.
  const gate = deferred();
  const env2 = executionFixture();
  env2.performWith(async intent2 => { await gate.promise; return receipt(intent2, { status: 'unknown', recovery: 'reconcile_required' }); });
  const boundary2 = createExecutionBoundary(env2.options), intent2 = operation('operation:active');
  const inflight = boundary2.execute({ intent: intent2, deadlineAt: 120000 });
  while (!env2.dispatched.length) await turn();
  assert.throws(() => boundary2.closeLost({ operationId: intent2.id, reason: 'x', evidenceIds: ['public:a'] }),
    error => error.code === 'not_idle');
  gate.resolve();
  await inflight;
  // After the dispatch settles back to unresolved, the close is legal.
  assert.equal(boundary2.closeLost({ operationId: intent2.id, reason: 'x', evidenceIds: ['public:a'] }).recovery, 'terminal');
});

test('closeLost clears quarantine only after the last unresolved intent is closed', async () => {
  const env = executionFixture();
  env.state.known = true;
  const first = operation('operation:restored-a'), second = operation('operation:restored-b');
  const boundary = createExecutionBoundary({ ...env.options, restoreUnresolved: [first, second] });
  const blocked = await boundary.execute({ intent: operation('operation:new'), deadlineAt: 120000 });
  assert.equal(blocked.recovery, 'reconcile_required');
  boundary.closeLost({ operationId: first.id, reason: 'reconciliation_exhausted', evidenceIds: ['public:a'] });
  const stillBlocked = await boundary.execute({ intent: operation('operation:new'), deadlineAt: 120000 });
  assert.equal(stillBlocked.recovery, 'reconcile_required');
  boundary.closeLost({ operationId: second.id, reason: 'agent_death', evidenceIds: ['public:b'] });
  const released = await boundary.execute({ intent: operation('operation:new'), deadlineAt: 120000 });
  assert.equal(released.status, 'success');
  assert.equal(env.dispatched.length, 1);
});

test('a durable lost settlement restores terminal without replay and never revives', async () => {
  const env = executionFixture();
  unknownPerform(env);
  const original = createExecutionBoundary(env.options), intent = operation('operation:crashed-lost');
  await original.execute({ intent, deadlineAt: 120000 });
  const terminal = original.closeLost({ operationId: intent.id, reason: 'reconciliation_exhausted',
    evidenceIds: ['public:audit'] });
  env.state.known = true;
  env.performWith(async intent2 => { env.state.effect = true; return receipt(intent2); });
  const restored = createExecutionBoundary({ ...env.options,
    restoreSettled: [{ intent, outcome: 'lost', evidenceIds: ['public:audit'] }] });
  const duplicate = await restored.execute({ intent, deadlineAt: 120000 });
  assert.equal(duplicate.status, 'failed');
  assert.equal(duplicate.recovery, 'terminal');
  assert.equal(duplicate.error.code, 'reconciliation_exhausted');
  assert.equal(env.dispatched.length, 1, 'restored lost intent must not dispatch again');
  const fresh = await restored.execute({ intent: operation('operation:fresh'), deadlineAt: 120000 });
  assert.equal(fresh.status, 'success');
  // restoreUnresolved keeps its authoritative semantics: a controller that wrongly
  // persists a lost intent as unresolved revives it (boundary does not second-guess).
  const revived = createExecutionBoundary({ ...env.options,
    restoreSettled: [{ intent, outcome: 'lost', evidenceIds: ['public:audit'] }],
    restoreUnresolved: [intent] });
  const again = await revived.execute({ intent, deadlineAt: 120000 });
  assert.equal(again.recovery, 'reconcile_required');
});

test('closeLost supersedes a prepared reconciliation and commits as terminal', async () => {
  const env = executionFixture();
  unknownPerform(env);
  const boundary = createExecutionBoundary(env.options), intent = operation('operation:prepared');
  await boundary.execute({ intent, deadlineAt: 120000 });
  env.state.known = true;
  const prepared = await boundary.reconcile({ operationId: intent.id, deadlineAt: 120000, deferCommit: true });
  assert.equal(prepared.status, 'failed');
  const terminal = boundary.closeLost({ operationId: intent.id, reason: 'reconciliation_exhausted',
    evidenceIds: ['public:reobserve'] });
  assert.equal(terminal.recovery, 'terminal');
  assert.equal(boundary.commitReconciliation({ operationId: intent.id }).id, terminal.id);
  assert.equal((await boundary.execute({ intent, deadlineAt: 120000 })).id, terminal.id);
  assert.equal(env.dispatched.length, 1);
});

// ---- runtime settlement layer (outcome 'lost') ----

const original = HANDOFF_EXAMPLES[0].records;
const scope = original.RunSnapshot[0].scope;
const versions = original.RunSnapshot[0].versions;
const budget = { ...original.RunSnapshot[0].budget, maxAttempts: 10 };
const wrap = fields => ({ schemaVersion: '1.0.0', ...fields });
const item = (subject, quantity = 1) => ({ kind: 'item', item: subject, quantity, scope: 'current' });
const node = (id, completion = item(id)) => ({ ...structuredClone(original.TaskNode[0]),
  id, instanceKey: `${scope.runId}:${id}:binding-v1`, completion, budget: { ...budget } });
const evidence = (id, sequence, at = 1000) => wrap({ id, scope, eventSequence: sequence,
  origin: 'public_api', reference: `public://${id}`, observedAt: at });
const fact = (id, subject, quantity, sequence) => wrap({ id, scope, eventSequence: sequence,
  kind: 'inventory', subject, knowledge: 'known', quantity, ownerId: null, location: null,
  facilityBindingId: null, operationId: null, evidenceIds: [`evidence:${sequence}`], observedAt: 1000,
  expiresAt: null });

function runtimeFixture(context) {
  const directory = mkdtempSync(path.join(tmpdir(), 'close-lost-runtime-'));
  const opened = [];
  context.after(() => { for (const runtime of opened) runtime.close(); rmSync(directory, { recursive: true, force: true }); });
  const options = { directory, scope, versions, achievementId: original.RunSnapshot[0].achievementId,
    stageId: original.RunSnapshot[0].stageId, budget, now: () => 1000 };
  const open = (extra = {}) => {
    const runtime = runtimeModule.openTaskRuntime({ ...options, ...extra });
    opened.push(runtime); return runtime;
  };
  return { directory, open };
}
const runtimeModule = await import('../../src/competition/task-engine/runtime/index.js');

function expand(runtime, nodes) {
  const current = runtime.snapshot().run;
  const expansion = { ...structuredClone(original.PlanExpansion[0]), id: `expansion:${current.planRevision + 1}`,
    planRevision: current.planRevision + 1, factRevision: current.factRevision,
    nodeIds: nodes.map(entry => entry.id), rootNodeIds: nodes.filter(entry => entry.parentId === null).map(entry => entry.id),
    frontierNodeIds: nodes.filter(entry => !entry.dependencyIds.length).map(entry => entry.id),
    reservationIds: [], budget: current.budget, status: 'ready' };
  runtime.expand({ expansion, nodes: nodes.map(entry => ({ ...entry, planRevision: expansion.planRevision })), reservations: [] });
}
function observe(runtime, facts) {
  const sequence = runtime.snapshot().run.eventSequence + 1;
  runtime.observe({ evidence: [evidence(`evidence:${sequence}`, sequence)],
    facts: facts.map(entry => ({ ...entry, eventSequence: sequence, evidenceIds: [`evidence:${sequence}`] })) });
}
function intent(runtime, nodeId, id = 'operation:1') {
  const snapshot = runtime.snapshot();
  return wrap({ id, scope, eventSequence: snapshot.run.eventSequence + 1, nodeId,
    methodId: snapshot.nodes.find(entry => entry.id === nodeId).methodId, planRevision: snapshot.run.planRevision,
    budget: snapshot.nodes.find(entry => entry.id === nodeId).budget, requestedAt: 1000 });
}
function unresolvedUnknown(runtime, nodeId = 'pickaxe') {
  expand(runtime, [node(nodeId)]);
  observe(runtime, [fact('stock:1', nodeId, 0, 0)]);
  const auditEvidenceId = runtime.snapshot().ledger.evidence.at(-1).id;
  runtime.begin(intent(runtime, nodeId));
  runtime.receive(wrap({ id: 'receipt:unknown', scope, eventSequence: runtime.snapshot().run.eventSequence + 1,
    operationId: 'operation:1', nodeId, status: 'unknown', effectFactIds: [], evidenceIds: [],
    residualFactIds: [], recovery: 'reconcile_required', error: null, startedAt: 1000, endedAt: 1000 }));
  assert.deepEqual(runtime.snapshot().run.reconcileOperationIds, ['operation:1']);
  return auditEvidenceId;
}

test('runtime settles a lost close with audit-only evidence and returns the node to replan', context => {
  const { open } = runtimeFixture(context);
  const runtime = open();
  const auditEvidenceId = unresolvedUnknown(runtime);
  const before = runtime.snapshot();
  // The audit evidence is stale relative to the receipt — exactly the situation a
  // lost close exists for (no fresh effect proof is obtainable). It must be
  // accepted as audit trail, and no effect fact may be written.
  runtime.reconcile({ operationId: 'operation:1', outcome: 'lost', lostReason: 'reconciliation_exhausted',
    evidenceIds: [auditEvidenceId] });
  const after = runtime.snapshot();
  assert.deepEqual(after.run.reconcileOperationIds, []);
  const settled = after.nodes.find(entry => entry.id === 'pickaxe');
  assert.equal(settled.recovery, 'none');
  assert.equal(settled.status, 'pending');
  assert.equal(after.reconciliations.length, 1);
  assert.equal(after.reconciliations[0].outcome, 'lost');
  assert.equal(after.reconciliations[0].lostReason, 'reconciliation_exhausted');
  assert.deepEqual(after.reconciliations[0].evidenceIds, [auditEvidenceId]);
  assert.equal(after.ledger.facts.length, before.ledger.facts.length, 'lost close writes no effect fact');
  assert.equal(after.ledger.evidence.length, before.ledger.evidence.length);
});

test('runtime lost close requires a lostReason and existing audit evidence', context => {
  const { open } = runtimeFixture(context);
  const runtime = open();
  const auditEvidenceId = unresolvedUnknown(runtime);
  assert.throws(() => runtime.reconcile({ operationId: 'operation:1', outcome: 'lost', evidenceIds: [auditEvidenceId] }),
    /reconciliation_lost_reason/);
  assert.throws(() => runtime.reconcile({ operationId: 'operation:1', outcome: 'lost', lostReason: 'x', evidenceIds: [] }),
    /reconciliation_evidence_required/);
  assert.throws(() => runtime.reconcile({ operationId: 'operation:1', outcome: 'lost', lostReason: 'x',
    evidenceIds: ['evidence:absent'] }), /reconciliation_evidence_required/);
  assert.deepEqual(runtime.snapshot().run.reconcileOperationIds, ['operation:1'], 'rejected closes change nothing');
});

test('lost settlement is idempotent and survives restore without revival', context => {
  const { open } = runtimeFixture(context);
  let runtime = open();
  const auditEvidenceId = unresolvedUnknown(runtime);
  const settlement = { operationId: 'operation:1', outcome: 'lost', lostReason: 'agent_death', evidenceIds: [auditEvidenceId] };
  runtime.reconcile(settlement);
  runtime.reconcile(settlement);
  assert.equal(runtime.snapshot().reconciliations.length, 1);
  runtime.checkpoint();
  runtime.close();
  runtime = open({ budget: undefined });
  const restored = runtime.snapshot();
  assert.deepEqual(restored.run.reconcileOperationIds, []);
  assert.equal(restored.reconciliations.length, 1);
  assert.equal(restored.reconciliations[0].outcome, 'lost');
  assert.equal(restored.reconciliations[0].lostReason, 'agent_death');
  assert.equal(restored.nodes.find(entry => entry.id === 'pickaxe').status, 'pending');
});

test('non-lost reconciliation outcomes keep the strict fresh public evidence rule', context => {
  const { open } = runtimeFixture(context);
  const runtime = open();
  const auditEvidenceId = unresolvedUnknown(runtime);
  // Stale evidence must still be rejected for no_effect (unchanged behavior).
  assert.throws(() => runtime.reconcile({ operationId: 'operation:1', outcome: 'no_effect', evidenceIds: [auditEvidenceId] }),
    /reconciliation_evidence_required/);
});