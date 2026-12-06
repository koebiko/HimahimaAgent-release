import test from 'node:test';
import assert from 'node:assert/strict';
import { nextExplorationStep, recordExplorationStep } from '../../src/competition/task-engine/exploration.js';

test('exploration maintains a distant destination across segments and extends beyond 512 blocks', () => {
  const state = {}; let position = { x: 0, y: 64, z: 0, dimension: 'minecraft:overworld' };
  for (let i = 0; i < 30; i++) {
    const step = nextExplorationStep(state, position);
    assert.ok(Math.hypot(step.destination[0] - position.x, step.destination[2] - position.z) >= 24);
    assert.equal(step.body.y, undefined, 'terrain height must be chosen by horizontal pathfinding');
    const after = { ...position, x: step.body.x, z: step.body.z, y: 64 + (i % 3) };
    recordExplorationStep(state, position, after, true); position = after;
  }
  assert.ok(Math.hypot(position.x, position.z) > 512);
});
test('a blocked segment selects another direction without forbidding backtracking', () => {
  const state = {}, p = { x: 0, y: 64, z: 0, dimension: 'minecraft:overworld' };
  const first = nextExplorationStep(state, p);
  recordExplorationStep(state, p, p, false);
  const second = nextExplorationStep(state, p);
  assert.notDeepEqual(first.destination, second.destination);
  assert.equal(state.failedSegments, 1);
});
