import assert from 'node:assert/strict';
import test from 'node:test';
import { findApiRoute, searchApiRoute } from '../../src/competition/task-engine/api-navigation.js';
import { navigationMaterial, selectNavigationMaterial } from '../../src/competition/task-engine/navigation-materials.js';

const key = point => point.join(',');
const scene = (blocks, inventory) => ({
  read: async pos => ({ name: blocks.get(key(pos)) ?? 'air', diggable: blocks.get(key(pos)) === 'bedrock' ? false : undefined }),
  inventory,
});

test('navigation materials use default full-block shapes and protect reserved stock', () => {
  for (const [category, names] of [
    ['stable', ['dirt', 'coarse_dirt', 'cobblestone', 'cobbled_deepslate', 'netherrack', 'blackstone',
      'andesite', 'stone_bricks', 'oak_log', 'oak_planks', 'glass', 'blue_stained_glass',
      'white_wool', 'red_terracotta', 'black_concrete']],
    ['falling', ['sand', 'red_sand', 'gravel', 'suspicious_sand', 'suspicious_gravel', 'pink_concrete_powder']],
    [null, ['bedrock', 'iron_ore', 'raw_iron_block', 'diamond_block', 'cut_copper', 'waxed_copper_block',
      'obsidian', 'crying_obsidian', 'redstone_block', 'crafting_table', 'observer', 'anvil',
      'stone_slab', 'stone_stairs', 'oak_fence', 'glass_pane', 'missing_block']],
  ]) for (const name of names) assert.equal(navigationMaterial(name), category, name);
  const inventory = { oak_planks: 2, gravel: 4, andesite: 1, dirt: 1, coarse_dirt: 1, cobblestone: 1 };
  assert.equal(selectNavigationMaterial(inventory, 'bridge'), 'coarse_dirt');
  assert.equal(selectNavigationMaterial(inventory, 'bridge',
    { coarse_dirt: 1, dirt: 1, andesite: 1, cobblestone: 1, oak_planks: 2 }), 'cobblestone');
  assert.equal(selectNavigationMaterial({ gravel: 1 }, 'bridge'), undefined);
  assert.equal(selectNavigationMaterial({ gravel: 1 }, 'step'), 'gravel');
});

test('API navigation plans bridge supports in order and refuses a route without enough blocks', async () => {
  const blocks = new Map([['0,63,0', 'stone'], ['3,63,0', 'stone']]);
  const options = { start: [0, 64, 0], goal: [3, 64, 0] };
  const route = await findApiRoute({ ...options, ...scene(blocks, { cobblestone: 2 }) });
  assert.deepEqual(route.map(step => step.place).filter(Boolean), [[1, 63, 0], [2, 63, 0]]);
  assert.equal(await findApiRoute({ ...options, ...scene(blocks, { cobblestone: 1 }) }), null);
});

test('API navigation finds a lateral water exit even when the direct shore face is blocked', async () => {
  const blocks = new Map([
    ['0,63,0', 'stone'], ['1,63,0', 'water'], ['1,62,0', 'water'],
    ['2,63,0', 'water'], ['2,62,0', 'water'], ['3,64,0', 'bedrock'], ['3,65,0', 'bedrock'],
    ['2,63,1', 'water'], ['2,62,1', 'water'], ['3,63,1', 'stone'],
  ]);
  const route = await findApiRoute({ start: [0, 64, 0], goal: [3, 64, 1], ...scene(blocks, {}) });
  assert.deepEqual(route.map(step => step.mode), ['swim', 'swim', 'swim', 'shore']);
  assert.deepEqual(route.at(-1).pos, [3, 64, 1]);
});

test('API navigation can cut reachable mixed body blocks without cutting a protected wall', async () => {
  const blocks = new Map([
    ['0,63,0', 'stone'], ['1,63,0', 'stone'], ['2,63,0', 'stone'],
    ['1,64,0', 'dirt'], ['1,65,0', 'stone'], ['1,66,0', 'bedrock'],
  ]);
  const options = { start: [0, 64, 0], goal: [2, 64, 0] };
  const tools = { stone_pickaxe: 1, stone_shovel: 1 };
  const route = await findApiRoute({ ...options, ...scene(blocks, tools) });
  assert.deepEqual(route[0].cuts, [[1, 65, 0], [1, 64, 0]]);
  blocks.set('1,65,0', 'bedrock');
  assert.equal(await findApiRoute({ ...options, ...scene(blocks, tools) }), null);
});

test('API bridge search rejects gravity blocks and protects reserved planks', async () => {
  const blocks = new Map([['0,63,0', 'stone'], ['3,63,0', 'stone']]);
  const options = { start: [0, 64, 0], goal: [3, 64, 0],
    reservations: { cobblestone: 2, oak_planks: 2 } };
  assert.equal(await findApiRoute({ ...options, ...scene(blocks, { cobblestone: 1, gravel: 2, oak_planks: 2 }) }), null);
  assert.equal((await findApiRoute({ ...options, ...scene(blocks, { cobblestone: 2 }) })).length, 3);
});

test('API navigation applies method permissions and reaches a solid target from an adjacent stand', async () => {
  const blocks = new Map([['0,63,0', 'stone'], ['1,63,0', 'stone'], ['2,64,0', 'iron_ore']]);
  const inventory = { stone_pickaxe: 1, cobblestone: 8 };
  const options = { start: [0, 64, 0], goal: [2, 64, 0], ...scene(blocks, inventory), rules: {} };
  assert.deepEqual((await findApiRoute({ ...options, range: 1 })).map(step => step.pos), [[1, 64, 0]]);
  blocks.delete('1,63,0');
  blocks.set('2,63,0', 'stone');
  blocks.delete('2,64,0');
  assert.equal(await findApiRoute(options), null);
});

