import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const loadCheckpoint = () => import('../../src/competition/task-engine/async-checkpoint.js');
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'async-ckpt-'));

test('checkpoint write/read round-trips and rejects corrupt files', async () => {
  const { writeCheckpoint, readCheckpoint, checkpointContract } = await loadCheckpoint();
  const dir = tmpDir();
  assert.equal(readCheckpoint(dir), null);
  const contract = checkpointContract({ task: { target: { item: 'iron_ingot', quantity: 3 } }, finalGoal: 'iron_ingot:3', versions: { code: 'abc' } });
  writeCheckpoint(dir, { schema: 1, kind: 'task-engine-async-checkpoint', contract, ledger: { finalKey: 'iron_ingot:3' } });
  const saved = readCheckpoint(dir);
  assert.equal(saved.contract, contract);
  assert.equal(saved.ledger.finalKey, 'iron_ingot:3');
  assert.equal(typeof checkpointContract({ task: { target: { item: 'copper_ingot', quantity: 3 } }, finalGoal: 'copper_ingot:3', versions: { code: 'abc' } }), 'string');
  fs.writeFileSync(path.join(dir, 'checkpoint.json'), '{broken');
  assert.throws(() => readCheckpoint(dir), /checkpoint_corrupt/);
  fs.rmSync(dir, { recursive: true, force: true });
});

const loadController = () => import('../../src/competition/task-engine/async-controller.js');

function fakeClient(stock) {
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20 };
  const placed = new Set();
  const keyOf = pos => pos.map(Math.floor).join(',');
  return { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(stock).filter(([, c]) => c > 0).map(([name, count]) => ({ name, count })) };
    if (route === 'events') return { events: [], last_seq: 0 };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return { name: placed.has(keyOf(body.pos)) ? 'crafting_table' : (body.pos[1] < 63 ? 'stone' : 'air') };
    if (route === 'place') { placed.add(keyOf([body.x, body.y, body.z])); stock.crafting_table = Math.max(0, (stock.crafting_table ?? 0) - 1); return {}; }
    if (route === 'craft') { if (body.item === 'furnace') { stock.furnace = (stock.furnace ?? 0) + 1; stock.cobblestone -= 8; } return {}; }
    if (route === 'dig') return {};
    if (['posture', 'stop', 'chat', 'move_to', 'equip', 'control'].includes(route)) return {};
    throw new Error(`Unexpected ${route}`);
  } };
}

const accelerated = (realMs) => {
  const t0 = Date.now();
  const timeScale = 40;
  return { now: () => t0 + (Date.now() - t0) * timeScale, deadlineAt: t0 + realMs * timeScale };
};

test('controller writes a checkpoint on graceful stop and restores state on rerun', async () => {
  const { runAsyncAchievementController } = await loadController();
  const { readCheckpoint } = await loadCheckpoint();
  const dir = tmpDir();
  const stock = { cobblestone: 64, stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, stone_shovel: 1, crafting_table: 1 };
  const invalidModel = { async complete() {
    return { op: 'switch_method', final_goal: 'iron_ingot:3', active_goal: 'iron_ingot:3', method: 'mine', hint: 'mine iron' };
  } };
  const first = accelerated(4000);
  const events1 = [];
  await runAsyncAchievementController({
    client: fakeClient(stock), directory: dir, checkpointIntervalMs: 1000,
    task: { target: { item: 'iron_ingot', quantity: 3 }, goal: {}, initialMethod: 'explore' },
    scope: { worldId: 'ckpt', sessionId: 'player' },
    signal: AbortSignal.timeout(4000), budget: { deadlineAt: first.deadlineAt }, now: first.now,
    jev: {}, model: invalidModel, trace: (e, d) => events1.push([e, d]),
  });
  const saved = readCheckpoint(dir);
  assert.ok(saved, 'expected checkpoint.json after graceful stop');
  assert.equal(saved.ledger.finalKey, 'iron_ingot:3');
  assert.ok(saved.consumedMs > 0, 'elapsed budget must be recorded');

  const second = accelerated(2000);
  const events2 = [];
  const keepModel = { async complete() {
    return { op: 'keep', final_goal: 'iron_ingot:3', active_goal: saved.ledger.stack.at(-1).key,
      method: saved.ledger.stack.at(-1).method ?? 'explore', hint: 'continue' };
  } };
  await runAsyncAchievementController({
    client: fakeClient(stock), directory: dir, checkpointIntervalMs: 1000,
    task: { target: { item: 'iron_ingot', quantity: 3 }, goal: {}, initialMethod: 'explore' },
    scope: { worldId: 'ckpt', sessionId: 'player' },
    signal: AbortSignal.timeout(2000), budget: { deadlineAt: second.deadlineAt }, now: second.now,
    jev: {}, model: keepModel, trace: (e, d) => events2.push([e, d]),
  });
  const restoredEvent = events2.find(([e]) => e === 'checkpoint_restored');
  assert.ok(restoredEvent, `expected checkpoint_restored, got ${events2.map(([e]) => e).join(',')}`);
  assert.equal(restoredEvent[1].finalKey, 'iron_ingot:3');
  assert.ok(restoredEvent[1].consumedMs >= saved.consumedMs, 'consumed budget must carry forward');
  const after = readCheckpoint(dir);
  assert.deepEqual(after.ledger.stack.map(g => g.key), saved.ledger.stack.map(g => g.key));
  assert.deepEqual(after.history, saved.history);
  assert.ok(after.consumedMs >= saved.consumedMs);
  fs.rmSync(dir, { recursive: true, force: true });
});

