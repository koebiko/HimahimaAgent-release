import assert from 'node:assert/strict';
import test from 'node:test';

const loadLedger = () => import('../../src/competition/task-engine/plan-ledger.js');
const loadPlanner = () => import('../../src/competition/task-engine/async-planner.js');
const loadNavigation = () => import('../../src/competition/task-engine/smart-navigation.js');
const loadSafety = () => import('../../src/competition/task-engine/tactical-safety.js');
const loadTask = () => import('../../src/competition/task-engine/jev-task.js');
const loadBoundary = () => import('../../src/competition/task-engine/execution-boundary.js');
const turn = () => new Promise(resolve => setImmediate(resolve));

const stoneKit = { stone_pickaxe: 1, stone_sword: 1, stone_shovel: 1, stone_axe: 1 };
const stoneKitItems = Object.keys(stoneKit).map(name => ({ name, count: 1 }));

test('equipped iron at the expedition entrance completes before the stone tools gate', async () => {
  const { runTaskEngineMainline } = await import('../../../benchmarks/minecraft/src/task-engine-agent.js');
  const pieces = ['iron_helmet', 'iron_chestplate', 'iron_leggings', 'iron_boots'];
  const status = { pos: [0.5, 64, 0.5], ready: true, alive: true, on_ground: true,
    health: 20, food: 20, dimension: 'overworld' };
  const client = { async call(route, body) {
    if (route === 'status') return status;
    if (route === 'inventory') return { items: ['iron_pickaxe', 'iron_sword'].map(name => ({ name, count: 1 })),
      armor: Object.fromEntries(pieces.map(name => [name, { name, count: 1 }])) };
    if (route === 'get_block') return { name: body.pos[1] < 64 ? 'stone' : 'air' };
    if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
    if (route === 'stop' || route === 'posture') return {};
    assert.fail('unexpected action ' + route);
  } };
  const events = [];
  const result = await runTaskEngineMainline({ stage: 'iron_expedition', client, jev: {},
    scope: { worldId: 'iron-expedition', sessionId: 'complete' },
    budget: { deadlineAt: Date.now() + 750 }, trace: event => events.push(event) });
  assert.equal(result.ok, true);
  assert.ok(events.includes('iron_expedition_returned'));
});

async function expeditionFixture(mode) {
  const { runTaskEngineMainline } = await import('../../../benchmarks/minecraft/src/task-engine-agent.js');
  const armorNames = ['iron_helmet', 'iron_chestplate', 'iron_leggings', 'iron_boots'];
  const armor = Object.fromEntries(armorNames.map(name => [name, { name, count: 1 }]));
  const start = [0.5, 64, 0.5];
  const status = { pos: start, alive: true, ready: true, on_ground: true, health: 20, food: 20, dimension: 'overworld' };
  const cave = mode === 'cave';
  const stock = { ...stoneKit, iron_pickaxe: 1, coal: 8, oak_log: 8, torch: 8, furnace: 2,
    crafting_table: 1, stick: 2, cooked_porkchop: cave ? 8 : 0 };
  const blocks = new Map([
    ['1,62,-2', 'iron_ore'], ['-1,62,-2', 'iron_ore'],
    ...(cave ? [['1,63,-1', 'cave_air'], ['1,64,-1', 'cave_air'], ['2,63,-1', 'iron_ore']] : []),
  ]);
  if (cave) blocks.delete('-1,62,-2');
  const key = pos => pos.map(Math.floor).join(',');
  const blockAt = pos => blocks.get(key(pos)) ?? (pos[1] >= 64 ? 'air' : 'stone');
  const clear = pos => /air$/.test(blockAt(pos));
  const events = [];
  const actions = [];
  let pigs = 2;
  let cooked;
  let output = [];
  let furnaceFuel = [];
  let heatPending = false;
  let landingReported = false;
  let delayedLanding = false;
  let landingReads = 0;
  let clock = Date.now();
  const client = { async call(route, body) {
    if (route === 'status') {
      if (landingReported && ++landingReads >= 2) status.on_ground = true;
      return { ...status };
    }
    if (route === 'events') return { events: [] };
    if (route === 'inventory') return { armor, items: Object.entries(stock).filter(([, count]) => count > 0)
      .map(([name, count]) => ({ name, count })) };
    if (route === 'get_block') return { name: blockAt(body.pos) };
    if (route === 'get_entities') return { entities: pigs && body?.types?.includes('pig')
      ? [{ id: pigs, name: 'pig', pos: [0.5, 64, 1.5], health: 10 }] : [] };
    if (route === 'find_blocks') {
      if (heatPending) {
        heatPending = false;
        clock += 10001;
      }
      return { blocks: [...blocks].filter(([, name]) => body.types.includes(name))
        .map(([pos, name]) => ({ pos: pos.split(',').map(Number), name })) };
    }
    if (route === 'stop' || route === 'posture' || route === 'chat') return {};
    actions.push(route);
    if (route === 'attack') {
      pigs--;
      stock.porkchop = (stock.porkchop ?? 0) + 8;
      return { killed: true };
    }
    if (route === 'use_item') {
      stock[body.item]--;
      status.food = 20;
      return {};
    }
    if (route === 'dig') {
      const point = body.pos ?? [body.x, body.y, body.z];
      if (blockAt(point) === 'iron_ore' && body.collect) stock.raw_iron = (stock.raw_iron ?? 0) + 1;
      blocks.set(key(point), 'air');
      return {};
    }
    if (route === 'control') {
      const [x, y, z] = status.pos.map(Math.floor);
      const xx = x - Math.round(Math.sin(body.yaw));
      const zz = z - Math.round(Math.cos(body.yaw));
      for (const dy of body.jump ? [1, 0, -1] : [0, -1]) {
        if (clear([xx, y + dy, zz]) && clear([xx, y + dy + 1, zz]) && !clear([xx, y + dy - 1, zz])) {
          status.pos = [xx + 0.5, y + dy, zz + 0.5];
          if (cave && !delayedLanding && key(status.pos) === '1,63,-1') {
            delayedLanding = true;
            status.on_ground = false;
          }
          break;
        }
      }
      return {};
    }
    if (route === 'move_to') return {};
    if (route === 'place') {
      blocks.set(key([body.x, body.y, body.z]), body.item);
      stock[body.item]--;
      return {};
    }
    if (route === 'window/view') return { sections: { input: [], output, fuel: furnaceFuel } };
    if (route === 'window/act') {
      for (const op of body.ops) {
        if (op.to === 'fuel') {
          stock[op.item] -= op.count;
          furnaceFuel = [{ name: op.item, count: op.count }];
        } else if (op.to === 'input') {
          stock[op.item] -= op.count;
          output = [{ name: op.item === 'porkchop' ? 'cooked_porkchop' : 'iron_ingot', count: op.count }];
          heatPending = true;
        } else if (op.from === 'output') {
          stock[op.item] = (stock[op.item] ?? 0) + output[0].count;
          output = [];
          if (op.item === 'cooked_porkchop') cooked = actions.length;
        }
      }
      return {};
    }
    if (route === 'craft') {
      if (body.item === 'torch') {
        stock.coal--;
        stock.stick--;
        stock.torch += 4;
        return {};
      }
      if (body.item === 'crafting_table') {
        assert.ok(stock.oak_planks >= 4);
        stock.oak_planks -= 4;
        stock.crafting_table = (stock.crafting_table ?? 0) + 1;
        return {};
      }
      assert.equal(body.item, 'iron_sword');
      assert.ok(stock.iron_ingot >= 2);
      stock.iron_ingot -= 2;
      stock.iron_sword = 1;
      if (mode === 'blocked') blocks.set('0,64,0', 'bedrock');
      return {};
    }
    assert.fail('unexpected expedition route ' + route);
  } };
  const result = await runTaskEngineMainline({ stage: 'iron_expedition', client, jev: {},
    scope: { worldId: 'iron-fixture', sessionId: mode },
    budget: { deadlineAt: clock + 60000 }, now: () => clock,
    signal: AbortSignal.timeout(mode === 'blocked' ? 4500 : 7500), trace(event, data) {
      events.push([event, data]);
      if (delayedLanding && event === 'navigation_step' && key(data.destination) === '1,63,-1') landingReported = true;
      if (mode === 'cave' && event === 'iron_cave_entered' && !events.some(([name]) => name === 'iron_resupply_started')) {
        stock.cooked_porkchop = 2;
        status.food = 12;
      }
      if (mode === 'cave' && event === 'iron_resupply_started') {
        delete stock.crafting_table;
        stock.oak_log -= 2;
        stock.oak_planks = 8;
        blocks.set('8,64,0', 'crafting_table');
      }
    },
  });
  const evidence = events.filter(([name, data]) => name.startsWith('iron_') || name === 'task_action_failed'
    || name === 'action_dispatched' && ['dig', 'craft', 'place', 'window/act'].includes(data.route) && data.body.collect !== false);
  return { result, events, stock, status, start, cooked, actions,
    evidence: { stock, events: evidence.slice(0, 32) } };
}

test('the expedition hunts the available pig before descending and returns after making the iron sword', async () => {
  const { result, events, status, start, cooked, actions, evidence } = await expeditionFixture('solid');
  assert.equal(result.ok, true, JSON.stringify({ result, evidence }));
  assert.ok(actions.indexOf('attack') < cooked && cooked <= actions.indexOf('dig'));
  assert.deepEqual(status.pos, start);
  assert.ok(events.some(([event]) => event === 'iron_stair_advanced'));
  assert.ok(!events.some(([event]) => event === 'iron_cave_entered'));
});

test('the expedition resupplies from a cave and resumes before returning with its equipment', async () => {
  const { result, events, status, start, actions, evidence } = await expeditionFixture('cave');
  assert.equal(result.ok, true, JSON.stringify({ result, evidence }));
  const names = events.map(([event]) => event);
  assert.ok(names.indexOf('iron_cave_entered') < names.indexOf('iron_resupply_started'));
  assert.ok(names.indexOf('iron_resupply_started') < names.indexOf('iron_resupply_resumed'));
  assert.ok(names.indexOf('iron_resupply_resumed') < names.indexOf('iron_expedition_returned'));
  assert.ok(actions.includes('use_item'));
  assert.ok(events.filter(([event]) => event === 'iron_expedition_departed').length === 1);
  assert.ok(actions.includes('attack'));
  assert.deepEqual(status.pos, start);
});

test('iron equipment crafting replaces a distant workbench when it has enough wood', async () => {
  const { inspectWork, materialWork } = await import('../../src/competition/task-engine/plan-work.js');
  const { createPlanLedger } = await loadLedger();
  const ledger = createPlanLedger({ finalGoal: 'iron_sword:1' });
  const goal = { ...ledger.active, source: 'iron_expedition' };
  const world = { inventory: { iron_ingot: 2, stick: 1, birch_log: 1 },
    status: { dimension: 'overworld', pos: [0.5, 64, 0.5] }, ironFacilityAllowed: ([x]) => x <= 4 };
  const nearby = [2, 64, 0];
  const distant = [8, 64, 0];
  ledger.landmarks.set('overworld:crafting_table', [distant, nearby]);
  assert.deepEqual(inspectWork(goal, world, ledger).station?.pos, nearby);
  ledger.landmarks.set('overworld:crafting_table', [distant]);
  const work = inspectWork(goal, world, ledger);
  assert.equal(work.station?.pos, undefined);
  assert.ok(materialWork(goal, work, world, ledger, { includeNeeds: true })
    .some(entry => entry.work.station?.item === 'birch_planks'));
  world.inventory.birch_planks = 4;
  assert.equal(inspectWork(goal, world, ledger).station?.item, 'crafting_table');
  delete world.inventory.birch_planks;
  delete world.inventory.birch_log;
  assert.deepEqual(inspectWork(goal, world, ledger).station?.pos, distant);
});

test('the expedition does not complete with a blocked return to the entrance', async () => {
  const { result, events, stock, evidence } = await expeditionFixture('blocked');
  assert.equal(stock.iron_sword, 1, JSON.stringify(evidence));
  assert.equal(result.ok, false);
  assert.ok(!events.some(([event]) => event === 'iron_expedition_returned'));
});

test('planner merges triggers and defers a changed plan while a physical action is running', async () => {
  const { createAsyncPlanner } = await loadPlanner();
  const requests = [];
  const applied = [];
  let finish;
  const planner = createAsyncPlanner({
    complete: ({ messages }) => {
      requests.push(messages);
      return new Promise(resolve => { finish = resolve; });
    },
    build: reasons => ({ messages: [{ role: 'user', content: reasons.join('+') }], basis: 1 }),
    validate: JSON.parse,
    isCurrent: basis => basis === 1,
    apply: decision => applied.push(decision),
  });
  planner.trigger('no_plan');
  await turn();
  planner.trigger('new_resource');
  planner.trigger('replan');
  finish('{"op":"switch_method"}');
  await turn();
  planner.tick({ actionInFlight: true });
  assert.equal(requests.length, 1);
  assert.deepEqual(applied, []);
  planner.tick();
  await turn();
  assert.deepEqual(applied, [{ op: 'switch_method' }]);
  assert.equal(requests[1][0].content, 'new_resource+replan');
  planner.close();
});

test('the planner pushes ordinary resource goals and the ledger completes them from inventory', async () => {
  const { createPlanLedger } = await loadLedger();
  const ledger = createPlanLedger({ finalGoal: 'iron_pickaxe:1' });
  const world = { inventory: { wooden_pickaxe: 1 }, status: { dimension: 'overworld', pos: [0, 64, 0] } };
  const proposal = { op: 'push_subgoal', final_goal: 'iron_pickaxe:1', active_goal: 'cobblestone:3',
    method: 'underground_mine', hint: 'Descend safely.' };
  assert.throws(() => ledger.validate({ ...proposal, op: 'replace_goal', final_goal: 'diamond:1' }, world));
  ledger.apply(ledger.validate(proposal, world));
  assert.equal(ledger.active.key, 'cobblestone:3');
  assert.equal(ledger.observe(world), false);
  assert.equal(ledger.observe({ ...world, inventory: { ...world.inventory, cobblestone: 3 } }), true);
  assert.equal(ledger.active.key, 'iron_pickaxe:1');
});

test('shaft and shore detours cease after six steps without closing on the destination', async () => {
  const { createMoveProgress } = await loadNavigation();
  const progress = createMoveProgress([10, 64, 0], [0, 64, 0]);
  for (let index = 0; index < 5; index++) {
    assert.equal(progress.record([0, 64, index % 2 + 1]).stalled, false);
  }
  assert.equal(progress.record([0, 64, 2]).stalled, true);
  assert.deepEqual(progress.record([1, 64, 0]), { progressed: true, stalled: false });
});

test('standing in shallow water and fighting at high health do not trigger emergency', async () => {
  const { assessHazard } = await loadSafety();
  assert.equal(assessHazard({ alive: true, in_water: true, on_ground: true, submerged: false,
    oxygen: 20, health: 14 }), null);
  assert.equal(assessHazard({ alive: true, in_water: true, on_ground: false, submerged: true,
    oxygen: 12, health: 20 }), 'water');
  assert.equal(assessHazard({ alive: true, health: 10, nearest_hostile: { dist: 9 } }), 'low_health');
});

test('Jev replan returns to the planner and service failure uses a legal fallback', async () => {
  const { selectTask } = await loadTask();
  const candidates = [{ id: 'a', kind: 'gather', distance: 2, label: 'Gather stone' },
    { id: 'b', kind: 'gather', distance: 3, label: 'Gather iron' }];
  assert.equal((await selectTask({ choose: async () => 'replan' }, {}, candidates)).kind, 'replan');
  const fallback = await selectTask({ choose: async () => { throw Error('offline'); } }, {}, candidates);
  assert.equal(fallback.value.id, 'a');
});

test('raw physical actions hold the shared execution lane and release it after settlement', async () => {
  const { createExecutionBoundary } = await loadBoundary();
  const noop = async () => {};
  const options = { laneKey: 'async-test', readState: async () => ({ safe: true, alive: true, idle: true }),
    persistIntent: noop, perform: noop, verifyEffect: noop, stop: noop };
  const first = createExecutionBoundary(options);
  const second = createExecutionBoundary(options);
  let release;
  const deadlineAt = Date.now() + 5000;
  const pending = first.executePrimitive({ deadlineAt, perform: () => new Promise(resolve => { release = resolve; }) });
  await turn();
  assert.equal(first.actionInFlight, true);
  await assert.rejects(second.executePrimitive({ deadlineAt, perform: noop }), { code: 'not_idle' });
  release('receipt');
  assert.equal(await pending, 'receipt');
  assert.equal(second.actionInFlight, false);
});

test('the benchmark V2 entry crafts the requested result through the async controller', async () => {
  const { adaptBenchmarkTaskGoal, runTaskEngineV2Agent } = await import('../../../benchmarks/minecraft/src/task-engine-agent.js');
  const inventory = { ...stoneKit, iron_ingot: 3, stick: 2 };
  const calls = [];
  const client = {
    async call(route, body) {
      calls.push({ route, body });
      if (route === 'status') return { ready: true, alive: true, busy: null, pos: [0, 64, 0], dimension: 'overworld' };
      if (route === 'inventory') return { items: Object.entries(inventory).filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })) };
      if (route === 'events') return { events: [] };
      if (route === 'get_entities') return { entities: [] };
      if (route === 'find_blocks') return { blocks: [{ name: 'crafting_table', pos: [1, 64, 0] }] };
      if (route === 'posture') return {};
      if (route === 'craft') {
        delete inventory.iron_ingot;
        delete inventory.stick;
        inventory.iron_pickaxe = 1;
        return { crafted: 'iron_pickaxe', gained: 1 };
      }
      throw Error(`Unexpected request ${route}`);
    },
  };
  const task = adaptBenchmarkTaskGoal('07_iron_pickaxe', {
    id: 'obtain-iron-pickaxe', output: { item: 'iron_pickaxe', count: 1 },
    requirements: { craftedThisRun: true },
  });
  const result = await runTaskEngineV2Agent({ client, task, jev: { choose: async () => 'replan' },
    scope: { worldId: 'fake-world', sessionId: 'fake-player' }, limits: {},
    budget: { deadlineAt: Date.now() + 5000, maxAttempts: 10 } });
  assert.equal(result.ok, true);
  assert.equal(result.controllerVersion, 'task-engine-async-4b-jev');
  assert.deepEqual(calls.find(call => call.route === 'craft')?.body,
    { item: 'iron_pickaxe', count: 1, stop_on: [] });
});

test('ordinary Jev requests use the task lane and task role', async () => {
  const { createTinyJevSession } = await import('../../../benchmarks/minecraft/src/tinyjev-session.js');
  const client = createTinyJevSession('http://127.0.0.1:4545/api/alpha/decisions', {
    async request(url, request) {
      assert.equal(request.headers['X-Jev-Lane'], 'task');
      assert.equal(request.headers['X-Jev-Role'], 'task');
      assert.ok(Number(request.headers['X-Request-Timeout-Ms']) <= 5000);
      return { ok: true, json: async () => ({ answers: { action: { choice: 'a0' } } }) };
    },
  });
  assert.equal(await client.choose({}), 'a0');
});

test('a failed native move advances the same destination by deterministic control', async () => {
  const { createSmartNavigation } = await loadNavigation();
  const { createPlanLedger } = await loadLedger();
  const ledger = createPlanLedger({ finalGoal: 'iron_pickaxe:1' });
  const world = { inventory: {}, status: { alive: true, dimension: 'overworld', pos: [0.5, 64, 0.5], on_ground: true } };
  const client = { async call(route, { pos } = {}) {
    if (route === 'status') return { ...world.status };
    if (route === 'inventory') return { items: [] };
    assert.equal(route, 'get_block');
    return { name: pos[1] < 64 ? 'stone' : 'air' };
  } };
  const calls = [];
  const actions = { async call(route, body) {
    calls.push({ route, body });
    if (route === 'move_to') throw Object.assign(new Error('blocked'), { code: 'path_not_found' });
    assert.equal(route, 'control');
    world.status.pos = [world.status.pos[0] + 1, 64, 0.5];
  } };
  const move = createSmartNavigation({ client, actions, ledger, getWorld: () => world });
  assert.deepEqual(await move([8.5, 64, 0.5], { maxSteps: 1 }), { status: 'moving', progressed: true });
  assert.deepEqual(calls.map(call => call.route), ['move_to', 'control']);
  assert.equal(calls[0].body.x, 8.5);
  assert.equal(world.status.pos[0], 1.5);
});

test('the declared mainline progresses through the ordered dimension and milestone stages', async () => {
  const { createMainlineTask, intersectEyeBearings, portalFrame } =
    await import('../../src/competition/task-engine/mainline-operations.js');
  const { createPlanLedger, NETHER_KIT } = await loadLedger();
  const task = createMainlineTask();
  const ledger = createPlanLedger({ finalGoal: task.goal.id, stages: task.stages });
  const world = { inventory: { ...NETHER_KIT, iron_pickaxe: 1 }, status: { dimension: 'overworld' },
    equipped: new Set(Object.keys(NETHER_KIT)), advancements: new Set() };
  ledger.observe(world);
  assert.equal(ledger.active.key, 'dimension:the_nether');
  world.status.dimension = 'the_nether';
  ledger.observe(world);
  assert.equal(ledger.active.key, 'minecraft:nether/find_fortress');
  assert.equal(portalFrame([1, 60, 2], [1, 0]).inside.length, 6);
  assert.deepEqual(intersectEyeBearings({ pos: [0, 60, 0], vector: [1, 1] },
    { pos: [10, 60, 0], vector: [-1, 1] }), [5, 60, 5]);
});

test('the controller resolves interchangeable wood from observations despite a concrete wood leaf', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const inventory = { ...stoneKit, iron_ingot: 3 };
  const crafted = [];
  const plans = [];
  let hasBirch = true;
  const crafts = {
    birch_planks: { use: { birch_log: 1 }, gain: 4 },
    stick: { use: { birch_planks: 2 }, gain: 4 },
    iron_pickaxe: { use: { iron_ingot: 3, stick: 2 }, gain: 1 },
  };
  const client = { async call(route, body) {
    if (route === 'status') return { ready: true, alive: true, pos: [0, 64, 0], dimension: 'overworld' };
    if (route === 'events') return { events: [] };
    if (route === 'inventory') return { items: Object.entries(inventory)
      .filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })) };
    if (route === 'find_blocks') return { blocks: [{ name: 'crafting_table', pos: [1, 64, 1] },
      ...(hasBirch && body.types.includes('birch_log') ? [{ name: 'birch_log', pos: [1, 64, 0] }] : [])] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'get_block') return { name: hasBirch && body.pos.join() === '1,64,0' ? 'birch_log' : 'air' };
    if (route === 'posture') return {};
    assert.deepEqual(body.stop_on, []);
    if (route === 'dig') {
      assert.equal(hasBirch, true);
      hasBirch = false;
      inventory.birch_log = 1;
      return { dug: 'birch_log' };
    }
    if (route === 'craft') {
      const { use, gain } = crafts[body.item];
      for (const [item, count] of Object.entries(use)) {
        assert.ok(inventory[item] >= count);
        inventory[item] -= count;
      }
      inventory[body.item] = (inventory[body.item] ?? 0) + gain;
      crafted.push(body.item);
      return { crafted: body.item, gained: gain };
    }
    throw Error(`Unexpected request ${route}`);
  } };
  const next = { 'iron_pickaxe:1': 'stick:2' };
  const result = await runAsyncAchievementController({ client, task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {} },
    scope: { worldId: 'fake-wood-world', sessionId: 'player' },
    budget: { deadlineAt: Date.now() + 5500, maxAttempts: 10 }, countMessages: async () => 50,
    model: { async complete({ messages, maxTokens }) {
      assert.equal(maxTokens, 128);
      const key = /Active goal: ([a-z_]+:\d+)/.exec(messages[1].content)[1];
      plans.push(key);
      return { op: next[key] ? 'push_subgoal' : 'switch_method', final_goal: 'iron_pickaxe:1',
        active_goal: next[key] ?? key, method: 'surface_gather', hint: 'Work near the crafting table.' };
    } },
  });
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(crafted, ['birch_planks', 'stick', 'iron_pickaxe']);
  assert.ok(plans.length > 0, 'the planner must still be consulted while the executor substitutes wood');
  assert.ok(plans.some(key => /_(?:log|planks):\d+$/.test(key)),
    `the graph leaf must be visible to the planner, got ${plans.join(',')}`);
});

test('an expired surface search with no anchor leaves the controller running', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  let clock = 0;
  let scans = 0;
  let planned = false;
  const client = { async call(route) {
    if (route === 'status') return { ready: true, alive: true, pos: [0, 64, 0], dimension: 'overworld' };
    if (route === 'events') return { events: [] };
    if (route === 'inventory') {
      if (scans === 2) clock = 36000;
      if (scans >= 3) clock = 50000;
      return { items: stoneKitItems };
    }
    if (route === 'find_blocks') {
      scans++;
      return { blocks: [] };
    }
    if (route === 'get_entities') return { entities: [] };
    if (route === 'get_block') return { name: 'air' };
    return {};
  } };
  const result = await runAsyncAchievementController({ client, task: { target: { item: 'oak_log', quantity: 1 }, goal: {} },
    scope: { worldId: 'no-anchor-world', sessionId: 'player' },
    now: () => clock, countMessages: async () => 50, budget: { deadlineAt: 50000 },
    model: { async complete() {
      const op = planned ? 'keep' : 'switch_method';
      planned = true;
      return { op, final_goal: 'oak_log:1', active_goal: 'oak_log:1', method: 'surface_gather', hint: '' };
    } },
  });
  assert.equal(result.status, 'deadline', result.reason);
});

test('a hand craft survives an attempted blacklist so iron ingots still reach a pickaxe', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const inventory = { ...stoneKit, iron_ingot: 3, oak_planks: 3 };
  const crafted = [];
  const jevOffers = [];
  const recipes = {
    stick: { use: { oak_planks: 2 }, gain: 4 },
    iron_pickaxe: { use: { iron_ingot: 3, stick: 2 }, gain: 1 },
  };
  const client = { async call(route, body) {
    if (route === 'status') return { ready: true, alive: true, pos: [0.5, 64, 0.5], dimension: 'overworld',
      on_ground: true, in_water: false, health: 20, food: 20, busy: null, time_of_day: 6000 };
    if (route === 'events') return { events: [] };
    if (route === 'inventory') return { items: Object.entries(inventory).filter(([, count]) => count > 0)
      .map(([name, count]) => ({ name, count })) };
    if (route === 'find_blocks') return { blocks: body.types?.includes('crafting_table')
      ? [{ name: 'crafting_table', pos: [1, 64, 1] }] : [] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'get_block') return { name: body.pos.join() === '1,64,1' ? 'crafting_table'
      : body.pos[1] < 64 ? 'stone' : 'air' };
    if (route === 'craft') {
      const recipe = recipes[body.item];
      assert.ok(recipe, `unexpected craft ${body.item}`);
      for (const [item, count] of Object.entries(recipe.use)) {
        assert.ok(inventory[item] >= count, `${body.item} needs ${item}`);
        inventory[item] -= count;
      }
      inventory[body.item] = (inventory[body.item] ?? 0) + recipe.gain;
      crafted.push(body.item);
      return { crafted: body.item, gained: recipe.gain };
    }
    if (['posture', 'stop', 'move_to', 'control', 'equip', 'use_item'].includes(route)) return { stopped: true };
    throw new Error(`Unexpected ${route}`);
  } };
  const result = await runAsyncAchievementController({
    client, task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {} },
    scope: { worldId: 'hand-craft-unlocks', sessionId: 'player' },
    budget: { deadlineAt: Date.now() + 6000 }, countMessages: async () => 50,
    jevActionPolicy: 'active',
    jev: { async decide(body) {
      const criteria = body?.questions?.action?.criteria ?? {};
      if (Object.values(criteria).some(label => /craft stick/i.test(label))) {
        jevOffers.push('stick');
        const replan = Object.entries(criteria).find(([, label]) => /replan/i.test(label))?.[0];
        return { choice: replan ?? Object.keys(criteria)[0] };
      }
      const pick = Object.entries(criteria).find(([, label]) => /craft iron_pickaxe/i.test(label))?.[0];
      return { choice: pick ?? Object.keys(criteria)[0] };
    } },
    model: { async complete() {
      return { op: 'keep', final_goal: 'iron_pickaxe:1', active_goal: 'iron_pickaxe:1',
        method: 'surface_gather', hint: '' };
    } },
  });
  assert.equal(result.ok, true, JSON.stringify({ result, inventory, crafted, jevOffers }));
  assert.deepEqual(crafted, ['stick', 'iron_pickaxe']);
  assert.deepEqual(jevOffers, [], 'a hand craft must bypass the replan menu');
});

test('hand crafts ignore attempted blacklists while placements and anchored stations do not', async () => {
  const { taskCandidates } = await import('../../src/competition/task-engine/plan-work.js');
  const { createPlanLedger } = await loadLedger();
  const ledger = createPlanLedger({ finalGoal: 'iron_pickaxe:1' });
  const world = { status: { dimension: 'overworld', pos: [0.5, 64, 0.5] }, inventory: {}, equipped: new Set() };
  const goal = { key: 'stick:2', kind: 'item', item: 'stick', quantity: 2, method: 'surface_gather' };
  const handWork = { station: { op: 'craft', item: 'stick', quantity: 4 } };
  const [hand] = taskCandidates(goal, world, handWork, null, ledger);
  assert.equal(hand.id, 'station:craft:stick::');
  ledger.attempted.add(hand.id);
  assert.equal(taskCandidates(goal, world, handWork, null, ledger).length, 1,
    'an old checkpoint attempted entry must not hide a hand craft');

  const placeWork = { station: { op: 'place', item: 'crafting_table' } };
  const [place] = taskCandidates(goal, world, placeWork, null, ledger);
  ledger.attempted.add(place.id);
  assert.equal(taskCandidates(goal, world, placeWork, null, ledger).length, 0,
    'an unscoped placement still exits through the attempted set');

  const anchored = { station: { op: 'craft', item: 'iron_pickaxe', quantity: 1, pos: [1, 64, 1] } };
  ledger.blockAnchor('overworld', 'crafting_table', [1, 64, 1], 60000);
  assert.equal(taskCandidates(goal, world, anchored, null, ledger).length, 0,
    'an anchored workstation keeps its anchor cooldown');
});

test('the planner prompt keeps the Food line and named food goals under budget pressure', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const inventory = { ...stoneKit, iron_ingot: 3, cobblestone: 64, coal: 16, torch: 8,
    oak_log: 6, shield: 1, bucket: 1, water_bucket: 1 };
  const captured = [];
  const countCalls = [];
  const client = { async call(route, body) {
    if (route === 'status') return { ready: true, alive: true, pos: [0.5, 64, 0.5], dimension: 'overworld',
      on_ground: true, in_water: false, health: 18, food: 12, busy: null, time_of_day: 6000, biome: 'plains' };
    if (route === 'events') return { events: [] };
    if (route === 'inventory') return { items: Object.entries(inventory).filter(([, count]) => count > 0)
      .map(([name, count]) => ({ name, count })) };
    if (route === 'find_blocks') return { blocks: body.types?.includes('stone')
      ? [{ name: 'stone', pos: [1, 63, 0] }, { name: 'coal_ore', pos: [2, 60, 0] }] : [] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'get_block') return { name: body.pos[1] < 64 ? 'stone' : 'air' };
    return {};
  } };
  const t0 = Date.now();
  const now = () => t0 + (Date.now() - t0) * 100;
  const abort = new AbortController();
  await runAsyncAchievementController({
    client, task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {} },
    scope: { worldId: 'hungry-prompt-budget', sessionId: 'player' },
    now, signal: abort.signal, budget: { deadlineAt: t0 + 65000 },
    countMessages: async messages => {
      countCalls.push(messages[1].content.length);
      return messages[1].content.length > 900 ? 2048 : 50;
    },
    model: { async complete({ messages }) {
      captured.push(messages[1].content);
      abort.abort();
      return { op: 'keep', final_goal: 'iron_pickaxe:1', active_goal: 'iron_pickaxe:1',
        method: 'surface_gather', hint: '' };
    } },
  });
  assert.ok(captured.length >= 1, 'the hungry planner must be consulted');
  assert.match(captured[0], /Food: hunger 12\/20/);
  assert.match(captured[0], /Push one of: apple:1 \[surface_gather\], beef:2 \[hunt\], melon_slice:3 \[surface_gather\], sweet_berries:2 \[surface_gather, explore\]\./);
  assert.ok(countCalls.length > 1 && countCalls.some(length => length > 900),
    `the prompt must actually be trimmed, lengths=${JSON.stringify(countCalls)}`);
});

test('a ready station does not trigger a low_food replan', async () => {
  const { shouldTriggerLowFood } = await import('../../src/competition/task-engine/async-controller.js');
  const world = { status: { food: 12, health: 18 }, inventory: {} };
  assert.equal(shouldTriggerLowFood({ work: { station: { op: 'craft', item: 'stick' } }, world }), false);
  assert.equal(shouldTriggerLowFood({ work: { station: null }, world }), true);
  assert.equal(shouldTriggerLowFood({ expedition: true, work: {}, world }), false);
  assert.equal(shouldTriggerLowFood({ preparation: true, work: {}, world }), false);
});

test('stone recipes use inventory and scan other reachable material sources', async () => {
  const { inspectWork, materialWork, scanWork, taskCandidates, verifyGatherReachability } =
    await import('../../src/competition/task-engine/plan-work.js');
  const { createPlanLedger } = await loadLedger();
  const ledger = createPlanLedger({ finalGoal: 'stone_pickaxe:1' });
  const goal = ledger.active;
  const world = { status: { dimension: 'overworld', pos: [0.5, 64, 0.5] }, equipped: new Set(),
    inventory: { wooden_pickaxe: 1, stick: 2, cobblestone: 1, blackstone: 1 } };
  ledger.landmarks.set('overworld:crafting_table', [[0, 64, 1]]);
  const work = inspectWork(goal, world, ledger);
  assert.ok(work.alternatives.some(choice => choice.join() === 'cobbled_deepslate:1'));
  assert.deepEqual(work.needs, []);
  const materials = materialWork(goal, work, world, ledger);
  const scan = await scanWork({ async call(route, body) {
    if (route === 'get_entities') return { entities: [] };
    assert.ok(body.types.includes('stone') && body.types.includes('deepslate') && body.types.includes('blackstone'));
    return { blocks: [{ name: 'deepslate', pos: [1, 64, 0] }] };
  } }, goal, world, work, { materials });
  const found = materials.flatMap(entry => taskCandidates(entry.goal, world, entry.work, scan, ledger));
  const [candidate] = await verifyGatherReachability({ call: async () => ({ name: 'air' }) }, world, found);
  assert.equal(candidate?.name, 'deepslate');
  assert.equal(candidate?.reachability, 'confirmed');
  world.inventory.cobbled_deepslate = 1;
  assert.equal(inspectWork(goal, world, ledger).station?.item, 'stone_pickaxe');
});

test('furnace fuel and quick-kit armor retain their alternative requirements', async () => {
  const { inspectWork, materialWork } = await import('../../src/competition/task-engine/plan-work.js');
  const { createPlanLedger } = await loadLedger();
  const world = { status: { dimension: 'overworld', pos: [0, 64, 0] }, at: 0, equipped: new Set(),
    inventory: { raw_iron: 1 } };
  const furnace = createPlanLedger({ finalGoal: 'iron_ingot:1' });
  furnace.facilities.set('overworld:1,64,1', { dimension: 'overworld', type: 'furnace', state: 'idle', pos: [1, 64, 1] });
  const missingFuel = inspectWork(furnace.active, world, furnace);
  assert.deepEqual(missingFuel.alternatives, [['coal:1'], ['charcoal:1']]);
  assert.deepEqual(missingFuel.needs, []);
  world.inventory.charcoal = 1;
  assert.equal(inspectWork(furnace.active, world, furnace).station?.fuel, 'charcoal');
  world.inventory.raw_iron = 9;
  world.inventory.coal = 1;
  const firstBatch = inspectWork({ ...furnace.active, quantity: 9 }, world, furnace);
  assert.equal(firstBatch.station?.quantity, 8);
  assert.equal(firstBatch.station?.fuelCount, 1);
  const kit = createPlanLedger({ finalGoal: 'kit:nether' });
  const goal = { ...kit.active, method: 'explore' };
  world.inventory.iron_ingot = 4;
  kit.landmarks.set('overworld:crafting_table', [[0, 64, 1]]);
  const work = inspectWork(goal, world, kit);
  assert.equal(work.alternatives.length, 4);
  assert.deepEqual(work.needs, ['shield:1', 'water_bucket:1']);
  assert.deepEqual(materialWork(goal, work, world, kit)
    .filter(entry => entry.work.station?.op === 'craft' && entry.goal.item.startsWith('iron_'))
    .map(entry => entry.goal.item), ['iron_boots']);
});

