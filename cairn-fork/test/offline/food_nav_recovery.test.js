import assert from 'node:assert/strict';
import test from 'node:test';

const loadMemory = () => import('../../src/competition/task-engine/jev-context.js');
const loadPolicy = () => import('../../src/competition/task-engine/jev-policy.js');
const loadSafety = () => import('../../src/competition/task-engine/tactical-safety.js');
const loadCatalog = () => import('../../src/competition/task-engine/catalog.js');
const loadExpedition = () => import('../../src/competition/task-engine/iron-expedition.js');
const loadLedger = () => import('../../src/competition/task-engine/plan-ledger.js');
const loadWork = () => import('../../src/competition/task-engine/plan-work.js');
const loadController = () => import('../../src/competition/task-engine/async-controller.js');

const stoneKit = { stone_pickaxe: 1, stone_sword: 1, stone_shovel: 1, stone_axe: 1 };
const stoneKitItems = Object.keys(stoneKit).map(name => ({ name, count: 1 }));

test('nav memory counts repeated failures per target and clears them on success', async () => {
  const { createJevMemory } = await loadMemory();
  let nowMs = 1000;
  const memory = createJevMemory({ now: () => nowMs });
  for (let i = 0; i < 3; i++) {
    nowMs += 100;
    memory.recordNavFailure({ mode: 'deterministic', dest: [1.5, 63, 0.5], result: 'failed', reason: 'path_not_found', movedM: 0 });
  }
  memory.recordNavFailure({ mode: 'deterministic', dest: [9.5, 63, 0.5], result: 'failed', reason: 'stalled', movedM: 0 });
  const counts = memory.getState().navFailureCounts;
  const repeat = counts.find(entry => entry.dest.join(',') === '1,63,0');
  assert.equal(repeat.count, 3);
  assert.equal(counts.find(entry => entry.dest.join(',') === '9,63,0').count, 1);
  memory.recordNavSuccess([1.5, 63, 0.5]);
  assert.equal(memory.getState().navFailureCounts.find(entry => entry.dest.join(',') === '1,63,0'), undefined);
});

test('nav context projects repeated failure targets for the nav model', async () => {
  const { createJevMemory, buildNavContext } = await loadMemory();
  let nowMs = 1000;
  const memory = createJevMemory({ now: () => nowMs });
  for (let i = 0; i < 2; i++) {
    nowMs += 100;
    memory.recordNavFailure({ mode: 'deterministic', dest: [1.5, 63, 0.5], result: 'failed', reason: 'path_not_found', movedM: 0 });
  }
  const context = buildNavContext({
    world: { status: { pos: [0.5, 62, 0.5], dimension: 'overworld', in_water: true }, inventory: {} },
    memory, now: () => nowMs,
  });
  assert.ok(Array.isArray(context.failed_targets));
  const entry = context.failed_targets.find(target => target.dest.join(',') === '1,63,0');
  assert.equal(entry.count, 2);
});

test('nav candidates drop shore and retreat targets with repeated failures', async () => {
  const { buildNavCandidates } = await loadPolicy();
  const base = {
    shore: { pos: [2.5, 63, 1.5], dist: 3 },
    retreatStand: [1.5, 64, 0.5],
    openDirections: ['north'],
  };
  const all = buildNavCandidates(base);
  assert.ok(all.some(candidate => candidate.kind === 'retreat_stand'));
  assert.ok(all.some(candidate => candidate.kind === 'move_to_shore'));
  const withoutRetreat = buildNavCandidates({ ...base, failedTargets: [[1.5, 64, 0.5]] });
  assert.ok(!withoutRetreat.some(candidate => candidate.kind === 'retreat_stand'));
  assert.ok(withoutRetreat.some(candidate => candidate.kind === 'move_to_shore'));
  const withoutShore = buildNavCandidates({ ...base, failedTargets: [[2.5, 63, 1.5]] });
  assert.ok(!withoutShore.some(candidate => candidate.kind === 'move_to_shore'));
  assert.ok(withoutShore.some(candidate => candidate.kind === 'retreat_stand'));
});

