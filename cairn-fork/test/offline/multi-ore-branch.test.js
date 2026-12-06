import assert from 'node:assert/strict';
import test from 'node:test';

const loadSightings = () => import('../../src/competition/task-engine/iron-sightings.js');
const loadExpedition = () => import('../../src/competition/task-engine/iron-expedition.js');
const loadLedger = () => import('../../src/competition/task-engine/plan-ledger.js');
const loadWork = () => import('../../src/competition/task-engine/plan-work.js');

test('the ore radar covers the diamond chain and maps every block to its product', async () => {
  const { ORE_BLOCKS, oreItemForBlock } = await loadSightings();
  for (const block of ['diamond_ore', 'deepslate_diamond_ore', 'lapis_ore', 'deepslate_lapis_ore',
    'redstone_ore', 'deepslate_redstone_ore', 'gold_ore', 'deepslate_gold_ore']) {
    assert.ok(ORE_BLOCKS.includes(block), `${block} must be in ORE_BLOCKS`);
  }
  assert.equal(oreItemForBlock('diamond_ore'), 'diamond');
  assert.equal(oreItemForBlock('minecraft:deepslate_diamond_ore'), 'diamond');
  assert.equal(oreItemForBlock('deepslate_lapis_ore'), 'lapis_lazuli');
  assert.equal(oreItemForBlock('deepslate_redstone_ore'), 'redstone');
  assert.equal(oreItemForBlock('deepslate_gold_ore'), 'raw_gold');
  assert.equal(oreItemForBlock('stone'), null);
});

test('branch layers stop at the right depth and allow a full diamond descent', async () => {
  const { branchTargetY, branchDescendLimit, BRANCH_DESCEND_LIMIT } = await loadExpedition();
  assert.equal(branchTargetY('raw_iron', { stone_pickaxe: 1 }), 16);
  assert.equal(branchTargetY('coal', { wooden_pickaxe: 1 }), 32);
  assert.equal(branchTargetY('lapis_lazuli', { stone_pickaxe: 1 }), 0);
  assert.equal(branchTargetY('raw_gold', { stone_pickaxe: 1 }), null);
  assert.equal(branchTargetY('diamond', { stone_pickaxe: 1 }), null);
  assert.equal(branchTargetY('diamond', { iron_pickaxe: 1 }), -59);
  assert.equal(branchTargetY('redstone', { iron_pickaxe: 1 }), -59);
  assert.equal(branchDescendLimit(70, -59), 161);
  assert.equal(branchDescendLimit(64, 16), 80);
});

test('ironTierPickaxeUses sums every iron-tier pickaxe and honours real inventory details', async () => {
  const { ironTierPickaxeUses, pickaxeDurabilityKnown } = await loadExpedition();
  const worn = [
    { name: 'iron_pickaxe', count: 1, durability_used: 29 },
    { name: 'iron_pickaxe', count: 1, durability_used: 0 },
  ];
  assert.equal(ironTierPickaxeUses(worn), 471, 'two half-worn pickaxes are 471 uses together');
  assert.equal(pickaxeDurabilityKnown(worn), true);
  assert.equal(ironTierPickaxeUses([{ name: 'iron_pickaxe', count: 1, durability_used: 250 }]), 0,
    'a fully used pickaxe is known to provide no uses');
  assert.equal(ironTierPickaxeUses([{ name: 'stone_pickaxe', count: 1, durability_used: 0 }]), 0,
    'stone pickaxes never count toward the iron-tier budget');
  assert.equal(pickaxeDurabilityKnown([{ name: 'stone_pickaxe', count: 1 }]), false,
    'a count-only snapshot is not evidence of iron durability');
});

test('pickOreSighting only accepts the requested item and skips blocked or stale sightings', async () => {
  const { pickOreSighting } = await loadSightings();
  const pos = [0.5, 70, 0.5];
  const sighting = (name, x, at = 9000, extra = {}) => ({ key: `overworld:${x},10,0`, dimension: 'overworld',
    name, pos: [x, 10, 0], at, ...extra });
  const sightings = [sighting('iron_ore', 1), sighting('diamond_ore', 2),
    sighting('deepslate_diamond_ore', 32, 9000, { blockedUntil: 20000 })];
  const diamond = pickOreSighting(sightings, { item: 'diamond', pos, dimension: 'overworld', now: 10000 });
  assert.equal(diamond?.name, 'diamond_ore');
  const iron = pickOreSighting(sightings, { item: 'raw_iron', pos, dimension: 'overworld', now: 10000 });
  assert.equal(iron?.name, 'iron_ore');
  assert.equal(pickOreSighting(sightings, { item: 'diamond', pos, dimension: 'overworld', now: 400000 }), null);
});