test('a drowning controller surfaces and swims to footing beyond the current depth scan', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const status = { ready: true, alive: true, busy: null, pos: [0.5, 60, 0.5], dimension: 'overworld',
    on_ground: false, in_water: true, submerged: true, oxygen: 10, health: 20 };
  const moves = [];
  const failures = [];
  const controller = new AbortController();
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: [] };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') {
      const [x, y] = body.pos;
      return { name: y <= 58 || (x < 0 || body.pos[2] !== 0) && y < 65 || x >= 3 && y <= 62 ? 'stone' : y <= 62 ? 'water' : 'air' };
    }
    if (route === 'posture' || route === 'stop') return {};
    if (route === 'control') {
      moves.push(body);
      if (moves.length === 1) {
        status.pos = [0.5, 62, 0.5];
        status.oxygen = 13;
        status.submerged = false;
      } else if (moves.length === 2) {
        status.pos = [1.5, 63, 0.5];
        status.oxygen = 20;
      } else {
        status.pos = [2.5, 63, 0.5];
        status.on_ground = true;
        controller.abort();
      }
      return {};
    }
    throw Error(`Unexpected request ${route}`);
  } };
  await runAsyncAchievementController({ client, task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {} },
    scope: { worldId: 'deep-water', sessionId: 'player' }, signal: controller.signal,
    budget: { deadlineAt: Date.now() + 3500 },
    jev: { async choose() { assert.fail('emergencies do not call Jev'); } },
    trace: (event, data) => { if (event === 'emergency_tactic_failed') failures.push(data); } });
  assert.deepEqual(failures, []);
  assert.equal(moves.length, 3);
  assert.equal(moves[0].jump, true);
  assert.equal(moves[0].forward, false);
  assert.ok(moves.slice(1).every(move => move.forward && Math.abs(move.yaw + Math.PI / 2) < 0.01));
  assert.equal(status.on_ground, true);
});

test('a confirmed bridge placement cannot send another old-route action after preemption', async () => {
  const { createSmartNavigation } = await loadNavigation();
  const { createPlanLedger } = await loadLedger();
  for (const reason of ['revised', 'emergency', 'cancelled']) {
    const ledger = createPlanLedger({ finalGoal: 'cobblestone:3' });
    const turn = new AbortController();
    const world = { inventory: { cobblestone: 3 }, status: { alive: true, ready: true, dimension: 'overworld',
      pos: [0.5, 64, 0.5], on_ground: true } };
    const blocks = new Map([['0,63,0', 'stone'], ['4,63,0', 'stone']]);
    let placed = false;
    const calls = [];
    const client = { async call(route, { pos } = {}) {
      if (route === 'status') return { ...world.status };
      if (route === 'inventory') return { items: [{ name: 'cobblestone', count: 3 }] };
      assert.equal(route, 'get_block');
      if (placed && pos.join() === '1,63,0') {
        placed = false;
        if (reason === 'revised') ledger.apply({ op: 'switch_method', active: { ...ledger.active, method: 'explore' } });
        else if (reason === 'emergency') ledger.emergency = { hazard: 'low_health' };
        else turn.abort();
      }
      return { name: blocks.get(pos.join()) ?? 'air' };
    } };
    const actions = { async call(route, body) {
      calls.push(route);
      assert.equal(route, 'place');
      blocks.set(body.pos.join(), body.item);
      placed = true;
    } };
    const move = createSmartNavigation({ client, actions, ledger, getWorld: () => world });
    const outcome = await move([4.5, 64, 0.5], { forceLocal: true, range: 0.45,
      signal: turn.signal });
    assert.equal(outcome.status, 'interrupted');
    assert.deepEqual(calls, ['place']);
    assert.deepEqual(ledger.failures, []);
  }
});

test('the public mainline adapter can run each declared stage separately', async () => {
  const { runTaskEngineMainline } = await import('../../../benchmarks/minecraft/src/task-engine-agent.js');
  const { NETHER_KIT } = await loadLedger();
  const cases = [
    ['iron_pickaxe', 'overworld', { iron_pickaxe: 1 }],
    ['nether_kit', 'overworld', NETHER_KIT],
    ['enter_nether', 'the_nether', {}],
    ['fortress', 'the_nether', { blaze_rod: 7 }, 'minecraft:nether/find_fortress'],
    ['pearls', 'the_nether', { ender_pearl: 14 }],
    ['stronghold', 'overworld', { ender_eye: 12 }, 'minecraft:story/follow_ender_eye'],
    ['enter_end', 'the_end', {}],
  ];
  for (const [stage, dimension, inventory, advancement] of cases) {
    const items = Object.entries({ ...stoneKit, ...inventory }).filter(([, count]) => count > 0).map(([name, count]) => ({ name, count }));
    const armor = items.filter(({ name }) => /^iron_(?:helmet|chestplate|leggings|boots)$/.test(name));
    const client = { async call(route) {
      if (route === 'status') return { ready: true, alive: true, pos: [0, 64, 0], dimension };
      if (route === 'inventory') return { items: items.filter(item => !armor.includes(item) && item.name !== 'shield'),
        armor, offhand: items.find(item => item.name === 'shield') };
      if (route === 'events') return { events: [] };
      if (route === 'advancements') return { advancements: advancement ? [{ id: advancement }] : [] };
      if (route === 'posture') return {};
      throw Error(`Unexpected request ${route}`);
    } };
    const result = await runTaskEngineMainline({ stage, client, jev: {},
      scope: { worldId: stage, sessionId: 'player' }, budget: { deadlineAt: Date.now() + 500 } });
    assert.equal(result.ok, true, `${stage}: ${result.reason}`);
  }
});

test('the chosen pearl method exclusively authorizes hunt, barter, or villager trade', async () => {
  const { createMainlineOperations } = await import('../../src/competition/task-engine/mainline-operations.js');
  const { inspectWork, taskCandidates } = await import('../../src/competition/task-engine/plan-work.js');
  const { createPlanLedger } = await loadLedger();
  const ledger = createPlanLedger({ finalGoal: 'ender_pearl:14' });
  const world = { inventory: { golden_boots: 1, gold_ingot: 8, emerald: 5 }, equipped: new Set(['golden_boots']),
    status: { dimension: 'the_nether', pos: [0, 64, 0] } };
  const scan = { entities: ['enderman', 'piglin', 'villager'].map((name, id) => ({ name, id, pos: [1, 64, 0], dist: 1 })) };
  const operations = createMainlineOperations({ world, client: { async call(route, { pos }) {
    return { name: [63, 66].includes(pos[1]) ? 'stone' : 'air' };
  } } });
  for (const [dimension, method, expected] of [
    ['the_nether', undefined, []], ['the_nether', 'hunt', ['enderman']],
    ['the_nether', 'surface_gather', ['barter']], ['the_nether', 'explore', []],
    ['overworld', 'explore', ['trade_pearl']], ['overworld', 'surface_gather', []],
  ]) {
    world.status.dimension = dimension;
    const goal = { ...ledger.active, method };
    const work = inspectWork(goal, world, ledger);
    work.mainline = await operations.next(goal, work, scan);
    assert.deepEqual(taskCandidates(goal, world, work, scan, ledger).map(candidate => candidate.type ?? candidate.name), expected);
  }
});

test('the selected portal method uses its own frame and materials', async () => {
  const { createMainlineOperations, portalFrame } = await import('../../src/competition/task-engine/mainline-operations.js');
  const { inspectWork } = await import('../../src/competition/task-engine/plan-work.js');
  const { createPlanLedger } = await loadLedger();
  const ledger = createPlanLedger({ finalGoal: 'dimension:the_nether' });
  const world = { inventory: { obsidian: 14, water_bucket: 1, lava_bucket: 1, flint_and_steel: 1 },
    status: { dimension: 'overworld', pos: [0, 64, 0] } };
  const ruin = portalFrame([10, 64, 10], [1, 0]);
  const obsidian = ruin.edges.slice(0, 3);
  const client = { async call(route, body) {
    if (route === 'find_blocks') return { blocks: obsidian.map(pos => ({ name: 'obsidian', pos })) };
    assert.equal(route, 'get_block');
    return { name: obsidian.some(pos => pos.join() === body.pos.join()) ? 'obsidian'
      : body.pos[1] === 63 ? 'stone' : 'air' };
  } };
  const operations = createMainlineOperations({ world, ledger, client });
  for (const [method, type] of [[undefined, undefined], ['surface_gather', 'cast_lava'],
    ['underground_mine', 'portal_frame'], ['explore', 'portal_frame']]) {
    const goal = { ...ledger.active, method };
    const candidate = await operations.next(goal, inspectWork(goal, world, ledger));
    assert.equal(candidate?.type, type);
    if (candidate) assert.equal(candidate.pos[2] === 10, method === 'explore');
  }
});

test('merchant select uses the pinned API receipt, including its nested output take', async () => {
  const { createMainlineOperations } = await import('../../src/competition/task-engine/mainline-operations.js');
  const actions = { async call(route, body) {
    assert.equal(body.entity_id, 123);
    if (route === 'window/view') return { window: 'merchant',
      options: [{ get: { name: 'ender_pearl', count: 1 }, give: [{ name: 'emerald', count: 5 }] }] };
    assert.equal(route, 'window/act');
    assert.deepEqual(body.ops, [{ op: 'select', option: 0 }]);
    return { done: [{ op: 'select', selected: 0, times: 1,
      results: [{ from: 'output', took: { ender_pearl: 1 } }] }], window: { window: 'merchant' } };
  } };
  const operations = createMainlineOperations({ actions, world: { inventory: { emerald: 5 } } });
  await operations.execute({ type: 'trade_pearl', entityId: 123 });
});

test('an interrupted craft is credited from post-stop inventory without crafting twice', async () => {
  const { adaptBenchmarkTaskGoal, runTaskEngineV2Agent } = await import('../../../benchmarks/minecraft/src/task-engine-agent.js');
  let crafts = 0;
  let stopped = false;
  const trace = [];
  const client = { async call(route) {
    if (route === 'status') return { ready: true, alive: true, busy: null, pos: [0, 64, 0], dimension: 'overworld' };
    if (route === 'inventory') return { items: [...stoneKitItems, ...(stopped ? [{ name: 'iron_pickaxe', count: 1 }]
      : [{ name: 'iron_ingot', count: 3 }, { name: 'stick', count: 2 }])] };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [{ name: 'crafting_table', pos: [1, 64, 0] }] };
    if (route === 'posture') return {};
    if (route === 'stop') { stopped = true; return {}; }
    if (route === 'craft') {
      crafts++;
      throw Object.assign(new Error('request_failed'), { code: 'request_failed' });
    }
    throw Error(`Unexpected request ${route}`);
  } };
  const task = adaptBenchmarkTaskGoal('07_iron_pickaxe', {
    id: 'obtain-iron-pickaxe', output: { item: 'iron_pickaxe', count: 1 },
    requirements: { craftedThisRun: true },
  });
  const result = await runTaskEngineV2Agent({ client, task, jev: {},
    scope: { worldId: 'interrupted-craft', sessionId: 'player' },
    budget: { deadlineAt: Date.now() + 1500 }, trace: (event, data) => trace.push([event, data]) });
  assert.equal(result.ok, true, result.reason);
  assert.equal(crafts, 1);
  assert.ok(trace.some(([event, data]) => event === 'operation_reconciled' && data.kind === 'craft'));
});

test('a scoped interruption fences just the uncertain target and reconciles after idle observation', async () => {
  const { createExecutionBoundary } = await loadBoundary();
  const noop = async () => {};
  const status = { safe: true, alive: true, ready: true, idle: true, busy: null };
  const options = { readState: async () => status, persistIntent: noop, perform: noop, verifyEffect: noop, stop: noop };
  const one = createExecutionBoundary({ ...options, laneKey: 'scoped-first' });
  const other = createExecutionBoundary({ ...options, laneKey: 'scoped-second' });
  const deadlineAt = Date.now() + 1000;
  const lost = () => { throw Object.assign(new Error('interrupted'), { code: 'interrupted' }); };
  const effects = [];
  for (const key of ['collect:1,64,0', 'kill:123']) {
    const effect = { key, reconcile: async observation => {
      effects.push(key);
      return observation.inventory.cobblestone > 0;
    } };
    await assert.rejects(one.executePrimitive({ deadlineAt, perform: lost, effect }), { code: 'interrupted' });
    await assert.rejects(one.executePrimitive({ deadlineAt, perform: noop, effect }), { code: 'reconcile_required' });
    await other.executePrimitive({ deadlineAt, perform: noop, effect });
  }
  await one.executePrimitive({ deadlineAt, perform: noop });
  await one.reconcilePrimitives({ status: { ...status, busy: 'dig' }, inventory: { cobblestone: 1 } });
  assert.deepEqual(effects, []);
  await one.reconcilePrimitives({ status, inventory: { cobblestone: 1 } });
  assert.deepEqual(effects, ['collect:1,64,0', 'kill:123']);
  assert.equal(one.primitivePending('collect:1,64,0'), false);
  assert.equal(one.primitivePending('kill:123'), false);
});

test('interrupted collection and hunting reconcile the affected block or entity with fresh inventory', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  for (const [item, name, route, kind, method] of [
    ['oak_log', 'oak_log', 'dig', 'collect', 'surface_gather'],
    ['porkchop', 'pig', 'attack', 'kill', 'hunt'],
  ]) {
    const pos = [1, 64, 0];
    let stopped = false, dispatched = 0;
    const reports = [];
    const client = { async call(endpoint, body) {
      if (endpoint === 'status') return { ready: true, alive: true, busy: null, pos: [0, 64, 0], dimension: 'overworld' };
      if (endpoint === 'inventory') return { items: [...stoneKitItems, ...(stopped ? [{ name: item, count: 1 }] : [])] };
      if (endpoint === 'events') return { events: [] };
      if (endpoint === 'get_entities') return { entities: kind === 'kill' && !stopped
        ? [{ id: 17, name, pos, dist: 1 }] : [] };
      if (endpoint === 'find_blocks') return { blocks: kind === 'collect' && !stopped ? [{ name, pos }] : [] };
      if (endpoint === 'get_block') return { name: kind === 'collect' ? (!stopped && body.pos.join() === pos.join() ? name : 'air')
        : [63, 66].includes(body.pos[1]) ? 'stone' : 'air' };
      if (endpoint === 'posture') return {};
      if (endpoint === 'stop') { stopped = true; return {}; }
      assert.equal(endpoint, route);
      assert.deepEqual(body.stop_on, []);
      dispatched++;
      throw Object.assign(new Error('interrupted'), { code: 'interrupted' });
    } };
    const key = `${item}:1`;
    const result = await runAsyncAchievementController({ client, task: { target: { item, quantity: 1 }, goal: {} },
      scope: { worldId: kind, sessionId: 'player' }, budget: { deadlineAt: Date.now() + 1500 },
      countMessages: async () => 50,
      model: { complete: async () => ({ op: 'switch_method', final_goal: key, active_goal: key, method, hint: '' }) },
      trace: (event, data) => { if (event === 'operation_reconciled') reports.push(data); } });
    assert.equal(result.ok, true, result.reason);
    assert.equal(dispatched, 1);
    assert.deepEqual(reports.map(report => [report.kind, report.subject, report.outcome]),
      [[kind, kind === 'collect' ? pos : 17, kind === 'collect' ? 'completed' : 'inventory_gain']]);
  }
});

test('an interrupted furnace load checks the same furnace before retrying', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const furnace = [1, 64, 0];
  const inventory = { ...stoneKit, raw_iron: 1, coal: 1 };
  const writes = [];
  let loaded = false;
  const client = { async call(route, body) {
    if (route === 'status') return { ready: true, alive: true, busy: null, pos: [0, 64, 0], dimension: 'overworld' };
    if (route === 'inventory') return { items: Object.entries(inventory).filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })) };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [{ name: 'furnace', pos: furnace }] };
    if (route === 'get_block') return { name: 'air' };
    if (route === 'posture' || route === 'stop') return {};
    if (route === 'window/view') {
      assert.deepEqual(body.pos, furnace);
      return { window: 'furnace', sections: { input: [], fuel: [],
        output: loaded ? [{ name: 'iron_ingot', count: 1 }] : [] } };
    }
    if (route === 'window/act') {
      assert.deepEqual(body.pos, furnace);
      if (body.ops[0].op === 'put') {
        assert.equal(loaded, false);
        writes.push('load');
        loaded = true;
        delete inventory.raw_iron;
        delete inventory.coal;
        throw Object.assign(new Error('request_failed'), { code: 'request_failed' });
      }
      writes.push('take');
      inventory.iron_ingot = 1;
      return { done: [{ from: 'output', took: { iron_ingot: 1 } }], window: { window: 'furnace' } };
    }
    throw Error(`Unexpected request ${route}`);
  } };
  const result = await runAsyncAchievementController({ client,
    task: { target: { item: 'iron_ingot', quantity: 1 }, goal: {} },
    scope: { worldId: 'pending-furnace', sessionId: 'player' },
    budget: { deadlineAt: Date.now() + 3500 }, countMessages: async () => 50,
    model: { async complete() {
      return { op: 'push_subgoal', final_goal: 'iron_ingot:1', active_goal: 'oak_log:1', method: 'surface_gather', hint: '' };
    } } });
  assert.equal(result.ok, true, `${result.reason}: ${writes.join(', ')}`);
  assert.deepEqual(writes, ['load', 'take']);
});

test('4B selects the kit branch and a quick kit cannot satisfy the full branch', async () => {
  const { createPlanLedger } = await loadLedger();
  const { inspectWork } = await import('../../src/competition/task-engine/plan-work.js');
  const world = { status: { dimension: 'overworld' }, inventory: { shield: 1, water_bucket: 1, iron_boots: 1 },
    equipped: new Set(['shield']) };
  for (const [method, quick] of [['explore', true], ['surface_gather', false]]) {
    const ledger = createPlanLedger({ finalGoal: 'kit:nether' });
    assert.equal(ledger.observe(world), false);
    ledger.apply(ledger.validate({ op: 'switch_method', final_goal: 'kit:nether', active_goal: 'kit:nether', method, hint: '' }, world));
    const work = inspectWork(ledger.active, world, ledger);
    assert.equal(work.station.item, 'iron_boots');
    assert.equal(work.needs.includes('cooked_beef:12'), !quick);
    assert.equal(ledger.observe({ ...world, equipped: new Set(['shield', 'iron_boots']) }), quick);
  }
});

test('an already equipped quick kit completes immediately when 4B selects it', async () => {
  const { runTaskEngineMainline } = await import('../../../benchmarks/minecraft/src/task-engine-agent.js');
  const writes = [];
  const client = { async call(route) {
    // Simulate an API without /get_section: the cache must degrade to single get_block reads
    // without emitting any action write.
    if (route === 'get_section') throw Object.assign(new Error('benchmark_route_denied'), { code: 'benchmark_route_denied' });
    if (route === 'status') return { alive: true, ready: true, on_ground: true, dimension: 'overworld', pos: [0, 64, 0] };
    if (route === 'inventory') return { items: [...stoneKitItems, { name: 'water_bucket', count: 1 }],
      armor: { feet: { name: 'iron_boots', count: 1 } }, offhand: { name: 'shield', count: 1 } };
    if (route === 'events') return { events: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'get_block') return { name: 'air' };
    if (route === 'posture') return {};
    writes.push(route);
    throw new Error(`Unexpected action ${route}`);
  } };
  const result = await runTaskEngineMainline({ stage: 'nether_kit', client, jev: {},
    budget: { deadlineAt: Date.now() + 2000 }, scope: { worldId: 'kit-ready', sessionId: 'player' },
    countMessages: async () => 100, model: { complete: async () =>
      ({ op: 'switch_method', final_goal: 'kit:nether', active_goal: 'kit:nether', method: 'explore', hint: '' }) } });
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(writes, []);
});

test('the pearl planner offers an explicit return to the Overworld for village trade', async () => {
  const { availableMethods, createPlanLedger, parseGoal } = await loadLedger();
  const { inspectWork, plannerWork } = await import('../../src/competition/task-engine/plan-work.js');
  const goal = parseGoal('ender_pearl:14');
  const nether = { status: { dimension: 'the_nether' }, inventory: {}, equipped: new Set() };
  assert.deepEqual(availableMethods(goal, nether).sort(), ['hunt', 'surface_gather']);
  assert.match(plannerWork(goal, inspectWork(goal, nether), nether).join('\n'), /dimension:overworld \[[^\]]*explore\]/);
  assert.deepEqual(availableMethods(goal, { ...nether, status: { dimension: 'overworld' } }).sort(), ['explore', 'hunt']);
  const ledger = createPlanLedger({ finalGoal: 'dimension:the_end', stages: ['ender_pearl:14', 'dimension:overworld'] });
  const decision = ledger.validate({ op: 'push_subgoal', final_goal: 'dimension:the_end', active_goal: 'dimension:overworld',
    method: 'explore', hint: 'Return to the Overworld to find villagers.' }, nether);
  ledger.apply(decision);
  assert.equal(ledger.active.key, 'dimension:overworld');
  ledger.observe({ ...nether, status: { dimension: 'overworld' } });
  assert.equal(ledger.active.key, 'ender_pearl:14');
});

test('hunting constructs and verifies a two-block-high shelter on flat ground', async () => {
  const { createMainlineOperations } = await import('../../src/competition/task-engine/mainline-operations.js');
  const { createPlanLedger } = await loadLedger();
  const ledger = createPlanLedger({ finalGoal: 'ender_pearl:14' });
  const world = { inventory: { cobblestone: 4 }, equipped: new Set(),
    status: { pos: [0.5, 64, 0.5], dimension: 'the_nether', on_ground: true } };
  const placed = new Map();
  const read = pos => placed.get(pos.join()) ?? (pos[1] < 64 ? 'stone' : 'air');
  const client = { async call(route, body) {
    assert.equal(route, 'get_block');
    return { name: read(body.pos) };
  } };
  const actions = { async call(route, { x, y, z, item }) {
    assert.equal(route, 'place');
    const supported = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]
      .some(([dx, dy, dz]) => read([x + dx, y + dy, z + dz]) !== 'air');
    assert.equal(supported, true);
    placed.set([x, y, z].join(), item);
    world.inventory[item]--;
  } };
  const operations = createMainlineOperations({ world, ledger, client, actions });
  const scan = { entities: [{ name: 'enderman', dist: 4, pos: [4, 64, 0], id: 42 }] };
  const goal = { ...ledger.active, method: 'hunt' };
  for (let index = 0; index < 4; index++) {
    const work = {};
    const step = await operations.next(goal, work, scan);
    assert.equal(work.waitForShelter, true);
    assert.equal(step?.type, 'pearl_shelter_place');
    await operations.execute(step);
  }
  const work = {};
  assert.equal(await operations.next(goal, work, scan), null);
  assert.equal(work.waitForShelter, false);
  assert.equal(read([0, 64, 0]), 'air');
  assert.equal(read([0, 65, 0]), 'air');
  assert.equal(read([0, 66, 0]), 'cobblestone');
});

test('hunting from under the roof lures the enderman without walking out', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const cancelled = new AbortController();
  const writes = [];
  const client = { async call(route, body) {
    if (route === 'status') return { alive: true, ready: true, on_ground: true, busy: null,
      dimension: 'the_nether', pos: [0.5, 64, 0.5] };
    if (route === 'inventory') return { items: [] };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') return { entities: body.types.includes('enderman')
      ? [{ id: 42, name: 'enderman', pos: [4.5, 64, 0.5], dist: 4 }] : [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_section') throw Object.assign(new Error('benchmark_route_denied'), { code: 'benchmark_route_denied' });
    if (route === 'get_block') return { name: [63, 66].includes(body.pos[1]) ? 'stone' : 'air' };
    if (route === 'posture' || route === 'stop') return {};
    writes.push({ route, body });
    cancelled.abort();
    return {};
  } };
  await runAsyncAchievementController({ client, task: { target: { item: 'ender_pearl', quantity: 1 }, goal: {} },
    scope: { worldId: 'roof', sessionId: 'player' }, budget: { deadlineAt: Date.now() + 1500 }, signal: cancelled.signal,
    countMessages: async () => 50, model: { complete: async () =>
      ({ op: 'switch_method', final_goal: 'ender_pearl:1', active_goal: 'ender_pearl:1', method: 'hunt', hint: '' }) } });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].route, 'control');
  assert.equal(writes[0].body.forward, undefined);
  assert.equal(writes[0].body.hit, undefined);
  assert.equal(writes[0].body.yaw, -Math.PI / 2);
});

test('the hazard poll rechecks magma without another hurt event and looks beyond the nearest hostile', async () => {
  const { observeHazard, updateEmergency } = await loadSafety();
  const status = { alive: true, on_ground: true, pos: [0.5, 64, 0.5], health: 20 };
  let support = 'magma_block', creeper = 4;
  let emergency = null;
  const client = { async call(route, body) {
    if (route === 'get_entities') return { entities: creeper ? [{ name: 'creeper', dist: creeper }] : [] };
    return { name: body.pos[1] === 63 ? support : 'air' };
  } };
  async function observe(hurt = []) {
    const input = await observeHazard(client, status, { hurt, emergency });
    emergency = updateEmergency(emergency, status, input);
    return emergency?.hazard;
  }
  assert.equal(await observe([{ source: 'hot_floor' }]), 'fire');
  for (let index = 0; index < 3; index++) assert.equal(await observe(), 'fire');
  support = 'stone';
  creeper = null;
  assert.equal(await observe(), 'fire');
  assert.equal(await observe(), undefined);
  creeper = 4;
  assert.equal(await observe(), 'creeper');
  creeper = 7;
  for (let index = 0; index < 3; index++) assert.equal(await observe(), 'creeper');
  creeper = null;
  assert.equal(await observe(), 'creeper');
  assert.equal(await observe(), undefined);
});

test('a settled step carries only measured progress to the next plan destination', async () => {
  const { createSmartNavigation } = await loadNavigation();
  const { createPlanLedger } = await loadLedger();
  const ledger = createPlanLedger({ finalGoal: 'cobblestone:1' });
  const world = { inventory: {}, status: { alive: true, pos: [0.5, 64, 0.5], dimension: 'overworld', on_ground: true } };
  const credited = [];
  const receipts = [];
  const client = { async call(route, { pos } = {}) {
    if (route === 'status') return { ...world.status };
    if (route === 'inventory') return { items: [] };
    return { name: pos[1] < 64 ? 'stone' : 'air' };
  } };
  let write = 0;
  const actions = { async call() {
    if (write++ === 0) {
      world.status.pos = [1.5, 64, 0.5];
      ledger.apply({ op: 'switch_method', active: { ...ledger.active, method: 'explore' } });
    }
  } };
  const move = createSmartNavigation({ client, actions, ledger, getWorld: () => world,
    onRebasedProgress: result => credited.push(result), onStep: result => receipts.push(result) });
  assert.equal((await move([8.5, 64, -0.5], { forceLocal: true })).status, 'interrupted');
  await move([9.5, 64, 0.5], { forceLocal: true });
  assert.equal(credited.length, 1);
  assert.deepEqual(credited[0].destination, [9.5, 64, 0.5]);
  assert.equal(receipts[0].physicalSuccess, true);
  assert.equal(receipts.at(-1).physicalSuccess, false);
});

test('TinyJev journals unavailable responses with planner concurrency', async () => {
  const { createTinyJevSession } = await import('../../../benchmarks/minecraft/src/tinyjev-session.js');
  const events = [];
  const metrics = { gateway_queue_wait_ms: null, model_infer_ms: null };
  const session = createTinyJevSession('http://127.0.0.1:4545/api/alpha/decisions', {
    record: (type, data) => events.push([type, data]),
    request: async () => new Response(JSON.stringify({ status: 'jev_unavailable', planner_phase: 'decode', metrics }),
      { status: 503 }),
  });
  await assert.rejects(session.choose({}), /tinyjev_http_503/);
  assert.equal(events.length, 1);
  const [type, data] = events[0];
  assert.equal(type, 'tinyjev_response');
  assert.equal(data.httpStatus, 503);
  assert.equal(data.plannerPhase, 'decode');
  assert.equal(data.plannerConcurrent, true);
  assert.equal(data.lane, 'task');
  assert.equal(data.role, 'task');
  assert.deepEqual(data.metrics, metrics);
});

test('cave mining requires combat gear and reports the known entrance and cluster reachability', async () => {
  const { availableMethods, parseGoal } = await loadLedger();
  const { plannerWork, verifyGatherReachability } = await import('../../src/competition/task-engine/plan-work.js');
  const goal = parseGoal('raw_iron:1');
  const world = { status: { pos: [0.5, 64, 0.5], dimension: 'overworld' }, inventory: { stone_pickaxe: 1 },
    cave: { distance: 8, access: 'unconfirmed' } };
  assert.equal(availableMethods(goal, world).includes('cave_mine'), false);
  let summary = plannerWork(goal, { needs: [] }, world).join('\n');
  assert.match(summary, /cave_mine.*sword.*shield.*food/);
  Object.assign(world.inventory, { stone_sword: 1, shield: 1, bread: 2 });
  assert.equal(availableMethods(goal, world).includes('cave_mine'), true);
  summary = plannerWork(goal, { needs: [] }, world).join('\n');
  assert.match(summary, /cave_mine.*8.*unconfirmed/);
  const choice = { id: 'ore', kind: 'gather', pos: [2, 64, 0], name: 'iron_ore', label: 'gather iron', distance: 2 };
  const blocked = { call: async () => ({ name: 'stone' }) };
  const [checked] = await verifyGatherReachability(blocked, world, [choice]);
  const { selectTask } = await loadTask();
  assert.equal((await selectTask(undefined, {}, [checked])).value, undefined);
  assert.equal((await selectTask({ choose: async () => 'a0' }, {}, [checked])).value.id, 'ore');
});


async function runBridgeSupply({ supplies = true } = {}) {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const status = { alive: true, ready: true, on_ground: true, busy: null, health: 20, food: 20,
    pos: [0.5, 64, 0.5], dimension: 'overworld' };
  const inventory = { ...stoneKit, cobblestone: 3 };
  const resources = new Map([['8,64,0', 'iron_ore']]);
  if (supplies) {
    resources.set('-1,64,0', 'stone');
    resources.set('-2,64,0', 'stone');
  }
  const built = new Set();
  const events = [];
  const diagnostics = [];
  let modelCalls = 0;
  const noModel = async () => { modelCalls++; throw new Error('unexpected_model_call'); };
  const cancel = new AbortController();
  const replan = async () => { modelCalls++; cancel.abort(); throw new Error('planner_notified'); };
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(inventory).filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })) };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [...resources].filter(([, name]) => body.types.includes(name))
      .map(([key, name]) => ({ name, pos: key.split(',').map(Number) })) };
    if (route === 'get_block') {
      const [x, y, z] = body.pos;
      const key = body.pos.join();
      if (built.has(key)) return { name: 'cobblestone' };
      if (resources.has(key)) return { name: resources.get(key), diggable: true };
      if (z !== 0 || y === 63 && (x >= -3 && x <= 0 || x >= 6 && x <= 9)) return { name: 'bedrock' };
      return { name: 'air' };
    }
    if (route === 'move_to') throw Object.assign(new Error('blocked'), { code: 'path_not_found' });
    if (route === 'place') {
      assert.ok(inventory.cobblestone > 0);
      inventory.cobblestone--;
      built.add(body.pos.join());
    } else if (route === 'control') {
      assert.equal(Math.abs(body.yaw + Math.PI / 2) < 0.01, true);
      status.pos = [status.pos[0] + 1, 64, 0.5];
    } else if (route === 'dig') {
      const key = [body.x, body.y, body.z].join();
      const resource = resources.get(key) === 'stone' ? 'cobblestone' : 'raw_iron';
      assert.ok(resources.delete(key));
      inventory[resource] = (inventory[resource] ?? 0) + 1;
    } else {
      assert.ok(['stop', 'posture', 'chat'].includes(route), route);
    }
    return {};
  } };
  const result = await runAsyncAchievementController({ client,
    task: { target: { item: 'raw_iron', quantity: 1 }, goal: {}, initialMethod: 'explore' },
    scope: { worldId: 'navigation-supply', sessionId: String(supplies) }, signal: cancel.signal, budget: { deadlineAt: Date.now() + 3000 },
    model: { complete: supplies ? noModel : replan }, jev: { choose: noModel },
    trace: (event, data) => {
      diagnostics.push({ event, ...data });
      if (event.startsWith('navigation_supply')) events.push({ event, ...data });
    } });
  return { result, modelCalls, built, events, diagnostics };
}

test('the async controller replenishes a five-block bridge from three cobblestone and resumes the ore target', async () => {
  const { result, modelCalls, built, events, diagnostics } = await runBridgeSupply();
  assert.equal(result.ok, true, JSON.stringify(diagnostics));
  assert.equal(modelCalls, 0);
  assert.equal(built.size, 5);
  assert.deepEqual(events.map(({ event, goal, deficit }) => [event, goal, deficit]), [
    ['navigation_supply_requested', 'cobblestone:5', 2], ['navigation_supply_completed', 'cobblestone:5', undefined],
  ]);
});

test('an unavailable navigation supply returns to the planner without pushing the same supply again', async () => {
  const { modelCalls, built, events } = await runBridgeSupply({ supplies: false });
  assert.equal(modelCalls, 1);
  assert.equal(built.size, 0);
  assert.deepEqual(events.map(({ event }) => event), ['navigation_supply_requested', 'navigation_supply_failed']);
});

test('combat preempts a pending Jev response and waits for held keys to release after an unconfirmed stop', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const cancel = new AbortController();
  const status = { alive: true, ready: true, on_ground: true, busy: null, health: 20, food: 20,
    pos: [0.5, 64, 0.5], dimension: 'overworld' };
  let monster = false;
  let stopAttempts = 0;
  let equipped = false;
  let dispatchedGather = false;
  const observed = [];
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: stoneKitItems };
    if (route === 'events') return { events: [] };
    if (route === 'find_blocks') return { blocks: [[2, 64, 0], [20, 64, 0]].map(pos => ({ name: 'oak_log', pos })) };
    if (route === 'get_entities') return { entities: monster ? [{ type: 'hostile',
      name: 'zombie', id: 1, pos: [0.5, 64, 3], dist: 2.5, health: 20 }] : [] };
    if (route === 'get_block') return { name: body.pos[1] === 63 ? 'stone' : 'air', diggable: true };
    if (route === 'stop') {
      stopAttempts++;
      if (stopAttempts === 1) return { stopped: true, released: false };
      status.held_controls = null;
      return { stopped: true, released: true };
    }
    if (route === 'equip') {
      assert.equal(status.held_controls, null);
      assert.equal(body.item, 'stone_sword');
      equipped = true;
      monster = false;
    }
    if (route === 'dig' || route === 'move_to') dispatchedGather = true;
    return {};
  } };
  await runAsyncAchievementController({ client,
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {}, initialMethod: 'surface_gather' },
    scope: { worldId: 'combat-hanging-model', sessionId: 'player' }, budget: { deadlineAt: Date.now() + 2500 },
    signal: cancel.signal, jev: { choose() {
      status.held_controls = { keys: ['forward'] };
      monster = true;
      return new Promise(() => {});
    } },
    trace(event) {
      observed.push(event);
      if (event === 'task_resumed') cancel.abort();
    } });
  assert.equal(equipped, true);
  assert.equal(dispatchedGather, false);
  assert.equal(stopAttempts, 2);
  assert.ok(observed.includes('stop_unconfirmed'));
  assert.ok(observed.indexOf('stop_unconfirmed') < observed.indexOf('stop_confirmed'));
  assert.ok(observed.indexOf('task_resumed') > observed.indexOf('combat_ended'));
});

test('the tool gate counts only missing stone tools and honors nether reservations', async () => {
  const { toolPreparation } = await import('../../src/competition/task-engine/plan-work.js');
  const world = { status: { dimension: 'overworld' }, inventory: { iron_pickaxe: 1, stone_sword: 1 } };
  assert.deepEqual(toolPreparation(world), {
    missing: ['stone_shovel', 'stone_axe'], target: 'cobblestone:4', materials: { cobblestone: 4, stick: 4 },
  });
  world.inventory = { wooden_pickaxe: 1 };
  assert.deepEqual(toolPreparation(world).materials, { cobblestone: 9, stick: 7 });
  world.status.dimension = 'the_nether';
  assert.equal(toolPreparation(world).target, null);
  world.inventory = { stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, cobblestone: 1, stick: 2 };
  assert.equal(toolPreparation(world).target, 'stone_shovel:1');
  world.reservations = { cobblestone: 1 };
  assert.equal(toolPreparation(world).target, null);
});