test('API stair search permits a supported ascent and a three-block descending cut', async () => {
  const blocks = new Map([['0,63,0', 'stone'], ['1,63,0', 'stone']]);
  const inventory = { gravel: 1, stone_pickaxe: 1 };
  const options = { start: [0, 64, 0], ...scene(blocks, inventory) };
  const up = await findApiRoute({ ...options, goal: [1, 65, 0], rules: { place: true } });
  assert.deepEqual(up[0].place, [1, 64, 0]);
  for (const y of [62, 63, 64, 65]) blocks.set(`1,${y},0`, 'stone');
  const down = await findApiRoute({ ...options, goal: [1, 63, 0], rules: { edit: 'mine', descend: true } });
  assert.deepEqual(down[0].cuts, [[1, 65, 0], [1, 64, 0], [1, 63, 0]]);
});

test('route search distinguishes a usable detour from incomplete search', async () => {
  const blocks = new Map([['0,63,0', 'stone'], ['2,63,0', 'stone'],
    ['0,63,1', 'stone'], ['1,63,1', 'stone'], ['2,63,1', 'stone']]);
  const options = { start: [0, 64, 0], goal: [2, 64, 0], ...scene(blocks, {}) };
  const detour = await searchApiRoute(options);
  assert.equal(detour.status, 'found');
  assert.equal(detour.route.length, 4);
  assert.ok(detour.route.every(step => !step.place));
  assert.deepEqual(await searchApiRoute({ ...options, maxNodes: 1 }), { status: 'search_exhausted' });
});

test('general navigation cuts an ascending stair and selects tools from block metadata', async () => {
  const blocks = new Map([
    ['0,63,0', 'stone'], ['0,66,0', 'sandstone'],
    ['1,64,0', 'stone'], ['1,65,0', 'iron_ore'], ['1,66,0', 'oak_log'],
  ]);
  const options = { start: [0, 64, 0], goal: [1, 65, 0],
    ...scene(blocks, { stone_pickaxe: 1, stone_axe: 1 }), allowed: pos => pos[0] === 1 && pos[1] === 65 };
  const route = await findApiRoute(options);
  assert.deepEqual(route[0].cuts, [[0, 66, 0], [1, 66, 0], [1, 65, 0]]);
  blocks.set('1,67,0', 'water');
  assert.equal(await findApiRoute(options), null);
});

test('retreat bridging can place consecutive stable supports across a wide gap', async () => {
  const { RETREAT_NAVIGATION } = await import('../../src/competition/task-engine/api-navigation.js');
  const blocks = new Map([['0,63,0', 'stone'], ['4,63,0', 'stone']]);
  const options = { start: [0, 64, 0], goal: [4, 64, 0],
    rules: { ...RETREAT_NAVIGATION, knownLanding: false } };
  const route = await findApiRoute({ ...options, ...scene(blocks, { cobblestone: 3 }) });
  assert.deepEqual(route.map(step => step.place).filter(Boolean),
    [[1, 63, 0], [2, 63, 0], [3, 63, 0]]);
  assert.equal(await findApiRoute({ ...options, ...scene(blocks, { cobblestone: 2 }) }), null,
    'two supports cannot cross three gaps');
  assert.equal(await findApiRoute({ ...options, ...scene(blocks, { gravel: 3 }) }), null,
    'falling blocks never support a strict retreat bridge');
});

test('a column of falling gravel is cleared before taking a step', async () => {
  const { navigateApiSegment } = await import('../../src/competition/task-engine/api-navigation.js');
  const status = { pos: [0.5, 64, 0.5], alive: true, ready: true, on_ground: true, dimension: 'overworld' };
  let gravel = 2;
  const actions = [];
  const result = await navigateApiSegment({
    destination: [1.5, 64, 0.5], remaining: () => 3000,
    async read(route, args) {
      if (route === 'status') return { ...status };
      if (route === 'inventory') return { items: [{ name: 'stone_shovel', count: 1 }] };
      const [x, y, z] = args.pos;
      const name = z !== 0 || y < 64 ? 'bedrock' : x === 1 && y === 64 && gravel ? 'gravel' : 'air';
      return { name };
    },
    async act(route, body) {
      actions.push(route);
      if (route === 'dig') {
        assert.deepEqual(body.pos, [1, 64, 0]);
        gravel--;
      } else if (route === 'control') status.pos = [1.5, 64, 0.5];
    },
    allowed: pos => pos.join(',') === '1,64,0',
  });
  assert.equal(result.status, 'arrived');
  assert.deepEqual(actions, ['dig', 'dig', 'control']);
});

test('navigation rechecks inventory before the next cut when the only pickaxe breaks', async () => {
  const { navigateApiSegment } = await import('../../src/competition/task-engine/api-navigation.js');
  const status = { pos: [0.5, 64, 0.5], alive: true, ready: true, on_ground: true, dimension: 'overworld' };
  const blocks = new Map([['0,64,0', 'air'], ['0,65,0', 'air'], ['1,64,0', 'stone'],
    ['1,65,0', 'stone'], ['2,64,0', 'air'], ['2,65,0', 'air']]);
  const cuts = [];
  const segment = { destination: [2.5, 64, 0.5], remaining: () => 3000,
    allowed: ([x, y, z]) => x >= 0 && x <= 2 && y === 64 && z === 0,
    async read(route, args) {
      if (route === 'status') return status;
      if (route === 'inventory') return { items: cuts.length ? [] : [{ name: 'wooden_pickaxe', count: 1 }] };
      return { name: blocks.get(key(args.pos)) ?? 'bedrock' };
    },
    async act(route, { pos }) {
      assert.equal(route, 'dig');
      cuts.push(pos);
      blocks.set(key(pos), 'air');
    },
  };
  assert.deepEqual(await navigateApiSegment(segment), { status: 'moving', progressed: true, reason: 'path_changed' });
  assert.equal((await navigateApiSegment(segment)).status, 'path_not_found');
  assert.deepEqual(cuts, [[1, 65, 0]]);
});

