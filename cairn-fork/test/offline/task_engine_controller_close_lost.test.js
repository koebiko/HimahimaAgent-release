import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CompetitionClient } from '../../src/competition/adapter.js';
import { runAchievementController } from '../../src/competition/task-engine/controller.js';
import { evaluateCondition } from '../../src/competition/task-engine/ledger/index.js';

// D block controller layer (docs/project/kill-collect-mine-design-2026-11-19.md
// §3.2–§3.4): bounded reconciliation ends in a terminal lost close, death batch
// closes every unresolved intent, and lost-closed intents never revive.

const scope = { worldId: 'world:close-lost', sessionId: 'session:close-lost', runId: 'run:close-lost' };
const versions = { code: 'offline-fixture', catalog: 'fixture', config: 'fixture', prompt: 'fixture', model: null };
const item = (name, quantity) => ({ kind: 'item', item: name, quantity, scope: 'current' });
const event = (name, quantity) => ({ kind: 'event', eventType: 'crafted', subject: name,
  quantity, scope: 'run', sourceConstraint: null });
function task(id, output, quantity) {
  return { goal: { schemaVersion: '1.0.0', id, title: id, score: 1, contentStatus: 'implemented',
    eligibility: 'eligible', eligibilityEvidenceIds: ['rule:offline'], requiredCapabilities: [], routes: [],
    sources: [{ document: 'test fixture', revision: '1', license: null, adaptation: 'Synthetic offline goal, no live claim.' }],
    completion: { kind: 'all', conditions: [item(output, quantity), event(output, quantity)] } },
    target: { item: output, quantity, mode: 'total' }, requirements: { craftedThisRun: true }, sourceConstraints: [] };
}
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'controller-close-lost-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('controller-close-lost-'));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const counts = { oak_log: 1 }, calls = [];
  const client = new CompetitionClient({ baseUrl: 'http://127.0.0.1:9', serialObservations: true });
  client.call = async (route, body) => {
    calls.push(route);
    if (route === 'status') return { ready: true, alive: true, busy: null, health: 20, food: 20,
      on_ground: true, pos: [0, 64, 0], dimension: 'overworld' };
    if (route === 'inventory') return { items: Object.entries(counts).filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })) };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'advancements') return { ready: false };
    if (route === 'get_block') return { name: 'air', pos: body.pos ?? [body.x, body.y, body.z] };
    if (route === 'move_to') return { pos: [body.x, body.y ?? 64, body.z] };
    if (route === 'craft') {
      if (body.item === 'oak_planks' && counts.oak_log > 0) { counts.oak_log--; counts.oak_planks = (counts.oak_planks ?? 0) + 4; return { gained: 4 }; }
      throw new Error('missing_fixture_recipe_input');
    }
    if (route === 'stop') return {};
    throw new Error(`unexpected:${route}`);
  };
  const at = Date.now(), budget = { runDeadlineAt: at + 30000, deadlineAt: at + 30000,
    maxAttempts: 20, maxModelCalls: 0, attemptsUsed: 0, modelCallsUsed: 0 };
  return { directory, client, counts, calls, budget };
}
const lostCraft = f => {
  const call = f.client.call;
  let writes = 0;
  f.client.call = async (route, body) => {
    if (route === 'craft') {
      writes++;
      f.counts.oak_log = 0;
      throw Object.assign(new Error('response lost after consuming input'), { code: 'request_timeout' });
    }
    return call(route, body);
  };
  return () => writes;
};