test('tool preparation makes a partial batch of sticks and crafts any affordable tool first', async () => {
  const { toolPreparation } = await import('../../src/competition/task-engine/plan-work.js');
  const world = { status: { dimension: 'overworld' },
    inventory: { stone_pickaxe: 1, cobblestone: 6, jungle_planks: 3 } };
  assert.equal(toolPreparation(world).target, 'stick:4');
  Object.assign(world.inventory, { stick: 4, jungle_planks: 1 });
  assert.equal(toolPreparation(world).target, 'stone_sword:1');
  Object.assign(world.inventory, { stone_sword: 1, stick: 3, cobblestone: 4 });
  assert.equal(toolPreparation(world).target, 'stone_shovel:1');
  Object.assign(world.inventory, { stone_shovel: 1, stick: 1, cobblestone: 3 });
  assert.equal(toolPreparation(world).target, 'stick:2');
  world.inventory = { wooden_pickaxe: 1, stick: 1, cobblestone: 2 };
  assert.equal(toolPreparation(world).target, 'stone_sword:1');
});

test('inventory recipes craft in place even with a recorded distant workbench', async () => {
  const { inspectWork } = await import('../../src/competition/task-engine/plan-work.js');
  const { createPlanLedger, parseGoal } = await loadLedger();
  const ledger = createPlanLedger({ finalGoal: 'iron_pickaxe:1' });
  ledger.landmarks.set('overworld:crafting_table', [[8, 70, 4]]);
  const work = inspectWork(parseGoal('stick:4'), { status: { dimension: 'overworld', pos: [0.5, 64, 0.5] },
    inventory: { jungle_planks: 3 }, equipped: new Set() }, ledger);
  assert.deepEqual(work.station, { op: 'craft', item: 'stick', quantity: 4 });
});

test('workbench planning picks the next usable table, then a spare when both are blocked', async () => {
  const { inspectWork } = await import('../../src/competition/task-engine/plan-work.js');
  const { createPlanLedger, parseGoal } = await loadLedger();
  const goal = { ...parseGoal('stone_pickaxe:1'), source: 'tool_gate' };
  const ledger = createPlanLedger({ finalGoal: 'iron_pickaxe:1' });
  const world = { status: { dimension: 'overworld', pos: [0.5, 64, 0.5] },
    inventory: { cobblestone: 3, stick: 2, crafting_table: 1 }, equipped: new Set() };
  const near = [1, 64, 0];
  const far = [4, 64, 0];
  ledger.landmarks.set('overworld:crafting_table', [far, near]);
  assert.deepEqual(inspectWork(goal, world, ledger).station.pos, near);
  ledger.blockAnchor('overworld', 'crafting_table', near);
  assert.deepEqual(inspectWork(goal, world, ledger).station.pos, far);
  ledger.blockAnchor('overworld', 'crafting_table', far);
  assert.deepEqual(inspectWork(goal, world, ledger).station, { op: 'place', item: 'crafting_table' });
});

test('tool preparation returns to the workbench through a stone stair', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const inventory = { stone_pickaxe: 1, stone_sword: 1, stone_shovel: 1, iron_pickaxe: 1, cobblestone: 3, stick: 2 };
  const status = { ready: true, alive: true, on_ground: true, pos: [0.5, 64, 0.5], dimension: 'overworld' };
  const table = [3, 66, 0];
  const blocks = new Map([
    ['0,64,0', 'air'], ['0,65,0', 'air'], ['0,66,0', 'stone'],
    ['1,65,0', 'air'], ['1,66,0', 'air'], ['1,67,0', 'air'],
    ['2,66,0', 'air'], ['2,67,0', 'air'], [table.join(','), 'crafting_table'],
  ]);
  const cuts = [];
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(inventory).map(([name, count]) => ({ name, count })) };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [{ name: 'crafting_table', pos: table }] };
    if (route === 'get_block') return { name: blocks.get(body.pos.join(',')) ?? 'bedrock' };
    if (route === 'move_to') throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    if (route === 'dig') {
      cuts.push(body.pos);
      blocks.set(body.pos.join(','), 'air');
      return {};
    }
    if (route === 'control') {
      const [x, y, z] = status.pos;
      status.pos = [x - Math.round(Math.sin(body.yaw)), y + Number(body.jump), z + Math.round(Math.cos(body.yaw))];
      return {};
    }
    if (route === 'craft') {
      assert.equal(body.item, 'stone_axe');
      assert.ok(status.pos[1] > 64);
      inventory.stone_axe = 1;
      return { crafted: body.item, gained: 1 };
    }
    if (route === 'posture' || route === 'stop') return {};
    throw new Error(route);
  } };
  const result = await runAsyncAchievementController({ client, task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {} },
    scope: { worldId: 'stone-stair-workbench', sessionId: 'player' }, budget: { deadlineAt: Date.now() + 2300 } });
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(cuts, [[0, 66, 0]]);
});

test('a blocked workbench is skipped and rebuilt beside the player', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const inventory = { stone_pickaxe: 1, stone_sword: 1, stone_shovel: 1, iron_pickaxe: 1,
    cobblestone: 3, stick: 2, oak_planks: 4 };
  const status = { ready: true, alive: true, on_ground: true, pos: [0.5, 64, 0.5], dimension: 'overworld' };
  const oldTable = [0, 70, 0];
  let placed;
  const actions = [];
  const client = { async call(route, body) {
    if (route === 'status') return status;
    if (route === 'inventory') return { items: Object.entries(inventory).filter(([, count]) => count > 0)
      .map(([name, count]) => ({ name, count })) };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [{ name: 'crafting_table', pos: oldTable },
      ...(placed ? [{ name: 'crafting_table', pos: placed }] : [])] };
    if (route === 'get_block') {
      const id = body.pos.join(',');
      return { name: id === placed?.join(',') || id === oldTable.join(',') ? 'crafting_table'
        : ['0,64,0', '0,65,0', '1,64,0', '-1,64,0'].includes(id) ? 'air' : 'bedrock' };
    }
    if (route === 'move_to') {
      actions.push('old_table');
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    if (route === 'craft') {
      actions.push(body.item);
      if (body.item === 'crafting_table') delete inventory.oak_planks;
      else assert.ok(placed);
      inventory[body.item] = 1;
      return { crafted: body.item, gained: 1 };
    }
    if (route === 'place') {
      assert.equal(body.item, 'crafting_table');
      if (body.x === 1) {
        actions.push('no_support');
        throw Object.assign(new Error('no_support'), { code: 'no_support' });
      }
      actions.push('place_table');
      placed = [body.x, body.y, body.z];
      delete inventory.crafting_table;
      return {};
    }
    if (route === 'posture' || route === 'stop') return {};
    throw new Error(route);
  } };
  const result = await runAsyncAchievementController({ client, task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {} },
    scope: { worldId: 'replace-blocked-workbench', sessionId: 'player' }, budget: { deadlineAt: Date.now() + 2300 } });
  assert.equal(result.ok, true, result.reason + ' ' + actions.join(','));
  // The remembered table six blocks above is outside the vertical reach now; it is not walked
  // to at all. The carried planks rebuild a table beside the body.
  assert.deepEqual(actions, ['crafting_table', 'no_support', 'place_table', 'stone_axe']);
});

test('empty-handed navigation can retrace the only corridor after a task change', async () => {
  const { createSmartNavigation } = await loadNavigation();
  const { createPlanLedger, parseGoal } = await loadLedger();
  const traces = [];
  for (const target of ['cobblestone:3', 'stone_pickaxe:1']) {
    const ledger = createPlanLedger({ finalGoal: 'iron_pickaxe:1' });
    ledger.apply({ op: 'push_subgoal', active: { ...parseGoal(target), method: 'surface_gather' } });
    ledger.recordPosition('overworld', [0.5, 64, 0.5]);
    ledger.recordPosition('overworld', [1.5, 64, 0.5]);
    const world = { inventory: {}, status: { alive: true, ready: true, on_ground: true,
      pos: [1.5, 64, 0.5], dimension: 'overworld' } };
    const calls = [];
    const client = { async call(route, body) {
      if (route === 'status') return { ...world.status };
      if (route === 'inventory') return { items: [] };
      assert.equal(route, 'get_block');
      const [x, y, z] = body.pos;
      return { name: z === 0 && x >= -1 && x <= 1 && y >= 64 && y <= 65 ? 'air' : 'bedrock' };
    } };
    const move = createSmartNavigation({ client, ledger, getWorld: () => world, actions: { async call(route, body) {
      if (route === 'move_to') throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
      assert.equal(route, 'control');
      world.status.pos = [world.status.pos[0] - Math.round(Math.sin(body.yaw)), 64, 0.5];
      calls.push(world.status.pos);
    } } });
    assert.equal((await move([-0.5, 64, 0.5], { range: 0.38 })).status, 'arrived');
    traces.push(calls);
  }
  assert.deepEqual(traces[0], [[0.5, 64, 0.5], [-0.5, 64, 0.5]]);
  assert.deepEqual(traces[1], traces[0]);
});

test('tool preparation carries a workbench before leaving one above a deep stone target', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const inventory = { wooden_pickaxe: 1, stick: 7, oak_planks: 4 };
  const actions = [];
  const abort = new AbortController();
  const client = { async call(route, body) {
    if (route === 'status') return { ready: true, alive: true, on_ground: true, pos: [0.5, 64, 0.5], dimension: 'overworld' };
    if (route === 'inventory') return { items: Object.entries(inventory).map(([name, count]) => ({ name, count })) };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') {
      assert.ok(!body.types.includes('cave_air'));
      return { blocks: [{ name: 'crafting_table', pos: [1, 64, 0] },
        ...(body.types.includes('stone') ? [{ name: 'stone', pos: [2, 57, 0] }] : [])] };
    }
    if (route === 'get_block') return { name: body.pos[1] < 64 ? 'stone' : 'air' };
    if (route === 'craft') {
      assert.equal(body.item, 'crafting_table');
      actions.push('craft_table');
      delete inventory.oak_planks;
      inventory.crafting_table = 1;
      return { crafted: body.item, gained: 1 };
    }
    if (route === 'move_to') {
      actions.push('move_to_stone');
      abort.abort();
      return {};
    }
    if (route === 'posture' || route === 'stop') return {};
    throw new Error(route);
  } };
  await runAsyncAchievementController({ client, task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {} },
    scope: { worldId: 'carry-workbench', sessionId: 'player' }, signal: abort.signal, budget: { deadlineAt: Date.now() + 1600 } });
  assert.deepEqual(actions, ['craft_table', 'move_to_stone']);
});

test('verified retreat positions survive plan revisions and reset on death or dimension changes', async () => {
  const { createPlanLedger, parseGoal } = await import('../../src/competition/task-engine/plan-ledger.js');
  const ledger = createPlanLedger({ finalGoal: 'raw_iron:3' });
  ledger.recordSafePosition('overworld', [0.5, 64, 0.5]);
  ledger.recordSafePosition('overworld', [1.5, 64, 0.5]);
  ledger.apply({ op: 'switch_method', active: { ...parseGoal('raw_iron:3'), method: 'explore' } });
  assert.equal(ledger.safePositions.length, 2);
  ledger.noteDeath();
  assert.equal(ledger.safePositions.length, 0);
  ledger.recordSafePosition('overworld', [0.5, 64, 0.5]);
  ledger.syncSafetyDimension('the_nether');
  assert.equal(ledger.safePositions.length, 0);
});

test('the controller crafts only missing gear before a satisfied iron objective', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  for (const dimension of ['overworld', 'the_end']) {
    const inventory = dimension === 'overworld'
      ? { iron_pickaxe: 1, stone_sword: 1, cobblestone: 4, stick: 4 } : { iron_pickaxe: 1 };
    const crafts = [];
    const trace = [];
    const client = { async call(route, body) {
      if (route === 'status') return { alive: true, ready: true, dimension, pos: [0.5, 64, 0.5] };
      if (route === 'events') return { events: [] };
      if (route === 'get_entities') return { entities: [] };
      if (route === 'inventory') return { items: Object.entries(inventory).filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })) };
      if (route === 'find_blocks') {
        assert.ok(!body.types.includes('cave_air'));
        return { blocks: [{ name: 'crafting_table', pos: [1, 64, 0] }] };
      }
      if (route === 'craft') {
        crafts.push(body.item);
        inventory.cobblestone -= body.item === 'stone_shovel' ? 1 : 3;
        inventory.stick -= 2;
        inventory[body.item] = 1;
        return { crafted: body.item, gained: 1 };
      }
      if (route === 'posture' || route === 'stop') return {};
      throw new Error(route);
    } };
    const result = await runAsyncAchievementController({ client, task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {} },
      scope: { worldId: 'craft-only-missing', sessionId: dimension }, budget: { deadlineAt: Date.now() + 2000 },
      trace: (event, data) => trace.push([event, data]) });
    assert.equal(result.ok, true, JSON.stringify({ dimension, inventory, result, trace: trace.slice(-12) }));
    assert.deepEqual(crafts, dimension === 'overworld' ? ['stone_shovel', 'stone_axe'] : []);
    assert.ok(trace.some(([event]) => event === 'tool_gate_released'));
  }
});

function caveFixture(type) {
  const blocks = new Map();
  const put = (x, y, z, name) => blocks.set([x, y, z].join(','), name);
  const stand = (x, y, z, air = 'air') => {
    put(x, y - 1, z, 'stone');
    put(x, y, z, air);
    put(x, y + 1, z, air);
    put(x, y + 2, z, air);
  };
  const start = [0.5, 64, 0.5];
  stand(0, 64, 0);
  if (type === 'opening') {
    stand(1, 64, 0);
    stand(2, 63, 0, 'cave_air');
    stand(3, 63, 0, 'cave_air');
    stand(4, 63, 0, 'cave_air');
    put(4, 63, 0, 'iron_ore');
    put(0, 62, 1, 'cave_air');
    put(0, 61, 1, 'air');
    put(0, 60, 1, 'air');
  } else if (type === 'chamber') {
    for (const [x, bottom, top] of [[1, 62, 65], [2, 61, 64]]) {
      for (let y = bottom; y <= top; y++) put(x, y, 0, 'stone');
    }
    stand(3, 61, 0, 'cave_air');
    stand(4, 61, 0, 'cave_air');
    stand(3, 61, 1, 'cave_air');
    stand(3, 61, 2, 'cave_air');
    put(3, 63, 0, 'stone');
    put(3, 61, 2, 'iron_ore');
    for (let x = 0; x <= 3; x++) {
      for (let y = 60; y <= 67; y++) {
        put(x, y, -1, 'stone');
        if (!blocks.has([x, y, 1].join(','))) put(x, y, 1, 'stone');
      }
    }
  } else {
    stand(1, 64, 0);
    stand(2, 64, 0);
    stand(3, 64, 0);
    put(1, 64, 0, 'sandstone');
    put(1, 65, 0, 'oak_log');
    put(3, 64, 0, 'iron_ore');
  }
  return { blocks, start };
}

test('the controller cuts to near ore and explores known openings and sealed chambers before mining', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  for (const type of ['wall', 'opening', 'chamber', 'rearm', 'dead_end', 'prep_stone']) {
    const opening = ['rearm', 'dead_end'].includes(type);
    const preparingStone = type === 'prep_stone';
    const { blocks, start } = caveFixture(opening ? 'opening' : preparingStone ? 'chamber' : type);
    if (preparingStone) blocks.set('3,61,2', 'stone');
    const status = { pos: start, dimension: 'overworld', alive: true, ready: true, on_ground: true, health: 20, food: 20 };
    const events = [];
    let ore = 0;
    let hasAxe = !preparingStone;
    let dugPrepRoute = false;
    let minedPrepStone = false;
    let lostSword = false;
    let hasSword = true;
    const abort = new AbortController();
    const actions = [];
    const client = { async call(route, body) {
      if (route === 'status') return { ...status };
      if (route === 'events') return { events: [] };
      if (route === 'get_entities') return { entities: [] };
      if (route === 'inventory') return { items: [
        ...stoneKitItems.filter(item => (hasSword || item.name !== 'stone_sword') && (hasAxe || item.name !== 'stone_axe')),
        ...(hasAxe ? [] : [{ name: 'cobblestone', count: minedPrepStone ? 3 : 2 }, { name: 'stick', count: 2 }]),
        ...(ore ? [{ name: 'raw_iron', count: ore }] : []),
        ...(!hasSword ? [{ name: 'cobblestone', count: 2 }, { name: 'stick', count: 1 }] : []),
      ] };
      if (route === 'get_block') return { name: blocks.get(body.pos.join(',')) ?? 'bedrock' };
      if (route === 'find_blocks') {
        const caveOnly = body.types.includes('cave_air');
        if (caveOnly) {
          assert.ok(hasSword && hasAxe);
          assert.deepEqual(body.types, ['cave_air']);
        } else assert.ok(body.types.includes('furnace') && body.types.includes('crafting_table'));
        const entries = [...blocks].filter(([pos, name]) => body.types.includes(name)
          && (!preparingStone || name !== 'stone' || pos === '3,61,2')
          && (name !== 'iron_ore' || type === 'wall' || type !== 'dead_end'
            && events.some(([event]) => event === 'iron_cave_advanced')))
          .map(([pos, name]) => ({ pos: pos.split(',').map(Number), name }));
        if (preparingStone && !caveOnly) entries.push({ pos: [3, 61, 1], name: 'crafting_table' });
        if (!hasSword && !caveOnly) entries.push({ pos: [0, 64, 1], name: 'crafting_table' });
        return { blocks: entries };
      }
      if (route === 'move_to') throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
      if (route === 'craft') {
        if (preparingStone) {
          assert.ok(dugPrepRoute && minedPrepStone);
          assert.equal(body.item, 'stone_axe');
          hasAxe = true;
          return { crafted: body.item, gained: 1 };
        }
        assert.deepEqual(status.pos, start);
        assert.equal(body.item, 'stone_sword');
        actions.push(body.item);
        hasSword = true;
        return { crafted: body.item, gained: 1 };
      }
      if (route === 'dig') {
        assert.ok(hasSword);
        const pos = (body.pos ?? [body.x, body.y, body.z]).join(',');
        if (preparingStone && body.collect) {
          assert.equal(pos, '3,61,2');
          minedPrepStone = true;
        } else if (preparingStone) dugPrepRoute = true;
        if (blocks.get(pos) === 'iron_ore') ore++;
        blocks.set(pos, 'air');
        return {};
      }
      if (route === 'control') {
        const [x, y, z] = status.pos;
        const nx = x - Math.round(Math.sin(body.yaw));
        const nz = z + Math.round(Math.cos(body.yaw));
        const clear = (tx, ty, tz) => ['air', 'cave_air'].includes(blocks.get([tx, ty, tz].join(',')));
        const landing = [y + Number(body.jump), y, y - 1].find(ny => clear(Math.floor(nx), ny, Math.floor(nz))
          && clear(Math.floor(nx), ny + 1, Math.floor(nz)) && !clear(Math.floor(nx), ny - 1, Math.floor(nz)));
        if (landing !== undefined) status.pos = [nx, landing, nz];
        if (type === 'rearm' && !lostSword && nx === 3.5 && landing === 63) {
          lostSword = true;
          hasSword = false;
        }
        return {};
      }
      if (route === 'stop' || route === 'posture' || route === 'chat') return {};
      throw new Error(route);
    } };
    const result = await runAsyncAchievementController({ client, task: { target: { item: 'raw_iron', quantity: 1 }, goal: {} },
      scope: { worldId: 'iron-cave', sessionId: type }, budget: { deadlineAt: Date.now() + 4000 },
      signal: abort.signal, trace(event, data) {
        events.push([event, data]);
        if (type === 'dead_end' && event === 'iron_exploration_exhausted'
          || preparingStone && event === 'tool_gate_released') abort.abort();
      } });
    const names = events.map(([event]) => event);
    if (preparingStone) {
      assert.ok(hasAxe && dugPrepRoute && minedPrepStone, JSON.stringify({ result, events: events.slice(-8) }));
      assert.ok(names.includes('tool_gate_released'));
      continue;
    }
    if (type === 'dead_end') {
      assert.ok(events.some(([event, data]) => event === 'iron_cave_exited' && data.reachedEntrance));
      assert.equal(names.filter(event => event === 'iron_cave_entered').length, 1);
      continue;
    }
    assert.equal(result.ok, true, type + ' ' + JSON.stringify({ result, events: events.filter(([event]) => /iron_cave|navigation_step|task_action_failed/.test(event)).slice(0, 22) }));
    assert.ok(names.includes('iron_milestone'));
    if (type === 'rearm') {
      assert.deepEqual(actions, ['stone_sword']);
      assert.ok(names.includes('tool_gate_retreat'));
      assert.equal(names.filter(event => event === 'tool_gate_released').length, 2);
    }
    if (type !== 'wall') {
      const entry = events.find(([event]) => event === 'iron_cave_entered')?.[1];
      assert.equal(entry?.type, opening ? 'opening' : type);
      assert.ok(names.indexOf('iron_cave_entered') < names.indexOf('iron_cave_advanced'));
      assert.ok(names.indexOf('iron_cave_advanced') < names.indexOf('iron_milestone'));
    }
  }
});

test('empty and wooden-tool starts gather nearby wood and stone before scanning caves', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  for (const startingTools of [{}, { wooden_pickaxe: 1, wooden_sword: 1 }]) {
    const inventory = { ...startingTools };
    const crafts = [];
    const abort = new AbortController();
    const recipes = {
      oak_planks: [4, { oak_log: 1 }],
      stick: [4, { oak_planks: 2 }],
      crafting_table: [1, { oak_planks: 4 }],
      wooden_pickaxe: [1, { oak_planks: 3, stick: 2 }],
      stone_pickaxe: [1, { cobblestone: 3, stick: 2 }],
      stone_sword: [1, { cobblestone: 2, stick: 1 }],
      stone_shovel: [1, { cobblestone: 1, stick: 2 }],
      stone_axe: [1, { cobblestone: 3, stick: 2 }],
    };
    const blocks = new Map();
    let placedTable;
    let nearBlock = 0;
    const client = { async call(route, body) {
      if (route === 'status') return { alive: true, ready: true, on_ground: true, dimension: 'overworld', pos: [0.5, 64, 0.5] };
      if (route === 'events') return { events: [] };
      if (route === 'get_entities') return { entities: [] };
      if (route === 'inventory') return { items: Object.entries(inventory).filter(([, count]) => count > 0)
        .map(([name, count]) => ({ name, count })) };
      if (route === 'find_blocks') {
        assert.ok(!body.types.includes('cave_air'));
        blocks.clear();
        if (placedTable) blocks.set(placedTable, 'crafting_table');
        for (const [name, pos] of [['oak_log', [0, 64, -1]], ['stone', (nearBlock++ % 2 ? [-1, 64, 0] : [0, 64, 1])]]) {
          if (body.types.includes(name) && !blocks.has(pos.join(','))) blocks.set(pos.join(','), name);
        }
        return { blocks: [...blocks].map(([pos, name]) => ({ pos: pos.split(',').map(Number), name })) };
      }
      if (route === 'get_block') return { name: blocks.get(body.pos.join(',')) ?? (body.pos[1] === 63 ? 'stone' : 'air') };
      if (route === 'dig') {
        const pos = [body.x, body.y, body.z].join(',');
        const block = blocks.get(pos);
        assert.ok(['oak_log', 'stone'].includes(block));
        if (block === 'stone') assert.ok(inventory.wooden_pickaxe || inventory.stone_pickaxe);
        const gain = block === 'stone' ? 'cobblestone' : block;
        blocks.delete(pos);
        inventory[gain] = (inventory[gain] ?? 0) + 1;
        return {};
      }
      if (route === 'craft') {
        const [output, inputs] = recipes[body.item];
        const runs = Math.ceil(body.count / output);
        for (const [name, quantity] of Object.entries(inputs)) {
          assert.ok(inventory[name] >= quantity * runs, body.item + ' needs ' + name);
          inventory[name] -= quantity * runs;
        }
        inventory[body.item] = (inventory[body.item] ?? 0) + runs * output;
        crafts.push(body.item);
        return { crafted: body.item, gained: runs * output };
      }
      if (route === 'place') {
        assert.equal(body.item, 'crafting_table');
        inventory.crafting_table--;
        placedTable = [body.x, body.y, body.z].join(',');
        blocks.set(placedTable, body.item);
        return {};
      }
      if (['stop', 'posture', 'chat'].includes(route)) return {};
      throw new Error(route);
    } };
    const result = await runAsyncAchievementController({ client, task: { target: { item: 'raw_iron', quantity: 1 }, goal: {} },
      scope: { worldId: 'local-preparation', sessionId: String(Boolean(startingTools.wooden_pickaxe)) },
      signal: abort.signal, budget: { deadlineAt: Date.now() + 3500 }, trace(event) {
        if (event === 'tool_gate_released') abort.abort();
      } });
    assert.equal(result.reason, 'cancelled', JSON.stringify({ result, inventory, crafts }));
    assert.deepEqual(crafts.filter(item => item.startsWith('stone_')).sort(), Object.keys(stoneKit).sort());
  }
});

test('three raw iron in the Overworld do not bypass a missing shovel', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const abort = new AbortController();
  const inventory = { stone_pickaxe: 1, stone_sword: 1, stone_axe: 1, raw_iron: 3, cobblestone: 1, stick: 4, coal: 1 };
  const writes = [];
  const client = { async call(route, body) {
    if (route === 'status') return { alive: true, ready: true, dimension: 'overworld', pos: [0.5, 64, 0.5] };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'inventory') return { items: Object.entries(inventory).filter(([, count]) => count > 0)
      .map(([name, count]) => ({ name, count })) };
    if (route === 'find_blocks') return { blocks: [
      { name: 'crafting_table', pos: [1, 64, 0] }, { name: 'furnace', pos: [-1, 64, 0] },
    ] };
    if (route === 'craft') {
      writes.push(body.item);
      assert.equal(body.item, 'stone_shovel');
      inventory.cobblestone--;
      inventory.stick -= 2;
      inventory.stone_shovel = 1;
      return { crafted: body.item, gained: 1 };
    }
    if (route === 'window/view') return { sections: {} };
    if (route === 'window/act') {
      writes.push(body.ops.find(op => op.to === 'input').item);
      abort.abort();
      return {};
    }
    if (route === 'posture' || route === 'stop') return {};
    throw new Error(route);
  } };
  await runAsyncAchievementController({ client, task: { target: { item: 'iron_ingot', quantity: 3 }, goal: {} },
    scope: { worldId: 'smelting-after-shovel', sessionId: 'player' }, signal: abort.signal,
    budget: { deadlineAt: Date.now() + 2200 } });
  assert.deepEqual(writes, ['stone_shovel', 'raw_iron']);
});

test('an iron ingot goal holding no raw iron engages cave surveying rather than wandering', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const abort = new AbortController();
  const events = [];
  const inventory = { stone_pickaxe: 1, stone_sword: 1, stone_shovel: 1, stone_axe: 1, cooked_beef: 4 };
  const client = { async call(route, body) {
    if (route === 'status') return { alive: true, ready: true, on_ground: true, dimension: 'overworld',
      pos: [0.5, 64, 0.5], health: 20, food: 20 };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'inventory') return { items: Object.entries(inventory).map(([name, count]) => ({ name, count })) };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return { name: body.pos[1] < 64 ? 'stone' : 'air' };
    if (route === 'posture' || route === 'stop') return {};
    throw new Error(route);
  } };
  await runAsyncAchievementController({ client, task: { target: { item: 'iron_ingot', quantity: 3 }, goal: {} },
    scope: { worldId: 'iron-ingot-survey', sessionId: 'player' }, signal: abort.signal,
    trace: event => { events.push(event); if (event === 'iron_terrain_observation') abort.abort(); },
    budget: { deadlineAt: Date.now() + 4000 } });
  assert.ok(events.includes('iron_terrain_observation'),
    `expected cave surveying for an iron_ingot goal, saw: ${events.join(', ')}`);
});

test('tool preparation reaches a blocked source from a stand in the same cluster', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const inventory = { stone_pickaxe: 1, stone_sword: 1, stone_shovel: 1, iron_pickaxe: 1, cobblestone: 2, stick: 2 };
  const pos = [4, 64, 0];
  const other = [6, 64, 0];
  const table = [5, 64, 1];
  const status = { ready: true, alive: true, on_ground: true, pos: [0.5, 64, 0.5], dimension: 'overworld' };
  const targets = [];
  let mined = false;
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(inventory).map(([name, count]) => ({ name, count })) };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') {
      assert.ok(!body.types.includes('cave_air'));
      return { blocks: [{ name: 'crafting_table', pos: table }, { name: 'stone', pos },
        ...(!mined ? [{ name: 'stone', pos: other }] : [])] };
    }
    if (route === 'get_block') {
      if (body.pos.join(',') === pos.join(',') || !mined && body.pos.join(',') === other.join(',')) return { name: 'stone' };
      const [x, y, z] = body.pos;
      return { name: z === 0 && y >= 64 && [0, 5, 6].includes(x) ? 'air' : 'bedrock' };
    }
    if (route === 'move_to') {
      targets.push(body.x);
      if (body.x === pos[0]) throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
      status.pos = [5.5, 64, 0.5];
      return {};
    }
    if (route === 'dig') {
      // The blocked source is now dug from the stand next to it, so any of the two
      // nearby sources may be collected first.
      assert.ok([pos[0], other[0]].includes(body.x));
      mined = true;
      inventory.cobblestone++;
      return {};
    }
    if (route === 'craft') {
      assert.equal(body.item, 'stone_axe');
      inventory.stone_axe = 1;
      return { crafted: body.item, gained: 1 };
    }
    if (route === 'posture' || route === 'stop') return {};
    throw new Error(route);
  } };
  const result = await runAsyncAchievementController({ client, task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {} },
    scope: { worldId: 'alternate-preparation-source', sessionId: 'player' }, budget: { deadlineAt: Date.now() + 3000 } });
  assert.equal(result.ok, true, result.reason);
  // Direct approach first, then a stand instead of the same blocked coordinate.
  assert.equal(targets[0], pos[0]);
  assert.ok(targets.includes(5.5), `expected a stand approach, got ${JSON.stringify(targets)}`);
  assert.ok(inventory.cobblestone >= 3);
});

test('controller prioritizes delayed drop after confirmed kill even if Jev rejects', { timeout: 5000 }, async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const inventory = { ...stoneKit };
  const status = { ready: true, alive: true, busy: null, on_ground: true, pos: [0.5, 64, 0.5], dimension: 'overworld', health: 20, food: 20 };
  let pig1Alive = true;
  let dropVisible = false;
  let dropPicked = false;
  let postAttackChecks = 0;
  let jevCalls = 0;
  let attackTimeout = null;
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'events') return { events: [] };
    if (route === 'inventory') return { items: Object.entries(inventory).filter(([, c]) => c > 0).map(([name, count]) => ({ name, count })) };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return { name: body.pos[1] < 64 ? 'stone' : 'air' };
    if (route === 'get_entities') {
      if (!pig1Alive && !dropVisible && !dropPicked && body.types?.includes('item')) {
        postAttackChecks++;
        if (postAttackChecks >= 2) dropVisible = true; // delayed drop spawn seen on controller retry wait
      }
      const entities = [];
      if (dropVisible) entities.push({ id: 9, name: 'item', item: 'porkchopx1', pos: [2.5, 64, 0.5], dist: Math.hypot(2.5 - status.pos[0], 0.5 - status.pos[2]) });
      if (pig1Alive) entities.push({ id: 1, name: 'pig', pos: [2.5, 64, 0.5], dist: 2, health: 10 });
      entities.push({ id: 2, name: 'pig', pos: [12.5, 64, 0.5], dist: Math.hypot(12.5 - status.pos[0], 0.5 - status.pos[2]), health: 10 });
      return { entities };
    }
    if (route === 'attack') {
      assert.equal(body.entity_id, 1);
      attackTimeout = body.timeout;
      pig1Alive = false;
      // Unmodified mc-agent-api 2aa4b6d returns killed: false when max_hits ends slightly before death packet
      return { killed: false, hits: 2, interval_ms: 625, ms: 650, inventory: { ...inventory } };
    }
    if (route === 'move_to') {
      status.pos = [body.x, body.y, body.z];
      if (dropVisible && Math.hypot(body.x - 2.5, body.z - 0.5) < 0.6) {
        dropVisible = false;
        dropPicked = true;
        inventory.porkchop = (inventory.porkchop ?? 0) + 1;
      }
      return {};
    }
    if (route === 'posture' || route === 'stop') return {};
    throw new Error(route);
  } };
  const result = await runAsyncAchievementController({
    client,
    task: { target: { item: 'porkchop', quantity: 1 }, goal: {}, initialMethod: 'hunt' },
    scope: { worldId: 'delayed-drop-priority', sessionId: 'player' },
    budget: { deadlineAt: Date.now() + 3000 },
    jev: { async choose() { jevCalls++; return 'a0'; } },
  });
  assert.equal(result.ok, true, result.reason);
  assert.equal(attackTimeout, 3000);
  assert.ok(inventory.porkchop >= 1);
  // Delayed drop inside 8m bypasses Jev deterministically on the next scan
  assert.equal(dropVisible, false);
  assert.ok(jevCalls <= 1);
});

test('controller ignores distant pickup replan blacklisting and distinguishes target leaving view from kill', { timeout: 5000 }, async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const inventory = { ...stoneKit };
  const status = { ready: true, alive: true, busy: null, on_ground: true, pos: [0.5, 64, 0.5], dimension: 'overworld', health: 20, food: 20 };
  let pig1Spawned = false;
  let distantDropPresent = true;
  let jevCalls = 0;
  let replanTriggered = false;
  const attacks = [];
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'events') return { events: [] };
    if (route === 'inventory') return { items: Object.entries(inventory).filter(([, c]) => c > 0).map(([name, count]) => ({ name, count })) };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return { name: body.pos[1] < 64 ? 'stone' : 'air' };
    if (route === 'get_entities') {
      return {
        entities: [
          ...(distantDropPresent ? [{ id: 90, name: 'item', item: 'porkchopx1', pos: [9.5, 64, 0.5], dist: Math.hypot(9.5 - status.pos[0], 0.5 - status.pos[2]) }] : []),
          ...(!pig1Spawned ? [{ id: 1, name: 'pig', pos: [2, 64, 0.5], dist: Math.hypot(2 - status.pos[0], 0.5 - status.pos[2]), health: 10 }]
            : [{ id: 3, name: 'pig', pos: [11, 64, 0.5], dist: Math.hypot(11 - status.pos[0], 0.5 - status.pos[2]), health: 10 }]),
          ...(replanTriggered ? [{ id: 2, name: 'pig', pos: [8.5, 64, 0.5], dist: Math.hypot(8.5 - status.pos[0], 0.5 - status.pos[2]), health: 10 }] : []),
        ],
      };
    }
    if (route === 'attack') {
      attacks.push(body.entity_id);
      if (body.entity_id === 2) {
        pig1Spawned = true; // pig 2 leaves tracking range; unmodified 2aa4b6d reports killed: true with no drop or gain
        return { killed: true, hits: 1 };
      }
      inventory.porkchop = (inventory.porkchop ?? 0) + 1;
      return { killed: true, hits: 1 };
    }
    if (route === 'move_to') {
      status.pos = [body.x, body.y, body.z];
      if (distantDropPresent && Math.hypot(body.x - 9.5, body.z - 0.5) <= 0.6) {
        distantDropPresent = false;
        inventory.porkchop = (inventory.porkchop ?? 0) + 1;
      }
      return {};
    }
    if (route === 'posture' || route === 'stop') return {};
    throw new Error(route);
  } };
  const result = await runAsyncAchievementController({
    client,
    task: { target: { item: 'porkchop', quantity: 2 }, goal: {}, initialMethod: 'hunt' },
    scope: { worldId: 'despawn-not-kill', sessionId: 'player' },
    budget: { deadlineAt: Date.now() + 3000 },
    jev: { async choose(_ctx, candidates) {
      jevCalls++;
      if (jevCalls === 1) return 'replan';
      const idx = candidates.findIndex(c => c.kind === 'pickup' || (c.kind === 'hunt' && (c.entityId === 2 || c.entityId === 3)));
      return `a${idx >= 0 ? idx : 0}`;
    } },
    model: { async complete() {
      replanTriggered = true;
      return { op: 'keep', final_goal: 'porkchop:2', active_goal: 'porkchop:2', method: 'hunt', hint: '' };
    } },
  });
  assert.equal(result.ok, true, result.reason);
  assert.equal(replanTriggered, true);
  assert.equal(distantDropPresent, false, 'pickup candidate must remain eligible even after Jev replan with op=keep');
  assert.deepEqual(attacks, [2, 3]);
  assert.ok(inventory.porkchop >= 2);
});