test('an examined navigation cut rejects a changed block without its normal retries', async () => {
  const { navigateApiSegment } = await import('../../src/competition/task-engine/api-navigation.js');
  const status = { pos: [0.5, 64, 0.5], alive: true, ready: true, on_ground: true, dimension: 'overworld' };
  let inspections = 0;
  const result = await navigateApiSegment({ destination: [1.5, 64, 0.5], remaining: () => 3000,
    allowed: ([x, y, z]) => x === 1 && y === 64 && z === 0,
    async read(route, args) {
      if (route === 'status') return status;
      if (route === 'inventory') return { items: [{ name: 'stone_pickaxe', count: 1 }] };
      const [x, y, z] = args.pos;
      if (x === 1 && y === 65 && z === 0) return { name: ++inspections >= 3 ? 'iron_ore' : 'stone' };
      return { name: y < 64 ? 'stone' : 'air' };
    },
    validateCut(_pos, block) { return block.name === 'stone'; },
    act() { assert.fail('the changed cut should never execute'); },
  });
  assert.deepEqual(result, { status: 'path_changed', reason: 'path_changed', progressed: false });
});

test('retreat can detour along loaded footing when the recorded segment is blocked', async () => {
  const { RETREAT_NAVIGATION } = await import('../../src/competition/task-engine/api-navigation.js');
  const blocks = new Map([
    ['0,63,0', 'stone'], ['2,63,0', 'stone'], ['1,64,0', 'bedrock'], ['1,65,0', 'bedrock'],
    ['0,63,1', 'stone'], ['1,63,1', 'stone'], ['2,63,1', 'stone'],
  ]);
  const route = await findApiRoute({ start: [0, 64, 0], goal: [2, 64, 0], ...scene(blocks, {}), rules: RETREAT_NAVIGATION });
  assert.deepEqual(route.map(step => step.pos), [[0, 64, 1], [1, 64, 1], [2, 64, 1], [2, 64, 0]]);
  assert.ok(route.every(step => !step.place && !step.cuts));
});

test('retreat can place one supported stable step below a verified upper landing', async () => {
  const { RETREAT_NAVIGATION } = await import('../../src/competition/task-engine/api-navigation.js');
  const blocks = new Map([['0,63,0', 'stone'], ['1,63,0', 'stone'], ['2,64,0', 'stone']]);
  const options = { start: [0, 64, 0], goal: [2, 65, 0], rules: RETREAT_NAVIGATION,
    allowed: pos => pos[1] === 65 && pos[2] === 0 && pos[0] >= 1 };
  assert.deepEqual((await findApiRoute({ ...options, ...scene(blocks, { dirt: 1 }) }))[0].place, [1, 64, 0]);
  assert.equal(await findApiRoute({ ...options, ...scene(blocks, { sand: 1 }) }), null);
});

test('traversal geometry handles scalar and array blockCollisionShapes entries across states', async () => {
  const { isBodyClear, standSurface } = await import('../../src/competition/task-engine/traversal-geometry.js');
  // Scalar entries with non-zero stateIndex
  assert.equal(standSurface({ name: 'grass_block', properties: { snowy: false } }), 1);
  assert.equal(isBodyClear({ name: 'grass_block', properties: { snowy: false } }), false);
  assert.equal(standSurface({ name: 'oak_log', properties: { axis: 'y' } }), 1);
  assert.equal(isBodyClear({ name: 'oak_log', properties: { axis: 'y' } }), false);
  assert.equal(standSurface({ name: 'leaf_litter', properties: { facing: 'west', segment_amount: 2 } }), null);
  assert.equal(isBodyClear({ name: 'leaf_litter', properties: { facing: 'west', segment_amount: 2 } }), true);
  assert.equal(standSurface({ name: 'oak_leaves', properties: { distance: 2, persistent: false, waterlogged: false } }), 1);
  assert.equal(isBodyClear({ name: 'oak_leaves', properties: { distance: 2, persistent: false, waterlogged: false } }), false);

  // Array-indexed entries select per-state shapes accurately
  assert.equal(standSurface({ name: 'oak_slab', properties: { type: 'bottom', waterlogged: false } }), 0.5);
  assert.equal(standSurface({ name: 'oak_slab', properties: { type: 'top', waterlogged: false } }), 1);
  assert.equal(standSurface({ name: 'oak_slab', properties: { type: 'double', waterlogged: false } }), 1);
  assert.equal(standSurface({ name: 'snow', properties: { layers: 1 } }), null);
  assert.equal(standSurface({ name: 'snow', properties: { layers: 4 } }), 0.375);
  assert.equal(standSurface({ name: 'snow', properties: { layers: 5 } }), 0.5);
  assert.equal(standSurface({ name: 'snow', properties: { layers: 8 } }), 0.875);
  // Invalid property value still rejected
  assert.equal(standSurface({ name: 'grass_block', properties: { snowy: 'invalid' } }), null);
});

