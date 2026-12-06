import assert from 'node:assert/strict';
import test from 'node:test';

const loadLedger = () => import('../../src/competition/task-engine/plan-ledger.js');
const world = { status: { dimension: 'overworld', pos: [0.5, 64, 0.5] }, inventory: { stone_pickaxe: 1 } };
const item = (name, quantity = 3) => ({ kind: 'item', item: name, quantity, key: `${name}:${quantity}` });

test('pure smelt products expose a single stable method', async () => {
  const { availableMethods } = await loadLedger();
  assert.deepEqual(availableMethods(item('iron_ingot'), world), ['explore']);
  assert.deepEqual(availableMethods(item('charcoal', 1), world), ['explore']);
  assert.deepEqual(availableMethods(item('copper_ingot'), world), ['explore']);
});

test('cooked meats and mined/raw items keep their existing methods', async () => {
  const { availableMethods } = await loadLedger();
  assert.deepEqual(availableMethods(item('cooked_beef'), world), ['surface_gather', 'explore']);
  assert.deepEqual(availableMethods(item('beef'), world), ['hunt']);
  assert.ok(availableMethods(item('raw_iron'), world).includes('surface_gather'));
  assert.deepEqual(availableMethods(item('oak_log', 1), world), ['surface_gather']);
});

const loadWork = () => import('../../src/competition/task-engine/plan-work.js');

test('preparationNeedsSurface: stone tool craftable from carried stock stays underground', async () => {
  const { preparationNeedsSurface } = await loadWork();
  const world = { status: { dimension: 'overworld' },
    inventory: { cobblestone: 64, stick: 4, crafting_table: 1, stone_sword: 1, stone_axe: 1, stone_shovel: 1 } };
  // stone_pickaxe missing but cobblestone+sticks+table carried -> craft in place
  assert.equal(preparationNeedsSurface(world), false);
});

test('preparationNeedsSurface: missing table with too few planks requires surface', async () => {
  const { preparationNeedsSurface } = await loadWork();
  const world = { status: { dimension: 'overworld' },
    inventory: { cobblestone: 64, stick: 3, oak_planks: 3, stone_sword: 1, stone_axe: 1, stone_shovel: 1 } };
  assert.equal(preparationNeedsSurface(world), true);
});

test('preparationNeedsSurface: nearby crafting table landmark removes the surface trip', async () => {
  const { preparationNeedsSurface } = await loadWork();
  const world = { status: { dimension: 'overworld', pos: [0.5, 29, 0.5] },
    inventory: { cobblestone: 64, stick: 3, stone_sword: 1, stone_axe: 1, stone_shovel: 1 } };
  const ledger = { landmarks: new Map([['overworld:crafting_table', [[3, 29, 3]]]]), blockedAnchor: () => false };
  assert.equal(preparationNeedsSurface(world, ledger), false);
});

test('preparationNeedsSurface: a remembered table 38 blocks away counts, but not past 48 or when blocked', async () => {
  const { preparationNeedsSurface } = await loadWork();
  const inventory = { cobblestone: 64, stick: 3, stone_sword: 1, stone_axe: 1, stone_shovel: 1 };
  const world = { status: { dimension: 'overworld', pos: [0.5, 29, 0.5] }, inventory };
  const table = (point, blocked = false) => ({
    landmarks: new Map([['overworld:crafting_table', [point]]]),
    blockedAnchor: () => blocked,
  });
  // 38 blocks away: the night run carried 3 ingots/2 sticks and was dragged 38 blocks back to
  // an old table it had already passed; a remembered table this close is still usable.
  assert.equal(preparationNeedsSurface(world, table([38, 29, 0])), false);
  // 59 blocks away is too far to walk back to; build the 4 planks instead.
  assert.equal(preparationNeedsSurface(world, table([60, 29, 0])), true);
  // A blocked/unreachable table never suppresses the surface trip.
  assert.equal(preparationNeedsSurface(world, table([38, 29, 0], true)), true);
});

test('preparationNeedsSurface: missing sticks with no wood requires surface', async () => {
  const { preparationNeedsSurface } = await loadWork();
  const world = { status: { dimension: 'overworld' },
    inventory: { cobblestone: 64, stone_sword: 1, stone_axe: 1, stone_shovel: 1 } };
  assert.equal(preparationNeedsSurface(world), true);
});