test('controller retries transient pickup_unconfirmed once instead of blacklisting drop immediately', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const inventory = { ...stoneKit };
  const status = { ready: true, alive: true, busy: null, on_ground: true, pos: [0.5, 64, 0.5], dimension: 'overworld', health: 20, food: 20 };
  let dropPresent = true;
  let scansWithDrop = 0;
  const failures = [];
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'events') return { events: [] };
    if (route === 'inventory') return { items: Object.entries(inventory).filter(([, c]) => c > 0).map(([name, count]) => ({ name, count })) };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return { name: body.pos[1] < 64 ? 'stone' : 'air' };
    if (route === 'get_entities') {
      if (body.radius === 64 && dropPresent) scansWithDrop++;
      if (body.radius === 8 && scansWithDrop >= 2 && dropPresent) {
        dropPresent = false;
        inventory.porkchop = 1;
      }
      return { entities: dropPresent ? [{ id: 10, name: 'item', item: 'porkchopx1', pos: [2.5, 64, 0.5], dist: Math.hypot(2.5 - status.pos[0], 0.5 - status.pos[2]) }] : [] };
    }
    if (route === 'move_to') {
      status.pos = [body.x, body.y, body.z];
      return {};
    }
    if (route === 'posture' || route === 'stop') return {};
    throw new Error(route);
  } };
  const result = await runAsyncAchievementController({
    client,
    task: { target: { item: 'porkchop', quantity: 1 }, goal: {}, initialMethod: 'hunt' },
    scope: { worldId: 'transient-pickup', sessionId: 'player' },
    budget: { deadlineAt: Date.now() + 3000 },
    jev: { async choose() { assert.fail('nearby pickup is deterministic'); } },
    trace: (event, data) => { if (event === 'task_action_failed') failures.push(data); },
  });
  assert.equal(result.ok, true, result.reason);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].code, 'pickup_unconfirmed');
  assert.equal(inventory.porkchop, 1);
});

test('controller blacklists unreachable drop immediately and moves on to reachable pig', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const inventory = { ...stoneKit };
  const status = { ready: true, alive: true, busy: null, on_ground: true, pos: [0.5, 64, 0.5], dimension: 'overworld', health: 20, food: 20 };
  const failures = [];
  const attacked = [];
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'events') return { events: [] };
    if (route === 'inventory') return { items: Object.entries(inventory).filter(([, c]) => c > 0).map(([name, count]) => ({ name, count })) };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') {
      const [x, y] = body.pos;
      if (x >= 4 && y >= 64 && y <= 66) return { name: 'bedrock', diggable: false };
      return { name: y < 64 ? 'stone' : 'air' };
    }
    if (route === 'get_entities') {
      return {
        entities: [
          { id: 11, name: 'item', item: 'porkchopx1', pos: [6.5, 64, 0.5], dist: Math.hypot(6.5 - status.pos[0], 0.5 - status.pos[2]) },
          { id: 12, name: 'pig', pos: [-2.5, 64, 0.5], dist: Math.hypot(-2.5 - status.pos[0], 0.5 - status.pos[2]), health: 10 },
        ],
      };
    }
    if (route === 'move_to') {
      if (body.x > 3) throw Object.assign(new Error('blocked'), { code: 'path_not_found' });
      status.pos = [body.x, body.y, body.z];
      return {};
    }
    if (route === 'attack') {
      attacked.push(body.entity_id);
      inventory.porkchop = 1;
      return { killed: true, hits: 1 };
    }
    if (route === 'posture' || route === 'stop') return {};
    throw new Error(route);
  } };
  const result = await runAsyncAchievementController({
    client,
    task: { target: { item: 'porkchop', quantity: 1 }, goal: {}, initialMethod: 'hunt' },
    scope: { worldId: 'unreachable-drop', sessionId: 'player' },
    budget: { deadlineAt: Date.now() + 3000 },
    jev: { async choose() { return 'a0'; } },
    trace: (event, data) => { if (event === 'task_action_failed') failures.push(data); },
  });
  assert.equal(result.ok, true, result.reason);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].code, 'path_not_found');
  assert.deepEqual(attacked, [12]);
  assert.equal(inventory.porkchop, 1);
});

test('reachable shore BFS skips closer walled banks, detects open ocean, and survivalChoices digs low roof', async () => {
  const { findReachableShore, survivalChoices } = await loadSafety();
  // East shore (x=2) is walled; south/west walled; north open until dry shore at z=-6
  const shore = await findReachableShore(async ([x, y, z]) => {
    if (z === -6 && x === 0) return { name: y <= 62 ? 'stone' : 'air' };
    if (x === 2 || x === -1 || z === 1) return { name: y <= 65 ? 'stone' : 'air' };
    if (z < -6 || Math.abs(x) > 0 && z < 1) return { name: y <= 65 ? 'stone' : 'air' };
    return { name: y <= 62 ? 'water' : 'air' };
  }, [0.5, 62, 0.5]);
  assert.equal(shore.status, 'shore');
  assert.deepEqual(shore.pos, [0.5, 63, -5.5]);
  assert.equal(shore.firstStep, 'north');

  const ocean = await findReachableShore(async ([, y]) => ({ name: y <= 62 ? 'water' : 'air' }), [0.5, 62, 0.5], { maxRadius: 4 });
  assert.equal(ocean.status, 'no_shore');
  assert.ok(ocean.openDirections.length > 0);

  // Submerged under diggable low roof, standing on the floor -> clear_head at the ceiling block.
  const choices = await survivalChoices({
    async call(route, { pos }) {
      assert.equal(route, 'get_block');
      if (pos[1] === 62) return { name: 'stone', diggable: true };
      return { name: pos[1] <= 61 ? 'water' : 'air' };
    },
  }, { status: { pos: [0.5, 60, 0.5], on_ground: true, submerged: true, in_water: true, oxygen: 10 } },
  { hazard: 'water', failed: new Set() });
  assert.equal(choices[0]?.id, 'clear_head');
  assert.deepEqual(choices[0]?.pos, [0, 62, 0]);
});

test('water emergency announces once, exits to non-emergency water recovery on surfacing, and preempts on re-submerge', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  // Fixture: start [0.5, 60, 0.5] submerged, 3-block water channel x=0..2, grass bank at x=3, y=62
  const status = {
    alive: true, ready: true, busy: null, pos: [0.5, 60, 0.5], dimension: 'overworld',
    on_ground: false, in_water: true, submerged: true, oxygen: 10, health: 20, food: 20,
  };
  const chats = [];
  const controls = [];
  const hazards = [];
  let resubs = false;
  const abort = new AbortController();
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: stoneKitItems };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') {
      const [x, y, z] = body.pos;
      if (x < 0 || z !== 0) return { name: y <= 65 ? 'stone' : 'air' };
      if (x >= 3) return { name: y <= 62 ? 'grass_block' : 'air' };
      return { name: y <= 58 ? 'stone' : y <= 62 ? 'water' : 'air' };
    }
    if (route === 'chat') { chats.push(body.message); return {}; }
    if (route === 'posture' || route === 'stop') return {};
    if (route === 'control') {
      controls.push(body);
      if (controls.length === 1) {
        status.pos = [0.5, 63, 0.5];
        status.submerged = false;
        status.oxygen = 18; // surfaces with oxygen >= 16 while !on_ground -> exits emergency & hands off
      } else if (!resubs) {
        resubs = true;
        // Simulate brief re-submerge mid-waterRecovery -> guard preempts back to emergency!
        status.pos = [1.5, 61, 0.5];
        status.submerged = true;
        status.oxygen = 10;
      } else if (status.submerged) {
        status.pos = [1.5, 63, 0.5];
        status.submerged = false;
        status.oxygen = 19;
      } else {
        const nx = Math.min(3.5, status.pos[0] + 1);
        status.pos = [nx, 63, 0.5];
        if (nx >= 3.5) {
          status.in_water = false;
          status.on_ground = true;
          abort.abort();
        }
      }
      return {};
    }
    throw new Error(`Unexpected ${route}`);
  } };
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {} },
    scope: { worldId: 'water-handoff', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: Date.now() + 5000 },
    jev: { async choose() { assert.fail('water recovery must not wait on Jev'); } },
    trace: (event, data) => { if (event === 'threat_detected' && data.reason === 'water') hazards.push(data); },
  });
  assert.equal(chats.length, 0, 'controller must not emit /chat messages');
  assert.equal(hazards.length, 2, 'initial drowning emergency plus re-submerge preemption');
  assert.equal(status.on_ground, true);
  assert.equal(status.in_water, false);
  assert.ok(controls.length <= 6);
});

test('open ocean recovery locks a single drift direction without yaw reversal', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const status = {
    alive: true, ready: true, busy: null, pos: [0.5, 63, 0.5], dimension: 'overworld',
    on_ground: false, in_water: true, submerged: false, oxygen: 20, health: 20, food: 20,
  };
  const driftYaws = [];
  const abort = new AbortController();
  const encased = ([x, y, z]) => y >= 63 && y <= 65 && Math.hypot(x - 5, z) <= 1.5;
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: stoneKitItems };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [{ name: 'oak_log', pos: [5, 64, 0] }] };
    if (route === 'get_block') {
      if (body.pos[0] === 5 && body.pos[1] === 64 && body.pos[2] === 0) return { name: 'oak_log' };
      if (encased(body.pos)) return { name: 'bedrock', diggable: false };
      return { name: body.pos[1] <= 62 ? 'water' : 'air' };
    }
    if (route === 'posture' || route === 'stop' || route === 'chat') return {};
    if (route === 'control') {
      driftYaws.push(+body.yaw.toFixed(4));
      status.pos = [
        status.pos[0] - Math.sin(body.yaw) * 0.8,
        63,
        status.pos[2] - Math.cos(body.yaw) * 0.8,
      ];
      if (driftYaws.length >= 5) abort.abort();
      return {};
    }
    throw new Error(`Unexpected ${route}`);
  } };
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {}, initialMethod: 'surface_gather' },
    scope: { worldId: 'open-ocean', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: Date.now() + 4500 },
    jev: { async choose() { return 'a0'; } },
  });
  assert.ok(driftYaws.length >= 5);
  assert.equal(new Set(driftYaws).size, 1, `expected single locked drift yaw, got ${driftYaws}`);
});

test('smart navigation skips native move_to and detours on dry land when straight corridor crosses water', async () => {
  const { createSmartNavigation } = await loadNavigation();
  const { createPlanLedger } = await loadLedger();
  const ledger = createPlanLedger({ finalGoal: 'iron_pickaxe:1' });
  const world = { inventory: {}, status: { alive: true, ready: true, dimension: 'overworld', pos: [0.5, 64, 0.5], on_ground: true } };
  let moveToCalls = 0;
  const visitedZ = [];
  const client = { async call(route, { pos } = {}) {
    if (route === 'status') return { ...world.status };
    if (route === 'inventory') return { items: [] };
    const [x, y, z] = pos;
    if ((y === 63 || y === 62) && z === 0 && x === 2) return { name: 'water' };
    if (y === 63 && (z === 0 || z === 1) && x >= 0 && x <= 4) return { name: 'stone' };
    return { name: y < 63 ? 'bedrock' : 'air' };
  } };
  const actions = { async call(route, body) {
    if (route === 'move_to') { moveToCalls++; throw new Error('move_to_should_be_skipped'); }
    assert.equal(route, 'control');
    const nx = Math.floor(world.status.pos[0] - Math.round(Math.sin(body.yaw))) + 0.5;
    const nz = Math.floor(world.status.pos[2] - Math.round(Math.cos(body.yaw))) + 0.5;
    world.status.pos = [nx, 64, nz];
    visitedZ.push(Math.floor(nz));
  } };
  const move = createSmartNavigation({ client, actions, ledger, getWorld: () => world });
  const res = await move([4.5, 64, 0.5], { range: 0.45, maxSteps: 8 });
  assert.equal(res.status, 'arrived');
  assert.equal(moveToCalls, 0);
  assert.ok(visitedZ.includes(1), 'expected dry detour via z=1 around water at x=2,z=0');
});

test('anchor cooldowns scope short explore TTLs separately from workbench and placement anchors', async () => {
  const { createPlanLedger } = await loadLedger();
  let clock = 0;
  const ledger = createPlanLedger({ finalGoal: 'iron_pickaxe:1', now: () => clock });
  ledger.blockAnchor('overworld', 'explore', [24.5, 64, 0.5], 25000);
  ledger.blockAnchor('overworld', 'crafting_table', [1, 64, 0]);
  ledger.blockAnchor('overworld', 'place:furnace', [2, 64, 0]);
  clock = 24999;
  assert.equal(ledger.blockedAnchor('overworld', 'explore', [24.5, 64, 0.5]), true);
  clock = 25000;
  assert.equal(ledger.blockedAnchor('overworld', 'explore', [24.5, 64, 0.5]), false);
  assert.equal(ledger.blockedAnchor('overworld', 'crafting_table', [1, 64, 0]), true);
  assert.equal(ledger.blockedAnchor('overworld', 'place:furnace', [2, 64, 0]), true);
  clock = 90000;
  assert.equal(ledger.blockedAnchor('overworld', 'crafting_table', [1, 64, 0]), false);
  assert.equal(ledger.blockedAnchor('overworld', 'place:furnace', [2, 64, 0]), false);

  ledger.blockAnchor('overworld', 'explore', [24.5, 64, 0.5], 25000);
  ledger.blockAnchor('overworld', 'crafting_table', [1, 64, 0]);
  ledger.clearAnchors('overworld', 'explore');
  assert.equal(ledger.blockedAnchor('overworld', 'explore', [24.5, 64, 0.5]), false);
  assert.equal(ledger.blockedAnchor('overworld', 'crafting_table', [1, 64, 0]), true);
});

test('makeAnchor expands explore to 8 directions and 2 spans before returning null', async () => {
  const { makeAnchor } = await import('../../src/competition/task-engine/plan-work.js');
  const { createPlanLedger } = await loadLedger();
  const ledger = createPlanLedger({ finalGoal: 'iron_pickaxe:1' });
  const world = { status: { dimension: 'overworld', pos: [0.5, 64, 0.5] }, inventory: {} };
  const goal = { method: 'explore' };
  const origin = [0.5, 64, 0.5];
  // Block 4 cardinal anchors at span 24 -> returns diagonal at span 17
  for (const pos of [[0.5, 64, -23.5], [24.5, 64, 0.5], [0.5, 64, 24.5], [-23.5, 64, 0.5]]) {
    ledger.blockAnchor('overworld', 'explore', pos, 25000);
  }
  const diag = makeAnchor(goal, world, ledger, origin);
  assert.deepEqual(diag, [17.5, 64, -16.5]);

  // Block remaining 4 diagonals at span 17 -> falls back to relay cardinal span 10
  for (const pos of [[17.5, 64, -16.5], [17.5, 64, 17.5], [-16.5, 64, 17.5], [-16.5, 64, -16.5]]) {
    ledger.blockAnchor('overworld', 'explore', pos, 25000);
  }
  const relay = makeAnchor(goal, world, ledger, origin);
  assert.deepEqual(relay, [0.5, 64, -9.5]);

  // Block all relay cardinals + relay diagonals -> returns null
  for (const pos of [
    [0.5, 64, -9.5], [10.5, 64, 0.5], [0.5, 64, 10.5], [-9.5, 64, 0.5],
    [7.5, 64, -6.5], [7.5, 64, 7.5], [-6.5, 64, 7.5], [-6.5, 64, -6.5],
  ]) {
    ledger.blockAnchor('overworld', 'explore', pos, 25000);
  }
  assert.equal(makeAnchor(goal, world, ledger, origin), null);
});

test('explore failure classification preserves interrupts/deadlines while cooling unreachable and budgeted anchors', { timeout: 5000 }, async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  let clock = 0;
  let navStep = 0;
  let currentAnchor = null;
  let northBlockedWall = false;
  const eastRetryObserved = [];
  const abort = new AbortController();
  const status = { alive: true, ready: true, busy: null, on_ground: true, pos: [0.5, 64, 0.5], dimension: 'overworld', health: 20, food: 20 };
  const recordedMove = [];
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: stoneKitItems };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'posture' || route === 'stop' || route === 'chat') return {};
    if (route === 'get_block') {
      const [x, y, z] = body.pos;
      if (northBlockedWall && y >= 64 && (z <= -1 || x <= -1 || z >= 1)) return { name: 'bedrock', diggable: false };
      return { name: y < 64 ? 'stone' : 'air' };
    }
    if (route === 'move_to') {
      if (++navStep > 20) throw new Error('infinite_loop_guard');
      currentAnchor = [body.x, body.z];
      recordedMove.push([navStep, body.x, body.z, clock]);
      if (navStep === 1) throw Object.assign(new Error('deadline'), { code: 'request_timeout' });
      if (body.x === 16.5 && body.z === 0.5) {
        abort.abort();
        throw Object.assign(new Error('interrupted'), { code: 'interrupted' });
      }
      throw Object.assign(new Error('blocked'), { code: 'path_not_found' });
    }
    if (route === 'control') {
      if (++navStep > 20) throw new Error('infinite_loop_guard');
      eastRetryObserved.push([navStep, ...currentAnchor, clock]);
      if (navStep === 2) {
        // Fallback after request_timeout on move_to -> throws request_timeout so smartMoveTo returns 'deadline'
        throw Object.assign(new Error('deadline'), { code: 'request_timeout' });
      }
      if (navStep === 3) {
        // Retry #2 of north anchor (direct=false -> skips move_to): throw 'interrupted', must NOT block north!
        northBlockedWall = true; // Next retry will hit north wall -> path_not_found
        throw Object.assign(new Error('interrupted'), { code: 'interrupted' });
      }
      abort.abort();
      return {};
    }
    throw new Error(`Unexpected ${route}`);
  } };
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'cobblestone', quantity: 1 }, goal: {}, initialMethod: 'explore' },
    scope: { worldId: 'explore-classification', sessionId: 'player' },
    now: () => clock,
    signal: abort.signal,
    budget: { deadlineAt: 100000 },
    model: { async complete() { return { op: 'keep', final_goal: 'cobblestone:1', active_goal: 'cobblestone:1', method: 'explore', hint: '' }; } },
  });
  // Step 1 (deadline) and Step 2 (interrupted) stay on the north anchor; Step 3 hits the north
  // wall -> rotates to the east anchor. Cobblestone is a mined item, so the anchor span is 16.
  assert.deepEqual(recordedMove.map(([, x, z]) => [x, z]), [[0.5, -15.5], [16.5, 0.5]]);
  assert.equal(eastRetryObserved.length, 2);
  assert.ok(eastRetryObserved.every(([, x, z]) => x === 0.5 && z === -15.5));

  // Verify 10s search_exhausted cooldown vs 25s path_not_found cooldown
  let clock2 = 0;
  let step2 = 0;
  const targets2 = [];
  const abort2 = new AbortController();
  const status2 = { alive: true, ready: true, busy: null, on_ground: true, pos: [0.5, 64, 0.5], dimension: 'overworld', health: 20, food: 20 };
  // Use searchApiRoute directly -> 10s TTL check in ledger + controller anchor rotation:
  const { createPlanLedger } = await loadLedger();
  const ledger2 = createPlanLedger({ finalGoal: 'cobblestone:1', now: () => clock2 });
  ledger2.blockAnchor('overworld', 'explore', [0.5, 64, -15.5], 25000); // path_not_found
  ledger2.blockAnchor('overworld', 'explore', [16.5, 64, 0.5], 10000); // search_exhausted
  clock2 = 9999;
  assert.equal(ledger2.blockedAnchor('overworld', 'explore', [0.5, 64, -15.5]), true);
  assert.equal(ledger2.blockedAnchor('overworld', 'explore', [16.5, 64, 0.5]), true);
  clock2 = 10000;
  assert.equal(ledger2.blockedAnchor('overworld', 'explore', [0.5, 64, -15.5]), true);
  assert.equal(ledger2.blockedAnchor('overworld', 'explore', [16.5, 64, 0.5]), false);
  const client2 = { async call(route, body) {
    if (route === 'status') return { ...status2 };
    if (route === 'inventory') return { items: stoneKitItems };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'posture' || route === 'stop' || route === 'chat') return {};
    if (route === 'get_block') {
      const [, y, z] = body.pos;
      if (z <= -1 && y >= 64) return { name: 'bedrock', diggable: false };
      return { name: y < 64 ? 'stone' : 'air', diggable: false };
    }
    if (route === 'move_to') {
      if (++step2 > 12) { abort2.abort(); throw Object.assign(new Error('interrupted'), { code: 'interrupted' }); }
      targets2.push([body.x, body.z]);
      if (targets2.length >= 2 && body.x === 16.5 && body.z === 0.5) {
        abort2.abort();
      }
      throw Object.assign(new Error('blocked'), { code: 'path_not_found' });
    }
    if (route === 'control') { abort2.abort(); throw Object.assign(new Error('interrupted'), { code: 'interrupted' }); }
    throw new Error(`Unexpected ${route}`);
  } };
  await runAsyncAchievementController({
    client: client2,
    task: { target: { item: 'cobblestone', quantity: 1 }, goal: {}, initialMethod: 'explore' },
    scope: { worldId: 'explore-search-exhausted', sessionId: 'player' },
    signal: abort2.signal,
    budget: { deadlineAt: Date.now() + 4000 },
    model: { async complete() { return { op: 'keep', final_goal: 'cobblestone:1', active_goal: 'cobblestone:1', method: 'explore', hint: '' }; } },
  });
  assert.ok(targets2.length >= 2, `expected explore rotation after path_not_found, got ${JSON.stringify(targets2)}`);
  assert.deepEqual(targets2[0], [0.5, -15.5]);
  assert.deepEqual(targets2[1], [16.5, 0.5]);
});

test('iron_expedition shared anchor exhaustion exits boundedly in trapped supplies and findIronEntrance and hands off from water', { timeout: 6000 }, async () => {
  const { runTaskEngineMainline } = await import('../../../benchmarks/minecraft/src/task-engine-agent.js');
  const armorNames = ['iron_helmet', 'iron_chestplate', 'iron_leggings', 'iron_boots'];
  const armor = Object.fromEntries(armorNames.map(name => [name, { name, count: 1 }]));

  // Cases A & B: trapped inside 1x1x2 bedrock cell in supplies phase and findIronEntrance phase
  for (const phaseCase of ['supplies', 'entrance']) {
    const start = [0.5, 64, 0.5];
    const status = { alive: true, ready: true, busy: null, on_ground: true, pos: [...start], dimension: 'overworld', health: 20, food: 20 };
    const inv = phaseCase === 'supplies'
      ? { ...stoneKit, iron_pickaxe: 1 }
      : { ...stoneKit, iron_pickaxe: 1, cooked_porkchop: 8, oak_log: 8, torch: 8, crafting_table: 1 };
    const events = [];
    const client = { async call(route, body) {
      if (route === 'status') return { ...status };
      if (route === 'events') return { events: [] };
      if (route === 'get_entities') return { entities: [] };
      if (route === 'find_blocks') return { blocks: [] };
      if (route === 'inventory') return {
        items: Object.entries(inv).map(([name, count]) => ({ name, count })),
        ...(phaseCase === 'entrance' ? { armor } : {}),
      };
      if (route === 'get_block') {
        const [x, y, z] = body.pos;
        if (x === 0 && z === 0 && (y === 64 || y === 65)) return { name: 'air' };
        return { name: 'bedrock', diggable: false };
      }
      if (route === 'move_to') throw Object.assign(new Error('blocked'), { code: 'path_not_found' });
      if (route === 'posture' || route === 'stop' || route === 'chat') return {};
      throw new Error(`Unexpected ${route}`);
    } };
    const res = await runTaskEngineMainline({
      stage: 'iron_expedition',
      client,
      jev: {},
      scope: { worldId: `iron-exhausted-${phaseCase}`, sessionId: 'player' },
      budget: { deadlineAt: Date.now() + 6000 },
      trace: (event, data) => events.push([event, data]),
    });
    const displacement = Math.hypot(status.pos[0] - start[0], status.pos[2] - start[2]);
    assert.equal(res.ok, false);
    assert.equal(res.status, 'blocked');
    assert.equal(res.reason, 'exploration_blocked', phaseCase);
    assert.ok(displacement < 4, `separate displacement check: expected < 4, got ${displacement}`);
    assert.ok(events.some(([e]) => e === 'explore_anchors_exhausted'));
    assert.ok(events.some(([e]) => e === 'iron_expedition_exploration_blocked'));
  }

  // Case C: trapped in shallow water with anchors over water -> hands off to waterRecovery and climbs onto dry bank
  const waterStatus = {
    alive: true, ready: true, busy: null, on_ground: true, in_water: true, submerged: false, oxygen: 20,
    pos: [0.5, 62, 0.5], dimension: 'overworld', health: 20, food: 20,
  };
  const waterInv = { ...stoneKit, iron_pickaxe: 1 };
  const abort = new AbortController();
  const client = { async call(route, body) {
    if (route === 'status') return { ...waterStatus };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'inventory') return { items: Object.entries(waterInv).map(([name, count]) => ({ name, count })) };
    if (route === 'get_block') {
      const [x, y, z] = body.pos;
      if (z === 0 && x === 1 && y <= 62) return { name: 'grass_block' };
      if (z === 0 && x === 1 && y >= 63) return { name: 'air' };
      if (Math.abs(x) <= 2 && Math.abs(z) <= 2 && y <= 62) return { name: y === 62 ? 'water' : 'stone' };
      if (Math.abs(x) <= 2 && Math.abs(z) <= 2 && y >= 63) return { name: 'air' };
      return { name: y <= 62 ? 'water' : 'air' }; // all distant anchors sit in water -> water_anchor
    }
    if (route === 'move_to') throw Object.assign(new Error('blocked'), { code: 'path_not_found' });
    if (route === 'control') {
      waterStatus.pos = [1.5, 63, 0.5];
      waterStatus.in_water = false;
      waterStatus.on_ground = true;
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
    scope: { worldId: 'iron-water-exhausted', sessionId: 'player' },
    budget: { deadlineAt: Date.now() + 5000 },
  });
  assert.equal(waterStatus.in_water, false);
  assert.equal(waterStatus.on_ground, true);
  assert.deepEqual(waterStatus.pos, [1.5, 63, 0.5]);
});

test('findReachableShore rejects cy+1 cliffs, reports steepBank, and honors excluded shores', async () => {
  const { findReachableShore } = await loadSafety();
  const cliffAndFlat = async ([x, y, z]) => {
    if (z !== 0) return { name: y <= 65 ? 'stone' : 'air' };
    if (x === 1) return { name: y <= 62 ? 'stone' : y === 63 ? 'dirt' : 'air' };
    if (x === -2) return { name: y <= 62 ? 'grass_block' : 'air' };
    if (x >= -1 && x <= 0) return { name: y <= 62 ? 'water' : 'air' };
    return { name: y <= 65 ? 'stone' : 'air' };
  };
  const shore = await findReachableShore(cliffAndFlat, [0.5, 62, 0.5]);
  assert.equal(shore.status, 'shore');
  assert.deepEqual(shore.pos, [-1.5, 63, 0.5]);

  const excludedFlat = await findReachableShore(cliffAndFlat, [0.5, 62, 0.5], {
    excluded: new Set(['-1.5,63,0.5']),
  });
  assert.equal(excludedFlat.status, 'no_shore');
  assert.deepEqual(excludedFlat.steepBank, {
    waterCell: [0, 62, 0],
    supportWall: [1, 62, 0],
    standPos: [0.5, 63, 0.5],
    bankPos: [1.5, 64, 0.5],
    offset: [1, 0],
  });
});

test('waterRecovery rotates past vertically bobbing shores and places a stepping block on steep banks', async () => {
  const { runTaskEngineMainline } = await import('../../../benchmarks/minecraft/src/task-engine-agent.js');
  // Part A: Y-bobbing stalls 3 times on [2.5, 63, 0.5] -> excludes it and climbs onto [-2.5, 63, 0.5]
  const bobStatus = {
    alive: true, ready: true, busy: null, on_ground: false, in_water: true, submerged: false, oxygen: 20,
    pos: [0.5, 62, 0.5], dimension: 'overworld', health: 20, food: 20,
  };
  let bobStep = 0;
  const bobInv = { ...stoneKit, iron_pickaxe: 1, crafting_table: 1 };
  const bobAbort = new AbortController();
  const bobClient = { async call(route, body) {
    if (route === 'status') return { ...bobStatus };
    if (route === 'inventory') return { items: Object.entries(bobInv).map(([name, count]) => ({ name, count })) };
    if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') {
      const [x, y, z] = body.pos;
      if (z !== 0) return { name: y <= 65 ? 'stone' : 'air' };
      if (x >= 2 || x <= -2) return { name: y <= 62 ? 'grass_block' : 'air' };
      return { name: y <= 62 ? 'water' : 'air' };
    }
    if (route === 'move_to') throw Object.assign(new Error('blocked'), { code: 'path_not_found' });
    if (route === 'control') {
      bobStep++;
      if (Math.sin(body.yaw) < -0.5) {
        bobStatus.pos = [0.5, bobStep % 2 ? 61.5 : 62.5, 0.5]; // stuck on East shore, vertical bob only
      } else {
        bobStatus.pos = [-2.5, 63, 0.5];
        bobStatus.in_water = false;
        bobStatus.on_ground = true;
        bobAbort.abort();
      }
      return {};
    }
    if (route === 'posture' || route === 'stop' || route === 'chat') return {};
    throw new Error(route);
  } };
  await runTaskEngineMainline({
    stage: 'iron_expedition',
    client: bobClient,
    jev: {},
    signal: bobAbort.signal,
    scope: { worldId: 'bob-stall', sessionId: 'player' },
    budget: { deadlineAt: Date.now() + 5000 },
  });
  assert.deepEqual(bobStatus.pos, [-2.5, 63, 0.5]);

  // Part B: 2-high cliff at x=1, water at x<=0 -> backs off from [0,62,0], places dirt in [0,62,0], climbs out
  const bankStatus = {
    alive: true, ready: true, busy: null, on_ground: false, in_water: true, submerged: false, oxygen: 20,
    pos: [0.5, 62, 0.5], dimension: 'overworld', health: 20, food: 20,
  };
  const bankInv = { ...stoneKit, iron_pickaxe: 1, crafting_table: 1, dirt: 2 };
  const placedBlocks = new Map();
  const bankAbort = new AbortController();
  const bankClient = { async call(route, body) {
    if (route === 'status') return { ...bankStatus };
    if (route === 'inventory') return { items: Object.entries(bankInv).map(([name, count]) => ({ name, count })) };
    if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') {
      const k = body.pos.join(',');
      if (placedBlocks.has(k)) return { name: placedBlocks.get(k) };
      const [x, y, z] = body.pos;
      if (z !== 0 || x < -2) return { name: y <= 65 ? 'stone' : 'air' };
      if (x >= 1) return { name: y <= 62 ? 'stone' : y === 63 ? 'dirt' : 'air' };
      return { name: y <= 62 ? 'water' : 'air' };
    }
    if (route === 'move_to') throw Object.assign(new Error('blocked'), { code: 'path_not_found' });
    if (route === 'place') {
      placedBlocks.set([body.x, body.y, body.z].join(','), body.item);
      bankInv[body.item]--;
      return {};
    }
    if (route === 'control') {
      if (Math.sin(body.yaw) > 0.5) {
        bankStatus.pos = [-0.6, 62.5, 0.5]; // backed off west away from [0,62,0]
      } else {
        bankStatus.pos = [0.5, 63, 0.5]; // stepped onto placed block at [0,62,0]
        bankStatus.in_water = false;
        bankStatus.on_ground = true;
        bankAbort.abort();
      }
      return {};
    }
    if (route === 'posture' || route === 'stop' || route === 'chat') return {};
    throw new Error(route);
  } };
  await runTaskEngineMainline({
    stage: 'iron_expedition',
    client: bankClient,
    jev: {},
    signal: bankAbort.signal,
    scope: { worldId: 'steep-bank-place', sessionId: 'player' },
    budget: { deadlineAt: Date.now() + 5000 },
  });
  assert.equal(placedBlocks.get('0,62,0'), 'dirt');
  assert.equal(bankStatus.on_ground, true);
  assert.equal(bankStatus.in_water, false);
});

test('smart navigation skips native move_to on cliff-to-water drops when water sits at lower destination Y', async () => {
  const { createSmartNavigation } = await loadNavigation();
  const { createPlanLedger } = await loadLedger();
  const ledger = createPlanLedger({ finalGoal: 'iron_pickaxe:1' });
  const world = { inventory: {}, status: { alive: true, ready: true, dimension: 'overworld', pos: [0.5, 71, 0.5], on_ground: true } };
  let moveToCalls = 0;
  const abort = new AbortController();
  const client = { async call(route, body) {
    if (route === 'status') return { ...world.status };
    if (route === 'inventory') return { items: [] };
    const [x, y, z] = body.pos;
    if (z === 0 && x >= 3 && y === 62) return { name: 'water' };
    if (z === 0 && x <= 2 && y === 70) return { name: 'stone' };
    return { name: y < 62 ? 'bedrock' : 'air' };
  } };
  const move = createSmartNavigation({
    client,
    ledger,
    getWorld: () => world,
    actions: { async call(route) {
      if (route === 'move_to') { moveToCalls++; throw new Error('move_to_called_over_cliff_water'); }
      abort.abort();
      throw Object.assign(new Error('interrupted'), { code: 'interrupted' });
    } },
  });
  await move([4.5, 63, 0.5], { range: 0.45, signal: abort.signal });
  assert.equal(moveToCalls, 0);
});

test('station placement expands sites, retries no_station_site across cells, and falls back to explore in preparation', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  // Part A: diagonal placement succeeds when all 4 cardinal cells at y=64 are solid bedrock
  const diagStatus = { alive: true, ready: true, on_ground: true, dimension: 'overworld', pos: [0.5, 64, 0.5] };
  const diagInv = { stone_pickaxe: 1, stone_sword: 1, stone_shovel: 1, stick: 2, cobblestone: 3, crafting_table: 1 };
  let diagPlaced = null;
  const diagAbort = new AbortController();
  const diagClient = { async call(route, body) {
    if (route === 'status') return diagStatus;
    if (route === 'inventory') return { items: Object.entries(diagInv).map(([name, count]) => ({ name, count })) };
    if (route === 'events' || route === 'get_entities' || route === 'find_blocks') return { events: [], entities: [], blocks: [] };
    if (route === 'get_block') {
      const id = body.pos.join(',');
      if (id === diagPlaced?.join(',')) return { name: 'crafting_table' };
      const [x, y, z] = body.pos;
      if (Math.abs(x) + Math.abs(z) === 1 && y === 64) return { name: 'bedrock', diggable: false };
      return { name: y < 64 ? 'stone' : 'air' };
    }
    if (route === 'place') {
      diagPlaced = [body.x, body.y, body.z];
      diagInv.crafting_table--;
      diagAbort.abort();
      return {};
    }
    if (route === 'posture' || route === 'stop') return {};
    throw new Error(route);
  } };
  await runAsyncAchievementController({
    client: diagClient,
    task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {} },
    scope: { worldId: 'diag-station', sessionId: 'player' },
    signal: diagAbort.signal,
    budget: { deadlineAt: Date.now() + 2000 },
  });
  assert.deepEqual(diagPlaced, [1, 64, 1]);

  // Part B: no_station_site does not permanently blacklist unscoped station:place:crafting_table:: after moving
  const retryStatus = { alive: true, ready: true, on_ground: true, dimension: 'overworld', pos: [0.5, 64, 0.5] };
  const retryInv = { stone_pickaxe: 1, stone_sword: 1, stone_shovel: 1, stick: 2, cobblestone: 3, crafting_table: 1 };
  let retryPlaced = null;
  let retryAttempt = 0;
  const retryAbort = new AbortController();
  const retryClient = { async call(route, body) {
    if (route === 'status') return retryStatus;
    if (route === 'inventory') return { items: Object.entries(retryInv).map(([name, count]) => ({ name, count })) };
    if (route === 'events' || route === 'get_entities' || route === 'find_blocks') return { events: [], entities: [], blocks: [] };
    if (route === 'get_block') {
      const id = body.pos.join(',');
      if (id === retryPlaced?.join(',')) return { name: 'crafting_table' };
      const [x, y, z] = body.pos;
      if (Math.floor(retryStatus.pos[2]) === 0 && x === 0 && z === -1 && y >= 64 && y <= 65) return { name: 'air' };
      return { name: y < 64 ? 'stone' : 'air' };
    }
    if (route === 'place') {
      retryAttempt++;
      if (Math.floor(retryStatus.pos[2]) === 0) throw Object.assign(new Error('no_support'), { code: 'no_support' });
      retryPlaced = [body.x, body.y, body.z];
      retryInv.crafting_table--;
      retryAbort.abort();
      return {};
    }
    if (route === 'move_to') {
      retryStatus.pos = [body.x, body.y, body.z];
      return {};
    }
    if (route === 'posture' || route === 'stop') return {};
    throw new Error(route);
  } };
  await runAsyncAchievementController({
    client: retryClient,
    task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {} },
    scope: { worldId: 'retry-station-site', sessionId: 'player' },
    signal: retryAbort.signal,
    budget: { deadlineAt: Date.now() + 2500 },
  });
  assert.ok(retryPlaced !== null, `expected placement after stepping away, got attempt=${retryAttempt}`);

  // Part C: preparation && !selectable.length falls back to explore anchor movement
  const prepStatus = { alive: true, ready: true, on_ground: true, dimension: 'overworld', pos: [0.5, 64, 0.5] };
  const exploreMoves = [];
  const prepAbort = new AbortController();
  const prepClient = { async call(route, body) {
    if (route === 'status') return prepStatus;
    if (route === 'inventory') return { items: [] };
    if (route === 'events' || route === 'get_entities' || route === 'find_blocks') return { events: [], entities: [], blocks: [] };
    if (route === 'get_block') return { name: body.pos[1] < 64 ? 'stone' : 'air' };
    if (route === 'move_to') {
      exploreMoves.push([body.x, body.z]);
      prepAbort.abort();
      return {};
    }
    if (route === 'posture' || route === 'stop') return {};
    throw new Error(route);
  } };
  await runAsyncAchievementController({
    client: prepClient,
    task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {} },
    scope: { worldId: 'prep-explore-fallback', sessionId: 'player' },
    signal: prepAbort.signal,
    budget: { deadlineAt: Date.now() + 2500 },
  });
  assert.equal(exploreMoves.length, 1);
});

