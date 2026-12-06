import assert from 'node:assert/strict';
import test from 'node:test';

const loadGraph = () => import('../../src/competition/task-engine/demand-graph.js');
const loadLedger = () => import('../../src/competition/task-engine/plan-ledger.js');

const world = (inventory, pos = [0.5, 64, 0.5], at = 1000) => ({
  status: { dimension: 'overworld', pos, alive: true },
  inventory,
  equipped: new Set(),
  at,
});
const ledgerFor = async (finalGoal = 'iron_pickaxe:1') => {
  const { createPlanLedger } = await loadLedger();
  return createPlanLedger({ finalGoal, now: () => 1000 });
};
const finalGoal = async (key = 'iron_pickaxe:1') => {
  const { parseGoal } = await loadLedger();
  return parseGoal(key);
};

test('missing ore is demanded before a furnace', async () => {
  const { nextDemand } = await loadGraph();
  const result = nextDemand(await finalGoal(), world({ stone_pickaxe: 1 }), await ledgerFor());
  assert.equal(result?.goal.item, 'raw_iron');
  assert.ok(result.path.includes('iron_ingot:3'), `path was ${result.path.join(' -> ')}`);
  assert.equal(result.strategy.kind, 'mine');
  assert.deepEqual(result.strategy.blocks, ['iron_ore', 'deepslate_iron_ore']);
});

test('ore in the bag leaves the wood/furnace chain as the next demand', async () => {
  const { nextDemand } = await loadGraph();
  const result = nextDemand(await finalGoal(),
    world({ stone_pickaxe: 1, raw_iron: 3, coal: 3, cobblestone: 8 }), await ledgerFor());
  assert.equal(result?.goal.item, 'oak_log');
  assert.ok(result.path.includes('furnace:1'), `path was ${result.path.join(' -> ')}`);
  assert.equal(result.strategy.kind, 'gather');
  assert.deepEqual(result.strategy.blocks, ['oak_log']);
});

test('a placed furnace and fuel make the smelt itself the demand', async () => {
  const { nextDemand } = await loadGraph();
  const ledger = await ledgerFor();
  ledger.facilities.set('overworld:1,64,0', { id: 'overworld:1,64,0', type: 'furnace',
    dimension: 'overworld', pos: [1, 64, 0], state: 'idle' });
  const result = nextDemand(await finalGoal(),
    world({ stone_pickaxe: 1, raw_iron: 3, coal: 3, furnace: 1 }), ledger);
  assert.equal(result?.goal.item, 'iron_ingot');
  assert.equal(result.strategy.kind, 'station');
  assert.equal(result.strategy.station.op, 'load_furnace');
});

test('losing a satisfied prerequisite re-enters it', async () => {
  const { nextDemand } = await loadGraph();
  const root = await finalGoal();
  const ready = nextDemand(root, world({ stone_pickaxe: 1, raw_iron: 3, coal: 3, furnace: 1 }), await ledgerFor());
  assert.equal(ready?.goal.item, 'iron_ingot', 'a carried furnace must not hide the place step');
  assert.equal(ready.strategy.kind, 'station');
  assert.equal(ready.strategy.station.op, 'place');

  const lost = nextDemand(root, world({ stone_pickaxe: 1, coal: 3, furnace: 1 }), await ledgerFor());
  assert.equal(lost?.goal.item, 'raw_iron', 'losing the ore must re-enter the ore demand');
});

test('a satisfied root returns null', async () => {
  const { nextDemand } = await loadGraph();
  assert.equal(nextDemand(await finalGoal(), world({ iron_pickaxe: 1 }), await ledgerFor()), null);
});

test('a burning furnace is a wait, not blocked', async () => {
  const { nextDemand } = await loadGraph();
  const ledger = await ledgerFor();
  ledger.facilities.set('overworld:1,64,0', { id: 'overworld:1,64,0', type: 'furnace',
    dimension: 'overworld', pos: [1, 64, 0], state: 'burning', output: 'iron_ingot', checkAt: 2000 });
  const result = nextDemand(await finalGoal(), world({ stone_pickaxe: 1 }), ledger);
  assert.equal(result?.goal.item, 'iron_ingot');
  assert.equal(result.strategy.kind, 'wait');
  assert.equal(result.strategy.until, 2000);
});

