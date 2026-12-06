import assert from 'node:assert/strict';
import test from 'node:test';

const loadLedger = () => import('../../src/competition/task-engine/plan-ledger.js');
const loadWork = () => import('../../src/competition/task-engine/plan-work.js');
const loadController = () => import('../../src/competition/task-engine/async-controller.js');

const STONE_PICKAXE_USES = 131;
const stoneKit = { stone_pickaxe: 1, stone_sword: 1, stone_shovel: 1, stone_axe: 1 };

test('a spent pickaxe counts as missing until twenty uses remain', async () => {
  const { stoneToolGate } = await loadLedger();
  const low = stoneToolGate({ ...stoneKit }, [{ name: 'stone_pickaxe', durability_used: STONE_PICKAXE_USES - 11 }]);
  assert.equal(low.tools.pickaxe, null);
  assert.ok(low.missing.includes('stone_pickaxe'));
  assert.equal(low.durability, 11);

  const fine = stoneToolGate({ ...stoneKit }, [{ name: 'stone_pickaxe', durability_used: 100 }]);
  assert.equal(fine.tools.pickaxe, 'stone_pickaxe');
  assert.ok(!fine.missing.includes('stone_pickaxe'));
  assert.equal(fine.durability, 31);
});

test('the best remaining stone pickaxe decides the gate', async () => {
  const { stoneToolGate } = await loadLedger();
  const gate = stoneToolGate({ ...stoneKit }, [
    { name: 'stone_pickaxe', durability_used: 120 },
    { name: 'stone_pickaxe', durability_used: 0 },
  ]);
  assert.equal(gate.tools.pickaxe, 'stone_pickaxe');
  assert.ok(!gate.missing.includes('stone_pickaxe'));
  assert.equal(gate.durability, STONE_PICKAXE_USES);
});

test('without stack durability the gate keeps its old count-only behaviour', async () => {
  const { stoneToolGate } = await loadLedger();
  const legacy = stoneToolGate({ ...stoneKit });
  assert.deepEqual(legacy.tools, { pickaxe: 'stone_pickaxe', sword: 'stone_sword',
    shovel: 'stone_shovel', axe: 'stone_axe' });
  assert.deepEqual(legacy.missing, []);
  assert.equal(legacy.durability, null);
  // An empty item list carries no durability information and must not close the gate.
  const empty = stoneToolGate({ ...stoneKit }, []);
  assert.deepEqual(empty.tools, legacy.tools);
  assert.deepEqual(empty.missing, legacy.missing);
});

test('toolPreparation asks for a spare pickaxe when the carried one is nearly spent', async () => {
  const { toolPreparation } = await loadWork();
  const world = { status: { pos: [0.5, 64, 0.5], dimension: 'overworld' }, inventory: {
    ...stoneKit, cobblestone: 3, stick: 2, crafting_table: 1,
  }, items: [{ name: 'stone_pickaxe', durability_used: 120 }] };
  const gate = toolPreparation(world);
  assert.ok(gate.missing.includes('stone_pickaxe'));
  assert.equal(gate.target, 'stone_pickaxe:1');
  assert.equal(toolPreparation({ ...world, items: null }).target, null);
});

test('the controller crafts the spare from low-durability input and reports the gate durability', async () => {
  const { runAsyncAchievementController } = await loadController();
  const status = { alive: true, ready: true, on_ground: true, in_water: false, busy: null,
    dimension: 'overworld', pos: [0.5, 64, 0.5], time_of_day: 6000, health: 20, food: 20 };
  const stacks = [{ name: 'stone_pickaxe', count: 1, durability_used: 120 }];
  const other = { stone_sword: 1, stone_shovel: 1, stone_axe: 1, cobblestone: 3, stick: 2, cooked_beef: 8 };
  const items = () => [...stacks,
    ...Object.entries(other).filter(([, count]) => count > 0).map(([name, count]) => ({ name, count }))];
  const crafts = [];
  const events = [];
  const abort = new AbortController();
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: items() };
    if (route === 'events') return { events: [], last_seq: 1 };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [{ name: 'crafting_table', pos: [2, 64, 0] }] };
    if (route === 'get_block') return { name: body.pos[1] < 64 ? 'stone' : 'air' };
    if (route === 'craft') {
      crafts.push(body.item);
      if (body.item === 'stone_pickaxe') {
        other.cobblestone -= 3;
        other.stick -= 2;
        stacks.push({ name: 'stone_pickaxe', count: 1, durability_used: 0 });
      }
      return { crafted: body.item, gained: 1 };
    }
    if (route === 'move_to' || route === 'place') return {};
    if (route === 'posture' || route === 'stop' || route === 'chat') return {};
    throw new Error('unexpected route ' + route);
  } };
  const result = await runAsyncAchievementController({ client,
    task: { target: { item: 'cobblestone', quantity: 6 }, goal: {} },
    scope: { worldId: 'tool-durability', sessionId: 'fixture' },
    signal: abort.signal, budget: { deadlineAt: Date.now() + 5000 },
    jev: { async choose() { return 'a0'; } },
    trace(event, data) {
      events.push([event, data]);
      if (event === 'tool_gate_released') abort.abort();
    } });
  const released = events.find(([event]) => event === 'tool_gate_released');
  const trace = events.map(([event, data]) => ({ event, data }));

  assert.ok(crafts.includes('stone_pickaxe'), JSON.stringify({ result, crafts, trace: trace.slice(-12) }));
  assert.ok(released, JSON.stringify({ result, trace: trace.slice(-12) }));
  const craftAt = trace.findIndex(entry => entry.event === 'action_dispatched' && entry.data.route === 'craft');
  assert.ok(craftAt !== -1 && craftAt < trace.findIndex(entry => entry.event === 'tool_gate_released'),
    JSON.stringify(trace.slice(-12)));
  assert.ok(Number.isFinite(released[1].durability), JSON.stringify(released));
  assert.ok(released[1].durability >= 20, `released durability ${released[1].durability}`);
});