import assert from 'node:assert/strict';
import test from 'node:test';

const loadWork = () => import('../../src/competition/task-engine/plan-work.js');
const loadLedger = () => import('../../src/competition/task-engine/plan-ledger.js');

const world = { status: { dimension: 'overworld', pos: [0.5, 64, 0.5] }, inventory: { cobblestone: 64, stone_pickaxe: 1 } };
const item = (name, quantity = 3) => ({ kind: 'item', item: name, quantity, key: `${name}:${quantity}` });

test('plannerWork surfaces smelt bootstrap prerequisites for iron_ingot', async () => {
  const { inspectWork, plannerWork } = await loadWork();
  const { createPlanLedger } = await loadLedger();
  const ledger = createPlanLedger({ finalGoal: 'iron_ingot:3' });
  const goal = item('iron_ingot');
  const work = inspectWork(goal, world, ledger);
  const lines = plannerWork(goal, work, world).filter(Boolean).join('\n');
  assert.ok(/furnace:1/.test(lines), `expected furnace prerequisite, got: ${lines}`);
  assert.ok(/raw_iron:/.test(lines), `expected raw_iron prerequisite, got: ${lines}`);
});

test('plannerWork surfaces prerequisites for a non-iron smelt product (copper_ingot)', async () => {
  const { inspectWork, plannerWork } = await loadWork();
  const { createPlanLedger } = await loadLedger();
  const ledger = createPlanLedger({ finalGoal: 'copper_ingot:3' });
  const goal = item('copper_ingot');
  const work = inspectWork(goal, world, ledger);
  const lines = plannerWork(goal, work, world).filter(Boolean).join('\n');
  assert.ok(/furnace:1/.test(lines), `expected furnace prerequisite for copper, got: ${lines}`);
  assert.ok(/raw_copper:/.test(lines), `expected raw_copper prerequisite, got: ${lines}`);
});

const loadController = () => import('../../src/competition/task-engine/async-controller.js');

test('the demand graph drives an alternative prerequisite instead of a 4b push', async () => {
  const { runAsyncAchievementController } = await loadController();
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20 };
  const stock = { cobblestone: 64, stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, stone_shovel: 1 };
  const events = [];
  const t0 = Date.now();
  const timeScale = 40; // accelerate the controller clock so the 60s periodic_review gate fires within the real-time budget
  const now = () => t0 + (Date.now() - t0) * timeScale;
  let pushed = false;
  const client = { async call(route) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(stock).filter(([, c]) => c > 0).map(([name, count]) => ({ name, count })) };
    if (route === 'events') return { events: [], last_seq: 0 };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return { name: 'air' };
    if (['posture', 'stop', 'chat', 'move_to', 'equip', 'control', 'dig', 'craft', 'place'].includes(route)) return {};
    throw new Error(`Unexpected ${route}`);
  } };
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'iron_ingot', quantity: 3 }, goal: {}, initialMethod: 'explore' },
    scope: { worldId: 'prereq-push', sessionId: 'player' },
    signal: AbortSignal.timeout(4000),
    budget: { deadlineAt: t0 + 4000 * timeScale },
    now,
    jev: {},
    model: { async complete() {
      if (pushed) return { op: 'keep', final_goal: 'iron_ingot:3', active_goal: 'raw_iron:3', method: 'underground_mine', hint: 'gather raw iron' };
      pushed = true;
      return { op: 'push_subgoal', final_goal: 'iron_ingot:3', active_goal: 'raw_iron:3', method: 'surface_gather', hint: 'gather raw iron' };
    } },
    trace: (event, data) => events.push([event, data]),
  });
  assert.ok(events.some(([e, d]) => e === 'demand_focused' && d.goal === 'raw_iron:3'),
    `expected the graph to focus the alternative prerequisite, got ${events.map(([e]) => e).join(',')}`);
  assert.ok(events.some(([e, d]) => e === 'planner_rejected' && d.reason === 'goal_already_on_stack'),
    'the graph-owned leaf must not be pushed again as a subgoal');
  assert.ok(events.some(([e, d]) => e === 'plan_state' && d.strategy?.kind === 'mine'),
    'the graph must publish the mine strategy it is executing');
  assert.ok(events.some(([e]) => e === 'iron_terrain_observation'), 'the controller must keep executing the leaf');
});

test('fallback also drives a non-iron smelt goal (copper_ingot)', async () => {
  const { runAsyncAchievementController } = await loadController();
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20 };
  const stock = { cobblestone: 64, stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, stone_shovel: 1, crafting_table: 1 };
  const events = [];
  const t0 = Date.now();
  const timeScale = 40; // accelerate the controller clock so the 60s periodic_review gate fires within the real-time budget
  const now = () => t0 + (Date.now() - t0) * timeScale;
  let mined = false;
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(stock).filter(([, c]) => c > 0).map(([name, count]) => ({ name, count })) };
    if (route === 'events') return { events: [], last_seq: 0 };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') {
      return { blocks: (body.types ?? []).includes('copper_ore') && !mined
        ? [{ name: 'copper_ore', pos: [1, 63, 0], dist: 2 }] : [] };
    }
    if (route === 'get_block') {
      if (!mined && body.pos[0] === 1 && body.pos[1] === 63 && body.pos[2] === 0) {
        return { name: 'copper_ore', diggable: true };
      }
      return { name: body.pos[1] < 63 ? 'stone' : 'air' };
    }
    if (route === 'dig') {
      const at = body.pos ?? [body.x, body.y, body.z];
      if (at[0] === 1 && at[1] === 63 && at[2] === 0) {
        mined = true;
        stock.raw_copper = (stock.raw_copper ?? 0) + 1;
      }
      return {};
    }
    if (['posture', 'stop', 'chat', 'move_to', 'equip', 'control', 'place'].includes(route)) return {};
    throw new Error(`Unexpected ${route}`);
  } };
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'copper_ingot', quantity: 3 }, goal: {}, initialMethod: 'explore' },
    scope: { worldId: 'copper-fallback', sessionId: 'player' },
    signal: AbortSignal.timeout(6000),
    budget: { deadlineAt: t0 + 6000 * timeScale },
    now,
    jev: {},
    model: { async complete() {
      return { op: 'switch_method', final_goal: 'copper_ingot:3', active_goal: 'copper_ingot:3', method: 'mine', hint: 'mine copper' };
    } },
    trace: (event, data) => events.push([event, data]),
  });
  assert.ok(events.some(([e, d]) => e === 'planner_committed' && d.fallback === true), 'expected fallback for copper goal');
  assert.ok(events.some(([e, d]) => e === 'action_dispatched' && ['craft', 'place', 'dig'].includes(d.route)),
    'expected productive action for copper goal');
});