test('Scenario A: walking over grass_block and leaf_litter reaches target with zero cuts', async () => {
  const world = new Map([
    ['0,63,0', { name: 'grass_block', properties: { snowy: false } }],
    ['1,63,0', { name: 'grass_block', properties: { snowy: false } }],
    ['2,63,0', { name: 'grass_block', properties: { snowy: false } }],
    ['1,64,0', { name: 'leaf_litter', properties: { facing: 'west', segment_amount: 2 } }],
    ['2,64,0', { name: 'leaf_litter', properties: { facing: 'north', segment_amount: 3 } }],
  ]);
  const res = await searchApiRoute({
    start: [0, 64, 0],
    goal: [2, 64, 0],
    read: async pos => world.get(key(pos)) ?? { name: 'air' },
    inventory: {},
  });
  assert.equal(res.status, 'found');
  assert.equal(res.route.length, 2);
  assert.ok(res.route.every(step => !step.cuts?.length));
});

test('Scenario B: solid vertical oak_log stops at interact range and treats oak_leaves canopy as obstacle', async () => {
  const grass = { name: 'grass_block', properties: { snowy: false } };
  const leaves = { name: 'oak_leaves', properties: { distance: 2, persistent: false, waterlogged: false } };
  const logY = { name: 'oak_log', properties: { axis: 'y' } };
  const world = new Map([
    ['0,63,0', grass], ['1,63,0', grass], ['2,63,0', grass], ['3,63,0', grass], ['4,63,0', grass],
    ['2,64,0', leaves], ['2,65,0', leaves],
    ['4,64,0', logY], ['4,65,0', logY], ['4,66,0', logY],
  ]);
  // Leaves directly on z=0 block movement & sight; without edits or side path, blocked
  const blocked = await searchApiRoute({
    start: [0, 64, 0],
    goal: [4, 65, 0],
    range: 3.2,
    allowed: ([, , z]) => z === 0,
    rules: { edit: false, place: false },
    read: async pos => world.get(key(pos)) ?? { name: 'air' },
    inventory: {},
  });
  assert.equal(blocked.status, 'path_not_found');

  // With edit enabled along constrained corridor, explicitly cuts oak_leaves and stops at range <= 3.2 from oak_log{axis:'y'}
  const cutLeaves = await searchApiRoute({
    start: [0, 64, 0],
    goal: [4, 65, 0],
    range: 3.2,
    allowed: ([, , z]) => z === 0,
    rules: { edit: 'soft', place: false },
    read: async pos => world.get(key(pos)) ?? { name: 'air' },
    inventory: {},
  });
  assert.equal(cutLeaves.status, 'found');
  assert.ok(cutLeaves.route.some(step => step.cuts?.length > 0));
  const last = cutLeaves.route.at(-1).pos;
  assert.ok(Math.hypot(last[0] - 4, last[1] - 65, last[2] - 0) <= 3.2);
  assert.notDeepEqual(last, [4, 65, 0]);
});

test('water-column navigation exits on low ceiling or unknown surface and climbs out from shallow wading', async () => {
  const { navigateApiSegment } = await import('../../src/competition/task-engine/api-navigation.js');
  // 1. Low solid ceiling above water -> water_ceiling_blocked
  const roofWorld = new Map([['0,62,0', 'water'], ['0,63,0', 'stone']]);
  const blockedRoof = await navigateApiSegment({
    destination: [2.5, 63, 0.5],
    remaining: () => 2000,
    async read(route, args) {
      if (route === 'status') return { pos: [0.5, 62, 0.5], alive: true, ready: true, on_ground: false, in_water: true, submerged: false, dimension: 'overworld' };
      if (route === 'inventory') return { items: [] };
      return { name: roofWorld.get(key(args.pos)) ?? 'air' };
    },
    act() { assert.fail('ceiling-blocked water should exit before moving'); },
  });
  assert.equal(blockedRoof.status, 'path_not_found');
  assert.equal(blockedRoof.reason, 'water_ceiling_blocked');

  // 2. Unknown/unloaded block above water -> water_surface_unconfirmed
  const unknownWorld = new Map([['0,62,0', 'water'], ['0,63,0', 'unknown']]);
  const unconfirmed = await navigateApiSegment({
    destination: [2.5, 63, 0.5],
    remaining: () => 2000,
    async read(route, args) {
      if (route === 'status') return { pos: [0.5, 62, 0.5], alive: true, ready: true, on_ground: false, in_water: true, submerged: false, dimension: 'overworld' };
      if (route === 'inventory') return { items: [] };
      return { name: unknownWorld.get(key(args.pos)) ?? 'air' };
    },
    act() { assert.fail('unconfirmed water surface should exit before moving'); },
  });
  assert.equal(unconfirmed.status, 'path_not_found');
  assert.equal(unconfirmed.reason, 'water_surface_unconfirmed');

  // 3. Shallow 1-deep wading exit onto adjacent grass bank (mode: shore)
  const wadeWorld = new Map([
    ['0,61,0', 'stone'], ['0,62,0', 'water'], ['0,63,0', 'air'], ['0,64,0', 'air'],
    ['1,62,0', 'grass_block'], ['1,63,0', 'air'], ['1,64,0', 'air'],
  ]);
  const wadeStatus = { pos: [0.5, 62, 0.5], alive: true, ready: true, on_ground: true, in_water: true, submerged: false, dimension: 'overworld' };
  const controls = [];
  const wadeRes = await navigateApiSegment({
    destination: [1.5, 63, 0.5],
    remaining: () => 2000,
    async read(route, args) {
      if (route === 'status') return { ...wadeStatus };
      if (route === 'inventory') return { items: [] };
      return { name: wadeWorld.get(key(args.pos)) ?? 'bedrock' };
    },
    async act(route, body) {
      assert.equal(route, 'control');
      controls.push(body);
      wadeStatus.pos = [1.5, 63, 0.5];
      wadeStatus.in_water = false;
      wadeStatus.on_ground = true;
    },
  });
  assert.equal(wadeRes.status, 'arrived');
  assert.equal(controls.length, 1);
  assert.equal(controls[0].jump, true);
  assert.equal(controls[0].forward, true);
});