test('a wood leaf carries surfaceY for the explore anchor', async () => {
  const { nextDemand } = await loadGraph();
  const underground = world({ stone_pickaxe: 1, raw_iron: 3, coal: 3, cobblestone: 8 }, [0.5, 12, 0.5]);
  const fromOption = nextDemand(await finalGoal(), underground, await ledgerFor(), { surfaceY: 64 });
  assert.equal(fromOption?.goal.item, 'oak_log');
  assert.equal(fromOption.strategy.surfaceY, 64);

  const ledger = await ledgerFor();
  ledger.recordSafePosition('overworld', [0.5, 70, 0.5]);
  const fromLedger = nextDemand(await finalGoal(), underground, ledger);
  assert.equal(fromLedger?.goal.item, 'oak_log');
  assert.equal(fromLedger.strategy.surfaceY, 70);
});

test('the furnace is demanded before fuel when the ore is ready', async () => {
  const { nextDemand } = await loadGraph();
  const result = nextDemand(await finalGoal(),
    world({ stone_pickaxe: 1, raw_iron: 3, cobblestone: 8 }), await ledgerFor());
  assert.ok(result.path.includes('furnace:1'), `path was ${result.path.join(' -> ')}`);
  assert.equal(result.path.some(key => key.startsWith('coal:')), false,
    'a missing furnace must be built before the graph hunts fuel');

  const ledger = await ledgerFor();
  ledger.landmarks.set('overworld:crafting_table', [[1, 64, 1]]);
  const placed = nextDemand(await finalGoal(),
    world({ stone_pickaxe: 1, raw_iron: 3, cobblestone: 8 }), ledger);
  assert.equal(placed?.goal.item, 'furnace');
  assert.equal(placed.strategy.kind, 'station');
});

// f13fe302 smoke: with stone tools, three raw iron and coal but no stone in the bag, the
// furnace recipe alternatives ranked blackstone (nether-only) first; the agent then explored
// the overworld for blackstone for four minutes instead of mining cobblestone under its feet.
test('a furnace craft prefers the material native to the current dimension', async () => {
  const { nextDemand } = await loadGraph();
  const inventory = { stone_pickaxe: 1, raw_iron: 3, coal: 3 };
  const ledger = await ledgerFor();
  ledger.landmarks.set('overworld:crafting_table', [[1, 64, 0]]);
  const overworld = nextDemand(await finalGoal(), world(inventory), ledger);
  assert.equal(overworld?.goal.item, 'cobblestone',
    `overworld furnace must ask for cobblestone, got ${overworld?.goal.key} via ${overworld?.path.join(' -> ')}`);
  assert.equal(overworld.strategy.kind, 'mine');
  assert.deepEqual(overworld.strategy.blocks, ['stone']);
  assert.ok(overworld.path.includes('furnace:1'), `path was ${overworld.path.join(' -> ')}`);

  const netherLedger = await ledgerFor();
  netherLedger.landmarks.set('the_nether:crafting_table', [[1, 64, 0]]);
  const nether = nextDemand(await finalGoal(),
    { ...world(inventory), status: { dimension: 'the_nether', pos: [0.5, 64, 0.5], alive: true } }, netherLedger);
  assert.equal(nether?.goal.item, 'blackstone',
    `nether furnace must ask for blackstone, got ${nether?.goal.key} via ${nether?.path.join(' -> ')}`);
  assert.deepEqual(nether.strategy.blocks, ['blackstone']);
});

const loadWork = () => import('../../src/competition/task-engine/plan-work.js');

test('the diamond rush kit orders iron pickaxe, iron boots and diamond boots before stage B', async () => {
  const { inspectWork } = await loadWork();
  const { createPlanLedger } = await loadLedger();
  const ledger = createPlanLedger({ finalGoal: 'kit:underground_diamond',
    stages: ['kit:diamond_boots_rush'], now: () => 1000 });
  const work = inspectWork(ledger.final, world({}), ledger);
  assert.deepEqual(work.needs, ['iron_pickaxe:1', 'iron_boots:1', 'diamond_boots:1',
    'lava_bucket:1', 'diamond_pickaxe:1', 'obsidian:1']);
  assert.equal(ledger.final.key, 'kit:underground_diamond');
  assert.equal(ledger.active.key, 'kit:diamond_boots_rush');
});