test('batch cobblestone mining finishes full missing stone count when no workbench is within 4 blocks', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const inventory = { wooden_pickaxe: 1, stick: 7 };
  const status = { alive: true, ready: true, on_ground: true, dimension: 'overworld', pos: [0.5, 64, 0.5] };
  const stoneVein = new Set([
    '1,64,0', '1,64,1', '1,64,-1', '0,64,1', '0,64,-1', '-1,64,0', '-1,64,1', '-1,64,-1', '2,64,0',
  ]);
  const events = [];
  let moveCalls = 0;
  const abort = new AbortController();
  const client = { async call(route, body) {
    if (route === 'status') return status;
    if (route === 'inventory') return { items: Object.entries(inventory).map(([name, count]) => ({ name, count })) };
    if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
    if (route === 'find_blocks') {
      return { blocks: [
        { name: 'crafting_table', pos: [12, 64, 0] },
        ...[...stoneVein].map(k => ({ name: 'stone', pos: k.split(',').map(Number) })),
      ] };
    }
    if (route === 'get_block') {
      const k = body.pos.join(',');
      if (k === '12,64,0') return { name: 'crafting_table' };
      if (stoneVein.has(k)) return { name: 'stone' };
      return { name: body.pos[1] < 64 ? 'stone' : 'air' };
    }
    if (route === 'dig') {
      const k = [body.x, body.y, body.z].join(',');
      if (stoneVein.delete(k)) inventory.cobblestone = (inventory.cobblestone ?? 0) + 1;
      return {};
    }
    if (route === 'move_to') {
      moveCalls++;
      abort.abort();
      return {};
    }
    if (route === 'posture' || route === 'stop') return {};
    throw new Error(route);
  } };
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {} },
    scope: { worldId: 'batch-cobble', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: Date.now() + 2500 },
    trace(event, data) { events.push([event, data]); },
  });
  assert.equal(moveCalls, 1);
  assert.equal(inventory.cobblestone, 9);
});

test('survivalChoices swims laterally out from underwater overhang before digging ceiling, and clear_head failure blacklists block', async () => {
  const { survivalChoices } = await loadSafety();
  const choices = await survivalChoices({
    async call(route, { pos: [x, y, z] }) {
      assert.equal(route, 'get_block');
      if (x === 1 && z === 0) return { name: y <= 61 ? 'water' : 'air' };
      if (y === 62) return { name: 'stone', diggable: true };
      return { name: y <= 61 ? 'water' : 'air' };
    },
  }, { status: { pos: [0.5, 60, 0.5], submerged: true, in_water: true, oxygen: 10 } }, { hazard: 'water', failed: new Set() });
  assert.equal(choices[0]?.id, 'surface_to_shore');
  assert.deepEqual(choices[0]?.pos, [1.5, 60, 0.5]);

  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const status = {
    alive: true, ready: true, busy: null, pos: [0.5, 60, 0.5], dimension: 'overworld',
    on_ground: false, in_water: true, submerged: true, oxygen: 6, health: 20, food: 20,
  };
  let digAttempts = 0;
  const moveTargets = [];
  const abort = new AbortController();
  await runAsyncAchievementController({
    client: { async call(route, body) {
      if (route === 'status') return { ...status };
      if (route === 'inventory') return { items: stoneKitItems };
      if (route === 'events' || route === 'get_entities' || route === 'find_blocks') return { events: [], entities: [], blocks: [] };
      if (route === 'get_block') {
        const [x, y, z] = body.pos;
        if (x === 0 && z === 0 && y === 62) return { name: 'stone', diggable: true };
        if (x >= 1 && x <= 3 && z === 0 && y <= 61) return { name: y <= 61 ? 'water' : 'air' };
        if (y === 62) return { name: 'stone', diggable: true };
        return { name: y <= 61 ? 'water' : 'air' };
      }
      if (route === 'dig') {
        digAttempts++;
        throw Object.assign(new Error('deadline'), { code: 'deadline' });
      }
      if (route === 'control') {
        moveTargets.push(body);
        if (moveTargets.length >= 2) abort.abort();
      }
      if (route === 'stop' || route === 'posture' || route === 'chat') return {};
      return {};
    } },
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {} },
    scope: { worldId: 'overhang-blacklist', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: Date.now() + 2500 },
  });
  assert.ok(digAttempts <= 1 && moveTargets.length >= 1, `expected clear_head blacklist then swim control, dig=${digAttempts} move=${moveTargets.length}`);
});

test('furnaceWork uses spare wood planks for cooked_porkchop without changing SMELTING_RULES', async () => {
  const { inspectWork } = await import('../../src/competition/task-engine/plan-work.js');
  const { SMELTING_RULES } = await import('../../src/competition/task-engine/catalog.js');
  assert.deepEqual(SMELTING_RULES.cooked_porkchop.fuels, ['coal', 'charcoal']);
  const ledger = { facilities: new Map([['overworld:1,64,0', { id: 'overworld:1,64,0', dimension: 'overworld', type: 'furnace', pos: [1, 64, 0], state: 'idle' }]]), landmarks: new Map() };
  const world = {
    status: { dimension: 'overworld', pos: [0.5, 64, 0.5] },
    inventory: { porkchop: 3, oak_planks: 4, oak_log: 2 },
    ironSupplyReservations: { oak_log: 2, oak_planks: 4 },
    ironUnderground: false,
    equipped: new Set(),
    at: 0,
  };
  const work = inspectWork({ kind: 'item', item: 'cooked_porkchop', quantity: 3, key: 'cooked_porkchop:3', source: 'iron_expedition' }, world, ledger);
  assert.equal(work.station?.op, 'load_furnace');
  assert.equal(work.station?.fuel, 'oak_planks');
  assert.equal(work.station?.fuelCount, 3);
  assert.equal(work.station?.quantity, 3);
});

test('station place retries subsequent sites on place_failed and iron_food_search_capped fires even with raw porkchop', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const status = { alive: true, ready: true, on_ground: true, dimension: 'overworld', pos: [0.5, 64, 0.5], time_of_day: 6000 };
  const placeStock = { ...stoneKit, crafting_table: 1, cobblestone: 8 };
  const placeAttempts = [];
  const abort = new AbortController();
  const events = [];
  await runAsyncAchievementController({
    client: { async call(route, body) {
      if (route === 'status') return { ...status };
      if (route === 'inventory') return { items: Object.entries(placeStock).map(([name, count]) => ({ name, count })) };
      if (route === 'events' || route === 'get_entities' || route === 'find_blocks') return { events: [], entities: [], blocks: [] };
      if (route === 'get_block') return { name: body.pos[1] < 64 ? 'stone' : 'air' };
      if (route === 'place') {
        placeAttempts.push([body.x, body.y, body.z]);
        if (placeAttempts.length === 1) throw Object.assign(new Error('place_failed'), { code: 'place_failed' });
        abort.abort();
        return {};
      }
      if (route === 'posture' || route === 'stop' || route === 'chat') return {};
      throw new Error(route);
    } },
    task: { target: { item: 'furnace', quantity: 1 }, goal: {} },
    scope: { worldId: 'place-retry', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: Date.now() + 2000 },
  });
  assert.ok(placeAttempts.length >= 2 && placeAttempts[0].join(',') !== placeAttempts[1].join(','),
    `expected retried placement on different site, got ${JSON.stringify(placeAttempts)}`);

  const abort2 = new AbortController();
  const { runTaskEngineMainline } = await import('../../../benchmarks/minecraft/src/task-engine-agent.js');
  const ironStock = { ...stoneKit, crafting_table: 1, iron_pickaxe: 1, torch: 8, oak_log: 8, porkchop: 1 };
  await runTaskEngineMainline({
    stage: 'iron_expedition',
    jev: {},
    signal: abort2.signal,
    scope: { worldId: 'raw-meat-dusk-cap', sessionId: 'player' },
    budget: { deadlineAt: Date.now() + 2500 },
    trace(event) { events.push(event); },
    client: { async call(route, body) {
      // Dusk on the surface: the expedition's own dusk food cap must fire, then it digs its
      // entrance (the night gate exempts the expedition's entry flow).
      if (route === 'status') return { ...status, time_of_day: 11200 };
      if (route === 'inventory') return { items: Object.entries(ironStock).map(([name, count]) => ({ name, count })) };
      if (route === 'events' || route === 'get_entities' || route === 'find_blocks') return { events: [], entities: [], blocks: [] };
      if (route === 'get_block') return { name: body.pos[1] < 64 ? 'stone' : 'air' };
      if (route === 'dig') {
        const p = body.pos ?? [body.x, body.y, body.z];
        if (p[1] < 64) ironStock.cobblestone = (ironStock.cobblestone ?? 0) + 1;
        return {};
      }
      if (route === 'control') { abort2.abort(); return {}; }
      if (route === 'posture' || route === 'stop' || route === 'chat') return {};
      throw new Error(route);
    } },
  });
  assert.ok(events.includes('iron_food_search_capped'));
  assert.ok(events.includes('iron_expedition_departed'));
});

test('smartMoveTo forwards surface no-bridge rules and scan radii are widened', async () => {
  const { createSmartNavigation } = await import('../../src/competition/task-engine/smart-navigation.js');
  const { expeditionMealGoal } = await import('../../src/competition/task-engine/iron-expedition.js');
  const { scanWork, taskCandidates } = await import('../../src/competition/task-engine/plan-work.js');
  const placed = [];
  const smartMoveTo = createSmartNavigation({
    client: { async call(route, body) {
      if (route === 'status') return { alive: true, ready: true, on_ground: true, dimension: 'overworld', pos: [0.5, 64, 0.5] };
      if (route === 'get_block') {
        const [x, y] = body.pos;
        if (x === 1 && (y === 63 || y === 62)) return { name: 'water' };
        return { name: y <= 63 ? 'stone' : 'air' };
      }
      return {};
    } },
    actions: { async call(route, body) {
      if (route === 'place') placed.push(body);
      if (route === 'move_to') throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
      return {};
    } },
    ledger: { planVersion: 1, deathCount: 0, blockedCell: () => false, trail: [] },
    getWorld: () => ({ status: { alive: true, ready: true, on_ground: true, dimension: 'overworld', pos: [0.5, 64, 0.5] },
      inventory: { dirt: 8 }, reservations: {} }),
  });
  const outcome = await smartMoveTo([3.5, 64, 0.5], {
    range: 0.5, avoidWater: true,
    rules: { edit: 'mine', place: true, bridge: false, shallow: true, swim: false, ascend: true, descend: true },
  });
  assert.equal(placed.length, 0);
  assert.equal(outcome.status, 'path_not_found');

  const mealRadii = [];
  await expeditionMealGoal({ call: async (_, body) => { mealRadii.push(body.radius); return { entities: [] }; } },
    { status: { pos: [0, 64, 0] }, inventory: {} }, 8);
  assert.equal(mealRadii[0], 64);

  const scanRadii = [];
  await scanWork({ call: async (route, body) => {
    if (route === 'get_entities') scanRadii.push(body.radius);
    return { blocks: [], entities: [] };
  } }, { key: 'oak_log:1', item: 'oak_log' }, { status: { pos: [0, 64, 0], dimension: 'overworld' } }, { blocks: ['oak_log'], needs: [] });
  assert.equal(scanRadii[0], 64);

  const cands = taskCandidates({ key: 'oak_log:1', method: 'surface_gather', source: 'tool_gate' },
    { status: { dimension: 'overworld', pos: [0.5, 64, 0.5] }, inventory: {} },
    { blocks: ['oak_log'] },
    { blocks: [{ name: 'oak_log', pos: [1, 69, 0] }, { name: 'oak_log', pos: [2, 65, 0] }], entities: [] },
    { attempted: new Set(), blockedCluster: () => false });
  assert.deepEqual(cands[0]?.pos, [2, 65, 0]);
});

test('recoverFromWater escapes enclosed pit by plugging source or digging wall exit and respects hard timeout hatch', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  // 1) Pit with overhead water source + dirt -> plugs source at [0, 73, 0]
  const blocks1 = new Map([['0,72,0', 'water'], ['0,73,0', 'water']]);
  const status1 = { alive: true, ready: true, on_ground: false, in_water: true, submerged: false, oxygen: 20, pos: [0.5, 72.7, 0.5], dimension: 'overworld' };
  const inv1 = { wooden_pickaxe: 1, stick: 7, dirt: 4 };
  const placed1 = [];
  const abort1 = new AbortController();
  let clock1 = 100000;
  await runAsyncAchievementController({
    client: { async call(route, body) {
      if (route === 'status') { clock1 += 2000; return { ...status1 }; }
      if (route === 'inventory') return { items: Object.entries(inv1).map(([name, count]) => ({ name, count })) };
      if (route === 'events' || route === 'get_entities' || route === 'find_blocks') return { events: [], entities: [], blocks: [] };
      if (route === 'get_block') {
        const [x, y, z] = body.pos;
        const k = body.pos.join(',');
        if (blocks1.has(k)) return { name: blocks1.get(k), properties: { level: 0 } };
        if (x === 0 && z === 0) return { name: y <= 71 ? 'stone' : 'air' };
        return { name: y <= 75 ? 'stone' : 'air', diggable: true };
      }
      if (route === 'move_to') throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
      if (route === 'place') {
        placed1.push([body.x, body.y, body.z]);
        blocks1.set(`${body.x},${body.y},${body.z}`, body.item);
        status1.in_water = false;
        status1.on_ground = true;
        abort1.abort();
        return {};
      }
      if (route === 'posture' || route === 'stop') return {};
      if (route === 'control') { await new Promise(resolve => setTimeout(resolve, 0)); return {}; }
      throw new Error(route);
    } },
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {} },
    scope: { worldId: 'enclosed-pit-plug', sessionId: 'player' },
    signal: abort1.signal,
    now: () => clock1,
    budget: { deadlineAt: clock1 + 200000 },
  });
  // The head column is already air, so the missing piece is footing: jump-place a support block
  // at the body's water cell (the older source plug at [0,73,0] is the fallback when that fails).
  assert.deepEqual(placed1, [[0, 72, 0]]);

  // 2) Pit without building materials -> digs 2-high step-out into stone wall
  const blocks2 = new Map([['0,72,0', 'water']]);
  const status2 = { alive: true, ready: true, on_ground: false, in_water: true, submerged: false, oxygen: 20, pos: [0.5, 72.7, 0.5], dimension: 'overworld' };
  const inv2 = { wooden_pickaxe: 1, stick: 7 };
  const dug2 = [];
  const abort2 = new AbortController();
  let clock2 = 100000;
  await runAsyncAchievementController({
    client: { async call(route, body) {
      if (route === 'status') { clock2 += 2000; return { ...status2 }; }
      if (route === 'inventory') return { items: Object.entries(inv2).map(([name, count]) => ({ name, count })) };
      if (route === 'events' || route === 'get_entities' || route === 'find_blocks') return { events: [], entities: [], blocks: [] };
      if (route === 'get_block') {
        const [x, y, z] = body.pos;
        const k = body.pos.join(',');
        if (blocks2.has(k)) return { name: blocks2.get(k) };
        if (x === 0 && z === 0) return { name: y <= 71 ? 'stone' : 'air' };
        return { name: y <= 74 ? 'stone' : 'air', diggable: true };
      }
      if (route === 'move_to') throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
      if (route === 'dig') {
        const k = [body.x, body.y, body.z].join(',');
        blocks2.set(k, 'air');
        dug2.push(k);
        if (dug2.length >= 2) abort2.abort();
        return {};
      }
      if (route === 'posture' || route === 'stop') return {};
      if (route === 'control') { await new Promise(resolve => setTimeout(resolve, 0)); return {}; }
      throw new Error(route);
    } },
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {} },
    scope: { worldId: 'enclosed-pit-dig', sessionId: 'player' },
    signal: abort2.signal,
    now: () => clock2,
    budget: { deadlineAt: clock2 + 200000 },
  });
  assert.ok(dug2.length >= 2, `expected 2-high wall dig exit, got ${JSON.stringify(dug2)}`);

  // 3) Completely unrecoverable bedrock pit hits hard timeout hatch (water_recovery_exhausted)
  let clock = 1000;
  const events3 = [];
  const abort3 = new AbortController();
  await runAsyncAchievementController({
    client: { async call(route, body) {
      if (route === 'status') return { alive: true, ready: true, on_ground: false, in_water: true, submerged: false, oxygen: 20, pos: [0.5, 72.7, 0.5], dimension: 'overworld' };
      if (route === 'inventory') return { items: [{ name: 'wooden_pickaxe', count: 1 }] };
      if (route === 'events' || route === 'get_entities' || route === 'find_blocks') return { events: [], entities: [], blocks: [] };
      if (route === 'get_block') {
        const [x, y, z] = body.pos;
        if (x === 0 && z === 0) return { name: y <= 71 ? 'bedrock' : y === 72 ? 'water' : 'air' };
        return { name: 'bedrock', diggable: false };
      }
      if (route === 'move_to') throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
      if (route === 'control') { clock += 6000; return {}; }
      if (route === 'posture' || route === 'stop') return {};
      throw new Error(route);
    } },
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {} },
    scope: { worldId: 'bedrock-water-timeout', sessionId: 'player' },
    now: () => clock,
    signal: abort3.signal,
    budget: { deadlineAt: clock + 500000 },
    trace(event) {
      events3.push(event);
      if (event === 'water_recovery_exhausted') abort3.abort();
    },
  });
  assert.ok(events3.includes('water_recovery_exhausted'));
});

test('descendTreePillar digs down isolated birch pillar instead of looping path_not_found, and iron_expedition skips torches', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const status = { alive: true, ready: true, on_ground: true, dimension: 'overworld', pos: [0.5, 83, 0.5], time_of_day: 6000 };
  const dugLogs = [];
  const treeEvents = [];
  const blocks = new Map([
    ['0,82,0', 'birch_log'], ['0,81,0', 'birch_log'], ['0,80,0', 'birch_log'],
    ['0,79,0', 'birch_log'], ['0,78,0', 'birch_log'], ['0,77,0', 'birch_log'],
  ]);
  const abort = new AbortController();
  await runAsyncAchievementController({
    client: { async call(route, body) {
      if (route === 'status') return { ...status };
      if (route === 'inventory') return { items: [{ name: 'wooden_pickaxe', count: 1 }, { name: 'crafting_table', count: 1 }] };
      if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
      if (route === 'find_blocks') return { blocks: [{ name: 'stone', pos: [5, 76, 0] }] };
      if (route === 'get_block') {
        const [x, y, z] = body.pos;
        const k = body.pos.join(',');
        if (blocks.has(k)) return { name: blocks.get(k), diggable: true };
        return { name: y <= 76 ? 'stone' : 'air', diggable: y <= 76 };
      }
      if (route === 'move_to') throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
      if (route === 'dig') {
        const p = body.pos ?? [body.x, body.y, body.z];
        blocks.delete(p.join(','));
        dugLogs.push(p);
        status.pos = [0.5, p[1], 0.5];
        return {};
      }
      if (route === 'posture' || route === 'stop') return {};
      throw new Error(route);
    } },
    task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {} },
    scope: { worldId: 'birch-pillar-descent', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: Date.now() + 2500 },
    trace(event) {
      treeEvents.push(event);
      if (event === 'tree_pillar_descended') abort.abort();
    },
  });
  assert.ok(treeEvents.includes('tree_pillar_descended'));
  assert.deepEqual(dugLogs[0], [0, 82, 0]);

  const { runTaskEngineMainline } = await import('../../../benchmarks/minecraft/src/task-engine-agent.js');
  const ironStock = { ...stoneKit, crafting_table: 1, iron_pickaxe: 1, oak_log: 4 }; // torch === 0
  const ironEvents = [];
  const abort2 = new AbortController();
  await runTaskEngineMainline({
    stage: 'iron_expedition',
    jev: {},
    signal: abort2.signal,
    scope: { worldId: 'no-torch-gate', sessionId: 'player' },
    budget: { deadlineAt: Date.now() + 2500 },
    trace(event) { ironEvents.push(event); },
    client: { async call(route, body) {
      if (route === 'status') return { alive: true, ready: true, on_ground: true, dimension: 'overworld', pos: [0.5, 64, 0.5], time_of_day: 11200 };
      if (route === 'inventory') return { items: Object.entries(ironStock).map(([name, count]) => ({ name, count })) };
      if (route === 'events' || route === 'get_entities' || route === 'find_blocks') return { events: [], entities: [], blocks: [] };
      if (route === 'get_block') return { name: body.pos[1] < 64 ? 'stone' : 'air' };
      if (route === 'dig') {
        const p = body.pos ?? [body.x, body.y, body.z];
        if (p[1] < 64) ironStock.cobblestone = (ironStock.cobblestone ?? 0) + 1;
        return {};
      }
      if (route === 'control') { abort2.abort(); return {}; }
      if (route === 'posture' || route === 'stop' || route === 'chat') return {};
      throw new Error(route);
    } },
  });
  assert.ok(ironEvents.includes('iron_food_search_capped'));
  assert.ok(ironEvents.includes('iron_expedition_departed'));
});

test('jevActionPolicy observe traces structured task context without calling jev.decide', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const inventory = { ...stoneKit };
  let decideCalls = 0;
  let chooseCalls = 0;
  const traces = [];
  const client = { async call(route, body) {
    if (route === 'status') return { alive: true, ready: true, busy: null, on_ground: true, dimension: 'overworld', pos: [0.5, 64, 0.5], health: 20, food: 20 };
    if (route === 'inventory') return { items: Object.entries(inventory).map(([name, count]) => ({ name, count })) };
    if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
    if (route === 'find_blocks') return { blocks: [{ name: 'oak_log', pos: [2, 64, 0] }, { name: 'oak_log', pos: [20, 64, 0] }] };
    if (route === 'get_block') {
      const [x, y, z] = body.pos;
      if ((x === 2 || x === 20) && y === 64 && z === 0) return { name: 'oak_log', diggable: true };
      return { name: y <= 63 ? 'stone' : 'air', diggable: y <= 63 };
    }
    if (route === 'dig') {
      inventory.oak_log = (inventory.oak_log ?? 0) + 1;
      return { broken: 'oak_log', gained: 1 };
    }
    if (route === 'posture' || route === 'stop' || route === 'move_to') return {};
    throw new Error(`Unexpected ${route}`);
  } };
  const result = await runAsyncAchievementController({
    client,
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {}, initialMethod: 'surface_gather' },
    scope: { worldId: 'jev-observe', sessionId: 'player' },
    budget: { deadlineAt: Date.now() + 4000 },
    jevActionPolicy: 'observe',
    jev: {
      async decide() { decideCalls++; return { choice: 'a0' }; },
      async choose() { chooseCalls++; return 'a0'; },
      async countTokens({ requests }) { return { results: requests.map(() => ({ input_tokens: 420 })) }; },
    },
    trace: (event, data) => traces.push({ event, data }),
  });
  assert.equal(result.ok, true);
  assert.equal(decideCalls, 0);
  assert.ok(chooseCalls >= 1, 'legacy selectTask choose remains active under observe');
  const observed = traces.find(entry => entry.event === 'jev_decision_observed' && entry.data.module === 'task');
  assert.ok(observed, 'observe must emit jev_decision_observed for task');
  assert.equal(observed.data.context.module, 'task');
});

test('jevActionPolicy active switches after 6s lock expiry, executes explore_direction, and falls back on timeout and combat preemption', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');

  // Subcase A: 6s lock expiry switches target to [14,64,20].
  let clockA = 100000;
  const invA = { ...stoneKit };
  const statusA = { alive: true, ready: true, busy: null, on_ground: true, dimension: 'overworld', pos: [0.5, 64, 0.5], health: 20, food: 20 };
  const taskChoicesA = [];
  const dugTargetsA = [];
  let findCalls = 0;
  const abortA = new AbortController();
  const safetyTimerA = setTimeout(() => abortA.abort(), 4000);
  safetyTimerA.unref?.();
  let resultA;
  try {
    resultA = await runAsyncAchievementController({
      client: { async call(route, body) {
        if (route === 'status') return { ...statusA };
        if (route === 'inventory') return { items: Object.entries(invA).map(([name, count]) => ({ name, count })) };
        if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
        if (route === 'find_blocks') {
          findCalls++;
          if (findCalls === 2) clockA += 6500;
          return { blocks: [{ name: 'oak_log', pos: [14, 64, 0] }, { name: 'oak_log', pos: [14, 64, 20] }] };
        }
        if (route === 'get_block') {
          const [x, y, z] = body.pos;
          if (x === 14 && y === 64 && (z === 0 || z === 20)) return { name: 'oak_log', diggable: true };
          return { name: y <= 63 ? 'stone' : 'air', diggable: y <= 63 };
        }
        if (route === 'move_to') {
          if (taskChoicesA.length === 1) statusA.pos = [3.5, 64, 0.5];
          else statusA.pos = [13.5, 64, 18.5];
          return {};
        }
        if (route === 'control') {
          statusA.pos = [Math.min(9.5, statusA.pos[0] + 1), 64, 0.5];
          return {};
        }
        if (route === 'dig') {
          const pos = body.pos ?? [body.x, body.y, body.z];
          dugTargetsA.push(pos);
          invA.oak_log = (invA.oak_log ?? 0) + 1;
          return { broken: 'oak_log', gained: 1 };
        }
        if (route === 'posture' || route === 'stop') return {};
        throw new Error(`Unexpected ${route}`);
      } },
      task: { target: { item: 'oak_log', quantity: 1 }, goal: {}, initialMethod: 'surface_gather' },
      scope: { worldId: 'jev-active-lock', sessionId: 'player' },
      signal: abortA.signal,
      budget: { deadlineAt: clockA + 30000 },
      now: () => clockA,
      jevActionPolicy: 'active',
      jev: {
        async decide(body) {
          const ctx = JSON.parse(body.state);
          assert.equal(ctx.module, 'task');
          const criteria = body.questions.action.criteria;
          const idx = taskChoicesA.length === 0
            ? (Object.entries(criteria).find(([, label]) => /14,64,0|0\)/i.test(label) && !/20/.test(label))?.[0] ?? 'a0')
            : (Object.entries(criteria).find(([, label]) => /20/.test(label))?.[0] ?? 'a1');
          taskChoicesA.push({ choice: idx, criteria });
          return { choice: idx };
        },
        async countTokens({ requests }) { return { results: requests.map(() => ({ input_tokens: 450 })) }; },
      },
    });
  } finally {
    clearTimeout(safetyTimerA);
  }
  assert.equal(resultA.ok, true);
  assert.equal(taskChoicesA.length, 2);
  assert.deepEqual(dugTargetsA.at(-1), [14, 64, 20]);

  // Subcase B: explore_direction choice dispatches bounded move toward chosen compass vector.
  const abortB = new AbortController();
  const moveTargetsB = [];
  const resB = await runAsyncAchievementController({
    client: { async call(route, body) {
      if (route === 'status') return { alive: true, ready: true, busy: null, on_ground: true, dimension: 'overworld', pos: [0.5, 64, 0.5], health: 20, food: 20 };
      if (route === 'inventory') return { items: stoneKitItems };
      if (route === 'events' || route === 'get_entities' || route === 'find_blocks') return { events: [], entities: [], blocks: [] };
      if (route === 'get_block') return { name: body.pos[1] <= 63 ? 'stone' : 'air', diggable: body.pos[1] <= 63 };
      if (route === 'move_to') { moveTargetsB.push([body.x, body.y, body.z]); abortB.abort(); return {}; }
      if (route === 'control' || route === 'posture' || route === 'stop') return {};
      throw new Error(`Unexpected ${route}`);
    } },
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {}, initialMethod: 'surface_gather' },
    scope: { worldId: 'jev-active-explore', sessionId: 'player' },
    signal: abortB.signal,
    budget: { deadlineAt: Date.now() + 3000 },
    jevActionPolicy: 'active',
    jev: {
      async decide(body) {
        const criteria = body.questions.action.criteria;
        const key = Object.entries(criteria).find(([, label]) => /Explore east/i.test(label))?.[0] ?? 'a0';
        return { choice: key };
      },
    },
  });
  assert.equal(resB.reason, 'cancelled');
  assert.ok(moveTargetsB.length >= 1);
  assert.ok(moveTargetsB[0][0] > 10, `expected east explore destination, got ${JSON.stringify(moveTargetsB[0])}`);

  // Subcase C: timeout falls back deterministically, and combat preemption cancels pending response cleanly.
  const invC = { ...stoneKit };
  let timeoutDecideCalls = 0;
  const timeoutResult = await runAsyncAchievementController({
    client: { async call(route, body) {
      if (route === 'status') return { alive: true, ready: true, busy: null, on_ground: true, dimension: 'overworld', pos: [0.5, 64, 0.5], health: 20, food: 20 };
      if (route === 'inventory') return { items: Object.entries(invC).map(([name, count]) => ({ name, count })) };
      if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
      if (route === 'find_blocks') return { blocks: [{ name: 'oak_log', pos: [2, 64, 0] }, { name: 'oak_log', pos: [20, 64, 0] }] };
      if (route === 'get_block') {
        const [x, y, z] = body.pos;
        if ((x === 2 || x === 20) && y === 64 && z === 0) return { name: 'oak_log', diggable: true };
        return { name: y <= 63 ? 'stone' : 'air', diggable: y <= 63 };
      }
      if (route === 'dig') { invC.oak_log = (invC.oak_log ?? 0) + 1; return { broken: 'oak_log', gained: 1 }; }
      if (route === 'posture' || route === 'stop') return {};
      throw new Error(`Unexpected ${route}`);
    } },
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {}, initialMethod: 'surface_gather' },
    scope: { worldId: 'jev-active-timeout', sessionId: 'player' },
    budget: { deadlineAt: Date.now() + 3000 },
    jevActionPolicy: 'active',
    jev: { async decide() { timeoutDecideCalls++; throw new Error('request_timeout'); } },
  });
  assert.equal(timeoutResult.ok, true);
  assert.ok(timeoutDecideCalls >= 1);

  const abortStale = new AbortController();
  let monster = false;
  let staleDigs = 0;
  let stoppedAfterCombat = false;
  await runAsyncAchievementController({
    client: { async call(route, body) {
      if (route === 'status') return { alive: true, ready: true, busy: null, on_ground: true, dimension: 'overworld', pos: [0.5, 64, 0.5], health: 20, food: 20 };
      if (route === 'inventory') return { items: stoneKitItems };
      if (route === 'events') return { events: [] };
      if (route === 'get_entities') return { entities: monster ? [{ type: 'hostile', name: 'zombie', id: 1, pos: [0.5, 64, 2.5], dist: 2, health: 20 }] : [] };
      if (route === 'find_blocks') return { blocks: [{ name: 'oak_log', pos: [2, 64, 0] }, { name: 'oak_log', pos: [4, 64, 0] }] };
      if (route === 'get_block') return { name: body.pos[1] <= 63 ? 'stone' : 'air', diggable: body.pos[1] <= 63 };
      if (route === 'dig') { staleDigs++; return {}; }
      if (route === 'equip') { stoppedAfterCombat = true; monster = false; abortStale.abort(); return {}; }
      if (route === 'posture' || route === 'stop' || route === 'attack' || route === 'control') return {};
      throw new Error(`Unexpected ${route}`);
    } },
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {}, initialMethod: 'surface_gather' },
    scope: { worldId: 'jev-active-stale', sessionId: 'player' },
    signal: abortStale.signal,
    budget: { deadlineAt: Date.now() + 3000 },
    jevActionPolicy: 'active',
    jev: {
      async decide() {
        monster = true;
        await new Promise(resolve => setTimeout(resolve, 60));
        return { choice: 'a0' };
      },
    },
  });
  assert.equal(stoppedAfterCombat, true);
  assert.equal(staleDigs, 0);
});

test('jevActionPolicy active invokes nav module during water recovery and lands on selected shore', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const status = {
    alive: true, ready: true, busy: null, pos: [0.5, 63, 0.5], dimension: 'overworld',
    on_ground: false, in_water: true, submerged: false, oxygen: 20, health: 20, food: 20,
  };
  const navContexts = [];
  const abort = new AbortController();
  await runAsyncAchievementController({
    client: { async call(route, body) {
      if (route === 'status') return { ...status };
      if (route === 'inventory') return { items: stoneKitItems };
      if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
      if (route === 'find_blocks') return { blocks: [{ name: 'oak_log', pos: [10, 64, 0] }] };
      if (route === 'get_block') {
        const [x, y, z] = body.pos;
        if (x === 10 && y === 64 && z === 0) return { name: 'oak_log', diggable: true };
        if (x === 5 && y <= 70) return { name: 'bedrock', diggable: false };
        if (x < 0 || z !== 0) return { name: y <= 65 ? 'bedrock' : 'air', diggable: false };
        if (x >= 3) return { name: y <= 62 ? 'grass_block' : 'air', diggable: y <= 62 };
        return { name: y <= 58 ? 'stone' : y <= 62 ? 'water' : 'air', diggable: y <= 58 };
      }
      if (route === 'move_to') throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
      if (route === 'control') {
        const nx = Math.min(3.5, status.pos[0] + 1);
        status.pos = [nx, 63, 0.5];
        if (nx >= 3.5) {
          status.in_water = false;
          status.on_ground = true;
          abort.abort();
        }
        return {};
      }
      if (route === 'posture' || route === 'stop') return {};
      throw new Error(`Unexpected ${route}`);
    } },
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {}, initialMethod: 'surface_gather' },
    scope: { worldId: 'jev-active-nav', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: Date.now() + 5000 },
    jevActionPolicy: 'active',
    jev: {
      async decide(body) {
        const ctx = JSON.parse(body.state);
        if (ctx.module === 'nav') {
          navContexts.push(ctx);
          const criteria = body.questions.action.criteria;
          const shoreKey = Object.entries(criteria).find(([, label]) => /shore/i.test(label))?.[0] ?? 'a0';
          return { choice: shoreKey };
        }
        return { choice: 'a0' };
      },
      async countTokens({ requests }) { return { results: requests.map(() => ({ input_tokens: 300 })) }; },
    },
  });
  assert.ok(navContexts.length >= 1, 'nav Jev must be invoked during water recovery');
  assert.equal(navContexts[0].local_geometry.feet, 'air');
  assert.equal(status.on_ground, true);
  assert.equal(status.in_water, false);
});

