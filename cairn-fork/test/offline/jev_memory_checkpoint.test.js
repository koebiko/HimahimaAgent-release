import assert from 'node:assert/strict';
import test from 'node:test';

const load = () => import('../../src/competition/task-engine/jev-context.js');

test('jev memory round-trips durable chunk and landmark state', async () => {
  const { createJevMemory } = await load();
  let clock = 100000;
  const now = () => clock;
  const memory = createJevMemory({ now });
  memory.recordSnapshot({ status: { pos: [0.5, 64, 0.5], dimension: 'overworld', health: 20 }, inventory: { cobblestone: 8 }, at: clock });
  memory.recordScan({ dimension: 'overworld', pos: [0.5, 64, 0.5], blocks: [{ name: 'iron_ore', pos: [3, 32, 3] }], at: clock });
  memory.markLandmarkVerified('overworld:furnace:3,64,3', clock);
  memory.recordNavFailure({ dest: [40, 64, 40], reason: 'path_not_found', at: clock });
  memory.noteLifecycle('dimension_changed', { dimension: 'the_nether', at: clock });
  const json = JSON.parse(JSON.stringify(memory.snapshot()));
  clock += 200000; // samples TTL expires; durable state must survive
  const restored = createJevMemory({ now, snapshot: json });
  const state = restored.getState();
  assert.equal(state.lifecycleGen, 1);
  assert.ok(state.landmarkState.get('overworld:furnace:3,64,3').needsRecheck);
  assert.deepEqual(state.navFailureCounts, memory.getState().navFailureCounts);
  assert.deepEqual(restored.snapshot().visitedChunks, json.visitedChunks);
  assert.deepEqual(restored.snapshot().scannedChunks, json.scannedChunks);
  restored.recordSnapshot({ status: { pos: [0.5, 64, 0.5], dimension: 'overworld', health: 20 }, inventory: {}, at: clock });
  assert.ok(restored.summarizeWindow(1000, clock).revisit_ratio > 0, 'restored chunk memory must mark revisits');
});

test('jev memory without snapshot starts empty', async () => {
  const { createJevMemory } = await load();
  const memory = createJevMemory({ now: () => 0 });
  const snap = memory.snapshot();
  assert.equal(snap.schema, 1);
  assert.deepEqual(snap.visitedChunks, []);
  assert.equal(snap.lifecycleGen, 0);
});