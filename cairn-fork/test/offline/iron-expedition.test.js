import assert from 'node:assert/strict';
import test from 'node:test';

const load = () => import('../../src/competition/task-engine/iron-expedition.js');
const block = name => ({ name });
const ironArmor = ['iron_helmet', 'iron_chestplate', 'iron_leggings', 'iron_boots'];

test('the iron expedition observes its outdoor entrance before accepting equipped iron gear', async () => {
  const { createIronExpedition } = await load();
  const expedition = createIronExpedition();
  const world = { inventory: { iron_pickaxe: 1, iron_sword: 1,
    ...Object.fromEntries(ironArmor.map(item => [item, 1])) }, equipped: new Set(ironArmor),
    status: { pos: [0.5, 64, 0.5], dimension: 'overworld', on_ground: true } };
  const read = async ([, y]) => block(y < 64 ? 'stone' : 'air');
  assert.equal(await expedition.recordEntrance(world.status, read), true);
  assert.equal(expedition.atEntrance({ ...world.status, pos: [1.5, 63, 0.5] }), false);
  assert.equal(expedition.atEntrance({ ...world.status, busy: 'control' }), false);
  assert.equal(expedition.atEntrance(world.status), true);
});

test('a new entrance cannot be recorded at a lower step exposed to the sky', async () => {
  const { createIronExpedition } = await load();
  const expedition = createIronExpedition();
  const status = { pos: [0.5, 64, 0.5], dimension: 'overworld', on_ground: true };
  assert.ok(await expedition.recordEntrance(status, async ([, y]) => block(y < 64 ? 'stone' : 'air')));
  expedition.resetRoute();
  assert.equal(await expedition.recordEntrance({ ...status, pos: [1.5, 63, 0.5] },
    async ([, y]) => block(y < 63 ? 'stone' : 'air')), false);
  assert.ok(await expedition.recordEntrance({ ...status, pos: [1.5, 64, 0.5] },
    async ([, y]) => block(y < 64 ? 'stone' : 'air')));
  expedition.resetRoute();
  assert.ok(await expedition.recordEntrance({ ...status, pos: [5.5, 63, 0.5] },
    async ([, y]) => block(y < 63 ? 'stone' : 'air')));
});

test('iron needs account for owned pieces, partial stock, and verified iron in the furnace', async () => {
  const { expeditionIronNeeds } = await load();
  assert.equal(expeditionIronNeeds({}).oreToGather, 29);
  assert.equal(expeditionIronNeeds({ iron_sword: 1, iron_ingot: 4, raw_iron: 5 }, 3).oreToGather, 15);
  assert.equal(expeditionIronNeeds({ iron_ingot: 2, stick: 1 }).craftable, 'iron_sword');
  assert.equal(expeditionIronNeeds({ iron_ingot: 4 }).craftable, 'iron_boots');
});

test('surface supplies count mixed wood and cooked meat and prefer replacement tools before digging', async () => {
  const { expeditionWood, expeditionFood, expeditionPickaxeUses } = await load();
  assert.equal(expeditionWood({ birch_log: 2, oak_planks: 8, stick: 12 }), 16);
  assert.equal(expeditionFood({ cooked_porkchop: 5, cooked_chicken: 3, beef: 4 }), 8);
  assert.equal(expeditionPickaxeUses([{ name: 'stone_pickaxe', durability_used: 127 }]), 4);
});

test('an examined stair preserves support and rejects hazards above or on its cut', async () => {
  const { proveIronStep } = await load();
  const from = [0, 64, 0];
  const to = [1, 63, 0];
  const analyze = (overrides, protectedSupports = new Set(['0,63,0'])) => proveIronStep({ from, to,
    inventory: { stone_pickaxe: 1 }, protectedSupports, read: async pos => {
      const [x, y] = pos;
      const override = overrides.get(pos.join());
      if (overrides.has(pos.join())) return override && block(override);
      return block(x === 0 && y >= 64 ? 'air' : 'stone');
    } });
  const proof = await analyze(new Map());
  assert.deepEqual(proof.cuts.map(({ pos }) => pos), [[1, 65, 0], [1, 64, 0], [1, 63, 0]]);
  assert.equal(await analyze(new Map(), new Set(['1,63,0'])), null);
  for (const [pos, material] of [
    ['1,62,0', 'air'], ['1,62,0', 'sand'], ['1,66,0', 'gravel'],
    ['1,63,0', 'water'], ['1,66,0', 'lava'], ['1,66,0', null],
  ]) assert.equal(await analyze(new Map([[pos, material]])), null, String(material));
});

test('expeditionFood counts secondary foods and expeditionMealGoal rounds up fractional deficits', async () => {
  const { expeditionFood, expeditionMealGoal, expeditionReservations } = await load();
  assert.equal(expeditionFood({ apple: 1, carrot: 2, bread: 1, cooked_beef: 2 }), 4.5);
  const res = expeditionReservations({ apple: 3, bread: 2, oak_log: 2 });
  assert.equal(res.apple, 3);
  assert.equal(res.bread, 2);
  const client = {
    async call(route) {
      assert.equal(route, 'get_entities');
      return { entities: [{ id: 1, name: 'cow', pos: [4, 64, 0] }] };
    },
  };
  const meal = await expeditionMealGoal(client, { status: { pos: [0.5, 64, 0.5] }, inventory: { apple: 1, cooked_beef: 2 } }, 8);
  assert.deepEqual(meal, ['cooked_beef', 8]);
});