test('capped wading pocket steps sideways onto a bank while capped swimming still refuses', async () => {
  const { navigateApiSegment } = await import('../../src/competition/task-engine/api-navigation.js');
  // Wading (on_ground) under a solid ceiling: the column cannot be climbed, but a lateral bank exists.
  const pocket = new Map([
    ['0,61,0', 'stone'], ['0,62,0', 'water'], ['0,63,0', 'stone'],
    ['1,61,0', 'grass_block'], ['1,62,0', 'air'], ['1,63,0', 'air'],
  ]);
  const wadeStatus = { pos: [0.5, 62, 0.5], alive: true, ready: true, on_ground: true, in_water: true, submerged: false, dimension: 'overworld' };
  const controls = [];
  const res = await navigateApiSegment({
    destination: [1.5, 62, 0.5],
    remaining: () => 2000,
    async read(route, args) {
      if (route === 'status') return { ...wadeStatus };
      if (route === 'inventory') return { items: [] };
      return { name: pocket.get(key(args.pos)) ?? 'bedrock' };
    },
    async act(route, body) {
      assert.equal(route, 'control');
      controls.push(body);
      wadeStatus.pos = [1.5, 62, 0.5];
      wadeStatus.in_water = false;
      wadeStatus.on_ground = true;
    },
  });
  assert.equal(res.status, 'arrived');
  assert.equal(controls.length, 1);
  assert.equal(controls[0].forward, true);

  // Swimming (deep, not on_ground) under a solid ceiling stays trapped even with a lateral bank present.
  const deep = new Map([
    ['0,61,0', 'stone'], ['0,62,0', 'water'], ['0,63,0', 'water'], ['0,64,0', 'stone'],
    ['1,62,0', 'grass_block'], ['1,63,0', 'air'], ['1,64,0', 'air'],
  ]);
  const swimRes = await navigateApiSegment({
    destination: [1.5, 63, 0.5],
    remaining: () => 2000,
    async read(route, args) {
      if (route === 'status') return { pos: [0.5, 62, 0.5], alive: true, ready: true, on_ground: false, in_water: true, submerged: false, dimension: 'overworld' };
      if (route === 'inventory') return { items: [] };
      return { name: deep.get(key(args.pos)) ?? 'bedrock' };
    },
    act() { assert.fail('capped swimming should exit before moving'); },
  });
  assert.equal(swimRes.status, 'path_not_found');
  assert.equal(swimRes.reason, 'water_ceiling_blocked');
});

test('API navigation rejects aquatic dy=+1 onto a 2-high bank while keeping dy=0 shore and walk dy=+1', async () => {
  const steep = new Map([
    ['0,62,0', 'water'], ['1,62,0', 'stone'], ['1,63,0', 'dirt'],
  ]);
  assert.equal(await findApiRoute({
    start: [0, 63, 0], goal: [1, 64, 0], initialMode: 'swim', ...scene(steep, {}),
  }), null);

  const flat = new Map([
    ['0,62,0', 'water'], ['1,62,0', 'grass_block'],
  ]);
  const flatRoute = await findApiRoute({
    start: [0, 63, 0], goal: [1, 63, 0], initialMode: 'swim', ...scene(flat, {}),
  });
  assert.deepEqual(flatRoute?.map(step => step.mode), ['shore']);

  const land = new Map([
    ['0,62,0', 'stone'], ['1,62,0', 'stone'], ['1,63,0', 'stone'],
  ]);
  const landRoute = await findApiRoute({
    start: [0, 63, 0], goal: [1, 64, 0], initialMode: 'walk', ...scene(land, {}),
  });
  assert.deepEqual(landRoute?.map(step => step.mode), ['walk']);
});

test('mergeStraightWalkSteps merges up to three collinear flat walks and splits on any change', async () => {
  const { mergeStraightWalkSteps } = await import('../../src/competition/task-engine/api-navigation.js');
  const step = (from, to, extra = {}) => ({ from, pos: to, mode: 'walk', ...extra });
  const straight = [step([0, 64, 0], [1, 64, 0]), step([1, 64, 0], [2, 64, 0]),
    step([2, 64, 0], [3, 64, 0]), step([3, 64, 0], [4, 64, 0])];
  const merged = mergeStraightWalkSteps(straight);
  assert.equal(merged.length, 2);
  assert.deepEqual(merged[0], { from: [0, 64, 0], pos: [3, 64, 0], mode: 'walk' });
  assert.deepEqual(merged[1].pos, [4, 64, 0]);
  assert.equal(mergeStraightWalkSteps([step([0, 64, 0], [1, 64, 0]), step([1, 64, 0], [1, 64, 1])]).length, 2);
  assert.equal(mergeStraightWalkSteps([step([0, 64, 0], [1, 64, 0]),
    step([1, 64, 0], [2, 64, 0], { cuts: [[2, 65, 0]] })]).length, 2);
  assert.equal(mergeStraightWalkSteps([step([0, 64, 0], [1, 64, 0]),
    step([1, 64, 0], [2, 64, 0], { place: [2, 63, 0] })]).length, 2);
  assert.equal(mergeStraightWalkSteps([step([0, 64, 0], [1, 64, 0]), step([1, 64, 0], [2, 65, 0])]).length, 2);
  assert.equal(mergeStraightWalkSteps(straight, { hasStepValidator: true }).length, 4);
  assert.equal(mergeStraightWalkSteps(straight, { hasCutValidator: true }).length, 4);
});