test('active nav re-selecting the same stalling shore still blacklists it and escapes to the far bank', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const status = {
    alive: true, ready: true, busy: null, pos: [0.5, 62, 0.5], dimension: 'overworld',
    on_ground: false, in_water: true, submerged: false, oxygen: 20, health: 20, food: 20,
  };
  const abort = new AbortController();
  let eastPulses = 0;
  const navPicks = [];
  await runAsyncAchievementController({
    client: { async call(route, body) {
      if (route === 'status') return { ...status };
      if (route === 'inventory') return { items: stoneKitItems };
      if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
      if (route === 'find_blocks') return { blocks: [{ name: 'oak_log', pos: [10, 64, 0] }] };
      if (route === 'get_block') {
        const [x, y, z] = body.pos;
        if (z !== 0) return { name: y <= 65 ? 'stone' : 'air' };
        if (x >= 2 || x <= -2) return { name: y <= 62 ? 'grass_block' : 'air' };
        return { name: y <= 62 ? 'water' : 'air' };
      }
      if (route === 'move_to') throw Object.assign(new Error('blocked'), { code: 'path_not_found' });
      if (route === 'control') {
        if (Math.sin(body.yaw) < -0.5) {
          // East shore only bobs vertically: no horizontal progress, so the shore segment stalls.
          eastPulses++;
          status.pos = [0.5, eastPulses % 2 ? 61.5 : 62.5, 0.5];
          await new Promise(resolve => setTimeout(resolve, 700));
        } else {
          status.pos = [-2.5, 63, 0.5];
          status.in_water = false;
          status.on_ground = true;
          abort.abort();
        }
        return {};
      }
      if (route === 'posture' || route === 'stop') return {};
      throw new Error(`Unexpected ${route}`);
    } },
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {}, initialMethod: 'surface_gather' },
    scope: { worldId: 'jev-active-shore-blacklist', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: Date.now() + 30000 },
    jevActionPolicy: 'active',
    jev: {
      async decide(body) {
        const ctx = JSON.parse(body.state);
        if (ctx.module === 'nav') {
          const criteria = body.questions.action.criteria;
          const shoreKey = Object.entries(criteria).find(([, label]) => /shore/i.test(label))?.[0] ?? 'a0';
          navPicks.push(criteria[shoreKey]);
          return { choice: shoreKey };
        }
        return { choice: 'a0' };
      },
      async countTokens({ requests }) { return { results: requests.map(() => ({ input_tokens: 300 })) }; },
    },
  });
  assert.deepEqual(status.pos, [-2.5, 63, 0.5], 'must escape to the far bank instead of looping on the stalling shore');
  assert.equal(status.in_water, false);
  assert.ok(navPicks.some(label => /\[-\d/.test(label)), 'nav must eventually be offered the west bank after the east shore is blacklisted');
});

test('active nav stuck on a phantom shore blacklists it and digs a lateral wall exit to escape an enclosed pit', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  // Enclosed 1x1 water pit: stone walls on three sides, a grass bank to the east that the agent can never
  // actually step onto (east pulses only bob vertically). The only real escape is digging a lateral wall exit.
  const status = {
    alive: true, ready: true, busy: null, pos: [0.5, 72.7, 0.5], dimension: 'overworld',
    on_ground: false, in_water: true, submerged: false, oxygen: 20, health: 20, food: 20,
  };
  const inv = { wooden_pickaxe: 1, stick: 7 };
  const dug = [];
  const abort = new AbortController();
  let eastPulses = 0;
  const navPicks = [];
  const events = [];
  await runAsyncAchievementController({
    client: { async call(route, body) {
      if (route === 'status') return { ...status };
      if (route === 'inventory') return { items: Object.entries(inv).map(([name, count]) => ({ name, count })) };
      if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
      if (route === 'find_blocks') return { blocks: [{ name: 'oak_log', pos: [10, 64, 0] }] };
      if (route === 'get_block') {
        const [x, y, z] = body.pos;
        const k = body.pos.join(',');
        if (dug.includes(k)) return { name: 'air', diggable: true };
        if (x === 1 && z === 0) return { name: y <= 71 ? 'stone' : y === 72 ? 'grass_block' : 'air', diggable: y <= 72 };
        if (x === 0 && z === 0) return { name: y <= 71 ? 'stone' : y === 72 ? 'water' : 'air', diggable: y <= 71 };
        return { name: y <= 74 ? 'stone' : 'air', diggable: y <= 74 };
      }
      if (route === 'move_to') throw Object.assign(new Error('blocked'), { code: 'path_not_found' });
      if (route === 'dig') {
        const k = [body.x, body.y, body.z].join(',');
        dug.push(k);
        if (dug.length >= 2) abort.abort();
        return {};
      }
      if (route === 'control') {
        if (Math.sin(body.yaw) < -0.5) {
          eastPulses++;
          status.pos = [0.5, eastPulses % 2 ? 72.2 : 73.2, 0.5];
          await new Promise(resolve => setTimeout(resolve, 700));
        }
        return {};
      }
      if (route === 'posture' || route === 'stop') return {};
      throw new Error(`Unexpected ${route}`);
    } },
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {}, initialMethod: 'surface_gather' },
    scope: { worldId: 'jev-active-pit-lateral-dig', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: Date.now() + 30000 },
    jevActionPolicy: 'active',
    jev: {
      async decide(body) {
        const ctx = JSON.parse(body.state);
        if (ctx.module === 'nav') {
          const criteria = body.questions.action.criteria;
          const shoreKey = Object.entries(criteria).find(([, label]) => /shore/i.test(label))?.[0];
          if (shoreKey) { navPicks.push(criteria[shoreKey]); return { choice: shoreKey }; }
          return { choice: '__no_shore__' };
        }
        return { choice: 'a0' };
      },
      async countTokens({ requests }) { return { results: requests.map(() => ({ input_tokens: 300 })) }; },
  },
  trace: (event, data) => { events.push(event); },
  });
  assert.ok(dug.length >= 2, `expected a lateral wall dig exit, got ${JSON.stringify(dug)} (eastPulses=${eastPulses}, navPicks=${navPicks.length})`);
  // The episode keeps the failed phantom shore across recovery rebuilds: instead of re-selecting
  // it until three nav failures accumulate, the 20 s stall upgrades to the forced pit escape.
  assert.ok(events.includes('water_stage_upgraded') || navPicks.length >= 1,
    `recovery never escalated beyond the phantom shore: ${events.filter(event => event === 'water_stage_upgraded').length}`);
});

test('jevActionPolicy active invokes combat module for tactical mode selection while keeping hp <= 6 hard safety guard', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const inventoryWithFood = [...stoneKitItems, { name: 'bread', count: 4 }];

  // Case A: hp 16 with skeleton+zombie threat -> calls combat Jev -> retreat_and_heal sets mode recovering.
  const combatContextsA = [];
  const statesA = [];
  const abortA = new AbortController();
  await runAsyncAchievementController({
    client: { async call(route, body) {
      if (route === 'status') return { alive: true, ready: true, busy: null, on_ground: true, in_water: false, dimension: 'overworld', pos: [0.5, 64, 0.5], health: 16, food: 16 };
      if (route === 'inventory') return { items: inventoryWithFood };
      if (route === 'events') return { events: [] };
      if (route === 'get_entities') return { entities: [
        { type: 'hostile', name: 'zombie', id: 1, pos: [0.5, 64, 3], dist: 2.5, health: 20 },
        { type: 'hostile', name: 'skeleton', id: 2, pos: [7.5, 64, 0.5], dist: 7, health: 20 },
      ] };
      if (route === 'find_blocks') return { blocks: [{ name: 'oak_log', pos: [5, 64, 0] }] };
      if (route === 'get_block') return { name: body.pos[1] <= 63 ? 'stone' : 'air', diggable: body.pos[1] <= 63 };
      if (route === 'posture' || route === 'stop' || route === 'equip' || route === 'use_item' || route === 'control' || route === 'attack' || route === 'move_to') return {};
      throw new Error(`Unexpected ${route}`);
    } },
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {}, initialMethod: 'surface_gather' },
    scope: { worldId: 'jev-active-combat', sessionId: 'player' },
    signal: abortA.signal,
    budget: { deadlineAt: Date.now() + 4000 },
    jevActionPolicy: 'active',
    jev: {
      async decide(body) {
        const ctx = JSON.parse(body.state);
        if (ctx.module === 'combat') {
          combatContextsA.push(ctx);
          const criteria = body.questions.action.criteria;
          const retreatKey = Object.entries(criteria).find(([, label]) => /Retreat/i.test(label))?.[0] ?? 'a0';
          return { choice: retreatKey };
        }
        return { choice: 'a0' };
      },
      async countTokens({ requests }) { return { results: requests.map(() => ({ input_tokens: 280 })) }; },
    },
    trace(event, data) {
      if (event === 'combat_state') {
        statesA.push(data.mode);
        if (data.mode === 'recovering') abortA.abort();
      }
    },
  });
  assert.ok(combatContextsA.length >= 1, 'combat Jev must be queried when hp > 6 and multiple tactics apply');
  assert.ok(statesA.includes('recovering'));

  // Case B: hp 5 <= 6 -> hard safety guard enforces recovering without querying combat Jev.
  let combatDecidesB = 0;
  const statesB = [];
  const abortB = new AbortController();
  await runAsyncAchievementController({
    client: { async call(route, body) {
      if (route === 'status') return { alive: true, ready: true, busy: null, on_ground: true, in_water: false, dimension: 'overworld', pos: [0.5, 64, 0.5], health: 5, food: 16 };
      if (route === 'inventory') return { items: inventoryWithFood };
      if (route === 'events') return { events: [] };
      if (route === 'get_entities') return { entities: [{ type: 'hostile', name: 'zombie', id: 1, pos: [0.5, 64, 3], dist: 2.5, health: 20 }] };
      if (route === 'find_blocks') return { blocks: [{ name: 'oak_log', pos: [5, 64, 0] }] };
      if (route === 'get_block') return { name: body.pos[1] <= 63 ? 'stone' : 'air', diggable: body.pos[1] <= 63 };
      if (route === 'posture' || route === 'stop' || route === 'equip' || route === 'use_item' || route === 'control' || route === 'attack' || route === 'move_to') return {};
      throw new Error(`Unexpected ${route}`);
    } },
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {}, initialMethod: 'surface_gather' },
    scope: { worldId: 'jev-active-combat-lowhp', sessionId: 'player' },
    signal: abortB.signal,
    budget: { deadlineAt: Date.now() + 4000 },
    jevActionPolicy: 'active',
    jev: {
      async decide(body) {
        const ctx = JSON.parse(body.state);
        if (ctx.module === 'combat') combatDecidesB++;
        return { choice: 'a0' };
      },
    },
    trace(event, data) {
      if (event === 'combat_state') {
        statesB.push(data.mode);
        if (data.mode === 'recovering') abortB.abort();
      }
    },
  });
  assert.equal(combatDecidesB, 0, 'hp <= 6 must enforce recovering immediately without combat Jev call');
  assert.ok(statesB.includes('recovering'));
});

test('jevActionPolicy active blacklists water_anchor explore_direction across surface_gather turns and omits healthy retreat_stand', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const abort = new AbortController();
  const criteriaHistory = [];
  const moveTargets = [];
  const status = { alive: true, ready: true, busy: null, on_ground: true, in_water: false, dimension: 'overworld', pos: [0.5, 64, 0.5], health: 20, food: 20 };
  const result = await runAsyncAchievementController({
    client: { async call(route, body) {
      if (route === 'status') return { ...status };
      if (route === 'inventory') return { items: stoneKitItems };
      if (route === 'events' || route === 'get_entities' || route === 'find_blocks') return { events: [], entities: [], blocks: [] };
      if (route === 'get_block') {
        const [x, y, z] = body.pos;
        if (x >= 19 && y === 63 && Math.abs(z) <= 1) return { name: 'water', diggable: false };
        return { name: y <= 63 ? 'stone' : 'air', diggable: y <= 63 };
      }
      if (route === 'move_to') {
        moveTargets.push([body.x, body.y, body.z]);
        abort.abort();
        return {};
      }
      if (route === 'control' || route === 'posture' || route === 'stop') return {};
      throw new Error(`Unexpected ${route}`);
    } },
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {}, initialMethod: 'surface_gather' },
    scope: { worldId: 'jev-active-water-anchor', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: Date.now() + 5000 },
    jevActionPolicy: 'active',
    jev: {
      async decide(body) {
        const criteria = body.questions.action.criteria;
        criteriaHistory.push(criteria);
        assert.equal(Object.values(criteria).some(label => /Retreat/i.test(label)), false, 'healthy idle controller must not offer retreat_stand');
        if (criteriaHistory.length === 1) {
          const eastKey = Object.entries(criteria).find(([, label]) => /Explore east/i.test(label))?.[0];
          assert.ok(eastKey, 'turn 1 must include Explore east');
          return { choice: eastKey };
        }
        const northKey = Object.entries(criteria).find(([, label]) => /Explore north/i.test(label))?.[0] ?? 'a0';
        return { choice: northKey };
      },
    },
  });
  assert.equal(result.reason, 'cancelled');
  assert.ok(criteriaHistory.length >= 2);
  assert.equal(Object.values(criteriaHistory[1]).some(label => /Explore east/i.test(label)), false, 'water_anchor Explore east must be excluded on turn 2');
  assert.ok(moveTargets.length >= 1 && moveTargets[0][2] < -10, `expected north dry explore move_to, got ${JSON.stringify(moveTargets)}`);
});

// random-2 (40 m night run): the agent mined up into a gravel column, the falling block filled
// the head cell, and guard() kept reporting threat_detected: in_wall without ever issuing a
// clear_head because handover() re-ran the guard after the hurt event was consumed.
test('a suffocation handoff keeps reading the head and keeps digging a refilling gravel block', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const status = { alive: true, ready: true, busy: null, on_ground: true, in_water: false,
    dimension: 'overworld', pos: [0.5, 64, 0.5], health: 20, food: 20, time_of_day: 6000 };
  const head = [0, 65, 0];
  const digHead = [];
  const events = [];
  let eventCalls = 0;
  const abort = new AbortController();
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: stoneKitItems };
    if (route === 'events') {
      // The guard sees the suffocation hurt once; the handover re-check must rely on the head.
      eventCalls++;
      return eventCalls === 2
        ? { events: [{ type: 'hurt', source: 'in_wall', t: Date.now() }], last_seq: 2 }
        : { events: [], last_seq: 2 };
    }
    if (route === 'get_entities' || route === 'find_blocks') return { events: [], entities: [], blocks: [] };
    if (route === 'get_block') {
      const [x, y, z] = body.pos;
      if (x === head[0] && y === head[1] && z === head[2]) return { name: 'gravel', diggable: true };
      return { name: y <= 63 ? 'stone' : 'air', diggable: true };
    }
    if (route === 'dig') {
      const point = (body.pos ?? [body.x, body.y, body.z]).map(Math.floor);
      if (point.join(',') === head.join(',')) {
        digHead.push(point);
        // The gravel above keeps falling into the same cell: the same coordinate must be dug again.
        if (digHead.length >= 3) abort.abort();
      }
      return {};
    }
    if (route === 'posture' || route === 'stop' || route === 'chat') return {};
    if (route === 'move_to' || route === 'control') {
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    return {};
  } };
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {} },
    scope: { worldId: 'in-wall-handover', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: Date.now() + 5000 },
    trace(event, data) { events.push([event, data]); },
  });
  assert.ok(events.some(([event, data]) => event === 'threat_detected' && data?.reason === 'in_wall'),
    `expected an in_wall handoff, got ${JSON.stringify(events.map(([event]) => event).slice(0, 24))}`);
  assert.ok(digHead.length >= 2,
    `the head cell must be cleared again after the gravel refilled it, got ${JSON.stringify(digHead)}`);
});

test('a blocked low-health escape backs off exponentially and only shelters without a threat', async () => {
  const { lowHealthBackoffMs, lowHealthShelterReady } =
    await import('../../src/competition/task-engine/async-controller.js');
  assert.deepEqual([1, 2, 3, 4, 5].map(lowHealthBackoffMs), [1000, 2000, 4000, 8000, 8000]);
  assert.equal(lowHealthShelterReady({ blockedCount: 2, hurtAgoMs: 4001, closeMelee: false, exposedShooter: false }),
    true);
  assert.equal(lowHealthShelterReady({ blockedCount: 1, hurtAgoMs: 9000, closeMelee: false, exposedShooter: false }),
    false, 'the first block alone must keep the fight alive');
  assert.equal(lowHealthShelterReady({ blockedCount: 2, hurtAgoMs: 4000, closeMelee: false, exposedShooter: false }),
    false, 'recent damage keeps the emergency');
  assert.equal(lowHealthShelterReady({ blockedCount: 3, hurtAgoMs: 9000, closeMelee: true, exposedShooter: false }),
    false, 'a melee mob inside six blocks keeps the emergency');
  assert.equal(lowHealthShelterReady({ blockedCount: 3, hurtAgoMs: 9000, closeMelee: false, exposedShooter: true }),
    false, 'an exposed ranged shooter keeps the emergency');
});

test('the release gate refuses clear-line melee, close creepers, shooters, and a false wall-hole exit', async () => {
  const { lowHealthReleaseReady, sealedExitAvailable } =
    await import('../../src/competition/task-engine/async-controller.js');
  const status = { pos: [0.5, 64, 0.5] };
  const zombie = { name: 'zombie', pos: [4.5, 64, 0.5], dist: 4 };
  const clear = async () => 'clear';
  const base = { status, hurtAgoMs: 9000, blockedCount: 3, line: clear };
  assert.equal(await lowHealthReleaseReady({ ...base, entities: [zombie] }), false,
    'a clear-line melee inside six blocks blocks release');
  assert.equal(await lowHealthReleaseReady({ ...base, entities: [zombie],
    line: async () => 'blocked' }), true, 'a wall-blocked melee does not');
  assert.equal(await lowHealthReleaseReady({ ...base,
    entities: [{ name: 'creeper', pos: [4.4, 64, 0.5], dist: 3.9 }] }), false,
    'a creeper inside 4.5 blocks blocks release');
  assert.equal(await lowHealthReleaseReady({ ...base, entities: [],
    shooterExposed: async () => true }), false, 'an exposed shooter blocks release');
  assert.equal(await lowHealthReleaseReady({ ...base, entities: [], hurtAgoMs: 1000 }), false,
    'recent damage blocks release');
  assert.equal(await lowHealthReleaseReady({ ...base, entities: [], sealed: true,
    exitAvailable: async () => false }), false, 'a wall hole without a real exit stays sealed');
  assert.equal(await lowHealthReleaseReady({ ...base, entities: [], sealed: true,
    exitAvailable: async () => true }), true);

  const blocks = new Map([
    ['0,63,0', 'stone'], ['1,64,0', 'cobblestone'], ['1,65,0', 'cobblestone'],
    ['2,63,0', 'stone'], ['0,64,1', 'bedrock'], ['0,65,1', 'bedrock'],
    ['-1,64,0', 'stone'], ['-1,65,0', 'stone'], ['-1,63,0', 'stone'], ['-2,64,0', 'stone'],
    ['0,64,-1', 'bedrock'], ['0,65,-1', 'bedrock'], ['0,63,1', 'stone'], ['0,63,-1', 'stone'],
  ]);
  const read = async pos => ({ name: blocks.get(pos.join(',')) ?? 'air',
    diggable: blocks.get(pos.join(',')) === 'stone' });
  const inventory = { wooden_pickaxe: 1 };
  assert.equal(await sealedExitAvailable(read, status, inventory), true,
    'a diggable non-entrance side is a real exit');
  blocks.set('-1,64,0', 'bedrock');
  blocks.set('-1,65,0', 'bedrock');
  assert.equal(await sealedExitAvailable(read, status, inventory), false,
    'the sealed doorway itself is not counted as an exit');
});

test('a low-health wall hole is released to ordinary digging, and a new hurt re-enters the emergency', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const status = { ready: true, alive: true, busy: null, on_ground: true, in_water: false,
    dimension: 'overworld', pos: [0.5, 64, 0.5], health: 9, food: 17, time_of_day: 6000, biome: 'plains' };
  const blocks = new Map();
  const inventory = { stone_pickaxe: 1, stone_shovel: 1, stone_axe: 1, wooden_sword: 1,
    wooden_pickaxe: 1, cobblestone: 64 };
  const key = pos => pos.join(',');
  const blockAt = ([x, y, z]) => {
    if (blocks.has(key([x, y, z]))) return blocks.get(key([x, y, z]));
    if (y < 64) return 'stone';
    if (x === 0 && z === 0) return 'air';
    return 'stone';
  };
  const traces = [];
  const digs = [];
  let places = 0;
  let sealedAt = 0;
  let hurtSent = false;
  let eventSeq = 0;
  let stops = 0;
  const abort = new AbortController();
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(inventory).filter(([, count]) => count > 0)
      .map(([name, count]) => ({ name, count })) };
    if (route === 'events') {
      // A 1.8 s hit window: both the ordinary refresh and the guard poll consume this stream,
      // so a single-shot event can be swallowed by whichever reads first.
      const elapsed = sealedAt ? Date.now() - sealedAt : 0;
      if (elapsed > 800 && elapsed < 2600) {
        hurtSent = true;
        return { events: [{ seq: ++eventSeq, type: 'hurt', t: Date.now() }], last_seq: eventSeq };
      }
      return { events: [], last_seq: eventSeq };
    }
    if (route === 'get_entities') return { entities: [
      { id: 7, type: 'hostile', name: 'zombie', pos: [0.5, 64, 12.5], dist: 12 }] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') {
      const block = blockAt(body.pos);
      return { name: block, diggable: block === 'stone' };
    }
    if (route === 'dig') {
      digs.push(body.pos);
      blocks.set(key(body.pos), 'air');
      return {};
    }
    if (route === 'place') {
      const point = body.pos ?? [body.x, body.y, body.z];
      blocks.set(key(point), body.item);
      if (++places === 2) sealedAt = Date.now();
      return {};
    }
    if (route === 'control') {
      if (body.forward) {
        status.pos = [status.pos[0] - Math.round(Math.sin(body.yaw)), status.pos[1],
          status.pos[2] - Math.round(Math.cos(body.yaw))];
      }
      return {};
    }
    if (route === 'stop') return { stopped: true };
    if (route === 'posture' || route === 'equip' || route === 'move_to') return { stopped: true };
    return {};
  } };
  await runAsyncAchievementController({
    client, task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {} },
    scope: { worldId: 'sealed-release-e2e', sessionId: 'player' },
    signal: abort.signal, budget: { deadlineAt: Date.now() + 6000 },
    countMessages: async () => 50,
    model: { async complete() {
      return { op: 'keep', final_goal: 'iron_pickaxe:1', active_goal: 'iron_pickaxe:1',
        method: 'surface_gather', hint: '' };
    } },
    trace: (event, data) => {
      if (event === 'stop_requested') {
        stops++;
        if (hurtSent && stops >= 2) abort.abort();
      }
      traces.push([event, data]);
    },
  });
  const events = traces.map(([event]) => event);
  assert.ok(events.includes('shelter_dug_in'), `expected a dug shelter, got ${events.join(',')}`);
  assert.ok(events.includes('low_health_sealed_escape'), 'expected the sealed escape release');
  assert.ok(events.includes('task_resumed'), 'ordinary task control must resume after release');
  assert.ok(digs.some(pos => pos[2] <= -2), `ordinary digging must leave the pocket, digs=${JSON.stringify(digs.slice(0, 8))}`);
  assert.ok(hurtSent, 'the fixture must deliver a post-release hurt');
  assert.ok(stops >= 2, 'a fresh hurt must re-enter the emergency handoff');
});

test('a target interrupted three times by low_health inside 30 s is abandoned', async () => {
  const { noteNavigationInterrupt } = await import('../../src/competition/task-engine/async-controller.js');
  const entries = new Map();
  assert.equal(noteNavigationInterrupt(entries, 'station:load_furnace:-40,35,-12', 0), false);
  assert.equal(noteNavigationInterrupt(entries, 'station:load_furnace:-40,35,-12', 4000), false);
  assert.equal(noteNavigationInterrupt(entries, 'station:load_furnace:-40,35,-12', 31000), false,
    'a 31 s gap starts a new window');
  assert.equal(noteNavigationInterrupt(entries, 'station:load_furnace:-40,35,-12', 32000), false);
  assert.equal(noteNavigationInterrupt(entries, 'station:load_furnace:-40,35,-12', 33000), true,
    'the third interrupt inside the window must fail the target');
  assert.equal(noteNavigationInterrupt(entries, 'other-target', 34000), false,
    'other targets keep their own window');
});

for (const variant of [
  { item: 'wooden_sword', stock: { oak_planks: 4, stick: 2, crafting_table: 1 },
    consume: stock => { stock.oak_planks -= 2; stock.stick -= 1; } },
  { item: 'stone_sword', stock: { cobblestone: 2, stick: 1, crafting_table: 1 },
    consume: stock => { stock.cobblestone -= 2; stock.stick -= 1; } },
]) test(`night without a weapon actually crafts a ${variant.item} into the pack`, async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  // A confirmed underground shelter: air at the stand, solid rock overhead (the night gate now
  // only lets an already-underground body continue ordinary work).
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 40, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20, time_of_day: 13500 };
  const stock = { ...variant.stock };
  const placed = new Set();
  const keyOf = pos => pos.map(Math.floor).join(',');
  const abort = new AbortController();
  let crafted = false;
  const events = [];
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(stock).filter(([, count]) => count > 0)
      .map(([name, count]) => ({ name, count })) };
    if (route === 'events') return { events: [], last_seq: 0 };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return { name: placed.has(keyOf(body.pos)) ? 'crafting_table'
      : body.pos[1] < 40 ? 'stone' : body.pos[1] <= 43 ? 'air' : 'stone' };
    if (route === 'place') {
      placed.add(keyOf([body.x, body.y, body.z]));
      stock.crafting_table = Math.max(0, (stock.crafting_table ?? 0) - 1);
      return {};
    }
    if (route === 'craft') {
      assert.equal(body.item, variant.item);
      crafted = true;
      stock[variant.item] = (stock[variant.item] ?? 0) + 1;
      variant.consume(stock);
      return { crafted: variant.item, gained: 1 };
    }
    if (['posture', 'stop', 'chat', 'equip'].includes(route)) return {};
    if (route === 'control' || route === 'move_to') {
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    throw new Error('Unexpected ' + route);
  } };
  await runAsyncAchievementController({
    client,
    task: { target: { item: variant.item, quantity: 1 }, goal: {} },
    scope: { worldId: `night-${variant.item}`, sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: Date.now() + 3000 },
    trace(event, data) {
      events.push([event, data]);
      if (event === 'step_receipt' && data?.route === 'craft') abort.abort();
    },
  });
  assert.ok(crafted, `expected a ${variant.item} craft, got ${JSON.stringify(events.map(([event]) => event).slice(0, 40))}`);
  assert.ok((stock[variant.item] ?? 0) >= 1);
});

test('a night low-health unarmed agent holds instead of exploring and resumes at dawn', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  // A confirmed underground shelter so the night gate keeps ordinary work and the low-health
  // guard is the branch under test (surface bodies are diverted into shelter instead).
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 40, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 10, food: 20, time_of_day: 13500 };
  const events = [];
  const abort = new AbortController();
  let dawnAt = null;
  // Event-driven dawn: the first hold switches the clock, so the assertion never depends on how
  // long startup took on a loaded machine. A backstop aborts a controller that never holds.
  const backstop = setTimeout(() => abort.abort(), 5000);
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: [] };
    if (route === 'events') return { events: [], last_seq: 0 };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return { name: body.pos[1] < 40 ? 'stone' : body.pos[1] <= 43 ? 'air' : 'stone' };
    if (['posture', 'stop', 'chat'].includes(route)) return {};
    if (route === 'control' || route === 'move_to') {
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    return {};
  } };
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {} },
    scope: { worldId: 'night-hold', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: Date.now() + 4000 },
    trace(event, data) {
      events.push([event, Date.now(), data]);
      if (event === 'night_shelter_hold' && dawnAt === null) {
        status.time_of_day = 1000;
        dawnAt = Date.now();
        setTimeout(() => abort.abort(), 500);
      }
    },
  });
  clearTimeout(backstop);
  const holds = events.filter(([event]) => event === 'night_shelter_hold');
  assert.ok(holds.length >= 1, 'expected a night_shelter_hold log');
  assert.ok(dawnAt, 'simulated dawn must have fired');
  assert.ok(holds.every(([, at]) => at <= dawnAt), `held after dawn: ${JSON.stringify(holds)}`);
  assert.ok(events.some(([, at]) => at > dawnAt), 'the controller must keep running past dawn');
});

// Night surface fixtures: a cabin is open sky, so the night gate must not dispatch ordinary
// work; it either walks into a confirmed cave mouth or cuts a pocket and seals it.
function nightSurfaceClient({ status, stock, blocks, roof = false }) {
  const placed = new Map();
  const events = [];
  const actions = [];
  const abort = new AbortController();
  const keyOf = pos => pos.map(Math.floor).join(',');
  const blockAt = pos => {
    const at = keyOf(pos);
    if (placed.has(at)) return placed.get(at);
    const known = blocks.get(at);
    if (known) return known;
    return pos[1] < 64 ? 'stone' : 'air';
  };
  const client = { async call(route, body = {}) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(stock).filter(([, count]) => count > 0)
      .map(([name, count]) => ({ name, count })) };
    if (route === 'events') return { events: [], last_seq: 0 };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') {
      // cave_air is handed back even when the caller did not ask: this seeds the remembered
      // cave-entrance landmark that the night survey reuses.
      return { blocks: [...blocks].filter(([pos, name]) => name === 'cave_air' || body.types?.includes(name))
        .map(([pos, name]) => ({ pos: pos.split(',').map(Number), name })) };
    }
    if (route === 'get_block') return { name: blockAt(body.pos), diggable: blockAt(body.pos) !== 'bedrock' };
    if (route === 'move_to') {
      const target = [Math.floor(body.x), Math.round(body.y), Math.floor(body.z)];
      actions.push(['move_to', target]);
      if (target.every(Number.isFinite) && ['air', 'cave_air'].includes(blockAt(target))
        && blockAt([target[0], target[1] + 1, target[2]]) !== 'stone'
        && !['air', 'cave_air', 'water', 'lava'].includes(blockAt([target[0], target[1] - 1, target[2]]))) {
        status.pos = [target[0] + 0.5, target[1], target[2] + 0.5];
        return {};
      }
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    if (route === 'control') {
      if (body.jump && body.yaw === undefined) {
        status.pos = [status.pos[0], Math.floor(status.pos[1]) + 1, status.pos[2]];
        return {};
      }
      if (body.yaw === undefined) return {};
      const dx = -Math.round(Math.sin(body.yaw));
      const dz = -Math.round(Math.cos(body.yaw));
      const next = [Math.floor(status.pos[0]) + dx, Math.round(status.pos[1]), Math.floor(status.pos[2]) + dz];
      if (['air', 'cave_air'].includes(blockAt(next)) && blockAt([next[0], next[1] - 1, next[2]]) === 'stone') {
        status.pos = [next[0] + 0.5, next[1], next[2] + 0.5];
      }
      return {};
    }
    if (route === 'dig') {
      const point = (body.pos ?? [body.x, body.y, body.z]).map(Math.floor);
      const name = blockAt(point);
      if (body.collect && /^(?:dirt|coarse_dirt|podzol|rooted_dirt|mud|clay|grass_block)$/.test(name)) {
        stock[name] = (stock[name] ?? 0) + 1;
      }
      actions.push(['dig', point]);
      placed.set(keyOf(point), 'air');
      // A block dug directly below the body drops it into the new cell.
      const [px, py, pz] = status.pos.map(Math.floor);
      if (point[0] === px && point[1] === py - 1 && point[2] === pz) {
        status.pos = [status.pos[0], point[1], status.pos[2]];
      }
      return {};
    }
    if (route === 'place') {
      const point = [body.x, body.y, body.z].map(Math.floor);
      actions.push(['place', point]);
      placed.set(keyOf(point), body.item);
      stock[body.item] = Math.max(0, (stock[body.item] ?? 0) - 1);
      return {};
    }
    if (route === 'look') {
      actions.push(['look', body]);
      return {};
    }
    if (['posture', 'stop', 'chat'].includes(route)) return {};
    return {};
  } };
  return { client, events, actions, abort, status, stock, blockAt,
    trace: (event, data) => events.push([event, data]) };
}

test('a night on the surface enters a confirmed cave mouth instead of gathering', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20, time_of_day: 13500 };
  const stock = { ...stoneKit, oak_log: 0 };
  const blocks = new Map([
    ['3,63,0', 'stone'], ['3,64,0', 'cave_air'], ['3,65,0', 'cave_air'], ['3,66,0', 'stone'],
    ['8,64,0', 'oak_log'], ['8,63,0', 'stone'],
  ]);
  const fixture = nightSurfaceClient({ status, stock, blocks });
  const abort = fixture.abort;
  const timer = setTimeout(() => abort.abort(), 3000);
  await runAsyncAchievementController({ client: fixture.client,
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {} },
    scope: { worldId: 'night-entry', sessionId: 'player' }, signal: abort.signal,
    budget: { deadlineAt: Date.now() + 4000 }, trace: fixture.trace });
  clearTimeout(timer);
  const names = fixture.events.map(([event]) => event);
  assert.ok(names.includes('night_entry_started'), JSON.stringify(names.slice(-30)));
  assert.ok(fixture.events.some(([event, data]) => event === 'night_activity_summary'
    && data.reason === 'shelter_entered'), JSON.stringify(names.slice(-30)));
  assert.ok(!fixture.actions.some(([, point]) => point && point[0] === 8),
    `no surface target may be dispatched: ${JSON.stringify(fixture.actions)}`);
  assert.deepEqual([Math.floor(status.pos[0]), Math.round(status.pos[1])], [3, 64]);
  assert.ok(fixture.events.some(([event, data]) => event === 'night_activity_summary'
    && data.entrySurfaceActions >= 1), 'the entry crossing must be counted');
});

test('a night on the surface without a cave cuts and seals a pocket', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20, time_of_day: 13500 };
  const stock = { ...stoneKit, dirt: 4 };
  const blocks = new Map([
    ['1,63,0', 'stone'], ['1,64,0', 'stone'], ['1,65,0', 'stone'],
    ['-1,63,0', 'stone'], ['-1,64,0', 'stone'], ['-1,65,0', 'stone'],
    ['0,63,1', 'stone'], ['0,64,1', 'stone'], ['0,65,1', 'stone'],
    ['0,63,-1', 'stone'], ['0,64,-1', 'stone'], ['0,65,-1', 'stone'],
  ]);
  const fixture = nightSurfaceClient({ status, stock, blocks });
  const timer = setTimeout(() => fixture.abort.abort(), 3000);
  await runAsyncAchievementController({ client: fixture.client,
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {} },
    scope: { worldId: 'night-pocket', sessionId: 'player' }, signal: fixture.abort.signal,
    budget: { deadlineAt: Date.now() + 4000 }, trace: fixture.trace });
  clearTimeout(timer);
  const names = fixture.events.map(([event]) => event);
  assert.ok(fixture.events.some(([event, data]) => event === 'night_activity_summary'
    && data.reason === 'shelter_dig'), JSON.stringify(names.slice(-30)));
  const digs = fixture.actions.filter(([route]) => route === 'dig').map(([, point]) => point);
  assert.ok(digs.length >= 2, JSON.stringify(fixture.actions));
  const seals = fixture.actions.filter(([route]) => route === 'place').map(([, point]) => point);
  assert.ok(seals.length >= 2, JSON.stringify(fixture.actions));
  assert.ok(Math.abs(status.pos[0] - 0.5 - Math.sign(status.pos[0] - 0.5)) < 1.5);
  assert.notDeepEqual([Math.floor(status.pos[0]), Math.floor(status.pos[2])], [0, 0],
    'the agent must stand inside the pocket it cut');
});

test('dusk observed during a surface turn aborts it before any ordinary work', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20, time_of_day: 10000 };
  const stock = { ...stoneKit };
  const fixture = nightSurfaceClient({ status, stock, blocks: new Map([['8,64,0', 'stone'], ['8,63,0', 'stone']]) });
  // Event-driven clock: the first dispatched turn switches to dusk; the guard's nightfall
  // switches to dawn immediately, so no wall-clock delay decides the assertions.
  let advanced = false;
  const backstop = setTimeout(() => fixture.abort.abort(), 9000);
  await runAsyncAchievementController({ client: fixture.client,
    task: { target: { item: 'cobblestone', quantity: 6 }, goal: {} },
    scope: { worldId: 'night-transition', sessionId: 'player' }, signal: fixture.abort.signal,
    budget: { deadlineAt: Date.now() + 9000 },
    trace: (event, data) => {
      fixture.trace(event, data);
      if (!advanced && ['action_dispatched', 'navigation_step'].includes(event)) {
        advanced = true;
        status.time_of_day = 13500;
      }
      if (event === 'nightfall') status.time_of_day = 23000;
      if (event === 'daybreak') fixture.abort.abort();
    } });
  clearTimeout(backstop);
  const names = fixture.events.map(([event]) => event);
  assert.ok(names.includes('nightfall'), JSON.stringify(names.slice(-40)));
  assert.ok(names.includes('daybreak'), JSON.stringify(names.slice(-40)));
  const nightfallAt = names.indexOf('nightfall');
  const daybreakAt = names.indexOf('daybreak');
  assert.ok(nightfallAt < daybreakAt);
  assert.ok(fixture.events.some(([event, data]) => event === 'night_activity_summary' && data.reason === 'dawn'));
});