// f13fe302: 45 minutes on the active loop produced zero checkpoints because the
// periodic write sat below every branch's `continue`. The harness now asks for a
// checkpoint with checkpoint.request; the loop top must claim it mid-run.
test('controller claims checkpoint.request at the loop top while the run is active', async () => {
  const { runAsyncAchievementController } = await loadController();
  const { readCheckpoint } = await loadCheckpoint();
  const dir = tmpDir();
  const stock = { cobblestone: 64, stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, stone_shovel: 1, crafting_table: 1 };
  const base = fakeClient(stock);
  const requestFile = path.join(dir, 'checkpoint.request');
  let statusCalls = 0, beforeRequestSavedAt = null, answered = false;
  const client = { async call(route, body, options) {
    if (route === 'status') {
      statusCalls++;
      if (statusCalls === 6) {
        beforeRequestSavedAt = readCheckpoint(dir)?.savedAt ?? null;
        fs.writeFileSync(requestFile, JSON.stringify({ requestedAt: Date.now() }));
      }
      const result = await base.call(route, body, options);
      if (statusCalls >= 8 && beforeRequestSavedAt !== null) {
        const saved = readCheckpoint(dir);
        answered ||= saved !== null && saved.savedAt > beforeRequestSavedAt && !fs.existsSync(requestFile);
      }
      return result;
    }
    return base.call(route, body, options);
  } };
  const clock = accelerated(3000);
  const started = Date.now();
  const model = { async complete() {
    return { op: 'switch_method', final_goal: 'iron_ingot:3', active_goal: 'iron_ingot:3', method: 'mine', hint: 'mine iron' };
  } };
  await runAsyncAchievementController({
    client, directory: dir, checkpointIntervalMs: 100000,
    task: { target: { item: 'iron_ingot', quantity: 3 }, goal: {}, initialMethod: 'explore' },
    scope: { worldId: 'ckpt-request', sessionId: 'player' },
    signal: AbortSignal.timeout(3000), budget: { deadlineAt: clock.deadlineAt }, now: clock.now,
    jev: {}, model, trace: () => {},
  });
  assert.ok(answered, `request must be claimed mid-run: ${Date.now() - started}ms, status calls ${statusCalls}`);
  assert.equal(fs.existsSync(requestFile), false, 'the claimed request file must be removed');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('controller refuses a checkpoint from a different task contract', async () => {
  const { runAsyncAchievementController } = await loadController();
  const { writeCheckpoint, checkpointContract } = await loadCheckpoint();
  const dir = tmpDir();
  const contract = checkpointContract({ task: { target: { item: 'copper_ingot', quantity: 3 } }, finalGoal: 'copper_ingot:3', versions: null });
  writeCheckpoint(dir, { schema: 1, kind: 'task-engine-async-checkpoint', contract, ledger: { finalKey: 'copper_ingot:3' } });
  await assert.rejects(runAsyncAchievementController({
    client: fakeClient({ cobblestone: 64 }), directory: dir,
    task: { target: { item: 'iron_ingot', quantity: 3 }, goal: {}, initialMethod: 'explore' },
    scope: { worldId: 'ckpt-mismatch', sessionId: 'player' },
    signal: AbortSignal.timeout(1000), budget: { deadlineAt: Date.now() + 1000 },
    jev: {}, model: { async complete() { return {}; } },
  }), /checkpoint_contract_mismatch/);
  fs.rmSync(dir, { recursive: true, force: true });
});
test('the exploration snapshot round-trips maps, sets and open-ended cooldowns', async () => {
  const { snapshotExploration, restoreExploration } = await import('../../src/competition/task-engine/async-checkpoint.js');
  const state = {
    dimension: 'overworld', surface: [[0, 64, 0]], visited: new Set(['0,64,0', '1,63,0']),
    tested: 3, crumbs: [[0, 64, 0]], branchBlocked: new Map([['a', 1]]),
    blockedDescendCells: new Map([['0,20,0', 123456]]), headingIndex: 2,
    idlePos: null, idleUntil: 0, idleBlockUntil: Infinity,
    branch: { path: [[0, 20, 0]], rejected: new Set(['x']), targetFailures: new Map([['k', { strikes: 2 }]]),
      blockedStrikes: new Map([['k', 3]]), occluderDug: new Set(['1,2,3']), y: -44 },
  };
  const restored = restoreExploration(JSON.parse(JSON.stringify(snapshotExploration(state))));
  assert.ok(restored.visited instanceof Set);
  assert.deepEqual([...restored.visited], ['0,64,0', '1,63,0']);
  assert.ok(restored.blockedDescendCells instanceof Map);
  assert.equal(restored.blockedDescendCells.get('0,20,0'), 123456);
  assert.equal(restored.idleBlockUntil, Infinity);
  assert.ok(restored.branch.rejected instanceof Set);
  assert.equal(restored.branch.targetFailures.get('k').strikes, 2);
  assert.equal(restored.branch.blockedStrikes.get('k'), 3);
  assert.ok(restored.branch.occluderDug.has('1,2,3'));
  assert.equal(restored.branch.y, -44);
  assert.equal(snapshotExploration(null), null);
  assert.equal(restoreExploration(null), null);
  assert.throws(() => restoreExploration({ schema: 2 }), /invalid_exploration_snapshot/);
});