test('three flat straight walk steps run as one sprint pulse and food <= 6 disables sprint', async () => {
  const { navigateApiSegment } = await import('../../src/competition/task-engine/api-navigation.js');
  const run = async food => {
    const status = { pos: [0.5, 64, 0.5], alive: true, ready: true, on_ground: true, in_water: false,
      food, dimension: 'overworld', busy: null };
    const destination = [3.5, 64, 0.5];
    const controls = [];
    const result = await navigateApiSegment({
      destination, startState: { ...status }, remaining: () => 3000,
      async read(route, args) {
        if (route === 'status') return { ...status };
        if (route === 'inventory') return { items: [] };
        const [x, y, z] = args.pos;
        return { name: y === 63 && z === 0 && x >= 0 && x <= 3 ? 'stone' : 'air' };
      },
      async act(route, body) {
        assert.equal(route, 'control');
        controls.push(body);
        status.pos = [...destination];
      },
    });
    return { result, controls };
  };
  const fast = await run(20);
  assert.equal(fast.result.status, 'arrived');
  assert.equal(fast.controls.length, 1, 'three collinear walk steps must merge into one pulse');
  assert.equal(fast.controls[0].sprint, true);
  assert.ok(fast.controls[0].ms >= 400, `expected a merged sprint pulse, got ${fast.controls[0].ms}ms`);
  const hungry = await run(6);
  assert.equal(hungry.result.status, 'arrived');
  assert.equal(hungry.controls[0].sprint, false, 'low food must keep walking');
});

test('searchApiRoute stops at its block-read budget instead of exhausting the remote API', async () => {
  const { searchApiRoute } = await import('../../src/competition/task-engine/api-navigation.js');
  const seen = new Set();
  const result = await searchApiRoute({
    start: [0, 64, 0], goal: [60, 64, 0], inventory: {},
    read: async pos => {
      seen.add(pos.join(','));
      return { name: pos[1] === 63 ? 'stone' : 'air' };
    },
    maxBlockReads: 60,
  });
  assert.ok(seen.size <= 60, `read budget exceeded: ${seen.size}`);
  assert.ok(['search_exhausted', 'path_not_found'].includes(result.status), result.status);
});

test('a dry coastal landing keeps native move_to even when water sits beside the goal', async () => {
  const { createSmartNavigation } = await import('../../src/competition/task-engine/smart-navigation.js');
  const ledger = { planVersion: 1, deathCount: 0, blockedCell: () => false, trail: [] };
  const world = { inventory: {}, reservations: {},
    status: { alive: true, ready: true, on_ground: true, in_water: false, in_vehicle: false,
      dimension: 'overworld', pos: [0.5, 66, 0.5] } };
  let moveToCalls = 0;
  const client = { async call(route, body = {}) {
    if (route === 'status') return { ...world.status };
    if (route === 'inventory') return { items: [] };
    assert.equal(route, 'get_block');
    const [x, y, z] = body.pos;
    if (x === 5 && y === 63 && z === 0) return { name: 'water' };
    if (z === 0 && y <= 63) return { name: 'sand' };
    return { name: 'air' };
  } };
  const move = createSmartNavigation({ client, ledger, getWorld: () => world,
    actions: { async call(route) {
      assert.equal(route, 'move_to');
      moveToCalls++;
      world.status.pos = [4.5, 64, 0.5];
      return {};
    } } });
  const outcome = await move([4.5, 64, 0.5], { range: 0.5 });
  assert.equal(outcome.status, 'arrived');
  assert.equal(moveToCalls, 1, 'a dry corridor beside the shoreline must keep the native move');
});

test('clearing a navigation block refuses a cut with a falling block directly above it', async () => {
  const { canClearNavigationBlock } = await import('../../src/competition/task-engine/api-navigation.js');
  const blocks = new Map([['1,64,0', 'dirt'], ['1,65,0', 'gravel'], ['1,63,0', 'stone'], ['0,64,0', 'air'],
    ['2,64,0', 'air'], ['1,64,1', 'air'], ['1,64,-1', 'air']]);
  const read = async pos => ({ name: blocks.get(pos.join(',')) ?? 'stone', diggable: true });
  assert.equal(await canClearNavigationBlock(read, [1, 64, 0], 'mine', { stone_shovel: 1 }), false,
    'a gravel column overhead must veto the cut');
  blocks.set('1,65,0', 'stone');
  assert.equal(await canClearNavigationBlock(read, [1, 64, 0], 'mine', { stone_shovel: 1 }), true,
    'solid stone overhead is a safe tunnel cut');
});

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('a mining segment caps uncached get_block fan-out at 12 and honors an explicit lower cap', async () => {
  const { navigateApiSegment } = await import('../../src/competition/task-engine/api-navigation.js');
  const run = async maxConcurrentReads => {
    const status = { pos: [0.5, 64, 0.5], alive: true, ready: true, on_ground: true, in_water: false,
      dimension: 'overworld', busy: null, food: 20 };
    let inFlight = 0;
    let peak = 0;
    const read = async (route, args) => {
      if (route === 'status') return { ...status };
      if (route === 'inventory') return { items: [{ name: 'stone_pickaxe', count: 1 }] };
      if (route !== 'get_block') throw new Error('unexpected read ' + route);
      inFlight++;
      peak = Math.max(peak, inFlight);
      await wait(2);
      inFlight--;
      const y = args.pos[1];
      return { name: y <= 66 ? 'stone' : 'air', diggable: true };
    };
    const rules = { edit: 'mine', place: false, bridge: false, shallow: true, swim: true, ascend: true,
      descend: true, ...(maxConcurrentReads ? { maxConcurrentReads } : {}) };
    await navigateApiSegment({ read, act: async () => ({}), destination: [8.5, 64, 0.5],
      startState: { ...status }, remaining: () => 5000, rules, maxBlockReads: 400 });
    return peak;
  };
  const capped = await run();
  assert.ok(capped <= 12, `default fan-out exceeded 12: ${capped}`);
  assert.ok(capped > 6, `expected a real neighbour-shell fan-out before the cap, got ${capped}`);
  const limited = await run(6);
  assert.ok(limited <= 6, `explicit fan-out cap exceeded: ${limited}`);
});