test('berries and melon are edible and apple/berries/melon have gather sources', async () => {
  const { foodIn } = await loadSafety();
  const { ACQUISITION_SOURCES, probabilisticDropBudget } = await loadCatalog();
  const { expeditionFood } = await loadExpedition();
  assert.equal(foodIn({ inventory: { sweet_berries: 2 } }), 'sweet_berries');
  assert.equal(foodIn({ inventory: { melon_slice: 3 } }), 'melon_slice');
  assert.ok(expeditionFood({ sweet_berries: 2 }) > 0);
  assert.equal(ACQUISITION_SOURCES.sweet_berries[0].block, 'sweet_berry_bush');
  assert.deepEqual(ACQUISITION_SOURCES.apple.map(source => source.block).sort(), ['dark_oak_leaves', 'oak_leaves']);
  assert.equal(ACQUISITION_SOURCES.melon_slice[0].block, 'melon');
  assert.equal(probabilisticDropBudget('apple'), 600);
});

test('gather candidates skip immature berry bushes and allow repeated leaf attempts for apples', async () => {
  const { createPlanLedger } = await loadLedger();
  const { taskCandidates } = await loadWork();
  const world = { status: { pos: [0.5, 64, 0.5], dimension: 'overworld' }, inventory: { ...stoneKit } };
  const ledger = createPlanLedger({ finalGoal: 'sweet_berries:2' });
  const berryGoal = { kind: 'item', item: 'sweet_berries', quantity: 2, key: 'sweet_berries:2', method: 'surface_gather' };
  const bushes = [
    { name: 'sweet_berry_bush', pos: [2, 64, 0], properties: { age: 1 } },
    { name: 'sweet_berry_bush', pos: [3, 64, 0], properties: { age: 3 } },
  ];
  const berryChoices = taskCandidates(berryGoal, world, { blocks: ['sweet_berry_bush'] }, { blocks: bushes, entities: [] }, ledger);
  assert.deepEqual(berryChoices.filter(choice => choice.kind === 'gather').map(choice => choice.pos), [[3, 64, 0]]);

  const appleLedger = createPlanLedger({ finalGoal: 'apple:1' });
  const appleGoal = { kind: 'item', item: 'apple', quantity: 1, key: 'apple:1', method: 'surface_gather' };
  const leaves = Array.from({ length: 5 }, (_, index) => ({ name: 'oak_leaves', pos: [2 + index, 65, 0] }));
  const appleChoices = taskCandidates(appleGoal, world, { blocks: ['oak_leaves', 'dark_oak_leaves'] }, { blocks: leaves, entities: [] }, appleLedger);
  assert.ok(appleChoices.filter(choice => choice.kind === 'gather').length >= 3,
    'probabilistic leaf drops need several candidate leaves per cluster');
});

test('a hurt agent eats at food 18 to keep natural regeneration active', async () => {
  const { runAsyncAchievementController } = await loadController();
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 10, food: 18, saturation: 0 };
  const stock = { ...stoneKit, apple: 1 };
  const actions = [];
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(stock).filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })) };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [{ name: 'oak_log', pos: [2, 64, 0] }] };
    if (route === 'get_block') return { name: body.pos[1] < 64 ? 'stone' : body.pos[0] === 2 && body.pos[1] === 64 ? 'oak_log' : 'air' };
    if (route === 'posture' || route === 'stop' || route === 'chat') return {};
    if (route === 'use_item') {
      actions.push(body.item);
      stock.apple -= 1;
      status.food = 20;
      return { used: { [body.item]: 1 }, food: 20 };
    }
    if (route === 'dig') { stock.oak_log = (stock.oak_log ?? 0) + 1; return {}; }
    if (route === 'control' || route === 'move_to' || route === 'equip') return {};
    throw new Error(`Unexpected ${route}`);
  } };
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {}, initialMethod: 'surface_gather' },
    scope: { worldId: 'eat-at-18', sessionId: 'player' },
    signal: AbortSignal.timeout(2500),
    budget: { deadlineAt: Date.now() + 2500 },
    jev: {},
  });
  assert.ok(actions.includes('apple'), `expected eating apple at food 18 while hurt, got ${actions}`);
});