test('taskCandidates merges scan.ore and attaches an independent materialGoal to a nearby ore', async () => {
  const { taskCandidates } = await loadWork();
  const { createPlanLedger, parseGoal } = await loadLedger();
  const ledger = createPlanLedger({ finalGoal: 'diamond:4', now: () => 1000 });
  const world = { status: { dimension: 'overworld', pos: [0.5, 40, 0.5] },
    inventory: { iron_pickaxe: 1 }, equipped: new Set(), at: 1000 };
  const scan = { blocks: [], entities: [], ore: [
    { name: 'diamond_ore', pos: [3, 40, 0] },
    { name: 'deepslate_lapis_ore', pos: [2, 40, 1] },
    { name: 'diamond_ore', pos: [11, 40, 0] },
  ] };
  const candidates = taskCandidates(parseGoal('diamond:4'), world, { blocks: [] }, scan, ledger,
    { diamond: 4, lapis_lazuli: 4 });
  const diamond = candidates.find(candidate => candidate.opportunistic && candidate.name === 'diamond_ore');
  assert.ok(diamond, JSON.stringify(candidates));
  assert.deepEqual(diamond.materialGoal, { kind: 'item', item: 'diamond', quantity: 1, key: 'diamond:1' });
  const lapis = candidates.find(candidate => candidate.name === 'deepslate_lapis_ore');
  assert.equal(lapis.materialGoal.item, 'lapis_lazuli');
  assert.equal(candidates.some(candidate => candidate.pos?.[0] === 11), false,
    'a diamond nine blocks away is not an opportunistic detour');
});

function castFixture({ convert = true, recover = true } = {}) {
  const blocks = new Map([
    ['2,60,0', 'lava'], ['1,60,0', 'air'], ['0,60,0', 'air'],
    ['2,59,0', 'stone'], ['1,59,0', 'stone'], ['0,59,0', 'stone'],
  ]);
  const at = pos => blocks.get(pos.join(',')) ?? (pos[1] < 60 ? 'stone' : 'air');
  const actions = { calls: [], async call(route, body) {
    this.calls.push([route, body]);
    const cell = [Math.round(body.x), body.y, Math.round(body.z)];
    if (route === 'interact' && body.item === 'water_bucket') {
      blocks.set(cell.join(','), 'water');
      if (convert) blocks.set('2,60,0', 'obsidian');
      return { target: [body.x, body.y, body.z], used: { water_bucket: 1 } };
    }
    if (route === 'interact' && body.item === 'bucket') {
      if (!recover) throw Object.assign(new Error('cannot_interact'), { code: 'cannot_interact' });
      const was = blocks.get(cell.join(','));
      if (was === 'water') blocks.set(cell.join(','), 'air');
      return { gained: { water_bucket: 1 } };
    }
    throw new Error(`unexpected action ${route}`);
  } };
  const client = { async call(route, body) {
    if (route === 'get_block') {
      const name = at(body.pos);
      return { name, properties: name === 'lava' ? { level: 0 } : {}, diggable: name !== 'air' };
    }
    if (route === 'find_blocks') return { blocks: [] };
    throw new Error(`unexpected route ${route}`);
  } };
  const world = { status: { dimension: 'overworld', pos: [0.5, 60, 0.5] },
    inventory: { diamond_pickaxe: 1, water_bucket: 1, bucket: 0 }, equipped: new Set() };
  return { blocks, actions, client, world };
}

const castOperations = async fixture => {
  const { createMainlineOperations } = await import('../../src/competition/task-engine/mainline-operations.js');
  const { createPlanLedger, parseGoal } = await loadLedger();
  const ledger = createPlanLedger({ finalGoal: 'obsidian:1', now: () => 1000 });
  const operations = createMainlineOperations({ client: fixture.client, actions: fixture.actions,
    ledger, world: fixture.world, signal: new AbortController().signal, now: () => 1000 });
  return { operations, goal: parseGoal('obsidian:1'), ledger };
};