test('four diamonds are spent on diamond boots before a diamond pickaxe', async () => {
  const { nextDemand } = await loadGraph();
  const { createPlanLedger } = await loadLedger();
  const ledger = createPlanLedger({ finalGoal: 'kit:underground_diamond',
    stages: ['kit:diamond_boots_rush'], now: () => 1000 });
  ledger.landmarks.set('overworld:crafting_table', [[1, 64, 0]]);
  const result = nextDemand(ledger.final,
    { ...world({ iron_pickaxe: 1, iron_boots: 1, diamond: 4 }), equipped: new Set(['iron_boots']) }, ledger);
  assert.ok(result.path.includes('diamond_boots:1'), `path ${result.path.join(' -> ')}`);
  assert.equal(result.path.includes('diamond_pickaxe:1'), false,
    'the 3-diamond pickaxe must wait for stage B');
  assert.equal(result.goal.item, 'diamond_boots');
  assert.equal(result.strategy.kind, 'station');
  assert.equal(result.strategy.station.op, 'craft');
});

test('a crafted but unequipped kit piece is equipped before the next missing stage item', async () => {
  const { nextDemand } = await loadGraph();
  const { createPlanLedger } = await loadLedger();
  const ledger = createPlanLedger({ finalGoal: 'kit:underground_diamond',
    stages: ['kit:diamond_boots_rush'], now: () => 1000 });
  const result = nextDemand(ledger.final, world({ iron_pickaxe: 1, iron_boots: 1, diamond: 4 }), ledger);
  assert.equal(result.strategy.kind, 'station');
  assert.equal(result.strategy.station.op, 'equip');
  assert.equal(result.strategy.station.item, 'iron_boots');
});

test('opportunistic ore needs cap companion ores and respect the pickaxe tier', async () => {
  const { createPlanLedger, opportunisticOreNeeds } = await loadLedger();
  const ledger = createPlanLedger({ finalGoal: 'kit:underground_diamond',
    stages: ['kit:diamond_boots_rush'], now: () => 1000 });
  const stone = opportunisticOreNeeds(ledger.final, world({ stone_pickaxe: 1 }), ledger);
  assert.ok(stone.raw_iron > 0);
  assert.equal(stone.lapis_lazuli, 4);
  assert.equal(stone.coal, 16);
  assert.equal(stone.diamond, undefined, 'a stone pickaxe cannot mine diamond ore');
  assert.equal(stone.redstone, undefined);
  assert.equal(stone.raw_gold, undefined);

  const iron = opportunisticOreNeeds(ledger.final,
    world({ iron_pickaxe: 1, coal: 16, lapis_lazuli: 4, diamond: 2 }), ledger);
  assert.equal(iron.coal, undefined);
  assert.equal(iron.lapis_lazuli, undefined);
  assert.equal(iron.diamond, 2);
  assert.equal(iron.redstone, 4);
});

test('opportunistic diamonds follow the active stage: four for boots, then three for the pickaxe', async () => {
  const { createPlanLedger, opportunisticOreNeeds } = await loadLedger();
  const ledger = createPlanLedger({ finalGoal: 'kit:underground_diamond',
    stages: ['kit:diamond_boots_rush'], now: () => 1000 });
  const stageA = opportunisticOreNeeds(ledger.final, world({ iron_pickaxe: 1 }), ledger);
  assert.equal(stageA.diamond, 4, 'the pickaxe diamonds wait for stage B');
  const completed = world({ iron_pickaxe: 1, iron_boots: 1, diamond_boots: 1 });
  completed.equipped = new Set(['iron_boots', 'diamond_boots']);
  ledger.observe(completed);
  assert.equal(ledger.active.key, 'kit:underground_diamond');
  const stageB = opportunisticOreNeeds(ledger.final, completed, ledger);
  assert.equal(stageB.diamond, 3, 'stage B needs the three-diamond pickaxe');
});
// Night underground (night-1 / random-2 baselines): the remembered surface table at
// [68,71,-92] / [130,66,14] is invisible to the demand graph unless the night view admits it.
const nightWorld = (inventory, pos) => {
  const view = world(inventory, pos);
  view.nightWorkstationPositions = new Set();
  return view;
};

test('a night underground sword places its own table instead of using the surface landmark', async () => {
  const { parseGoal } = await loadLedger();
  const { inspectWork } = await loadWork();
  const sword = { ...parseGoal('wooden_sword:1'), source: 'tool_gate', method: 'surface_gather' };
  const ledger = await ledgerFor();
  ledger.landmarks.set('overworld:crafting_table', [[68, 71, -92]]);
  const night = nightWorld({ crafting_table: 1, spruce_planks: 4, stick: 9 }, [90.5, 56, -94.4]);
  assert.deepEqual(inspectWork(sword, night, ledger).station,
    { op: 'place', item: 'crafting_table' });
  // Daylight keeps the remembered table: the same recipe becomes a station craft.
  const day = world({ crafting_table: 1, spruce_planks: 4, stick: 9 }, [90.5, 56, -94.4]);
  assert.deepEqual(inspectWork(sword, day, ledger).station,
    { op: 'craft', item: 'wooden_sword', quantity: 1, pos: [68, 71, -92] });
});