test('preparationNeedsSurface: logs in bag allow underground stick crafting', async () => {
  const { preparationNeedsSurface } = await loadWork();
  const world = { status: { dimension: 'overworld' },
    inventory: { cobblestone: 64, oak_log: 2, stone_sword: 1, stone_axe: 1, stone_shovel: 1 } };
  assert.equal(preparationNeedsSurface(world), false);
});

test('preparationNeedsSurface: complete tool kit needs nothing', async () => {
  const { preparationNeedsSurface } = await loadWork();
  const world = { status: { dimension: 'overworld' },
    inventory: { stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, stone_shovel: 1 } };
  assert.equal(preparationNeedsSurface(world), false);
});

test('preparationNeedsSurface: spare pickaxe charges only its actual wood deficit', async () => {
  const { preparationNeedsSurface } = await loadWork();
  const ledger = { landmarks: new Map(), blockedAnchor: () => false };
  const base = { stone_pickaxe: 1, stone_sword: 1, stone_shovel: 1, stone_axe: 1,
    iron_pickaxe: 1, iron_ingot: 3 };
  const world = inventory => ({ inventory, status: { dimension: 'overworld', pos: [0.5, 36, 0.5] } });

  // Sticks and a carried table are already there: no new plank is needed.
  assert.equal(preparationNeedsSurface(world({ ...base, stick: 2, crafting_table: 1 }), ledger,
    'iron_pickaxe:2'), false);
  // Only sticks are missing: one two-plank batch is enough.
  assert.equal(preparationNeedsSurface(world({ ...base, crafting_table: 1, oak_planks: 2 }), ledger,
    'iron_pickaxe:2'), false);
  assert.equal(preparationNeedsSurface(world({ ...base, crafting_table: 1, oak_planks: 1 }), ledger,
    'iron_pickaxe:2'), true);
  // Only the table is missing: four planks (one log) cover it.
  assert.equal(preparationNeedsSurface(world({ ...base, stick: 2, oak_planks: 4 }), ledger,
    'iron_pickaxe:2'), false);
  assert.equal(preparationNeedsSurface(world({ ...base, stick: 2, oak_planks: 3 }), ledger,
    'iron_pickaxe:2'), true);
});
const loadController = () => import('../../src/competition/task-engine/async-controller.js');

test('underground tool preparation crafts in place without surface retreat', async () => {
  const { runAsyncAchievementController } = await loadController();
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 50, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20, time_of_day: 13000 };
  // stone_pickaxe absent -> preparation wants stone_pickaxe; cobblestone+sticks carried.
  const stock = { cobblestone: 64, stick: 4, stone_sword: 1, stone_axe: 1, stone_shovel: 1, crafting_table: 1 };
  const events = [];
  const dug = new Set();
  const placed = new Set();
  const keyOf = pos => pos.map(Math.floor).join(',');
  // A real roofed pocket: air at the stand and head, solid stone overhead, so the night gate
  // confirms the position as underground and keeps ordinary tool preparation in place.
  const blockAt = pos => placed.has(keyOf(pos)) ? 'crafting_table'
    : (pos[1] < 50 ? 'stone' : pos[1] <= 52 ? 'air' : 'stone');
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(stock).filter(([, c]) => c > 0).map(([name, count]) => ({ name, count })) };
    if (route === 'events') return { events: [], last_seq: 0 };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return { name: blockAt(body.pos) };
    if (route === 'dig') { dug.add(keyOf(body.pos ?? [body.x, body.y, body.z])); return {}; }
    if (route === 'place') { placed.add(keyOf([body.x, body.y, body.z])); stock.crafting_table = Math.max(0, (stock.crafting_table ?? 0) - 1); return {}; }
    if (route === 'craft') { stock.stone_pickaxe = (stock.stone_pickaxe ?? 0) + 1; stock.cobblestone -= 3; stock.stick -= 2; return {}; }
    if (route === 'control') {
      if (body.forward) {
        const cx = Math.floor(status.pos[0] - Math.round(Math.sin(body.yaw)));
        const cz = Math.floor(status.pos[2] - Math.round(Math.cos(body.yaw)));
        let y = Math.floor(status.pos[1]);
        while (y > 0 && blockAt([cx, y - 1, cz]) === 'air') y--;
        status.pos = [cx + 0.5, y, cz + 0.5];
      }
      return {};
    }
    if (['posture', 'stop', 'chat', 'move_to', 'equip'].includes(route)) return {};
    throw new Error(`Unexpected ${route}`);
  } };
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'raw_iron', quantity: 3 }, goal: {}, initialMethod: 'surface_gather' },
    scope: { worldId: 'underground-tools', sessionId: 'player' },
    signal: AbortSignal.timeout(2500),
    budget: { deadlineAt: Date.now() + 2500 },
    jev: {},
    trace: (event, data) => events.push([event, data]),
  });
  assert.ok(!events.some(([e]) => e === 'tool_gate_retreat'), 'must not retreat to surface for craftable tools');
  assert.ok(events.some(([e, d]) => e === 'action_dispatched' && d.route === 'craft'), 'expected in-place craft');
  assert.ok(status.pos[1] < 60, `agent should stay underground, y=${status.pos[1]}`);
});