test('cast_obsidian pours into a supported cell and collects the water from the receipt target', async () => {
  const fixture = castFixture();
  const { operations, goal } = await castOperations(fixture);
  const scan = { blocks: [{ name: 'lava', pos: [2, 60, 0] }], entities: [] };
  const candidate = await operations.next(goal, { blocks: ['obsidian', 'lava'] }, scan);
  assert.equal(candidate?.type, 'cast_obsidian');
  assert.deepEqual(candidate.lavaPos, [2, 60, 0]);
  assert.deepEqual(candidate.waterPos, [1, 60, 0]);
  await operations.execute(candidate);
  assert.equal(fixture.blocks.get('2,60,0'), 'obsidian');
  assert.equal(fixture.blocks.get('1,60,0'), 'air', 'the water source is collected again');
  const interacted = fixture.actions.calls.map(([, body]) => body.item);
  assert.deepEqual(interacted, ['water_bucket', 'bucket']);
});

test('a pour that does not convert still recovers the water and blacklists the lava cell', async () => {
  const fixture = castFixture({ convert: false });
  const { operations, goal } = await castOperations(fixture);
  const scan = { blocks: [{ name: 'lava', pos: [2, 60, 0] }], entities: [] };
  const candidate = await operations.next(goal, { blocks: ['obsidian', 'lava'] }, scan);
  await assert.rejects(() => operations.execute(candidate), { message: 'obsidian_cast_unconfirmed' });
  assert.equal(fixture.blocks.get('1,60,0'), 'air');
  assert.deepEqual(fixture.actions.calls.map(([, body]) => body.item), ['water_bucket', 'bucket']);
  assert.equal(await operations.next(goal, { blocks: ['obsidian', 'lava'] }, scan), null,
    'the unconfirmed lava source must not be retried');
});

test('a failed recovery is bounded and never loops the cast', async () => {
  const fixture = castFixture({ recover: false });
  const { operations, goal } = await castOperations(fixture);
  const scan = { blocks: [{ name: 'lava', pos: [2, 60, 0] }], entities: [] };
  const candidate = await operations.next(goal, { blocks: ['obsidian', 'lava'] }, scan);
  await operations.execute(candidate);
  const collects = fixture.actions.calls.filter(([, body]) => body.item === 'bucket');
  assert.equal(collects.length, 2, 'water recovery retries are bounded');
  assert.equal(await operations.next(goal, { blocks: ['obsidian', 'lava'] }, scan), null);
});

test('a blocked ore sighting hides the same block from the ordinary gather menu', async () => {
  const { taskCandidates } = await loadWork();
  const { createPlanLedger, parseGoal } = await loadLedger();
  const ledger = createPlanLedger({ finalGoal: 'diamond:1', now: () => 1000 });
  const key = 'overworld:3,40,0';
  ledger.recordOreSighting({ key, dimension: 'overworld', name: 'diamond_ore', pos: [3, 40, 0], at: 1000 });
  const world = { status: { dimension: 'overworld', pos: [0.5, 40, 0.5] },
    inventory: { iron_pickaxe: 1 }, equipped: new Set(), at: 1000 };
  const scan = { blocks: [{ name: 'diamond_ore', pos: [3, 40, 0] }], entities: [] };
  const goal = parseGoal('diamond:1');
  const work = { blocks: ['diamond_ore'] };
  assert.ok(taskCandidates(goal, world, work, scan, ledger)
    .some(candidate => candidate.kind === 'gather'), 'the unblocked ore is offered');
  ledger.blockOreSighting(key, 300000);
  assert.equal(taskCandidates(goal, world, work, scan, ledger)
    .some(candidate => candidate.kind === 'gather'), false,
  'the blocked sighting must also hide the ordinary gather candidate');
  world.at = 301001;
  assert.ok(taskCandidates(goal, world, work, scan, ledger)
    .some(candidate => candidate.kind === 'gather'), 'the cooldown lapses');
});