test('a night underground furnace demand builds planks and a table from logs', async () => {
  const { parseGoal } = await loadLedger();
  const { nextDemand } = await loadGraph();
  const ledger = await ledgerFor();
  ledger.landmarks.set('overworld:crafting_table', [[130, 66, 14]]);
  const night = nightWorld({ iron_pickaxe: 1, raw_iron: 3, cobblestone: 157, oak_log: 2, oak_planks: 1 },
    [135.5, 23, 10.6]);
  const demand = nextDemand(parseGoal('iron_ingot:3'), night, ledger);
  assert.equal(demand.goal.key, 'oak_planks:4');
  assert.deepEqual(demand.path, ['iron_ingot:3', 'furnace:1', 'oak_planks:4']);
  // An admitted underground table ends the same chain at the furnace station.
  const underground = nightWorld({ iron_pickaxe: 1, raw_iron: 3, cobblestone: 157, oak_log: 2, oak_planks: 1 },
    [135.5, 23, 10.6]);
  underground.nightWorkstationPositions.add('136,23,10');
  ledger.landmarks.set('overworld:crafting_table', [[130, 66, 14], [136, 23, 10]]);
  const near = nextDemand(parseGoal('iron_ingot:3'), underground, ledger);
  assert.equal(near.goal.key, 'furnace:1');
  assert.deepEqual(near.strategy.station.pos, [136, 23, 10]);
});

test('a night underground furnace is placed even when a surface furnace is burning', async () => {
  const { parseGoal } = await loadLedger();
  const { nextDemand } = await loadGraph();
  const ledger = await ledgerFor();
  ledger.facilities.set('overworld:130,66,14', {
    id: 'overworld:130,66,14', type: 'furnace', dimension: 'overworld', pos: [130, 66, 14],
    state: 'burning', output: 'iron_ingot', checkAt: 2000,
  });
  const night = nightWorld({ raw_iron: 3, coal: 3, furnace: 1 }, [135.5, 23, 10.6]);
  const demand = nextDemand(parseGoal('iron_ingot:3'), night, ledger);
  assert.deepEqual(demand.strategy.station, { op: 'place', item: 'furnace' });
});

test('a registered underground furnace receives the load and the surface one stays filtered', async () => {
  const { parseGoal } = await loadLedger();
  const { nextDemand } = await loadGraph();
  const ledger = await ledgerFor();
  ledger.facilities.set('overworld:130,66,14', {
    id: 'overworld:130,66,14', type: 'furnace', dimension: 'overworld', pos: [130, 66, 14],
    state: 'burning', output: 'iron_ingot', checkAt: 2000,
  });
  ledger.facilities.set('overworld:136,23,10', {
    id: 'overworld:136,23,10', type: 'furnace', dimension: 'overworld', pos: [136, 23, 10],
    state: 'idle', stock: [{ name: 'raw_iron', count: 3 }],
  });
  const night = nightWorld({ raw_iron: 3, coal: 3 }, [135.5, 23, 10.6]);
  night.nightWorkstationPositions.add('136,23,10');
  const demand = nextDemand(parseGoal('iron_ingot:3'), night, ledger);
  assert.equal(demand.strategy.station.op, 'load_furnace');
  assert.deepEqual(demand.strategy.station.pos, [136, 23, 10]);
});

test('dawn admits the surface burning furnace again for its due check', async () => {
  const { parseGoal } = await loadLedger();
  const { nextDemand } = await loadGraph();
  const ledger = await ledgerFor();
  ledger.facilities.set('overworld:130,66,14', {
    id: 'overworld:130,66,14', type: 'furnace', dimension: 'overworld', pos: [130, 66, 14],
    state: 'burning', output: 'iron_ingot', checkAt: 500,
  });
  const day = world({ raw_iron: 3, coal: 3 }, [135.5, 23, 10.6]);
  const demand = nextDemand(parseGoal('iron_ingot:3'), day, ledger);
  assert.equal(demand.strategy.station.op, 'check_furnace');
  assert.deepEqual(demand.strategy.station.pos, [130, 66, 14]);
});