test('iron_expedition caps surface food search at dusk and enters staircase dig without immediate bounce-back', async () => {
  const { runTaskEngineMainline } = await import('../../../benchmarks/minecraft/src/task-engine-agent.js');
  const stoneKit = { stone_pickaxe: 1, stone_sword: 1, stone_shovel: 1, stone_axe: 1 };
  const status = {
    alive: true, ready: true, busy: null, on_ground: true, in_water: false, in_vehicle: false,
    pos: [0.5, 64, 0.5], dimension: 'overworld', health: 20, food: 20, time_of_day: 11200,
  };
  const stock = { ...stoneKit, iron_pickaxe: 1, crafting_table: 1, torch: 8, oak_log: 4, apple: 1 };
  const events = [];
  const resupplies = [];
  const abort = new AbortController();
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'events') return { events: [] };
    if (route === 'inventory') return { items: Object.entries(stock).map(([name, count]) => ({ name, count })) };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return { name: body.pos[1] < 64 ? 'stone' : 'air' };
    if (route === 'dig') {
      const p = body.pos ?? [body.x, body.y, body.z];
      if (p[1] < 64) stock.cobblestone = (stock.cobblestone ?? 0) + 1;
      return {};
    }
    if (route === 'control') {
      abort.abort();
      return {};
    }
    if (route === 'posture' || route === 'stop' || route === 'chat') return {};
    throw new Error(`Unexpected ${route}`);
  } };
  await runTaskEngineMainline({
    stage: 'iron_expedition',
    client,
    jev: {},
    signal: abort.signal,
    scope: { worldId: 'dusk-food-cap', sessionId: 'player' },
    budget: { deadlineAt: Date.now() + 4000 },
    trace(event, data) {
      events.push(event);
      if (event === 'iron_resupply_started') resupplies.push(data);
    },
  });
  assert.ok(events.includes('iron_food_search_capped'));
  assert.ok(events.includes('iron_expedition_departed'));
  assert.deepEqual(resupplies, []);
});

test('proveIronStep and proveIronBranchStep allow leaving a gravel stand into a dry stone step while still rejecting falling landings', async () => {
  const { proveIronStep, proveIronBranchStep } = await load();
  const from = [52, 50, -102];
  const makeRead = (overrides = {}) => async pos => {
    const at = pos.join(',');
    if (Object.hasOwn(overrides, at)) return overrides[at] && block(overrides[at]);
    if (at === '52,49,-102') return block('gravel');
    if (at === '52,50,-102' || at === '52,51,-102' || at === '52,52,-102') return block('air');
    if (at === '52,48,-101') return block('andesite');
    if (pos[0] === 52 && pos[2] === -101 && pos[1] >= 49 && pos[1] <= 52) return block('stone');
    return block(pos[1] < 50 ? 'stone' : 'air');
  };

  const descendProof = await proveIronStep({
    from,
    to: [52, 49, -101],
    inventory: { stone_pickaxe: 1 },
    protectedSupports: new Set(['52,49,-102']),
    read: makeRead(),
  });
  assert.ok(descendProof, 'expected proveIronStep to allow stepping off gravel onto stable stone');
  assert.deepEqual(descendProof.cuts.map(({ pos }) => pos), [
    [52, 51, -101],
    [52, 50, -101],
    [52, 49, -101],
  ]);

  const branchProof = await proveIronBranchStep({
    from,
    to: [52, 50, -101],
    inventory: { stone_pickaxe: 1 },
    protectedSupports: new Set(['52,49,-102']),
    read: makeRead(),
  });
  assert.ok(branchProof, 'expected proveIronBranchStep to allow stepping off gravel onto stable stone');
  assert.deepEqual(branchProof.cuts.map(({ pos }) => pos), [
    [52, 51, -101],
    [52, 50, -101],
  ]);

  assert.equal(await proveIronStep({
    from,
    to: [52, 49, -101],
    inventory: { stone_pickaxe: 1 },
    protectedSupports: new Set(['52,49,-102']),
    read: makeRead({ '52,48,-101': 'gravel' }),
  }), null);
  assert.equal(await proveIronStep({
    from,
    to: [52, 49, -101],
    inventory: { stone_pickaxe: 1 },
    protectedSupports: new Set(['52,49,-102']),
    read: makeRead({ '52,48,-101': 'sand' }),
  }), null);
  assert.equal(await proveIronBranchStep({
    from,
    to: [52, 50, -101],
    inventory: { stone_pickaxe: 1 },
    protectedSupports: new Set(['52,49,-102']),
    read: makeRead({ '52,49,-101': 'gravel' }),
  }), null);
});
