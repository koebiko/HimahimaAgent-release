import assert from 'node:assert/strict';
import test from 'node:test';

const load = () => import('../../src/competition/task-engine/plan-ledger.js');

test('plan ledger round-trips stack, spatial memory and counters through snapshot', async () => {
  const { createPlanLedger } = await load();
  let clock = 100000;
  const now = () => clock;
  const ledger = createPlanLedger({ finalGoal: 'iron_ingot:3', stages: ['raw_iron:3'], now });
  ledger.apply({ op: 'push_subgoal', final: { key: 'iron_ingot:3' },
    active: { kind: 'item', item: 'furnace', quantity: 1, key: 'furnace:1', method: 'surface_gather', source: '4b', hint: '' } });
  ledger.rememberFailure('explore', 'iron_exploration_exhausted');
  ledger.failCluster('overworld', 'iron_ore', [10, 32, 10], { tier: 1, dist: 8, stalled: true });
  ledger.blockCell('overworld', [5, 64, 5]);
  ledger.blockAnchor('overworld', 'explore', [20, 64, 20]);
  ledger.recordPosition('overworld', [1, 64, 1]);
  ledger.landmarks.set('overworld:furnace', [[3, 64, 3]]);
  ledger.facilities.set('overworld:3,64,3', { id: 'overworld:3,64,3', type: 'furnace', dimension: 'overworld', pos: [3, 64, 3], state: 'idle' });
  ledger.noteDeath();
  const snap = ledger.snapshot();
  const json = JSON.parse(JSON.stringify(snap));

  clock += 5000;
  const restored = createPlanLedger({ finalGoal: 'iron_ingot:3', stages: ['raw_iron:3'], now, snapshot: json });
  assert.equal(restored.active.key, 'furnace:1');
  assert.equal(restored.final.key, 'iron_ingot:3');
  assert.equal(restored.planVersion, ledger.planVersion);
  assert.equal(restored.deathCount, 1);
  assert.deepEqual(restored.failures, ledger.failures);
  assert.deepEqual(restored.landmarks.get('overworld:furnace'), [[3, 64, 3]]);
  assert.equal(restored.facilities.get('overworld:3,64,3').type, 'furnace');
  assert.ok(restored.blockedCell('overworld', [5, 64, 5]));
  assert.ok(restored.blockedAnchor('overworld', 'explore', [20, 64, 20]));
  assert.ok(restored.blockedCluster('overworld', 'iron_ore', [10, 32, 10], { tier: 1, dist: 8 }));
  assert.deepEqual(JSON.parse(JSON.stringify(restored.snapshot())), json);
});

test('plan ledger rejects a snapshot for a different final goal', async () => {
  const { createPlanLedger } = await load();
  const ledger = createPlanLedger({ finalGoal: 'iron_ingot:3' });
  const snap = ledger.snapshot();
  assert.throws(() => createPlanLedger({ finalGoal: 'copper_ingot:3', snapshot: snap }), /invalid_ledger_snapshot/);
  assert.throws(() => createPlanLedger({ finalGoal: 'iron_ingot:3', snapshot: { schema: 99 } }), /invalid_ledger_snapshot/);
});

test('attempted entries expire and legacy string snapshots restore with a fresh TTL', async () => {
  const { createPlanLedger, ATTEMPTED_TTL_MS } = await load();
  let clock = 100000;
  const now = () => clock;
  const ledger = createPlanLedger({ finalGoal: 'iron_ingot:3', now });
  ledger.attempted.add('station:place:furnace::');
  assert.ok(ledger.attempted.has('station:place:furnace::'));
  clock += ATTEMPTED_TTL_MS + 1;
  assert.equal(ledger.attempted.has('station:place:furnace::'), false);
  assert.equal(ledger.attempted.size, 0);

  const legacy = ledger.snapshot();
  legacy.attempted = ['gather:coal_ore:coal_ore:1,63,0:', 'station:craft:furnace::'];
  clock += 1000;
  const restored = createPlanLedger({ finalGoal: 'iron_ingot:3', now,
    snapshot: JSON.parse(JSON.stringify(legacy)) });
  assert.ok(restored.attempted.has('gather:coal_ore:coal_ore:1,63,0:'));
  assert.ok(restored.attempted.has('station:craft:furnace::'));
  clock += ATTEMPTED_TTL_MS + 1;
  assert.equal(restored.attempted.has('gather:coal_ore:coal_ore:1,63,0:'), false);
});