test('night tool preparation arms with a sword before the full stone batch', async () => {
  const { toolPreparation } = await loadWork();
  const night = { status: { dimension: 'overworld', time_of_day: 13500 } };
  assert.equal(toolPreparation({ ...night,
    inventory: { wooden_pickaxe: 1, oak_planks: 4, stick: 2, crafting_table: 1 } }).target, 'wooden_sword:1');
  assert.equal(toolPreparation({ ...night,
    inventory: { wooden_pickaxe: 1, cobblestone: 3, stick: 1, crafting_table: 1 } }).target, 'stone_sword:1');
  assert.equal(toolPreparation({ ...night, inventory: {} }).target, 'oak_log:1');
  const day = { status: { dimension: 'overworld', time_of_day: 1000 },
    inventory: { wooden_pickaxe: 1, oak_planks: 4, stick: 2, crafting_table: 1 } };
  assert.notEqual(toolPreparation(day).target, 'wooden_sword:1');
});

test('tool_gate table proximity matches preparationNeedsSurface and rejects large dy', async () => {
  const { preparationNeedsSurface, inspectWork } = await loadWork();
  const { parseGoal } = await loadLedger();
  const makeLedger = point => ({
    landmarks: new Map([['overworld:crafting_table', [point]]]),
    blockedAnchor: () => false,
    attempted: new Set(),
    facilities: new Map(),
  });
  const baseInventory = { cobblestone: 64, stick: 3, stone_sword: 1, stone_axe: 1, stone_shovel: 1 };
  // 38 blocks away at small dy (dy=7): both preparationNeedsSurface and inspectWork reuse the table.
  const shallowWorld = { status: { dimension: 'overworld', pos: [120, 56, -160] }, inventory: baseInventory };
  const shallowTable = [121, 49, -123];
  const shallowLedger = makeLedger(shallowTable);
  assert.equal(preparationNeedsSurface(shallowWorld, shallowLedger), false);
  const shallowWork = inspectWork({ ...parseGoal('stone_pickaxe:1'), source: 'tool_gate' }, shallowWorld, shallowLedger);
  assert.equal(shallowWork.station?.op, 'craft');
  assert.deepEqual(shallowWork.station?.pos, shallowTable);

  // 46.5 blocks 3D distance but 40 blocks vertically above (surface table while mining deep): must require surface.
  const deepWorld = { status: { dimension: 'overworld', pos: [112.5, 30, -53.5] }, inventory: baseInventory };
  const surfaceTable = [110, 70, -77];
  const deepLedger = makeLedger(surfaceTable);
  assert.equal(preparationNeedsSurface(deepWorld, deepLedger), true);
  const deepWork = inspectWork({ ...parseGoal('stone_pickaxe:1'), source: 'tool_gate' }, deepWorld, deepLedger);
  assert.notDeepEqual(deepWork.station?.pos, surfaceTable);
});