test('navigation reads keep the widened 2500ms budget for a slow 700ms status reply', async () => {
  const { navigationReader } = await import('../../src/competition/task-engine/api-navigation.js');
  const seen = [];
  const reader = navigationReader({ async call(route, args, { timeoutMs }) {
    seen.push(timeoutMs);
    await wait(700);
    return { route };
  } }, { remaining: () => 3000 });
  assert.deepEqual(await reader('status'), { route: 'status' });
  assert.deepEqual(seen, [2500]);
});

test('the arrival check waits out the competition-server glide instead of flapping to moving', async () => {
  const { createSmartNavigation } = await import('../../src/competition/task-engine/smart-navigation.js');
  const ledger = { planVersion: 1, deathCount: 0, blockedCell: () => false, trail: [] };
  const destination = [4.5, 64, 0.5];
  const world = { inventory: {}, reservations: {},
    status: { alive: true, ready: true, on_ground: true, in_water: false, in_vehicle: false,
      dimension: 'overworld', pos: [0.5, 64, 0.5], busy: null } };
  let movedAt = 0;
  let moveToCalls = 0;
  const client = { async call(route, body = {}) {
    if (route === 'status') {
      if (!movedAt) return { ...world.status };
      const glide = Math.min(0.2, (Date.now() - movedAt) / 120 * 0.2);
      return { ...world.status, pos: [destination[0] + glide, 64, 0.5] };
    }
    if (route === 'inventory') return { items: [] };
    assert.equal(route, 'get_block');
    return { name: body.pos[1] < 64 ? 'stone' : 'air' };
  } };
  const move = createSmartNavigation({ client, ledger, getWorld: () => world,
    actions: { async call(route) {
      assert.equal(route, 'move_to');
      moveToCalls++;
      movedAt = Date.now();
      return {};
    } } });
  const outcome = await move(destination, { range: 0.6 });
  assert.equal(outcome.status, 'arrived');
  assert.equal(moveToCalls, 1);
});

test('a bridge step that glides past 0.18 is re-centered before the next validation or place', async () => {
  const { navigateApiSegment } = await import('../../src/competition/task-engine/api-navigation.js');
  const placed = new Set();
  const controls = [];
  const validations = [];
  let controlCount = 0;
  let glideAt = 0;
  let pos = [0.5, 64, 0.5];
  const status = { alive: true, ready: true, on_ground: true, in_water: false, dimension: 'overworld',
    busy: null, food: 20 };
  const blocks = new Map([['0,63,0', 'stone'], ['2,63,0', 'stone']]);
  const read = async (route, args) => {
    if (route === 'status') {
      if (controlCount === 1 && Date.now() >= glideAt) pos = [1.85, 64, 0.5];
      return { ...status, pos: [...pos] };
    }
    if (route === 'inventory') return { items: [{ name: 'cobblestone', count: 8 }] };
    const [x, y, z] = args.pos;
    if (y < 64 && placed.has(`${x},${y},${z}`)) return { name: 'cobblestone' };
    return { name: blocks.get(`${x},${y},${z}`) ?? (y < 64 ? 'air' : 'air') };
  };
  const result = await navigateApiSegment({
    read,
    async act(route, body) {
      if (route === 'place') { placed.add(body.pos.join(',')); return {}; }
      assert.equal(route, 'control');
      controls.push(body);
      controlCount++;
      if (controlCount === 1) {
        pos = [1.62, 64, 0.5];
        glideAt = Date.now() + 110;
      } else pos = [1.5, 64, 0.5];
      return {};
    },
    destination: [1.5, 64, 0.5], startState: { ...status, pos: [0.5, 64, 0.5] }, remaining: () => 5000,
    rules: { edit: 'mine', place: true, bridge: true, shallow: true, swim: false, ascend: true, descend: true },
    validateStep: async (_state, point) => {
      validations.push([...point]);
      return true;
    },
  });
  assert.equal(result.status, 'arrived');
  assert.ok(controls.length >= 2, `expected a corrective second pulse, got ${controls.length}`);
  assert.equal(controls[0].sprint, false, 'a 0.18 bridge step must not sprint');
  const landing = validations.at(-1);
  assert.ok(Math.abs(landing[0] - 1.5) <= 0.18, `validated a slid-out stand at x=${landing[0]}`);
  assert.ok(controls.length >= 2 && placed.size === 1, 'the bridge was placed once and then re-centered');
});

test('retreat execution places consecutive bridge supports and reaches the far dry bank', async () => {
  const { navigateApiSegment, RETREAT_NAVIGATION } = await import('../../src/competition/task-engine/api-navigation.js');
  const status = { alive: true, ready: true, on_ground: true, in_water: false, dimension: 'overworld',
    busy: null, food: 20, pos: [0.5, 64, 0.5] };
  const solids = new Map([['0,63,0', 'stone'], ['4,63,0', 'stone']]);
  const placed = [];
  const blocks = (route, args) => {
    if (route === 'status') return { ...status, pos: [...status.pos] };
    if (route === 'inventory') return { items: [{ name: 'cobblestone', count: 3 }] };
    return { name: solids.get(key(args.pos)) ?? 'air' };
  };
  const result = await navigateApiSegment({
    read: blocks,
    async act(route, body) {
      if (route === 'place') {
        placed.push(body.pos);
        solids.set(key(body.pos), body.item);
        return {};
      }
      assert.equal(route, 'control');
      status.pos = [status.pos[0] - Math.round(Math.sin(body.yaw)), status.pos[1],
        status.pos[2] - Math.round(Math.cos(body.yaw))];
      return {};
    },
    destination: [4.5, 64, 0.5], startState: { ...status, pos: [0.5, 64, 0.5] }, remaining: () => 8000,
    rules: { ...RETREAT_NAVIGATION, knownLanding: false },
  });
  assert.equal(result.status, 'arrived');
  assert.deepEqual(placed, [[1, 63, 0], [2, 63, 0], [3, 63, 0]]);
  assert.deepEqual(status.pos, [4.5, 64, 0.5]);
});