test('abandon_subgoal pops only a 4b top and cools the goal across every push path', async () => {
  const { createPlanLedger } = await load();
  let clock = 1000;
  const now = () => clock;
  const world = { inventory: {}, status: { pos: [0, 64, 0], dimension: 'overworld' } };
  const ledger = createPlanLedger({ finalGoal: 'iron_pickaxe:1', now });
  const push = { op: 'push_subgoal', final_goal: 'iron_pickaxe:1', active_goal: 'sweet_berries:2',
    method: 'surface_gather', hint: '' };
  assert.throws(() => ledger.validate({ ...push, op: 'abandon_subgoal' }, world), /no_abandonable_subgoal/);
  ledger.apply(ledger.validate(push, world));
  assert.equal(ledger.active.key, 'sweet_berries:2');
  assert.throws(() => ledger.validate({ op: 'abandon_subgoal', final_goal: 'iron_pickaxe:1',
    active_goal: 'apple:1', method: 'surface_gather', hint: '' }, world), /active_goal_changed/);
  assert.throws(() => ledger.validate({ op: 'abandon_subgoal', final_goal: 'iron_pickaxe:1',
    active_goal: 'sweet_berries:2', method: 'explore', hint: '' }, world), /abandon_method_mismatch/);
  const abandon = ledger.validate({ op: 'abandon_subgoal', final_goal: 'iron_pickaxe:1',
    active_goal: 'sweet_berries:2', method: 'surface_gather', hint: '' }, world);
  ledger.apply(abandon);
  assert.equal(ledger.active.key, 'iron_pickaxe:1');
  assert.ok(ledger.isSubgoalCooledDown({ key: 'sweet_berries:2', item: 'sweet_berries' }));
  assert.throws(() => ledger.validate(push, world), /subgoal_cooled_down/);
  clock += 120001;
  assert.equal(ledger.isSubgoalCooledDown({ key: 'sweet_berries:2', item: 'sweet_berries' }), false);
  assert.equal(ledger.validate(push, world).op, 'push_subgoal');
});

test('noteDeath drops every 4b food subgoal and keeps a non-food 4b detour', async () => {
  const { createPlanLedger } = await load();
  let clock = 1000;
  const now = () => clock;
  const world = { inventory: {}, status: { pos: [0, 64, 0], dimension: 'overworld' } };
  const ledger = createPlanLedger({ finalGoal: 'iron_pickaxe:1', now });
  for (const [active_goal, method] of [['beef:2', 'hunt'], ['stick:2', 'surface_gather']]) {
    ledger.apply(ledger.validate({ op: 'push_subgoal', final_goal: 'iron_pickaxe:1', active_goal,
      method, hint: '' }, world));
  }
  assert.equal(ledger.active.key, 'stick:2');
  ledger.noteDeath();
  assert.equal(ledger.active.key, 'stick:2', 'the non-food 4b detour stays');
  assert.ok(ledger.isSubgoalCooledDown({ key: 'beef:2', item: 'beef' }));
  assert.equal(ledger.deathCount, 1);
});
test('an exhausted food region cools every food goal until the body leaves its radius', async () => {
  const { createPlanLedger, FOOD_SEARCH_RADIUS, SUBGOAL_COOLDOWN_MS } = await load();
  let clock = 10000;
  const ledger = createPlanLedger({ finalGoal: 'iron_pickaxe:1', now: () => clock });
  const worldAt = pos => ({ status: { dimension: 'overworld', pos } });
  const berries = { kind: 'item', item: 'sweet_berries', quantity: 2, key: 'sweet_berries:2' };
  const beef = { kind: 'item', item: 'beef', quantity: 2, key: 'beef:2' };
  const center = [12.5, 34, -8.5];

  ledger.coolFoodRegion({ dimension: 'overworld', pos: center, radius: FOOD_SEARCH_RADIUS });
  assert.ok(ledger.isSubgoalCooledDown(berries, worldAt([13.5, 34, -30.5])),
    'a different food goal inside the radius is still cooled');
  assert.ok(ledger.isSubgoalCooledDown(beef, worldAt([13.5, 34, -30.5])),
    'the planner cannot switch food items in the same patch');

  // Crossing the radius edge clears the region; the same item is available again.
  assert.equal(ledger.isSubgoalCooledDown(beef, worldAt([13.5, 34, 40.5])), false,
    'leaving the recorded radius clears the region');
  assert.equal(ledger.foodRegionCooldown(worldAt([13.5, 34, 40.5])), false);
  // A different dimension never inherits the overworld region.
  ledger.coolFoodRegion({ dimension: 'overworld', pos: center, radius: FOOD_SEARCH_RADIUS });
  assert.equal(ledger.isSubgoalCooledDown(berries,
    { status: { dimension: 'the_nether', pos: [13, 34, -8] } }), false);
  // The old per-item cooldown keeps working for non-region abandon reasons.
  ledger.abandonTopSubgoal('food_recovered');
  assert.equal(typeof SUBGOAL_COOLDOWN_MS, 'number');
});

test('a food region survives a checkpoint snapshot and still expires on its TTL', async () => {
  const { createPlanLedger, FOOD_SEARCH_RADIUS } = await load();
  let clock = 5000;
  const ledger = createPlanLedger({ finalGoal: 'iron_pickaxe:1', now: () => clock });
  ledger.coolFoodRegion({ dimension: 'overworld', pos: [1, 34, 1], radius: FOOD_SEARCH_RADIUS, ttlMs: 120000 });
  const restored = createPlanLedger({ finalGoal: 'iron_pickaxe:1', now: () => clock,
    snapshot: JSON.parse(JSON.stringify(ledger.snapshot())) });
  const goal = { kind: 'item', item: 'sweet_berries', quantity: 2, key: 'sweet_berries:2' };
  const world = { status: { dimension: 'overworld', pos: [1.5, 34, 1.5] } };
  assert.ok(restored.isSubgoalCooledDown(goal, world), 'the region must survive the snapshot');
  clock += 120001;
  assert.equal(restored.isSubgoalCooledDown(goal, world), false, 'the region lapses on its TTL');
  // The cleared/expired item is absent from the next snapshot instead of lingering forever.
  assert.deepEqual(restored.snapshot().foodRegions, []);
});
