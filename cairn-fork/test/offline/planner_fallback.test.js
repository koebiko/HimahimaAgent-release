import assert from 'node:assert/strict';
import test from 'node:test';

const loadPlanner = () => import('../../src/competition/task-engine/async-planner.js');
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

test('planner falls back to keep after repeated rejections', async () => {
  const { createAsyncPlanner } = await loadPlanner();
  const applied = [];
  const reports = [];
  let clock = 0;
  const planner = createAsyncPlanner({
    now: () => clock,
    complete: async () => ({ method: 'mine' }),
    build: async () => ({ basis: { v: 1 }, messages: [] }),
    validate: async () => { throw new Error('invalid_plan'); },
    isCurrent: () => true,
    apply: decision => applied.push(decision),
    fallback: () => ({ op: 'keep', final: { key: 'iron_pickaxe:1' }, active: { key: 'iron_ingot:3', method: 'explore' } }),
    maxRejections: 3,
    report: (event, data) => reports.push([event, data]),
  });
  planner.trigger('periodic_review');
  for (let i = 0; i < 8; i++) { clock += 4000; await flush(); planner.trigger('periodic_review'); planner.tick(); await flush(); }
  assert.ok(applied.some(d => d.op === 'keep'), `expected fallback keep, applied=${JSON.stringify(applied)}`);
  assert.ok(reports.some(([e, d]) => e === 'planner_committed' && d.fallback === true),
    `expected fallback commit report, got ${reports.map(([e]) => e).join(',')}`);
  planner.close();
});

test('planner resets the reject streak on a successful commit', async () => {
  const { createAsyncPlanner } = await loadPlanner();
  const applied = [];
  let clock = 0;
  let fail = true;
  const planner = createAsyncPlanner({
    now: () => clock,
    complete: async () => ({}),
    build: async () => ({ basis: { v: 1 }, messages: [] }),
    validate: async () => {
      if (fail) throw new Error('invalid_plan');
      return { op: 'keep', final: { key: 'iron_pickaxe:1' }, active: { key: 'iron_ingot:3', method: 'explore' } };
    },
    isCurrent: () => true,
    apply: decision => applied.push(decision),
    fallback: () => ({ op: 'keep', final: { key: 'iron_pickaxe:1' }, active: { key: 'iron_ingot:3', method: 'explore' }, viaFallback: true }),
    maxRejections: 3,
  });
  planner.trigger('periodic_review');
  for (let i = 0; i < 4; i++) { clock += 4000; await flush(); planner.trigger('periodic_review'); planner.tick(); await flush(); }
  fail = false;
  planner.trigger('periodic_review');
  for (let i = 0; i < 4; i++) { clock += 4000; await flush(); planner.trigger('periodic_review'); planner.tick(); await flush(); }
  planner.close();
});

test('fallback suppresses every source in the rejection chain and clears its queue', async () => {
  const { createAsyncPlanner } = await loadPlanner();
  let clock = 0;
  let mode = 'reject';
  const requests = [];
  const reports = [];
  const planner = createAsyncPlanner({
    now: () => clock,
    complete: async ({ messages }) => { requests.push(messages); return {}; },
    build: async () => ({ basis: { v: 1 }, messages: [] }),
    validate: async () => {
      if (mode === 'reject') throw new Error('invalid_plan');
      return { op: 'keep', final: { key: 'iron_pickaxe:1' }, active: { key: 'iron_ingot:3', method: 'explore' } };
    },
    isCurrent: () => true,
    apply: () => {},
    fallback: () => ({ op: 'keep', viaFallback: true }),
    maxRejections: 3,
    report: (event, data) => reports.push([event, data]),
  });
  const settle = async () => { await flush(); planner.tick(); await flush(); };
  planner.trigger('low_food');
  await settle();
  clock += 3000;
  planner.tick();
  await settle();
  planner.trigger('periodic_review');
  planner.trigger('periodic_review');
  await settle();
  assert.ok(reports.some(([event, data]) => event === 'planner_committed' && data.fallback === true));
  assert.equal(requests.length, 3);

  const suppressedAt = requests.length;
  clock += 15000;
  planner.trigger('low_food');
  planner.trigger('periodic_review');
  await flush();
  assert.equal(requests.length, suppressedAt, 'queued same-source triggers must stay suppressed');

  clock += 15000;
  mode = 'accept';
  planner.trigger('low_food');
  await settle();
  assert.equal(requests.length, suppressedAt + 1, 'a legal commit clears the backoff immediately');
  planner.trigger('periodic_review');
  await flush();
  assert.equal(requests.length, suppressedAt + 2, 'later triggers are no longer suppressed');
  planner.close();
});

const loadController = () => import('../../src/competition/task-engine/async-controller.js');

test('a planner that always answers an invalid method still makes progress via fallback', async () => {
  const { runAsyncAchievementController } = await loadController();
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20 };
  const stock = { cobblestone: 64, stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, stone_shovel: 1, crafting_table: 1 };
  const events = [];
  const t0 = Date.now();
  const timeScale = 40; // accelerate the controller clock so the 60s periodic_review gate fires within the real-time budget
  const now = () => t0 + (Date.now() - t0) * timeScale;
  const placed = new Set();
  const keyOf = pos => pos.map(Math.floor).join(',');
  const ore = [1, 63, 0];
  let mined = false;
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(stock).filter(([, c]) => c > 0).map(([name, count]) => ({ name, count })) };
    if (route === 'events') return { events: [], last_seq: 0 };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') {
      return { blocks: !mined && (body.types ?? []).includes('iron_ore') ? [{ name: 'iron_ore', pos: ore }] : [] };
    }
    if (route === 'get_block') {
      if (!mined && keyOf(body.pos) === keyOf(ore)) return { name: 'iron_ore', diggable: true };
      return { name: placed.has(keyOf(body.pos)) ? 'crafting_table' : (body.pos[1] < 63 ? 'stone' : 'air') };
    }
    if (route === 'place') { placed.add(keyOf([body.x, body.y, body.z])); stock.crafting_table = Math.max(0, (stock.crafting_table ?? 0) - 1); return {}; }
    if (route === 'craft') {
      if (body.item === 'furnace') { stock.furnace = (stock.furnace ?? 0) + 1; stock.cobblestone -= 8; }
      return {};
    }
    if (route === 'dig') {
      if (keyOf(body.pos ?? [body.x, body.y, body.z]) === keyOf(ore)) {
        mined = true;
        stock.raw_iron = (stock.raw_iron ?? 0) + 1;
      }
      return {};
    }
    if (['posture', 'stop', 'chat', 'move_to', 'equip', 'control'].includes(route)) return {};
    throw new Error(`Unexpected ${route}`);
  } };
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'iron_ingot', quantity: 3 }, goal: {}, initialMethod: 'explore' },
    scope: { worldId: 'planner-fallback', sessionId: 'player' },
    signal: AbortSignal.timeout(6000),
    budget: { deadlineAt: t0 + 6000 * timeScale },
    now,
    jev: {},
    model: { async complete() {
      return { op: 'switch_method', final_goal: 'iron_ingot:3', active_goal: 'iron_ingot:3', method: 'mine', hint: 'mine iron' };
    } },
    trace: (event, data) => events.push([event, data]),
  });
  assert.ok(events.some(([e, d]) => e === 'planner_committed' && d.fallback === true),
    `expected fallback commit, got ${events.map(([e]) => e).join(',')}`);
  assert.ok(events.some(([e, d]) => e === 'action_dispatched' && ['craft', 'place', 'dig'].includes(d.route)),
    'expected a productive action after fallback');
});