test('the detour validator crosses one shallow water cell that the monotonic validator rejects', async () => {
  const { navigateApiSegment, RETREAT_NAVIGATION } = await import('../../src/competition/task-engine/api-navigation.js');
  const blocked = new Map([
    ['0,63,0', 'stone'], ['0,63,1', 'stone'], ['1,63,2', 'stone'], ['2,63,2', 'stone'],
    ['2,63,1', 'stone'], ['2,63,0', 'stone'], ['1,64,0', 'stone'], ['1,65,0', 'stone'],
    ['1,63,1', 'water'], ['1,62,1', 'stone'],
  ]);
  const status = { alive: true, ready: true, on_ground: true, in_water: false, dimension: 'overworld',
    busy: null, food: 20, pos: [0.5, 64, 0.5] };
  const zombie = { id: 9, name: 'zombie', pos: [6, 64, 1.5], dist: 5.59 };
  const gap = (point, mob) => Math.hypot(point[0] - mob.pos[0], point[1] - mob.pos[1], point[2] - mob.pos[2]);
  const blockAt = point => blocked.get(key(point)) ?? 'air';
  const scene = {
    async read(route, args) {
      if (route === 'status') return { ...status, pos: [...status.pos] };
      if (route === 'inventory') return { items: [] };
      return { name: blockAt(args.pos) };
    },
    async act(route, body) {
      assert.equal(route, 'control');
      status.pos = [status.pos[0] - Math.round(Math.sin(body.yaw)), status.pos[1],
        status.pos[2] - Math.round(Math.cos(body.yaw))];
      const feet = blockAt(status.pos.map(Math.floor));
      status.in_water = feet.name === 'water';
      status.on_ground = true;
      status.submerged = false;
      return {};
    },
    destination: [2.5, 64, 0.5], startState: { ...status, pos: [0.5, 64, 0.5] }, remaining: () => 8000,
    rules: { ...RETREAT_NAVIGATION, knownLanding: false, shallow: true },
    allowed: point => gap([point[0] + 0.5, point[1], point[2] + 0.5], zombie) > 3.2,
  };

  const strict = await navigateApiSegment({ ...scene,
    validateStep: async (_current, next) => gap(next, zombie) >= gap(status.pos, zombie) - 0.18 });
  assert.equal(strict.status, 'path_not_found');
  assert.equal(strict.reason, 'unsafe_step');

  status.pos = [0.5, 64, 0.5];
  status.in_water = false;
  const detour = await navigateApiSegment({ ...scene,
    validateStep: async (_current, next) => gap(next, zombie) > 3.2 });
  assert.equal(detour.status, 'arrived');
  assert.deepEqual(status.pos, [2.5, 64, 0.5]);
  assert.equal(status.in_water, false);
});

test('smartMoveTo forwards allowed/validateStep and skips the direct move_to shortcut', async () => {
  const { createSmartNavigation } = await import('../../src/competition/task-engine/smart-navigation.js');
  const ledger = { planVersion: 1, deathCount: 0, blockedCell: () => false, trail: [] };
  const status = { alive: true, ready: true, on_ground: true, in_water: false, in_vehicle: false,
    dimension: 'overworld', busy: null, food: 20, pos: [0.5, 64, 0.5] };
  const world = { inventory: {}, reservations: {}, status };
  const visited = [];
  let moveToCalls = 0;
  const client = { async call(route, body = {}) {
    if (route === 'status') return { ...status, pos: [...status.pos] };
    if (route === 'inventory') return { items: [] };
    if (route === 'get_block') return { name: body.pos[1] === 63 ? 'stone' : 'air', diggable: true };
    throw new Error('unexpected read ' + route);
  } };
  const actions = { async call(route, body = {}) {
    if (route === 'move_to') {
      moveToCalls++;
      return {};
    }
    assert.equal(route, 'control');
    const dx = -Math.round(Math.sin(body.yaw));
    const dz = -Math.round(Math.cos(body.yaw));
    status.pos = [status.pos[0] + dx, status.pos[1], status.pos[2] + dz];
    visited.push([Math.floor(status.pos[0]), Math.floor(status.pos[2])]);
    return {};
  } };
  const move = createSmartNavigation({ client, ledger, getWorld: () => world, actions,
    remaining: () => 20000 });
  const outcome = await move([3.5, 64, 0.5], { range: 0.5,
    allowed: pos => !(pos[0] === 1 && pos[1] === 64 && pos[2] === 0),
    validateStep: async (_state, point) =>
      !(Math.floor(point[0]) === 1 && Math.round(point[1]) === 64 && Math.floor(point[2]) === 0) });
  assert.equal(outcome.status, 'arrived', JSON.stringify(outcome));
  assert.equal(moveToCalls, 0, 'a per-step constraint must disable the direct move_to shortcut');
  assert.ok(!visited.some(([x, z]) => x === 1 && z === 0),
    `the constrained corridor must be avoided: ${JSON.stringify(visited)}`);
  assert.deepEqual(status.pos, [3.5, 64, 0.5]);
});
