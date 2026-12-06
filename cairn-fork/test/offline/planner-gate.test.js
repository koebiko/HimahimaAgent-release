import assert from 'node:assert/strict';
import test from 'node:test';

const loadController = () => import('../../src/competition/task-engine/async-controller.js');

const base = { op: 'switch_method', goalKey: 'raw_iron:3', method: 'underground_mine',
  now: 100000, lastWorldProgress: -Infinity, lastCommitAt: -Infinity, strategyCount: 2,
  jobRunning: false, recentFailures: [] };

test('switch_method is locked while the world is progressing', async () => {
  const { shouldAllowPlannerDecision, METHOD_LOCK_MS } = await loadController();
  const gate = shouldAllowPlannerDecision({ ...base, lastWorldProgress: base.now - METHOD_LOCK_MS + 1 });
  assert.equal(gate.allow, false);
  assert.equal(gate.reason, 'method_locked');
});

test('switch_method is allowed after 45s without progress', async () => {
  const { shouldAllowPlannerDecision } = await loadController();
  assert.deepEqual(shouldAllowPlannerDecision({ ...base, lastWorldProgress: base.now - 45000 }), { allow: true });
});

test('pure movement never refreshes lastWorldProgress', async () => {
  const { worldProgressed } = await loadController();
  const before = { inventory: { stone_pickaxe: 1 }, equipped: new Set() };
  const after = { inventory: { stone_pickaxe: 1 }, equipped: new Set(),
    status: { pos: [120.5, 12, -80.5] } };
  assert.equal(worldProgressed(before, after), false);
  assert.equal(worldProgressed(before, { inventory: { stone_pickaxe: 1, raw_iron: 1 }, equipped: new Set() }), true);
  assert.equal(worldProgressed(before, { inventory: { stone_pickaxe: 1 }, equipped: new Set(['iron_helmet']) }), true);
});

test('per-goal commits are throttled to one per 45s', async () => {
  const { shouldAllowPlannerDecision, COMMIT_THROTTLE_MS } = await loadController();
  const gate = shouldAllowPlannerDecision({ ...base, op: 'push_subgoal',
    lastCommitAt: base.now - COMMIT_THROTTLE_MS + 1000 });
  assert.equal(gate.allow, false);
  assert.equal(gate.reason, 'commit_throttled');
});

test('keep is always allowed', async () => {
  const { shouldAllowPlannerDecision } = await loadController();
  assert.deepEqual(shouldAllowPlannerDecision({ ...base, op: 'keep',
    lastCommitAt: base.now, lastWorldProgress: base.now, strategyCount: 0, waiting: true }), { allow: true });
});

test('a single-strategy leaf rejects switch_method', async () => {
  const { shouldAllowPlannerDecision } = await loadController();
  const gate = shouldAllowPlannerDecision({ ...base, strategyCount: 1, lastWorldProgress: -Infinity });
  assert.equal(gate.allow, false);
  assert.equal(gate.reason, 'single_strategy');
});

test('a wait leaf rejects every upgrade attempt', async () => {
  const { shouldAllowPlannerDecision } = await loadController();
  for (const op of ['switch_method', 'push_subgoal']) {
    const gate = shouldAllowPlannerDecision({ ...base, op, waiting: true, lastWorldProgress: -Infinity });
    assert.equal(gate.allow, false);
    assert.equal(gate.reason, 'wait_not_stalled');
  }
});