test('death batch-closes every unresolved intent as lost and respawn inventory rebuilds the ledger', async t => {
  const f = fixture(t), writes = lostCraft(f);
  let dead = false;
  const inner = f.client.call;
  f.client.call = async (route, body) => {
    if (route === 'status') return { ...(await inner(route, body)), alive: !dead };
    if (route === 'craft') dead = true;
    return inner(route, body);
  };
  const goal = task('generic:planks', 'minecraft:oak_planks', 4);
  const result = await runAchievementController({ ...f, scope: { ...scope, runId: 'run:death-lost' }, versions, task: goal });
  assert.equal(result.reason, 'dead');
  assert.equal(writes(), 1);
  assert.deepEqual(result.runtime.run.reconcileOperationIds, []);
  assert.equal(result.runtime.reconciliations.length, 1);
  assert.equal(result.runtime.reconciliations[0].outcome, 'lost');
  assert.equal(result.runtime.reconciliations[0].lostReason, 'agent_death');
  assert.ok(!result.runtime.ledger.facts.some(fact => fact.eventType === 'crafted'),
    'a lost close must never write an effect fact');
  // Respawn: inventory is gone. The existing public observation path rebuilds the
  // ledger from the post-respawn snapshot; the lost intent must not revive.
  dead = false;
  for (const key of Object.keys(f.counts)) delete f.counts[key];
  const restored = await runAchievementController({ ...f, maxIterations: 6,
    scope: { ...scope, runId: 'run:death-lost' }, versions, task: goal });
  assert.notEqual(restored.reason, 'reconcile_required');
  assert.deepEqual(restored.runtime.run.reconcileOperationIds, []);
  assert.equal(restored.runtime.reconciliations.length, 1, 'lost settlement is durable and idempotent');
  assert.equal(restored.runtime.reconciliations[0].lostReason, 'agent_death');
  assert.equal(writes(), 1, 'the lost write is never replayed');
  const stock = restored.runtime.ledger.facts.find(fact => fact.kind === 'inventory' && fact.subject === 'minecraft:oak_log');
  assert.equal(stock?.quantity, 0, 'respawn snapshot rebuilds pre-death stock to zero');
  assert.equal(evaluateCondition(restored.runtime.ledger, item('minecraft:oak_log', 1), null, Date.now()).satisfied, false);
});

test('the outer lost window closes an unknown write even when policy rounds remain', async t => {
  const f = fixture(t), writes = lostCraft(f);
  const t0 = Date.now();
  let clock = t0;
  f.budget.runDeadlineAt = t0 + 10_000_000;
  f.budget.deadlineAt = t0 + 10_000_000;
  const events = [];
  const result = await runAchievementController({ ...f, now: () => clock, maxIterations: 8,
    recoveryPolicy: { maxReconcileRounds: 50, maxReconcileMs: 5_000_000 },
    trace: async type => { events.push(type); if (type === 'recovery_wait') clock = t0 + 300_001; },
    scope: { ...scope, runId: 'run:lost-window' }, versions, task: task('generic:planks', 'minecraft:oak_planks', 4) });
  assert.equal(writes(), 1);
  assert.ok(events.includes('operation_lost'));
  assert.deepEqual(result.runtime.run.reconcileOperationIds, []);
  const lost = result.runtime.reconciliations.find(entry => entry.outcome === 'lost');
  assert.ok(lost, 'window exhaustion must terminal-close the unknown write');
  assert.equal(lost.lostReason, 'reconciliation_exhausted');
  assert.ok(!result.runtime.ledger.facts.some(fact => fact.eventType === 'crafted'));
});

test('a budget-exhausted lost close never revives after restart', async t => {
  const f = fixture(t), writes = lostCraft(f);
  const goal = task('generic:planks', 'minecraft:oak_planks', 4);
  const options = { ...f, maxIterations: 6, recoveryPolicy: { maxReconcileRounds: 1 },
    scope: { ...scope, runId: 'run:budget-lost' }, versions, task: goal };
  const first = await runAchievementController(options);
  assert.equal(writes(), 1);
  assert.deepEqual(first.runtime.run.reconcileOperationIds, []);
  assert.ok(first.runtime.reconciliations.some(entry => entry.outcome === 'lost'
    && entry.lostReason === 'reconciliation_exhausted'));
  const second = await runAchievementController(options);
  assert.notEqual(second.reason, 'reconcile_required');
  assert.deepEqual(second.runtime.run.reconcileOperationIds, []);
  assert.equal(second.runtime.reconciliations.filter(entry => entry.outcome === 'lost').length, 1);
  assert.equal(writes(), 1, 'restart must not replay the lost write');
});