test('a stick demand with carried planks never needs a surface trip or a placed table', async () => {
  const { preparationNeedsSurface } = await loadWork();
  const ledger = { landmarks: new Map(), blockedAnchor: () => false };
  const world = inventory => ({ inventory, status: { dimension: 'overworld', pos: [0.5, 14, 0.5] } });
  const kit = { stone_pickaxe: 1, stone_sword: 1, stone_shovel: 1, stone_axe: 1, iron_pickaxe: 1 };
  // Three planks cover the two-plank stick batch; no table is carried or remembered.
  assert.equal(preparationNeedsSurface(world({ ...kit, oak_planks: 3 }), ledger, 'stick:2'), false);
  assert.equal(preparationNeedsSurface(world({ ...kit, oak_planks: 1 }), ledger, 'stick:2'), true);
  // The table itself is a 2x2 recipe as well.
  assert.equal(preparationNeedsSurface(world({ ...kit, oak_planks: 4 }), ledger, 'crafting_table:1'), false);
  // An iron pickaxe still needs a table: four planks cover it, three do not.
  assert.equal(preparationNeedsSurface(world({ ...kit, oak_planks: 4, stick: 2 }), ledger, 'iron_pickaxe:2'), false);
  assert.equal(preparationNeedsSurface(world({ ...kit, oak_planks: 3, stick: 2 }), ledger, 'iron_pickaxe:2'), true);
});

test('a cobblestone pile with wood in hand builds a stick reserve before the pickaxe breaks', async () => {
  const { toolPreparation, preparationNeedsSurface } = await loadWork();
  const ledger = { landmarks: new Map(), blockedAnchor: () => false };
  const world = inventory => ({ inventory, status: { dimension: 'overworld', pos: [0.5, 14, 0.5], time_of_day: 6000 },
    reservations: {} });
  // No pickaxe, a big cobblestone pile, one stick and a log: make sticks now, underground.
  const ready = toolPreparation(world({ cobblestone: 279, stick: 1, oak_log: 1, stone_sword: 1,
    stone_shovel: 1, stone_axe: 1 }));
  assert.match(ready.target ?? '', /^stick:/);
  assert.equal(preparationNeedsSurface(world({ cobblestone: 279, stick: 1, oak_log: 1, stone_sword: 1,
    stone_shovel: 1, stone_axe: 1 }), ledger, ready.target), false);
  // With no wood at all the reserve cannot be built: the shortfall still needs a surface trip.
  const dryInventory = { cobblestone: 279, stick: 1, stone_sword: 1, stone_shovel: 1, stone_axe: 1 };
  const dry = toolPreparation(world(dryInventory));
  assert.equal(preparationNeedsSurface(world(dryInventory), ledger, dry.target), true);
  // Four sticks already in hand: no reserve demand.
  const stocked = toolPreparation(world({ cobblestone: 279, stick: 4, oak_log: 1, stone_sword: 1,
    stone_shovel: 1, stone_axe: 1 }));
  assert.ok(!/^stick:/.test(stocked.target ?? ''), `unexpected reserve demand ${stocked.target}`);
});

test('a kit objective is gated only by the pickaxe, never by a missing axe or shovel', async () => {
  const { stoneToolGate } = await loadLedger();
  const { toolPreparation } = await loadWork();
  const inventory = { diamond_pickaxe: 1, stone_sword: 1, cobblestone: 64 };
  assert.deepEqual(stoneToolGate(inventory).missing.sort(), ['stone_axe', 'stone_shovel']);
  assert.deepEqual(stoneToolGate(inventory, null, { pickaxeOnly: true }).missing, []);
  const world = { inventory, items: [], kitGoal: true, reservations: {},
    status: { dimension: 'overworld', pos: [0.5, -58, 0.5], time_of_day: 6000 } };
  assert.equal(toolPreparation(world).target, null, 'the boots/obsidian kit must not wait for a stone axe');
  // Without a pickaxe the kit is still gated.
  const noPick = { ...world, inventory: { stone_sword: 1, cobblestone: 64, stick: 2 } };
  assert.ok(toolPreparation(noPick).target, 'a missing pickaxe still gates the kit');
  // An item objective keeps the full stone kit gate.
  assert.ok(toolPreparation({ ...world, kitGoal: false }).target);
});
