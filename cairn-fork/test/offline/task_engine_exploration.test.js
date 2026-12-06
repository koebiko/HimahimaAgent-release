import test from 'node:test';
import assert from 'node:assert/strict';
import { createTaskFacts } from '../../src/competition/task-engine/facts.js';
import { resolveTask } from '../../src/competition/task-engine/resolver.js';
import { createDecisionCoordinator } from '../../src/competition/task-engine/decision/index.js';
import { decisionFixture } from '../acceptance/task-engine/helpers.js';

const origin = { x: 0, y: 64, z: 0, dimension: 'minecraft:overworld' };
function resolve(observations, position = origin) {
  return resolveTask({ goal: { id: 'wood', output: { item: 'oak_log', count: 1 }, requirements: {} },
    facts: { ...createTaskFacts({ now: () => 1 }), inventory: {}, position, observations } });
}
const empty = radius => ({ query: 'find_blocks', queryKey: `find_blocks:oak_log:${radius}:64`,
  outcome: 'known', origin: { pos: [0, 64, 0], dimension: origin.dimension } });

test('resource search uses one broad category query and a new region starts a fresh search', () => {
  const first = resolve([]);
  assert.equal(first.leaf.radius, 64);
  assert.ok(first.leaf.types.includes('oak_log'));
  const observations = [{ ...empty(64), types: first.leaf.types,
    queryKey: `find_blocks:${[...first.leaf.types].sort().join(',')}:64:64` }];
  assert.equal(resolve(observations).reason, 'resource_search_exhausted');
  assert.equal(resolve(observations, { ...origin, x: 32 }).leaf.radius, 64);
});

test('unknown resource search stays unknown instead of triggering exploration', () => {
  const first = resolve([]).leaf;
  assert.equal(resolve([{ ...empty(64), queryKey: `find_blocks:${[...first.types].sort().join(',')}:64:64`, outcome: 'unknown' }]).status, 'unknown');
});

test('verified empty search triggers a real model decision through the coordinator', async () => {
  const env = decisionFixture();
  const coordinator = createDecisionCoordinator(env.options);
  const result = await coordinator.evaluate({ cycleId: 'explore:1', signals: {
    exploration: { searchExhausted: true, knownEmpty: true, hasLegalCandidates: true } } });
  assert.equal(result.status, 'applied');
  assert.equal(env.sent.length, 1);
  assert.equal(env.sent[0].context.kind, 'exception_replan');
  const unknown = decisionFixture();
  await createDecisionCoordinator(unknown.options).evaluate({ cycleId: 'unknown', signals: {
    exploration: { searchExhausted: true, knownEmpty: false, hasLegalCandidates: true } } });
  assert.equal(unknown.sent.length, 0);
});