test('a night respawn at 1 HP under skeleton fire never gathers surface wood', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 1, food: 12, time_of_day: 14000 };
  const stock = { ...stoneKit };
  const events = [];
  const dispatched = [];
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 2200);
  let hurtSent = false;
  const client = { async call(route, body = {}) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(stock).filter(([, count]) => count > 0)
      .map(([name, count]) => ({ name, count })) };
    if (route === 'events') {
      if (hurtSent) return { events: [], last_seq: 2 };
      hurtSent = true;
      return { events: [{ seq: 1, type: 'hurt', cause: 'skeleton' }], last_seq: 1 };
    }
    if (route === 'get_entities') return { entities: [
      { id: 4, name: 'skeleton', type: 'hostile', pos: [10.5, 64, 0.5], dist: 10, health: 20 },
      { id: 5, name: 'arrow', type: 'arrow', pos: [7.5, 65, 0.5], dist: 7 },
    ] };
    if (route === 'find_blocks') return { blocks: [{ name: 'oak_log', pos: [5, 64, 0] }] };
    if (route === 'get_block') return { name: body.pos[1] < 64 ? 'stone' : 'air', diggable: true };
    if (route === 'move_to' || route === 'control') {
      if (route === 'move_to') dispatched.push(['move_to', [body.x, body.y, body.z]]);
      return {};
    }
    if (route === 'dig' || route === 'place' || route === 'attack' || route === 'use_item') {
      dispatched.push([route, body.pos ?? body.item ?? body.entity_id]);
      return {};
    }
    return {};
  } };
  await runAsyncAchievementController({ client,
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {} },
    scope: { worldId: 'night-1hp', sessionId: 'player' }, signal: abort.signal,
    budget: { deadlineAt: Date.now() + 3000 },
    trace: (event, data) => events.push([event, data]) });
  clearTimeout(timer);
  const names = events.map(([event]) => event);
  assert.ok(!events.some(([event, data]) => event === 'night_defense_wood'),
    'the removed 8-block surface-wood branch must not fire');
  assert.ok(!dispatched.some(([route, target]) => route === 'dig' && Array.isArray(target)
    && target[0] === 5 && target[1] === 64 && target[2] === 0),
    `no surface wood may be cut: ${JSON.stringify(dispatched)}`);
  // The low-health emergency owns the body (retreat/combat is allowed); what must never happen
  // is a surface wood gather or an ordinary surface dispatch.
  assert.ok(names.some(name => ['combat_retreat', 'combat_ended', 'night_shelter_hold',
    'night_shelter_failed', 'night_entry_started'].includes(name)), JSON.stringify(names.slice(-40)));
  const summaries = events.filter(([event]) => event === 'night_activity_summary');
  assert.ok(summaries.length >= 1);
  const last = summaries.at(-1)[1];
  assert.equal(last.surfaceActions, 0, JSON.stringify(last));
});

test('daybreak during a shelter hold refreshes the light level and resumes daylight work', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20, time_of_day: 13083 };
  const stock = { ...stoneKit };
  const events = [];
  const dayActions = [];
  const abort = new AbortController();
  const backstop = setTimeout(() => abort.abort(), 7000);
  let dawnAt = null;
  const client = { async call(route, body = {}) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(stock).filter(([, count]) => count > 0)
      .map(([name, count]) => ({ name, count })) };
    if (route === 'events') return { events: [], last_seq: 0 };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: body.types?.includes('oak_log')
      ? [{ name: 'oak_log', pos: [5, 64, 0] }] : [] };
    if (route === 'get_block') {
      if (body.pos[0] === 5 && body.pos[1] === 64 && body.pos[2] === 0) return { name: 'oak_log', diggable: true };
      return { name: body.pos[1] <= 63 ? 'stone' : 'air', diggable: true };
    }
    if (route === 'dig') {
      dayActions.push(['dig', Date.now(), body]);
      stock.oak_log = 1;
      abort.abort();
      return { broken: 'oak_log' };
    }
    if (route === 'move_to' || route === 'control') {
      dayActions.push([route, Date.now(), body]);
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    if (['posture', 'stop', 'chat'].includes(route)) return {};
    return {};
  } };
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {} },
    scope: { worldId: 'daybreak-defrost', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: Date.now() + 6500 },
    trace(event, data) {
      events.push([event, Date.now(), data]);
      if (event === 'night_shelter_hold' && dawnAt === null) {
        status.time_of_day = 23020;
        dawnAt = Date.now();
      }
    },
  });
  clearTimeout(backstop);
  assert.ok(events.some(([event]) => event === 'daybreak'), 'guard must observe the transition');
  const holds = events.filter(([event]) => event === 'night_shelter_hold');
  assert.ok(holds.length >= 1, 'the surface night hold must actually run');
  assert.ok(holds.every(([, at]) => at <= dawnAt), 'no hold may continue after daybreak');
  assert.ok(dayActions.some(([, at]) => at > dawnAt), 'daytime work must be dispatched after dawn');
});

test('a Jev replan rejection cannot blacklist the furnace station', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 42, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20, time_of_day: 6000 };
  const inventory = { ...stoneKit, raw_iron: 3, coal: 2, furnace: 1 };
  const placed = [];
  const menus = [];
  const decisions = [];
  const events = [];
  const abort = new AbortController();
  const backstop = setTimeout(() => abort.abort(), 7000);
  const blocks = new Map([['2,41,0', 'stone']]);
  const client = { async call(route, body = {}) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(inventory).filter(([, count]) => count > 0)
      .map(([name, count]) => ({ name, count })) };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') return { entities: [
      { id: 9, name: 'item', item: 'iron_ingot', pos: [10.5, 42, 0.5], count: 1 },
    ] };
    if (route === 'find_blocks') {
      return { blocks: body.types?.includes('coal_ore')
        ? [...blocks].filter(([, name]) => name === 'coal_ore').map(([key, name]) => ({
          name, pos: key.split(',').map(Number) })) : [] };
    }
    if (route === 'get_block') {
      const key = body.pos.join(',');
      if (blocks.has(key)) return { name: blocks.get(key), diggable: true };
      if (body.pos[1] <= 41) return { name: 'stone', diggable: false };
      return { name: 'air', diggable: true };
    }
    if (route === 'place') {
      placed.push(body);
      blocks.set([body.x, body.y, body.z].join(','), body.item);
      inventory[body.item] = Math.max(0, (inventory[body.item] ?? 0) - 1);
      abort.abort();
      return {};
    }
    if (route === 'move_to' || route === 'control') {
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    if (['posture', 'stop', 'chat'].includes(route)) return {};
    return {};
  } };
  const jev = { async decide(body) {
    const entries = Object.entries(body.questions?.action?.criteria ?? {});
    const labels = entries.map(([, label]) => label);
    menus.push(labels);
    const replan = entries.find(([, label]) => /replan or switch method/i.test(label));
    if (replan && decisions.length === 0) {
      decisions.push('replan');
      return { choice: replan[0] };
    }
    const station = entries.find(([, label]) => /place furnace/i.test(label));
    if (station) {
      decisions.push(station[1]);
      return { choice: station[0] };
    }
    return { choice: 'a0' };
  } };
  const result = await runAsyncAchievementController({
    client,
    task: { target: { item: 'iron_ingot', quantity: 3 }, goal: {} },
    scope: { worldId: 'station-replan', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: Date.now() + 6000 },
    jevActionPolicy: 'active',
    jev,
    trace: event => events.push(event),
  });
  clearTimeout(backstop);
  assert.ok(decisions.includes('replan'), `expected a replan choice, decisions=${JSON.stringify(decisions)} result=${JSON.stringify(result)} events=${JSON.stringify(events)}`);
  assert.ok(placed.some(body => body.item === 'furnace'),
    `the furnace must still be placed after the replan: menus=${JSON.stringify(menus.slice(0, 6))}`);
});

test('the global watchdog fires L1, L2 and L3 in order through a fully stalled loop', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const { coarseWatchdogCell } = await import('../../src/competition/task-engine/async-controller.js');
  let clock = 100000;
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20, time_of_day: 6000 };
  const events = [];
  const abort = new AbortController();
  const backstop = setTimeout(() => abort.abort(), 20000);
  const client = { async call(route, body = {}) {
    if (route === 'status') { clock += 5000; return { ...status }; }
    if (route === 'inventory') return { items: stoneKitItems };
    if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return { name: body.pos[1] <= 63 ? 'stone' : 'air', diggable: true };
    if (route === 'move_to' || route === 'control') {
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    if (['posture', 'stop', 'chat'].includes(route)) return {};
    return {};
  } };
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'cobblestone', quantity: 8 }, goal: {}, initialMethod: 'explore' },
    scope: { worldId: 'watchdog-ladder', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: clock + 600000 },
    now: () => clock,
    trace(event) {
      events.push(event);
      if (event === 'watchdog_l3_hard_reset') abort.abort();
    },
  });
  clearTimeout(backstop);
  assert.equal(coarseWatchdogCell([0.5, 64, 0.5]), coarseWatchdogCell([5.5, 65, 5.5]));
  const l1 = events.indexOf('watchdog_l1_reset');
  const l2 = events.indexOf('watchdog_l2_escape');
  const l3 = events.indexOf('watchdog_l3_hard_reset');
  assert.ok(l1 >= 0 && l2 > l1 && l3 > l2,
    `expected the three levels in order, got ${JSON.stringify(events.filter(event => event.startsWith('watchdog'))) }`);
});

test('watchdog progress ignores ping-pong movement and consumed-then-refilled stock', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  let clock = 100000;
  let reads = 0;
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20, time_of_day: 6000 };
  const events = [];
  const abort = new AbortController();
  const backstop = setTimeout(() => abort.abort(), 20000);
  const client = { async call(route, body = {}) {
    if (route === 'status') {
      clock += 5000;
      reads++;
      status.pos = reads % 2 ? [8.5, 64, 0.5] : [0.5, 64, 0.5];
      return { ...status, cobblestone: reads % 2 };
    }
    if (route === 'inventory') return { items: [...stoneKitItems, { name: 'cobblestone', count: reads % 2 }] };
    if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return { name: body.pos[1] <= 63 ? 'stone' : 'air', diggable: true };
    if (route === 'move_to' || route === 'control') {
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    if (['posture', 'stop', 'chat'].includes(route)) return {};
    return {};
  } };
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'cobblestone', quantity: 8 }, goal: {}, initialMethod: 'explore' },
    scope: { worldId: 'watchdog-pingpong', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: clock + 240000 },
    now: () => clock,
    trace: event => events.push(event),
  });
  clearTimeout(backstop);
  assert.ok(events.includes('watchdog_l1_reset'),
    'ping-pong motion and refilled stock must not reset the stall clock');
});

test('the watchdog keeps timing underground night work instead of pausing', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  let clock = 100000;
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 40, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20, time_of_day: 13500 };
  const events = [];
  const abort = new AbortController();
  const backstop = setTimeout(() => abort.abort(), 20000);
  const client = { async call(route, body = {}) {
    if (route === 'status') { clock += 5000; return { ...status }; }
    if (route === 'inventory') return { items: stoneKitItems };
    if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') {
      const y = body.pos[1];
      if (y < 40) return { name: 'stone', diggable: true };
      if (y <= 41) return { name: 'air', diggable: true };
      return { name: 'stone', diggable: true };
    }
    if (route === 'move_to' || route === 'control') {
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    if (['posture', 'stop', 'chat'].includes(route)) return {};
    return {};
  } };
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'cobblestone', quantity: 8 }, goal: {}, initialMethod: 'explore' },
    scope: { worldId: 'watchdog-night-underground', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: clock + 240000 },
    now: () => clock,
    trace: event => events.push(event),
  });
  clearTimeout(backstop);
  assert.ok(!events.includes('night_shelter_hold'),
    `underground night work must not enter the shelter hold: ${JSON.stringify(events.slice(0, 20))}`);
  assert.ok(events.includes('watchdog_l1_reset'), 'the underground night stall must still be timed');
});

test('watchdog pause requires a burning facility before its own check time', async () => {
  const { activeBurningBeforeCheckAt, watchdogPaused } = await import('../../src/competition/task-engine/async-controller.js');
  const burning = new Map([['f', { state: 'burning', output: 'iron_ingot', checkAt: 200000 }]]);
  assert.equal(activeBurningBeforeCheckAt(burning, ['iron_ingot'], 100000), true);
  assert.equal(activeBurningBeforeCheckAt(burning, ['iron_ingot'], 250000), false, 'a due check is work, not waiting');
  assert.equal(activeBurningBeforeCheckAt(new Map([['f', { state: 'reconcile_pending', output: 'iron_ingot',
    checkAt: 200000 }]]), ['iron_ingot'], 100000), false);
  assert.equal(activeBurningBeforeCheckAt(burning, ['raw_iron'], 100000), false);
  assert.equal(watchdogPaused({ nightShelterHolding: true,
    status: { time_of_day: 13500 }, lastStatusRefreshAt: 95000, nowMs: 100000 }), true);
  assert.equal(watchdogPaused({ nightShelterHolding: true,
    status: { time_of_day: 23020 }, lastStatusRefreshAt: 95000, nowMs: 100000 }), false);
  assert.equal(watchdogPaused({ waiting: true, facilities: burning, items: ['iron_ingot'], nowMs: 100000 }), true);
});

function nightPitClient({ status, stock, dieOnDig = 0 }) {
  const blocks = new Map([
    ['0,63,0', 'dirt'], ['0,62,0', 'dirt'], ['0,61,0', 'dirt'], ['0,60,0', 'stone'],
  ]);
  const placed = new Map();
  const events = [];
  const actions = [];
  const abort = new AbortController();
  let digs = 0;
  const key = pos => pos.map(Math.floor).join(',');
  const blockAt = pos => placed.get(key(pos)) ?? blocks.get(key(pos))
    ?? (pos[1] <= 60 ? 'stone' : pos[0] === 0 && pos[2] === 0 && pos[1] <= 63 ? 'dirt'
      : pos[0] === 0 && pos[2] === 0 ? 'air' : 'stone');
  const client = { async call(route, body = {}) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(stock).filter(([, count]) => count > 0)
      .map(([name, count]) => ({ name, count })) };
    if (route === 'events') return { events: [], last_seq: 0 };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return { name: blockAt(body.pos), diggable: blockAt(body.pos) !== 'bedrock' };
    if (route === 'dig') {
      digs++;
      const point = (body.pos ?? [body.x, body.y, body.z]).map(Math.floor);
      actions.push(['dig', point]);
      if (dieOnDig && digs === dieOnDig) {
        status.time_of_day = 23020;
        throw Object.assign(new Error('interrupted'), { code: 'interrupted' });
      }
      blocks.delete(key(point));
      if (body.collect && /^(?:dirt|grass_block)$/.test(blockAt(point) === 'air' ? 'dirt' : blockAt(point))) {
        stock.dirt = (stock.dirt ?? 0) + 1;
      }
      if (point[0] === 0 && point[2] === 0) status.pos = [0.5, point[1], 0.5];
      return {};
    }
    if (route === 'place') {
      const point = [body.x, body.y, body.z].map(Math.floor);
      actions.push(['place', point, body.item]);
      placed.set(key(point), body.item);
      stock[body.item] = Math.max(0, (stock[body.item] ?? 0) - 1);
      return {};
    }
    if (route === 'control') {
      if (body.jump && body.yaw === undefined) {
        status.pos = [status.pos[0], status.pos[1] + 1, status.pos[2]];
      }
      return {};
    }
    if (route === 'move_to') {
      const target = [Math.floor(body.x), Math.round(body.y), Math.floor(body.z)];
      if (blockAt(target) === 'air' && blockAt([target[0], target[1] - 1, target[2]]) !== 'air') {
        status.pos = [target[0] + 0.5, target[1], target[2] + 0.5];
        return {};
      }
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    if (['posture', 'stop', 'chat'].includes(route)) return {};
    return {};
  } };
  return { client, events, actions, abort, status, stock, placed,
    trace: (event, data) => events.push([event, data]) };
}

test('an empty-handed first night digs a sealed pit and climbs out at dawn', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 12, food: 20, time_of_day: 13083 };
  const stock = { stone_pickaxe: 1 };
  const fixture = nightPitClient({ status, stock });
  const timer = setTimeout(() => fixture.abort.abort(), 8000);
  await runAsyncAchievementController({
    client: fixture.client,
    task: { target: { item: 'cobblestone', quantity: 8 }, goal: {} },
    scope: { worldId: 'night-pit', sessionId: 'player' },
    signal: fixture.abort.signal,
    budget: { deadlineAt: Date.now() + 7500 },
    trace(event, data) {
      fixture.trace(event, data);
      if (event === 'night_activity_summary' && data?.reason === 'shelter_pit') {
        status.time_of_day = 23020;
        setTimeout(() => fixture.abort.abort(), 1200);
      }
    },
  });
  clearTimeout(timer);
  const names = fixture.events.map(([event]) => event);
  assert.ok(fixture.events.some(([event, data]) => event === 'night_activity_summary'
    && data.reason === 'shelter_pit'), JSON.stringify(names.slice(-40)));
  const cap = fixture.actions.find(([route, point, item]) => route === 'place'
    && point.join(',') === '0,63,0' && item === 'dirt');
  assert.ok(cap, `the ceiling must be sealed: ${JSON.stringify(fixture.actions)}`);
  assert.ok(names.includes('night_pit_exited'), JSON.stringify(names.slice(-60)));
  assert.deepEqual([Math.floor(status.pos[0]), Math.round(status.pos[1]), Math.floor(status.pos[2])],
    [0, 64, 0], 'the body must return to the surface stand');
});

test('an interrupted pit records a pending exit and the sand column never becomes a pit', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 12, food: 20, time_of_day: 13083 };
  const stock = { stone_pickaxe: 1 };
  const fixture = nightPitClient({ status, stock, dieOnDig: 2 });
  const timer = setTimeout(() => fixture.abort.abort(), 7000);
  await runAsyncAchievementController({
    client: fixture.client,
    task: { target: { item: 'cobblestone', quantity: 8 }, goal: {} },
    scope: { worldId: 'night-pit-interrupted', sessionId: 'player' },
    signal: fixture.abort.signal,
    budget: { deadlineAt: Date.now() + 6500 },
    trace(event, data) {
      fixture.trace(event, data);
      if (event === 'night_pit_pending') setTimeout(() => fixture.abort.abort(), 1500);
    },
  });
  clearTimeout(timer);
  const names = fixture.events.map(([event]) => event);
  assert.ok(names.includes('night_pit_pending'), JSON.stringify(names.slice(-30)));
  assert.ok(names.includes('night_pit_exited'), `the pending pit must be exited: ${JSON.stringify(names.slice(-50))}`);

  // Sand (a gravity block) must never start a vertical pit.
  const sandStatus = { ...status, pos: [0.5, 64, 0.5], time_of_day: 13083 };
  const sandFixture = nightPitClient({ status: sandStatus, stock: { stone_pickaxe: 1 } });
  for (const y of [61, 62, 63]) sandFixture.placed.set(`0,${y},0`, 'air');
  const sandClient = { async call(route, body = {}) {
    if (route === 'get_block' && body.pos[0] === 0 && body.pos[2] === 0 && body.pos[1] >= 61 && body.pos[1] <= 63) {
      return { name: 'sand', diggable: true };
    }
    return sandFixture.client.call(route, body);
  } };
  const sandTimer = setTimeout(() => sandFixture.abort.abort(), 1500);
  await runAsyncAchievementController({
    client: sandClient,
    task: { target: { item: 'cobblestone', quantity: 8 }, goal: {} },
    scope: { worldId: 'night-pit-sand', sessionId: 'player' },
    signal: sandFixture.abort.signal,
    budget: { deadlineAt: Date.now() + 1200 },
    trace: sandFixture.trace,
  });
  clearTimeout(sandTimer);
  assert.ok(!sandFixture.events.some(([event, data]) => event === 'night_activity_summary'
    && data.reason === 'shelter_pit'), 'a sand column must not be dug as a pit');
});

test('a stale low_food push that arrives after eating is dropped', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 18, food: 12 };
  const committed = [];
  const abort = new AbortController();
  const backstop = setTimeout(() => abort.abort(), 4000);
  const client = { async call(route, body = {}) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: stoneKitItems };
    if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return { name: body.pos[1] <= 63 ? 'stone' : 'air', diggable: true };
    if (route === 'move_to' || route === 'control') {
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    if (['posture', 'stop', 'chat'].includes(route)) return {};
    return {};
  } };
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {} },
    scope: { worldId: 'stale-low-food', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: Date.now() + 3500 },
    model: { async complete() {
      // The body ate while the 4B proposal was in flight.
      status.food = 20;
      status.health = 20;
      await new Promise(resolve => setTimeout(resolve, 120));
      return { op: 'push_subgoal', final_goal: 'iron_pickaxe:1', active_goal: 'sweet_berries:2',
        method: 'surface_gather', hint: 'Pick berries' };
    } },
    trace(event, data) {
      if (event === 'planner_committed') committed.push(data.decision);
    },
  });
  clearTimeout(backstop);
  assert.ok(!committed.some(decision => decision?.active?.key === 'sweet_berries:2'),
    `a stale low_food push must be dropped: ${JSON.stringify(committed)}`);
});

test('a 4B food subgoal with no progress is abandoned after 90 s and cooled', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  let clock = 100000;
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 18, food: 12 };
  const events = [];
  let pushed = false;
  const abort = new AbortController();
  const backstop = setTimeout(() => abort.abort(), 8000);
  let reads = 0;
  const client = { async call(route, body = {}) {
    if (route === 'status') {
      clock += 5000;
      reads++;
      // Continuous new coarse cells keep the global watchdog satisfied while the 4B food
      // subgoal itself still makes no progress; the 90 s food timer must own the abandonment.
      status.pos = [reads * 10 + 0.5, 64, 0.5];
      return { ...status };
    }
    if (route === 'inventory') return { items: stoneKitItems };
    if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return { name: body.pos[1] <= 63 ? 'stone' : 'air', diggable: true };
    if (route === 'move_to' || route === 'control') {
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    if (['posture', 'stop', 'chat'].includes(route)) return {};
    return {};
  } };
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {} },
    scope: { worldId: 'food-subgoal-timeout', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: clock + 600000 },
    now: () => clock,
    model: { async complete() {
      if (!pushed) {
        pushed = true;
        return { op: 'push_subgoal', final_goal: 'iron_pickaxe:1', active_goal: 'sweet_berries:2',
          method: 'surface_gather', hint: 'Pick berries' };
      }
      return { op: 'keep', final_goal: 'iron_pickaxe:1', active_goal: 'iron_pickaxe:1',
        method: 'surface_gather', hint: '' };
    } },
    trace(event, data) {
      events.push([event, data]);
      if (event === 'subgoal_abandoned' && data?.goal === 'sweet_berries:2') abort.abort();
    },
  });
  clearTimeout(backstop);
  const abandoned = events.find(([event, data]) => event === 'subgoal_abandoned'
    && data?.goal === 'sweet_berries:2');
  assert.ok(abandoned, `the stalled food subgoal must be abandoned: ${JSON.stringify(events.slice(-30))}`);
  assert.equal(abandoned[1].reason, 'food_stalled');
});
// After a food search stalls in a patch, switching food items at the same stand must not reopen
// the same radius; only leaving it (or actually seeing food) unlocks food goals again.
test('a stalled food region suppresses a different food goal in the same radius', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  let clock = 100000;
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 18, food: 12 };
  const events = [];
  let berries = false;
  let beef = false;
  let abandoned = false;
  let reads = 0;
  const abort = new AbortController();
  const backstop = setTimeout(() => abort.abort(), 8000);
  const client = { async call(route, body = {}) {
    if (route === 'status') {
      clock += 5000;
      reads++;
      // Stay inside the 48-block region while crossing the chunk boundary (0.6 × 32 = 19.2).
      status.pos = [0.5 + reads * 0.6, 64, 0.5];
      return { ...status };
    }
    if (route === 'inventory') return { items: stoneKitItems };
    if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return { name: body.pos[1] <= 63 ? 'stone' : 'air', diggable: true };
    if (route === 'move_to' || route === 'control') {
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    if (['posture', 'stop', 'chat'].includes(route)) return {};
    return {};
  } };
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {} },
    scope: { worldId: 'food-region-cooldown', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: clock + 900000 },
    now: () => clock,
    model: { async complete() {
      if (!berries) {
        berries = true;
        return { op: 'push_subgoal', final_goal: 'iron_pickaxe:1', active_goal: 'sweet_berries:2',
          method: 'surface_gather', hint: 'Pick berries' };
      }
      if (abandoned && !beef) {
        beef = true;
        return { op: 'push_subgoal', final_goal: 'iron_pickaxe:1', active_goal: 'beef:2',
          method: 'hunt', hint: 'Hunt a cow in the same patch' };
      }
      return { op: 'keep', final_goal: 'iron_pickaxe:1', active_goal: 'iron_pickaxe:1',
        method: 'surface_gather', hint: '' };
    } },
    trace(event, data) {
      events.push([event, data]);
      if (event === 'subgoal_abandoned' && data?.goal === 'sweet_berries:2') abandoned = true;
      if (beef && event === 'planner_committed') setTimeout(() => abort.abort(), 200);
    },
  });
  clearTimeout(backstop);
  const committed = events.filter(([event, data]) => event === 'planner_committed'
    && data?.decision?.active?.key === 'beef:2');
  assert.deepEqual(committed, [],
    `the exhausted radius must reject the beef push: ${JSON.stringify(events
      .filter(([event]) => event === 'planner_committed' || event === 'subgoal_abandoned')
      .map(([event, data]) => [event, data?.goal ?? data?.decision?.active?.key]))}`);
  assert.ok(events.some(([event, data]) => event === 'subgoal_abandoned' && data?.goal === 'sweet_berries:2'),
    'the first food search must still be abandoned as stalled');
});

// Shared low-health fixture: an air stand over a stone floor, one hidden melee mob, and an
// optional hurt stream that keeps the release gate closed while the shelter placements fail.
function lowHealthFixture({ placeFails = true, hurtEveryPoll = false, entities = [],
  health = 6, air = [], water = [] } = {}) {
  const status = { alive: true, ready: true, busy: null, on_ground: true, in_water: false,
    dimension: 'overworld', pos: [0.5, 64, 0.5], health, food: 17, time_of_day: 6000 };
  const inventory = { wooden_sword: 1, wooden_pickaxe: 1, cobblestone: 64 };
  const extra = new Map([
    ['0,64,0', 'air'], ['0,65,0', 'air'],
    ['1,64,0', 'air'], ['1,65,0', 'air'],
    ...air.map(entry => Array.isArray(entry) ? entry : [entry, 'air']),
    ...water.map(entry => Array.isArray(entry) ? entry : [entry, 'water']),
  ]);
  const events = [];
  const places = [];
  const controls = [];
  const abort = new AbortController();
  const key = point => point.map(Math.floor).join(',');
  let sequence = 0;
  const blockAt = point => {
    const at = key(point);
    if (extra.has(at)) return extra.get(at);
    if (point[1] < 64) return 'stone';
    return 'stone';
  };
  const client = { async call(route, body = {}) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(inventory)
      .filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })) };
    if (route === 'events') {
      sequence++;
      return { events: hurtEveryPoll
        ? [{ seq: sequence, type: 'hurt', t: Date.now(), source: 'zombie' }] : [], last_seq: sequence };
    }
    if (route === 'get_entities') return { entities };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return { name: blockAt(body.pos), diggable: blockAt(body.pos) === 'stone' };
    if (route === 'dig') {
      const point = (body.pos ?? [body.x, body.y, body.z]).map(Math.floor);
      extra.set(key(point), 'air');
      return {};
    }
    if (route === 'place') {
      places.push(body.pos ?? [body.x, body.y, body.z]);
      if (placeFails) throw Object.assign(new Error('place_failed'), { code: 'place_failed' });
      extra.set(key(body.pos ?? [body.x, body.y, body.z]), body.item);
      inventory[body.item] = Math.max(0, (inventory[body.item] ?? 0) - 1);
      return {};
    }
    if (route === 'control') {
      controls.push(body);
      if (body.forward) {
        const dx = -Math.round(Math.sin(body.yaw));
        const dz = -Math.round(Math.cos(body.yaw));
        status.pos = [status.pos[0] + dx, status.pos[1], status.pos[2] + dz];
      }
      return {};
    }
    if (route === 'move_to') {
      status.pos = [body.x, body.y, body.z];
      return {};
    }
    if (['posture', 'stop', 'chat'].includes(route)) return {};
    return {};
  } };
  return { client, status, inventory, events, places, controls, abort, entities,
    trace: (event, data) => events.push([event, Date.now(), data]) };
}

test('low_health placement failures back off exponentially instead of retrying every second', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const fixture = lowHealthFixture({ placeFails: true, hurtEveryPoll: true,
    entities: [{ id: 8, name: 'zombie', type: 'hostile', pos: [5.5, 64, 0.5], dist: 5 }] });
  let combatEnds = 0;
  await runAsyncAchievementController({
    client: fixture.client,
    task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {} },
    scope: { worldId: 'low-health-backoff', sessionId: 'player' },
    signal: fixture.abort.signal,
    budget: { deadlineAt: Date.now() + 12000 },
    trace: (event, data) => {
      fixture.trace(event, data);
      if (event === 'combat_ended' && ['seal_place_failed', 'place_failed'].includes(data?.reason)) {
        combatEnds++;
        if (combatEnds >= 4) fixture.abort.abort();
      }
    },
  });
  const failures = fixture.events.filter(([event, , data]) => event === 'combat_ended'
    && ['seal_place_failed', 'place_failed'].includes(data?.reason));
  assert.ok(failures.length >= 4, `expected repeated controlled failures, got ${JSON.stringify(
    fixture.events.filter(([event]) => event === 'combat_ended').map(([, at, data]) => [at, data?.reason]))}`);
  // Two fights can belong to one recovery turn (the forced dig-in retry); only the cross-turn
  // gaps reflect the exponential backoff.
  const gaps = failures.slice(1).map(([, at], index) => at - failures[index][1]).filter(gap => gap >= 500);
  assert.ok(gaps.length >= 2, `expected two paced retry gaps, got ${JSON.stringify(gaps)}`);
  assert.ok(gaps[0] >= 900, `the first backoff must be about a second, got ${gaps[0]}ms`);
  assert.ok(gaps.some(gap => gap >= 1800), `a later backoff must double: ${JSON.stringify(gaps)}`);
  assert.ok(fixture.events.some(([event]) => event === 'low_health_shelter_retry'),
    'the shelter retry path must run after a placement failure');
});

test('watchdog L3 releases a stuck low_health emergency and the guard cannot re-enter inside the grace window', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  // A vertical clear lane keeps the shooter exposed during the first recovery fight; it is
  // removed once the emergency exists so the L3 release gate can actually open.
  const fixture = lowHealthFixture({ placeFails: false,
    entities: [{ id: 9, name: 'skeleton', type: 'hostile', pos: [0.5, 80, 0.5], dist: 16 }] });
  fixture.inventory.cobblestone = 0;
  delete fixture.inventory.wooden_pickaxe;
  // The 15 s fight/guard probes fail fast (a combatUnavailable cycle keeps the emergency
  // alive); the 1800 ms release re-read succeeds with no hostiles, so the L3 gate can open.
  const baseCall = fixture.client.call;
  fixture.client.call = async (route, body, options) => {
    if (route === 'get_entities') {
      if ((options?.timeoutMs ?? 0) < 1800) {
        throw Object.assign(new Error('request_timeout'), { code: 'request_timeout' });
      }
      return { entities: [] };
    }
    return baseCall(route, body, options);
  };
  const startedAt = Date.now();
  const clock = () => startedAt + (Date.now() - startedAt) * 400;
  let releaseEvent = null;
  const afterRelease = [];
  await runAsyncAchievementController({
    client: fixture.client,
    task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {} },
    scope: { worldId: 'l3-low-health-release', sessionId: 'player' },
    signal: fixture.abort.signal,
    now: clock,
    budget: { deadlineAt: clock() + 9000000 },
    trace: (event, data) => {
      fixture.trace(event, data);
      if (event === 'watchdog_l3_low_health_release' && data?.released === true && releaseEvent === null) {
        releaseEvent = { at: Date.now(), data };
      } else if (releaseEvent) {
        afterRelease.push([event, data]);
        if (afterRelease.length >= 6) fixture.abort.abort();
      }
    },
  });
  assert.ok(releaseEvent, `expected an L3 low-health release, got ${JSON.stringify(
    fixture.events.map(([event]) => event).slice(-20))}`);
  assert.equal(releaseEvent.data.released, true, JSON.stringify(releaseEvent.data));
  assert.equal(releaseEvent.data.fresh, true, JSON.stringify(releaseEvent.data));
  assert.ok(!afterRelease.some(([event, data]) => event === 'threat_detected' && data?.reason === 'low_health'),
    `no new low_health handoff may follow the release: ${JSON.stringify(afterRelease.map(([event]) => event))}`);
});

test('watchdog L3 keeps the emergency when the safety observation fails', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const fixture = lowHealthFixture({ placeFails: false,
    entities: [{ id: 9, name: 'skeleton', type: 'hostile', pos: [0.5, 80, 0.5], dist: 16 }] });
  fixture.inventory.cobblestone = 0;
  delete fixture.inventory.wooden_pickaxe;
  let failEntities = true;
  const baseCall = fixture.client.call;
  fixture.client.call = async (route, body, options) => {
    if (route === 'get_entities' && failEntities) {
      throw Object.assign(new Error('request_timeout'), { code: 'request_timeout' });
    }
    return baseCall(route, body, options);
  };
  const startedAt = Date.now();
  const clock = () => startedAt + (Date.now() - startedAt) * 400;
  const attempts = [];
  await runAsyncAchievementController({
    client: fixture.client,
    task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {} },
    scope: { worldId: 'l3-low-health-fresh', sessionId: 'player' },
    signal: fixture.abort.signal,
    now: clock,
    budget: { deadlineAt: clock() + 9000000 },
    trace: (event, data) => {
      fixture.trace(event, data);
      if (event === 'watchdog_l3_low_health_release') {
        attempts.push(data);
        if (attempts.length >= 2) fixture.abort.abort();
      }
    },
  });
  assert.ok(attempts.length >= 1, `expected an L3 low-health attempt, got ${JSON.stringify(
    fixture.events.map(([event]) => event).slice(-20))}`);
  assert.equal(attempts[0].fresh, false, JSON.stringify(attempts[0]));
  assert.equal(attempts[0].released, false, JSON.stringify(attempts[0]));
  assert.ok(attempts.length >= 2 && attempts[1].blocked > attempts[0].blocked,
    `the emergency must keep backing off after failed observations: ${JSON.stringify(attempts)}`);
});

test('a sealed first-night pit holds silently all night with no watchdog resets', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 12, food: 20, time_of_day: 13083 };
  const fixture = nightPitClient({ status, stock: { stone_pickaxe: 1 } });
  const startedAt = Date.now();
  const clock = () => startedAt + (Date.now() - startedAt) * 40;
  let holds = 0;
  let dawnAt = Infinity;
  const selected = [];
  let exited = false;
  await runAsyncAchievementController({
    client: fixture.client,
    task: { target: { item: 'cobblestone', quantity: 8 }, goal: {} },
    scope: { worldId: 'night-pit-hold', sessionId: 'player' },
    signal: fixture.abort.signal,
    now: clock,
    budget: { deadlineAt: clock() + 9000000 },
    trace: (event, data) => {
      fixture.trace(event, data);
      if (event === 'night_activity_summary' && data?.reason === 'shelter_pit') selected.push(data);
      if (event === 'night_shelter_hold') {
        holds++;
        if (holds === 2) {
          status.time_of_day = 23020;
          dawnAt = Date.now();
        }
      }
      if (event === 'night_pit_exited') {
        exited = true;
        fixture.abort.abort();
      }
    },
  });
  const names = fixture.events.map(([event]) => event);
  assert.ok(selected.length === 1, JSON.stringify(names.slice(-30)));
  assert.ok(holds >= 2, `expected holds inside the pit, got ${holds}`);
  assert.equal(names.filter(event => event === 'night_target_rejected').length, 0,
    'a sealed pit must not scan night targets');
  // The surface shelter search before the pit may legitimately consume watchdog time; nothing
  // after the pit seals may reset the watchdog again.
  const pitAt = fixture.events.findIndex(([event, data]) =>
    event === 'night_activity_summary' && data?.reason === 'shelter_pit');
  const nightPit = fixture.events.slice(pitAt).filter(([, at]) => at < dawnAt).map(([event]) => event);
  assert.equal(nightPit.filter(event => event.startsWith('watchdog_')).length, 0,
    `the hold must pause the watchdog: ${JSON.stringify(nightPit.filter(event => event.startsWith('watchdog_')))}`);
  assert.ok(exited, JSON.stringify(names.slice(-30)));
});