test('water recovery stops retrying a failed retreat stand and escalates', async () => {
  const { runAsyncAchievementController } = await loadController();
  // Dry bank stand at [1.5,64,0.5] (support y63); water channel x<=0 with a stone ceiling at y64.
  const status = { alive: true, ready: true, busy: null, pos: [1.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, submerged: false, oxygen: 20, health: 20, food: 20 };
  // Virtual clock: the 20 s stall threshold must pass without a real 20 s wait. Every status read
  // advances the clock, while control pulses yield to the timer queue so abort timers can fire.
  let clock = 100000;
  let enteredWater = false;
  const selectedKinds = [];
  const dug = [];
  const drifts = [];
  const events = [];
  const client = { async call(route, body) {
    if (route === 'status') { clock += 1000; return { ...status }; }
    if (route === 'inventory') return { items: stoneKitItems };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [{ name: 'oak_log', pos: [5, 64, 0] }] };
    if (route === 'get_block') {
      const [x, y, z] = body.pos;
      if (x === 5 && y === 64 && z === 0) return { name: 'oak_log' };
      if (x >= 1) return { name: y <= 63 ? 'grass_block' : 'air' };
      if (y <= 62) return { name: 'water', properties: { level: 0 } };
      if (y === 63) return { name: 'air' };
      return { name: 'stone' };
    }
    if (route === 'posture' || route === 'stop' || route === 'chat') return {};
    if (route === 'dig') { dug.push(body); return {}; }
    if (route === 'control') {
      if (!enteredWater) {
        enteredWater = true;
        status.pos = [0.5, 62, 0.5];
        status.in_water = true;
        status.on_ground = true;
        return {};
      }
      if (body.forward) drifts.push(body);
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    if (route === 'move_to') throw Object.assign(new Error('timeout'), { code: 'timeout' });
    throw new Error(`Unexpected ${route}`);
  } };
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {}, initialMethod: 'surface_gather' },
    scope: { worldId: 'retreat-loop', sessionId: 'player' },
    signal: AbortSignal.timeout(8000),
    budget: { deadlineAt: clock + 60000 },
    now: () => clock,
    jevActionPolicy: 'active',
    jev: { async choose(payload) {
      const criteria = (typeof payload === 'string' ? JSON.parse(payload) : payload).questions.action.criteria;
      const retreat = Object.entries(criteria).find(([, label]) => label.startsWith('Move back to verified dry stand'));
      return retreat ? retreat[0] : 'a0';
    } },
    trace: (event, data) => {
      events.push(event);
      if (event === 'jev_decision' && data.module === 'nav'
        && (data.status === 'selected' || data.status === 'single_candidate')) selectedKinds.push(data.candidateKind);
    },
  });
  const retreats = selectedKinds.filter(kind => kind === 'retreat_stand').length;
  assert.ok(retreats <= 3, `retreat stand retried ${retreats} times without failure memory`);
  assert.ok(selectedKinds.some(kind => kind !== 'retreat_stand') || drifts.length > 0,
    `recovery never escalated beyond retreat_stand: ${selectedKinds.join(',')}`);
  assert.ok(dug.length > 0 || drifts.length > 0, 'recovery took no concrete escape action');
});

const miningFixture = status => {
  const dug = new Set();
  const blockAt = pos => dug.has(pos.map(Math.floor).join(',')) ? 'air' : (pos[1] < 64 ? 'stone' : 'air');
  return { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: stoneKitItems };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return { name: blockAt(body.pos) };
    if (route === 'dig') { dug.add((body.pos ?? [body.x, body.y, body.z]).join(',')); return {}; }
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
    if (route === 'posture' || route === 'stop' || route === 'chat' || route === 'place' || route === 'move_to') return {};
    throw new Error(`Unexpected ${route}`);
  } };
};

test('dusk forces iron branch mining without any food in the bag', async () => {
  const { runAsyncAchievementController } = await loadController();
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20, time_of_day: 13000 };
  const events = [];
  const client = miningFixture(status);
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'raw_iron', quantity: 3 }, goal: {}, initialMethod: 'surface_gather' },
    scope: { worldId: 'dusk-no-food', sessionId: 'player' },
    signal: AbortSignal.timeout(2000),
    budget: { deadlineAt: Date.now() + 2000 },
    jev: {},
    trace: (event, data) => events.push([event, data]),
  });
  const started = events.find(([event]) => event === 'iron_branch_started');
  assert.ok(started, `expected dusk-forced branch mining without food, events: ${events.map(([event]) => event).join(',')}`);
  assert.equal(started[1].forcedByDusk, true);
  assert.ok(events.some(([event]) => event === 'iron_branch_advanced'),
    'branch must keep mining without food, not exit immediately on supplies');
});

test('dusk branch mining reaches the iron_pickaxe goal through its smelt prerequisite', async () => {
  const { runAsyncAchievementController } = await loadController();
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20, time_of_day: 13000 };
  const events = [];
  const client = miningFixture(status);
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {}, initialMethod: 'surface_gather' },
    scope: { worldId: 'dusk-iron-pickaxe', sessionId: 'player' },
    signal: AbortSignal.timeout(2000),
    budget: { deadlineAt: Date.now() + 2000 },
    jev: {},
    trace: (event, data) => events.push([event, data]),
  });
  const started = events.find(([event]) => event === 'iron_branch_started');
  assert.ok(started, `iron_pickaxe goal never reached branch mining at dusk, events: ${events.map(([event]) => event).join(',')}`);
  assert.equal(started[1].forcedByDusk, true);
  assert.ok(events.some(([event]) => event === 'iron_branch_advanced'),
    'branch must keep mining without food, not exit immediately on supplies');
});

test('a hungry planner is offered food goals and can push a berry subgoal', async () => {
  const { runAsyncAchievementController } = await loadController();
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 12, saturation: 0 };
  const stock = { ...stoneKit };
  const prompts = [];
  const committed = [];
  const scannedTypes = [];
  let gatheredBerries = 0;
  let pushed = false;
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(stock).filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })) };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') {
      scannedTypes.push(...(body.types ?? []));
      if (body.types?.includes('sweet_berry_bush')) {
        return { blocks: [{ name: 'sweet_berry_bush', pos: [2, 64, 0], properties: { age: 3 }, mature: true }] };
      }
      return { blocks: [] };
    }
    if (route === 'get_block') {
      if (body.pos[0] === 2 && body.pos[1] === 64 && body.pos[2] === 0 && !stock.sweet_berries) return { name: 'sweet_berry_bush', properties: { age: 3 } };
      return { name: body.pos[1] < 64 ? 'stone' : 'air' };
    }
    if (route === 'posture' || route === 'stop' || route === 'chat' || route === 'control' || route === 'move_to' || route === 'equip') return {};
    if (route === 'dig') {
      const at = body.pos ?? [body.x, body.y, body.z];
      if (at[0] === 2 && at[1] === 64 && at[2] === 0) {
        gatheredBerries += 2;
        stock.sweet_berries = (stock.sweet_berries ?? 0) + 2;
      }
      return {};
    }
    if (route === 'use_item') { stock.sweet_berries -= 1; status.food = Math.min(20, status.food + 2); return { used: { sweet_berries: 1 }, food: status.food }; }
    throw new Error(`Unexpected ${route}`);
  } };
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {}, initialMethod: 'surface_gather' },
    scope: { worldId: 'food-planner', sessionId: 'player' },
    signal: AbortSignal.timeout(4000),
    budget: { deadlineAt: Date.now() + 4000 },
    countMessages: async () => 100,
    model: { async complete({ messages }) {
      prompts.push(messages.map(message => message.content).join('\n'));
      if (!pushed) {
        pushed = true;
        return { op: 'push_subgoal', final_goal: 'iron_pickaxe:1', active_goal: 'sweet_berries:2', method: 'surface_gather', hint: 'Pick berries' };
      }
      return { op: 'keep', final_goal: 'iron_pickaxe:1', active_goal: 'iron_pickaxe:1', method: 'surface_gather', hint: '' };
    } },
    jev: {},
    trace: (event, data) => { if (event === 'planner_committed') committed.push(data.decision); },
  });
  assert.ok(prompts.some(prompt => /Food:/.test(prompt) && /sweet_berries/.test(prompt)),
    'planner prompt must carry food state and sources when hungry');
  assert.ok(committed.some(decision => decision.active?.key === 'sweet_berries:2'),
    `berry subgoal was never committed: ${JSON.stringify(committed)}`);
  assert.ok(scannedTypes.includes('sweet_berry_bush'), 'controller never scanned for berry bushes');
  assert.ok(gatheredBerries > 0, 'berries were never gathered');
});