// night-1 (de89c44): taiga spawn on a mossy-cobblestone boulder 3 blocks above a podzol column.
// The original pit only checked the standing column and held in the open all night.
test('a taiga mossy spawn walks to a nearby soil column and digs the night pit', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20, time_of_day: 13083 };
  const fixture = nightSurfaceClient({ status, stock: { ...stoneKit }, blocks: new Map([
    ['0,63,0', 'mossy_cobblestone'],
    ['0,63,2', 'podzol'], ['0,62,2', 'dirt'], ['0,61,2', 'dirt'], ['0,60,2', 'stone'],
  ]) });
  const timer = setTimeout(() => fixture.abort.abort(), 9000);
  let pit = null;
  await runAsyncAchievementController({
    client: fixture.client,
    task: { target: { item: 'cobblestone', quantity: 8 }, goal: {} },
    scope: { worldId: 'night-pit-taiga', sessionId: 'player' },
    signal: fixture.abort.signal,
    budget: { deadlineAt: Date.now() + 8500 },
    trace(event, data) {
      fixture.trace(event, data);
      if (event === 'night_activity_summary' && data?.reason === 'shelter_pit') {
        pit = data;
        status.time_of_day = 23020;
        setTimeout(() => fixture.abort.abort(), 2500);
      }
    },
  });
  clearTimeout(timer);
  assert.ok(pit, JSON.stringify(fixture.events.map(([event, data]) => [event, data?.reason]).slice(-30)));
  assert.ok(fixture.actions.some(([route, target]) => route === 'move_to'
    && target.join(',') === '0,64,2'), `the body must walk to the soil column: ${JSON.stringify(fixture.actions)}`);
  const digs = fixture.actions.filter(([route]) => route === 'dig').map(([, point]) => point.join(','));
  for (const cell of ['0,63,2', '0,62,2', '0,61,2']) {
    assert.ok(digs.includes(cell), `missing shaft dig ${cell}: ${JSON.stringify(digs)}`);
  }
  assert.ok(fixture.actions.some(([route, point]) => route === 'place' && point.join(',') === '0,63,2'),
    `the ceiling must be sealed at the new column: ${JSON.stringify(fixture.actions)}`);
  assert.ok(fixture.events.some(([event]) => event === 'night_pit_exited'),
    JSON.stringify(fixture.events.map(([event]) => event).slice(-40)));
});

test('an exposed surface night hold looks down with /look instead of a keyless /control', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20, time_of_day: 13083 };
  const fixture = nightSurfaceClient({ status, stock: { stone_pickaxe: 1 }, blocks: new Map() });
  const timer = setTimeout(() => fixture.abort.abort(), 5000);
  let holds = 0;
  await runAsyncAchievementController({
    client: fixture.client,
    task: { target: { item: 'cobblestone', quantity: 8 }, goal: {} },
    scope: { worldId: 'night-hold-look', sessionId: 'player' },
    signal: fixture.abort.signal,
    budget: { deadlineAt: Date.now() + 4500 },
    trace(event, data) {
      fixture.trace(event, data);
      if (event === 'night_shelter_hold') {
        holds++;
        setTimeout(() => fixture.abort.abort(), 400);
      }
    },
  });
  clearTimeout(timer);
  assert.ok(holds >= 1, JSON.stringify(fixture.events.map(([event]) => event).slice(-30)));
  const look = fixture.actions.find(([route]) => route === 'look');
  assert.ok(look, `the exposed hold must /look: ${JSON.stringify(fixture.actions)}`);
  assert.ok(look[1].pitch <= -0.5, `negative pitch looks down: ${JSON.stringify(look[1])}`);
  assert.ok(!fixture.actions.some(([route, body]) => route === 'control' && body
    && body.yaw === undefined && body.pitch === undefined && !body.forward && !body.jump),
  'a keyless /control would answer bad_args');
  assert.deepEqual(status.pos, [0.5, 64, 0.5], 'the body must hold its stand');
});

// Two dry banks at the ends of a water channel. The near bank's only dry exit is a zombie
// stand; the far bank has a free inland step. `overrides` lets a test block a landing or a
// support mid-recovery, and `zombie` is mutated between controller turns.
function shoreSelectionFixture({ health = 20, zombie = [4.5, 63, 0.5], onControl = null,
  autoLand = true } = {}) {
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 62, 0.5], dimension: 'overworld',
    on_ground: false, in_water: true, submerged: false, oxygen: 20, health, food: 20,
    held: { name: 'stone_sword' } };
  const overrides = new Map();
  const controls = [];
  const hazards = [];
  const abort = new AbortController();
  const key = point => point.map(Math.floor).join(',');
  const blockAt = point => {
    const at = key(point);
    if (overrides.has(at)) return overrides.get(at);
    const [x, y, z] = point;
    if (y <= 61) return 'stone';
    if (y === 62) {
      const support = z === 0 && (x === 3 || x === 4 || x === -3 || x === -4);
      return support ? 'stone' : 'water';
    }
    return 'air';
  };
  // The far bank cell is x=-3 (center -2.5); landing snaps the body onto its dry stand.
  const landed = () => {
    if (!autoLand) return false;
    if (status.pos[0] > -2.6) return false;
    status.pos = [-2.5, 63, 0.5];
    status.in_water = false;
    status.on_ground = true;
    abort.abort();
    return true;
  };
  // Without autoLand the body stays swimming in the last water cell (x=-2), so a mid-swim
  // reselection can still find the bank from a water column.
  const settle = () => {
    if (autoLand) return landed();
    // Reach the bank cell without leaving the swimming state: the next recovery turn validates
    // the committed landing and can still reselect it.
    status.pos = [-2.5, 63, 0.5];
    return false;
  };
  const client = { async call(route, body = {}) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: stoneKitItems };
    if (route === 'events') return { events: [], last_seq: 0 };
    if (route === 'get_entities') return { entities: zombie
      ? [{ id: 77, name: 'zombie', type: 'hostile', pos: [...zombie],
        dist: Math.hypot(zombie[0] - status.pos[0], zombie[2] - status.pos[2]) }] : [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return { name: blockAt(body.pos), diggable: blockAt(body.pos) === 'stone' };
    if (route === 'get_section') return { blocks: [] };
    if (route === 'move_to') {
      status.pos = [body.x, body.y, body.z];
      settle();
      return {};
    }
    if (route === 'control') {
      controls.push(body);
      onControl?.(body);
      if (body.forward) {
        const dx = -Math.sin(body.yaw) * 0.8;
        const dz = -Math.cos(body.yaw) * 0.8;
        status.pos = [status.pos[0] + dx, status.pos[1], status.pos[2] + dz];
        settle();
      }
      return {};
    }
    if (['stop', 'posture', 'chat', 'dig'].includes(route)) return {};
    return {};
  } };
  const trace = (event, data) => {
    if (event === 'threat_detected' && data?.reason === 'water') hazards.push(data);
  };
  return { client, status, overrides, controls, hazards, abort, trace, zombie, key,
    blockAt, setZombie(pos) { zombie = pos; }, getZombie() { return zombie; } };
}

async function runShoreFixture(fixture, { events, deadlineMs = 8000, onEvent } = {}) {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  await runAsyncAchievementController({
    client: fixture.client,
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {}, initialMethod: 'surface_gather' },
    scope: { worldId: 'shore-selection', sessionId: 'player' },
    signal: fixture.abort.signal,
    budget: { deadlineAt: Date.now() + deadlineMs },
    jev: { async choose() { return 'a0'; } },
    trace(event, data) {
      events?.push([event, data]);
      onEvent?.(event, data);
      fixture.trace(event, data);
    },
  });
}

test('a water recovery skips a bank whose only exit is a zombie stand and lands on the far bank', async () => {
  for (const health of [20, 9.2]) {
    const fixture = shoreSelectionFixture({ health });
    const events = [];
    await runShoreFixture(fixture, { events });
    const selected = events.find(([event]) => event === 'water_shore_selected');
    assert.ok(selected, `expected a shore selection: ${JSON.stringify(events.map(([event]) => event).slice(0, 30))}`);
    assert.deepEqual(selected[1].to, [-2.5, 63, 0.5],
      `health=${health} must choose the far inland bank, got ${JSON.stringify(selected[1])}`);
    assert.equal(fixture.status.in_water, false, `health=${health} must reach dry ground`);
    assert.equal(fixture.status.pos[0], -2.5);
  }
});

test('a chosen shore stays fixed while the other bank looks better on a later re-search', async () => {
  const fixture = shoreSelectionFixture();
  const events = [];
  let switches = 0;
  await runShoreFixture(fixture, { events, onEvent(event, data) {
    if (event === 'water_shore_selected') fixture.setZombie([-4.5, 63, 0.5]);
    if (event === 'water_shore_switch') switches++;
    if (event === 'water_shore_switch' && data.to === null) fixture.abort.abort();
  } });
  const selected = events.filter(([event]) => event === 'water_shore_selected');
  assert.equal(selected.length, 1, JSON.stringify(selected));
  assert.deepEqual(selected[0][1].to, [-2.5, 63, 0.5]);
  assert.equal(switches, 0, 'the committed shore must not be replaced by a better-looking search');
  assert.equal(fixture.status.in_water, false);
});

test('a zombie stepping onto the committed landing switches shores without recording a movement failure', async () => {
  const fixture = shoreSelectionFixture({ autoLand: false });
  const events = [];
  let cleared = null;
  let replacement = null;
  await runShoreFixture(fixture, { events, onEvent(event, data) {
    if (event === 'water_shore_selected' && !cleared) fixture.setZombie([-2.5, 63, 0.5]);
    if (event === 'water_shore_switch' && data.to === null) cleared = data;
    if (!cleared) return;
    const next = (event === 'water_shore_switch' || event === 'water_shore_selected') && data.to;
    if (next) {
      replacement = data;
      fixture.abort.abort();
    }
  } });
  assert.ok(cleared, 'expected the occupied landing to clear the committed shore');
  assert.equal(cleared.reason, 'occupied');
  assert.equal(cleared.failedShores.includes('-2.5,63,0.5'), false,
    'an occupied landing is a reselection trigger, never a movement failure');
  assert.ok(replacement?.to, `expected a replacement shore: ${JSON.stringify(replacement)}`);
  assert.notDeepEqual(replacement.to, [-2.5, 63, 0.5]);
});

test('a committed shore whose support disappears is replaced instead of walked into', async () => {
  const fixture = shoreSelectionFixture({ autoLand: false });
  const events = [];
  let cleared = null;
  let replacement = null;
  await runShoreFixture(fixture, { events, onEvent(event, data) {
    if (event === 'water_shore_selected' && !cleared) fixture.overrides.set('-3,62,0', 'water');
    if (event === 'water_shore_switch' && data.to === null) cleared = data;
    if (!cleared) return;
    const next = (event === 'water_shore_switch' || event === 'water_shore_selected') && data.to;
    if (next) {
      replacement = data;
      fixture.abort.abort();
    }
  } });
  assert.ok(cleared, 'expected the vanished support to clear the committed shore');
  assert.equal(cleared.reason, 'unreachable');
  assert.equal(cleared.failedShores.includes('-2.5,63,0.5'), false,
    'a terrain change is a reselection, not a recorded movement failure');
  assert.ok(replacement?.to, `expected a replacement shore: ${JSON.stringify(replacement)}`);
});

test('a landing occupied without a reachable alternative falls back to the only shore', async () => {
  const fixture = shoreSelectionFixture({ zombie: [-2.5, 63, 0.5], autoLand: false });
  // Remove the near bank entirely so the occupied far landing is the only reachable shore.
  fixture.overrides.set('3,62,0', 'water');
  const events = [];
  await runShoreFixture(fixture, { events, deadlineMs: 5000, onEvent(event, data) {
    if (event === 'water_shore_selected') fixture.abort.abort();
  } });
  const selected = events.find(([event]) => event === 'water_shore_selected');
  assert.ok(selected, JSON.stringify(events.map(([event]) => event).slice(0, 20)));
  assert.equal(selected[1].preferred, false,
    'the only reachable shore is the degraded nearest fallback even while occupied');
  assert.deepEqual(selected[1].to, [-2.5, 63, 0.5]);
});

test('low oxygen while a shore is committed still surfaces immediately', async () => {
  const fixture = shoreSelectionFixture();
  const events = [];
  await runShoreFixture(fixture, { events, deadlineMs: 6000, onEvent(event) {
    if (event === 'water_shore_selected') {
      fixture.status.submerged = true;
      fixture.status.oxygen = 10;
    }
    if (event === 'threat_detected' && fixture.hazards.length) fixture.abort.abort();
  } });
  assert.ok(fixture.hazards.length >= 1, 'low oxygen must raise the water emergency');
  assert.ok(fixture.controls.some(body => body.jump),
    `expected an upward swim pulse: ${JSON.stringify(fixture.controls.slice(0, 8))}`);
});

test('a cornered no_engagement cycle runs one dug-in dry retry and then backoff', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const fixture = lowHealthFixture({
    health: 9, hurtEveryPoll: true,
    entities: [{ id: 8, name: 'zombie', type: 'hostile', pos: [5.5, 64, 0.5], dist: 5 }],
    air: [
      // Clear line to the zombie so the release gate stays closed.
      ['2,64,0', 'air'], ['2,65,0', 'air'], ['3,64,0', 'air'], ['3,65,0', 'air'],
      ['4,64,0', 'air'], ['4,65,0', 'air'], ['5,64,0', 'air'], ['5,65,0', 'air'],
      // Inland dry route long enough for the strict per-frame gap gain after each north step.
      ...Array.from({ length: 40 }, (_, index) => index + 1).flatMap(step =>
        [[`0,64,-${step}`, 'air'], [`0,65,-${step}`, 'air']]),
    ],
    water: [
      ['0,64,1', 'water'], ['1,64,1', 'water'], ['2,64,1', 'water'],
    ],
  });
  // No bridge material: the first two cycles must block without a shelter placement.
  delete fixture.inventory.cobblestone;
  let cornered = false;
  let retries = 0;
  let retryControlIndex = -1;
  let firstDry = null;
  await runAsyncAchievementController({
    client: fixture.client,
    task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {} },
    scope: { worldId: 'low-health-cornered-no-engagement', sessionId: 'player' },
    signal: fixture.abort.signal,
    budget: { deadlineAt: Date.now() + 20000 },
    trace(event, data) {
      fixture.trace(event, data);
      if (event === 'low_health_cornered_engage') cornered = true;
      if (event === 'low_health_shelter_retry') {
        retries++;
        retryControlIndex = fixture.controls.length;
      }
      if (event === 'action_dispatched' && retryControlIndex >= 0 && data?.route === 'control'
        && data.body?.forward && !firstDry) {
        firstDry = data.body;
        fixture.abort.abort();
      }
    },
  });
  assert.equal(cornered, true, `expected the cornered branch: ${JSON.stringify(
    fixture.events.filter(([event]) => event.startsWith('low_health')).map(([event]) => event))}`);
  assert.equal(retries, 1, 'dugIn must allow exactly one forced-recovery retry');
  assert.ok(firstDry, `expected the retry to move: ${JSON.stringify(fixture.events.slice(-40)
    .map(([event, , data]) => [event, data?.mode ?? data?.status ?? data?.reason ?? data?.route ?? null,
      Boolean(data?.body?.forward)]))}`);
  assert.ok(Math.abs(Math.sin(firstDry.yaw)) < 0.25,
    `the retry must take the inland north route, got yaw ${firstDry.yaw}`);
  assert.ok(!fixture.controls.slice(retryControlIndex).some(body => body.hit),
    'the retry is a recovery turn, not an immediate swing');
});
// Two crafting tables at the same Y: the nearer one always rejects the walk. Three access
// failures against the same block must cool that block and let the next recipe station use the
// farther table instead of counting three fresh attempts for every recipe.
test('three failed workstation approaches share one cooldown across recipes', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20, time_of_day: 6000 };
  const tables = [[6, 64, 0], [12, 64, 0]];
  const inventory = { ...stoneKit, oak_planks: 6, stick: 4 };
  const walks = [];
  const crafts = [];
  const blocked = [];
  const accessFailures = [];
  const abort = new AbortController();
  const backstop = setTimeout(() => abort.abort(), 9000);
  const client = { async call(route, body = {}) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(inventory).filter(([, count]) => count > 0)
      .map(([name, count]) => ({ name, count })) };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') {
      return { blocks: body.types?.includes('crafting_table')
        ? tables.map(pos => ({ name: 'crafting_table', pos })) : [] };
    }
    if (route === 'get_block') {
      const pos = body.pos;
      if (tables.some(table => table.join(',') === pos.join(','))) return { name: 'crafting_table', diggable: true };
      return { name: pos[1] < 64 ? 'stone' : 'air', diggable: true };
    }
    if (route === 'move_to') {
      walks.push([body.x, body.y, body.z]);
      if (body.x < 9) throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
      status.pos = [body.x, body.y, body.z];
      return {};
    }
    if (route === 'craft') {
      crafts.push({ item: body.item, pos: [...status.pos] });
      const recipes = { wooden_sword: { oak_planks: -2, stick: -1, wooden_sword: 1 } };
      for (const [item, delta] of Object.entries(recipes[body.item] ?? {})) {
        inventory[item] = (inventory[item] ?? 0) + delta;
      }
      if (body.item === 'wooden_sword') abort.abort();
      return { crafted: body.item, gained: 1 };
    }
    if (route === 'control') throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    if (['posture', 'stop', 'chat'].includes(route)) return {};
    return {};
  } };
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'wooden_sword', quantity: 1 }, goal: {} },
    scope: { worldId: 'shared-station-cooldown', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: Date.now() + 8000 },
    trace(event, data) {
      if (event === 'station_blocked') blocked.push(data);
      if (event === 'task_action_failed' && String(data?.candidate ?? '').startsWith('station:')
        && ['path_not_found', 'search_exhausted', 'stalled', 'deadline'].includes(data.code)) {
        accessFailures.push(data.code);
      }
    },
  });
  clearTimeout(backstop);
  assert.equal(blocked.length, 1, `exactly one shared station cooldown: ${JSON.stringify(blocked)}`);
  assert.equal(blocked[0].type, 'crafting_table');
  assert.ok(accessFailures.length >= 3,
    `the same table must fail three access attempts before its cooldown: ${JSON.stringify(accessFailures)}`);
  assert.ok(crafts.length >= 1, `the farther table must craft after the cooldown: ${JSON.stringify({
    crafts, blocked, walks })}`);
  assert.ok(crafts[0].pos[0] >= 9, `the craft ran at the blocked table: ${JSON.stringify(crafts[0])}`);
});

// The placed-table recovery hook runs on every successful craft, including surface crafts with
// no exploration branch: `exploration` is null there and reading .placedTables killed the worker
// at 9:04 in run f30f8387. A plain craft with no branch must still complete.
test('a surface table craft with no exploration does not crash the controller', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20, time_of_day: 6000 };
  const inventory = { cobblestone: 8, stick: 1, oak_planks: 4, stone_pickaxe: 1, stone_sword: 1,
    stone_shovel: 1, stone_axe: 1, cooked_beef: 8 };
  const actions = [];
  const digs = [];
  const events = [];
  const placed = new Set();
  const abort = new AbortController();
  const client = { async call(route, body = {}) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(inventory)
      .filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })) };
    if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
    if (route === 'find_blocks') return { blocks: body.types?.includes('crafting_table')
      ? [...placed].map(pos => ({ name: 'crafting_table', pos })) : [] };
    if (route === 'get_block') return { name: placed.has(`${body.pos[0]},${body.pos[1]},${body.pos[2]}`)
      ? 'crafting_table' : body.pos[1] < 64 ? 'stone' : 'air', diggable: true };
    if (route === 'place') {
      const pos = [body.x, body.y, body.z];
      placed.add(pos.join(','));
      inventory.crafting_table = Math.max(0, (inventory.crafting_table ?? 0) - 1);
      return {};
    }
    if (route === 'dig') {
      digs.push([body.x, body.y, body.z]);
      placed.delete(`${body.x},${body.y},${body.z}`);
      if (body.collect) inventory.crafting_table = (inventory.crafting_table ?? 0) + 1;
      return {};
    }
    if (route === 'craft') {
      actions.push([body.item, body.count]);
      if (body.item === 'crafting_table') inventory.oak_planks -= 4;
      inventory[body.item] = (inventory[body.item] ?? 0) + (body.count ?? 1);
      if (body.item === 'furnace') setTimeout(() => abort.abort(), 1500);
      return { crafted: body.item, gained: body.count ?? 1 };
    }
    if (route === 'move_to' || route === 'control') return {};
    if (['posture', 'stop', 'chat'].includes(route)) return {};
    return {};
  } };
  const result = await runAsyncAchievementController({
    client,
    task: { target: { item: 'furnace', quantity: 1 }, goal: {} },
    scope: { worldId: 'surface-table-no-branch', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: Date.now() + 5000 },
    trace(event, data) { events.push([event, data]); },
  });
  assert.equal(inventory.furnace, 1, `the furnace craft must finish: ${JSON.stringify({ result, actions })}`);
  assert.deepEqual(actions.map(([item]) => item), ['crafting_table', 'furnace']);
  assert.ok(digs.length >= 1, `the table this run placed must be broken back into the bag: ${JSON.stringify({ digs, actions, placed: [...placed], table: inventory.crafting_table,
    events: events.map(([name, data]) => [name, data?.candidate ?? data?.item ?? data?.target ?? '']).slice(-14) })}`);
  assert.equal(inventory.crafting_table, 1, 'the recovered table must be back in the bag');
});

// Recovering a placed table must also drop its landmark: two real runs selected the dug table
// again and failed 1901 crafts with need_crafting_table. Several crafts in one run must each
// re-place the recovered table instead.
test('repeated tool crafts re-place the recovered table without stale-landmark failures', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20, time_of_day: 6000 };
  const inventory = { cobblestone: 14, stick: 12, oak_planks: 4, cooked_beef: 8 };
  const tools = ['stone_pickaxe', 'stone_sword', 'stone_shovel', 'stone_axe'];
  const placed = new Set();
  const failures = [];
  const recovered = [];
  const abort = new AbortController();
  const backstop = setTimeout(() => abort.abort(), 8000);
  const client = { async call(route, body = {}) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(inventory)
      .filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })) };
    if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
    if (route === 'find_blocks') return { blocks: body.types?.includes('crafting_table')
      ? [...placed].map(pos => ({ name: 'crafting_table', pos })) : [] };
    if (route === 'get_block') return { name: placed.has(`${body.pos[0]},${body.pos[1]},${body.pos[2]}`)
      ? 'crafting_table' : body.pos[1] < 64 ? 'stone' : 'air', diggable: true };
    if (route === 'place') {
      placed.add(`${body.x},${body.y},${body.z}`);
      inventory.crafting_table = Math.max(0, (inventory.crafting_table ?? 0) - 1);
      return {};
    }
    if (route === 'dig') {
      const key = `${body.x},${body.y},${body.z}`;
      if (placed.delete(key) && body.collect) inventory.crafting_table = (inventory.crafting_table ?? 0) + 1;
      return {};
    }
    if (route === 'craft') {
      const recipe = { crafting_table: { oak_planks: 4 }, stone_pickaxe: { cobblestone: 3, stick: 2 },
        stone_sword: { cobblestone: 2, stick: 1 }, stone_shovel: { cobblestone: 1, stick: 2 },
        stone_axe: { cobblestone: 3, stick: 2 } }[body.item] ?? {};
      for (const [item, count] of Object.entries(recipe)) {
        if ((inventory[item] ?? 0) < count) {
          throw Object.assign(new Error('missing_material'), { code: 'missing_material' });
        }
        inventory[item] -= count;
      }
      inventory[body.item] = (inventory[body.item] ?? 0) + (body.count ?? 1);
      if (tools.every(tool => (inventory[tool] ?? 0) > 0)) setTimeout(() => abort.abort(), 200);
      return { crafted: body.item, gained: body.count ?? 1 };
    }
    if (['posture', 'stop', 'chat', 'move_to', 'control'].includes(route)) return {};
    return {};
  } };
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'stone_shovel', quantity: 1 }, goal: {} },
    scope: { worldId: 'table-reuse', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: Date.now() + 8000 },
    trace(event, data) {
      if (event === 'task_action_failed') failures.push(data?.code ?? data?.reason ?? 'unknown');
      if (event === 'crafting_table_recovered') recovered.push(data);
    },
  });
  clearTimeout(backstop);
  assert.deepEqual(failures.filter(code => code === 'need_crafting_table'), [],
    `a recovered table must not stay in the landmarks: ${JSON.stringify(failures.slice(0, 12))}`);
  assert.ok(tools.every(tool => (inventory[tool] ?? 0) > 0),
    `all stone tools must be crafted: ${JSON.stringify(inventory)}`);
  assert.ok(recovered.length >= 1, 'the placed table must be recovered at least once');
});

// A dropped gateway session must be re-established with `connect` (the controller used to only
// poll a dead session) and the time spent disconnected must be added back to the task budget.
test('a dropped gateway session is reconnected and its downtime is added back to the budget', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  let clock = 100000;
  let statusCalls = 0;
  let down = false;
  const routes = [];
  const paused = [];
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20, time_of_day: 6000 };
  const inventory = { cobblestone: 8, stick: 1, oak_planks: 4, stone_pickaxe: 1, stone_sword: 1,
    stone_shovel: 1, stone_axe: 1, cooked_beef: 8 };
  const placed = new Set();
  const abort = new AbortController();
  const backstop = setTimeout(() => abort.abort(), 8000);
  const client = { async call(route, body = {}) {
    routes.push(route);
    if (route === 'status') {
      statusCalls += 1;
      if (statusCalls === 6) down = true;
      if (down) {
        clock += 20000;
        throw Object.assign(new Error('not_connected'), { code: 'not_connected' });
      }
      return { ...status };
    }
    if (route === 'connect') { down = false; clock += 20000; return {}; }
    if (route === 'inventory') return { items: Object.entries(inventory)
      .filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })) };
    if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
    if (route === 'find_blocks') return { blocks: body.types?.includes('crafting_table')
      ? [...placed].map(pos => ({ name: 'crafting_table', pos })) : [] };
    if (route === 'get_block') return { name: placed.has(`${body.pos[0]},${body.pos[1]},${body.pos[2]}`)
      ? 'crafting_table' : body.pos[1] < 64 ? 'stone' : 'air', diggable: true };
    if (route === 'place') {
      placed.add(`${body.x},${body.y},${body.z}`);
      inventory.crafting_table = Math.max(0, (inventory.crafting_table ?? 0) - 1);
      return {};
    }
    if (route === 'dig') {
      if (placed.delete(`${body.x},${body.y},${body.z}`) && body.collect) {
        inventory.crafting_table = (inventory.crafting_table ?? 0) + 1;
      }
      return {};
    }
    if (route === 'craft') {
      if (body.item === 'crafting_table') inventory.oak_planks -= 4;
      inventory[body.item] = (inventory[body.item] ?? 0) + (body.count ?? 1);
      if (body.item === 'furnace') setTimeout(() => abort.abort(), 300);
      return { crafted: body.item, gained: body.count ?? 1 };
    }
    if (['posture', 'stop', 'chat', 'move_to', 'control'].includes(route)) return {};
    return {};
  } };
  const budget = { deadlineAt: clock + 120000, maxAttempts: 400, maxModelCalls: 0 };
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'furnace', quantity: 1 }, goal: {} },
    scope: { worldId: 'session-reconnect', sessionId: 'player' },
    signal: abort.signal,
    budget,
    now: () => clock,
    trace(event, data) { if (event === 'budget_paused') paused.push(data); },
  });
  clearTimeout(backstop);
  assert.ok(routes.includes('connect'), `the controller must re-establish the session: ${JSON.stringify([...new Set(routes)])}`);
  assert.ok(paused.length >= 1 && paused[0].pausedMs > 0,
    `the downtime must be added back to the budget: ${JSON.stringify(paused)}`);
  assert.ok(budget.deadlineAt > 100000 + 120000, `the budget object must be extended: ${budget.deadlineAt}`);
  assert.equal(inventory.furnace, 1, 'the task must still complete after the reconnect');
});
// A saved pair comes from an older commit: the contract hash includes the code label, so a
// restore must be refused unless the caller supplies the label that produced it.
test('a checkpoint from another commit restores only with the matching expected code', async t => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const { writeCheckpoint, readCheckpoint } = await import('../../src/competition/task-engine/async-checkpoint.js');
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'checkpoint-restore-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const makeClient = () => {
    const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
      on_ground: true, in_water: false, health: 20, food: 20, time_of_day: 6000 };
    const inventory = { cobblestone: 8, stick: 1, oak_planks: 4, stone_pickaxe: 1, stone_sword: 1,
      stone_shovel: 1, stone_axe: 1, cooked_beef: 8 };
    return { async call(route, body = {}) {
      if (route === 'status') return { ...status };
      if (route === 'inventory') return { items: Object.entries(inventory)
        .filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })) };
      if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
      if (route === 'find_blocks') return { blocks: [] };
      if (route === 'get_block') return { name: body.pos[1] < 64 ? 'stone' : 'air', diggable: true };
      if (route === 'craft') { inventory[body.item] = (inventory[body.item] ?? 0) + 1; return { crafted: body.item, gained: 1 }; }
      return {};
    } };
  };
  const task = { target: { item: 'furnace', quantity: 1 }, goal: {} };
  const runWith = async (versions, checkpointRestore) => {
    const abort = new AbortController();
    const events = [];
    const backstop = setTimeout(() => abort.abort(), 3000);
    try {
      await runAsyncAchievementController({ client: makeClient(), task,
        scope: { worldId: 'restore', sessionId: 'player' }, signal: abort.signal,
        budget: { deadlineAt: Date.now() + 2500, maxAttempts: 50 }, directory, versions,
        checkpointIntervalMs: 1, checkpointRestore, trace: (event, data) => events.push([event, data]) });
    } finally { clearTimeout(backstop); }
    return events;
  };
  await runWith({ code: 'task-engine-async-4b-jev@aaaaaaaaaaaa' }, null);
  const saved = readCheckpoint(directory);
  assert.ok(saved, 'the first pass must leave a checkpoint');

  await assert.rejects(runWith({ code: 'task-engine-async-4b-jev@bbbbbbbbbbbb' }, null),
    /checkpoint_contract_mismatch/);

  const events = await runWith({ code: 'task-engine-async-4b-jev@bbbbbbbbbbbb' },
    { expectedCode: 'task-engine-async-4b-jev@aaaaaaaaaaaa', commit: 'a'.repeat(40), sequence: 2 });
  const restored = events.find(([event]) => event === 'checkpoint_restored');
  assert.ok(restored, 'the opted-in restore must be accepted and journalled');
  assert.equal(restored[1].restoredFrom.code, 'task-engine-async-4b-jev@aaaaaaaaaaaa');

  // A wrong label is still a refusal. Put the original (old-contract) checkpoint back first: the
  // accepted restore above rewrote it with the new contract.
  writeCheckpoint(directory, saved);
  await assert.rejects(runWith({ code: 'task-engine-async-4b-jev@bbbbbbbbbbbb' },
    { expectedCode: 'task-engine-async-4b-jev@cccccccccccc' }), /checkpoint_contract_mismatch/);
});

// A diamond-pickaxe save can continue the same world with a new objective (boots + obsidian):
// the world and items carry over, the goal ledger starts fresh.
test('a goal change on restore keeps the world and starts a fresh ledger', async t => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const { readCheckpoint, writeCheckpoint } = await import('../../src/competition/task-engine/async-checkpoint.js');
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'goal-change-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const inventory = { diamond_pickaxe: 1, iron_pickaxe: 1, cobblestone: 16, diamond: 4, iron_ingot: 8,
    cooked_beef: 8, oak_planks: 4, stick: 4 };
  const status = { alive: true, ready: true, busy: null, pos: [0.5, -58, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20, time_of_day: 6000 };
  const client = { async call(route, body = {}) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(inventory)
      .filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })) };
    if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return { name: body.pos[1] < -58 ? 'deepslate' : 'air', diggable: true };
    if (route === 'craft') { inventory[body.item] = (inventory[body.item] ?? 0) + 1; return { crafted: body.item, gained: 1 }; }
    return {};
  } };
  const runWith = async (task, checkpointRestore) => {
    const abort = new AbortController();
    const events = [];
    const backstop = setTimeout(() => abort.abort(), 2500);
    try {
      await runAsyncAchievementController({ client, task,
        scope: { worldId: 'goal-change', sessionId: 'player' }, signal: abort.signal,
        budget: { deadlineAt: Date.now() + 2000, maxAttempts: 60 }, directory,
        versions: { code: 'task-engine-async-4b-jev@aaaaaaaaaaaa' }, checkpointIntervalMs: 1,
        checkpointRestore, trace: (event, data) => events.push([event, data]) });
    } finally { clearTimeout(backstop); }
    return events;
  };
  await runWith({ target: { item: 'diamond_pickaxe', quantity: 1 }, goal: {} }, null);
  const saved = readCheckpoint(directory);
  assert.ok(saved);
  // Same world, different objective: refused without the opt-in, accepted with it.
  const boots = { finalGoal: 'kit:underground_diamond', goal: { id: 'underground-diamond-kit' } };
  await assert.rejects(runWith(boots, null), /checkpoint_contract_mismatch/);
  const events = await runWith(boots, { allowGoalChange: true, commit: 'a'.repeat(40), sequence: 6 });
  const restored = events.find(([event]) => event === 'checkpoint_restored');
  assert.ok(restored, 'the goal change must be accepted and journalled');
  assert.equal(restored[1].restoredFrom.goalChange.to, 'kit:underground_diamond');
  assert.equal(inventory.diamond_pickaxe, 1, 'the carried pickaxe survives the goal change');
  assert.ok(writeCheckpoint);
});

// A kit root must be decomposed into an item demand: run d4e42cdb trial 2 spent an hour
// exploring (3698 actions, 0 crafts) because `availableMethods` answers `explore` for kits.
test('a kit root focuses a craftable demand leaf instead of exploring', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const status = { alive: true, ready: true, busy: null, pos: [0.5, -58, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20, time_of_day: 6000 };
  const inventory = { diamond_pickaxe: 1, iron_pickaxe: 1, stone_sword: 1, stone_shovel: 1, stone_axe: 1,
    iron_ingot: 8, diamond: 8, cobblestone: 64, stick: 8, cooked_beef: 12 };
  const crafted = [];
  const events = [];
  const abort = new AbortController();
  const backstop = setTimeout(() => abort.abort(), 6000);
  const client = { async call(route, body = {}) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(inventory)
      .filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })) };
    if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
    if (route === 'find_blocks') return { blocks: body.types?.includes('crafting_table')
      ? [{ name: 'crafting_table', pos: [1, -58, 0] }] : [] };
    if (route === 'get_block') return { name: body.pos.join(',') === '1,-58,0' ? 'crafting_table'
      : body.pos[1] < -58 ? 'deepslate' : 'air', diggable: true };
    if (route === 'craft') {
      crafted.push(body.item);
      inventory[body.item] = (inventory[body.item] ?? 0) + (body.count ?? 1);
      if (body.item === 'diamond_boots') setTimeout(() => abort.abort(), 200);
      return { crafted: body.item, gained: body.count ?? 1 };
    }
    if (['posture', 'stop', 'chat', 'move_to', 'control', 'equip'].includes(route)) return {};
    return {};
  } };
  await runAsyncAchievementController({
    client,
    task: { finalGoal: 'kit:underground_diamond', goal: { id: 'underground-diamond-kit' } },
    scope: { worldId: 'kit-demand', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: Date.now() + 6000, maxAttempts: 200 },
    trace(event, data) { events.push([event, data]); },
  });
  clearTimeout(backstop);
  const focused = events.filter(([event]) => event === 'demand_focused');
  assert.ok(focused.length > 0, `a kit root must focus a demand leaf: ${JSON.stringify(
    events.filter(([event]) => /explore|demand|plan_state/.test(event)).slice(0, 8))}`);
  assert.ok(crafted.length > 0, `the kit must craft its missing pieces: ${JSON.stringify(crafted)}`);
  assert.deepEqual(events.filter(([event]) => event === 'explore_targets'), [],
    'a craftable kit must not be handed to explore');
});
