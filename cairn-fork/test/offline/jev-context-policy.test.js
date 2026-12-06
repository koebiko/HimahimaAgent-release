import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createJevMemory,
  buildTaskContext,
  buildNavContext,
  buildCombatContext,
  packContextForBudget,
} from '../../src/competition/task-engine/jev-context.js';
import {
  MODULE_BUDGETS,
  buildTaskCandidates,
  buildNavCandidates,
  buildCombatCandidates,
  selectJevAction,
} from '../../src/competition/task-engine/jev-policy.js';
import { RETREAT_RADIUS } from '../../src/competition/task-engine/api-navigation.js';
import { taskCandidates } from '../../src/competition/task-engine/plan-work.js';

test('createJevMemory separates exploration from circling under zero resource gain and flags scan/lifecycle updates', () => {
  let nowMs = 100000;
  const memory = createJevMemory({ now: () => nowMs });

  // Circulate repeatedly across two already-visited chunks with zero resource gain.
  for (let i = 0; i < 6; i++) {
    nowMs += 3000;
    const x = i % 2 === 0 ? 2 : 22;
    memory.recordSnapshot({
      status: { alive: true, dimension: 'minecraft:overworld', pos: [x, 64, 0], health: 20 },
      inventory: { oak_log: 0 },
      at: nowMs,
    });
  }
  const circling30 = memory.summarizeWindow(30000, nowMs);
  assert.ok(circling30.path_len > 20);
  assert.equal(circling30.net_disp, 20);
  assert.ok(circling30.revisit_ratio > 0);
  assert.deepEqual(circling30.gained, {});

  // Advance cleanly through unvisited chunks over the next 20s.
  for (let c = 2; c <= 5; c++) {
    nowMs += 4000;
    memory.recordSnapshot({
      status: { alive: true, dimension: 'minecraft:overworld', pos: [c * 16 + 4, 64, 0], health: 18 },
      inventory: { oak_log: 0 },
      at: nowMs,
    });
  }
  const explore30 = memory.summarizeWindow(30000, nowMs);
  const window90 = memory.summarizeWindow(90000, nowMs);
  assert.ok(explore30.net_disp > 40);
  assert.ok(explore30.new_chunks >= 4);
  assert.ok(explore30.damage_taken >= 2);
  assert.ok(window90.path_len >= explore30.path_len);

  // Scan truncation and scan-chunk tracking.
  memory.recordScan({
    dimension: 'minecraft:overworld',
    pos: [84, 64, 0],
    radius: 48,
    limit: 2,
    blocks: [
      { name: 'iron_ore', pos: [84, 60, 0] },
      { name: 'iron_ore', pos: [85, 60, 0] },
    ],
    at: nowMs,
  });
  const afterScan = memory.summarizeWindow(30000, nowMs);
  assert.ok(afterScan.new_scan_chunks >= 1);
  assert.equal(memory.getState().latestScan.truncated, true);

  // Mark landmark verified, then simulate death -> needs_recheck flips true and samples reset.
  memory.markLandmarkVerified('crafting_table:10,64,10', nowMs);
  const preDeathCtx = buildTaskContext({
    world: { status: { pos: [84, 64, 0], dimension: 'minecraft:overworld', health: 18 }, inventory: {} },
    ledger: {
      final: { key: 'iron_pickaxe:1' },
      landmarks: new Map([['minecraft:overworld:crafting_table', [{ samples: [[10, 64, 10]] }]]]),
    },
    memory,
    goal: { key: 'raw_iron:3', kind: 'item', item: 'raw_iron', quantity: 3, method: 'explore' },
    now: () => nowMs,
  });
  assert.equal(preDeathCtx.landmarks[0].needs_recheck, false);
  assert.equal(preDeathCtx.world.truncated, true);

  nowMs += 1000;
  memory.noteLifecycle('death', { at: nowMs });
  const postDeathWin = memory.summarizeWindow(30000, nowMs);
  assert.equal(postDeathWin.path_len, 0);
  const postDeathCtx = buildTaskContext({
    world: { status: { pos: [0, 64, 0], dimension: 'minecraft:overworld', health: 20 }, inventory: {} },
    ledger: {
      final: { key: 'iron_pickaxe:1' },
      landmarks: new Map([['minecraft:overworld:crafting_table', [{ samples: [[10, 64, 10]] }]]]),
    },
    memory,
    goal: { key: 'raw_iron:3', kind: 'item', item: 'raw_iron', quantity: 3, method: 'explore' },
    now: () => nowMs,
  });
  assert.equal(postDeathCtx.landmarks[0].needs_recheck, true);

  // Dimension change also bumps lifecycleGen.
  const genBefore = memory.getState().lifecycleGen;
  memory.noteLifecycle('dimension_changed', { dimension: 'minecraft:the_nether', at: nowMs + 500 });
  assert.equal(memory.getState().lifecycleGen, genBefore + 1);
});

test('module contexts preserve stable-to-volatile order and isolate cross-module fields', () => {
  let nowMs = 50000;
  const memory = createJevMemory({ now: () => nowMs });
  memory.recordSnapshot({
    status: { dimension: 'minecraft:overworld', pos: [10, 64, 10], health: 16, food: 18, on_ground: true, in_water: false },
    pack: { items: [{ name: 'stone_pickaxe', count: 1, durability_used: 31 }, { name: 'cobblestone', count: 12 }] },
    at: nowMs - 2000,
  });
  memory.recordScan({
    dimension: 'minecraft:overworld',
    pos: [10, 64, 10],
    radius: 48,
    limit: 64,
    blocks: [{ name: 'oak_log', pos: [14, 65, 10] }],
    entities: [{ name: 'cow', id: 7, pos: [15, 64, 10], health: 10 }],
    at: nowMs - 2000,
  });
  memory.recordNavFailure({ mode: 'native', dest: [20, 64, 10], result: 'failed', reason: 'path_not_found', movedM: 0, at: nowMs - 1000 });

  const ledger = {
    final: { key: 'iron_pickaxe:1' },
    facilities: new Map([['furnace@10,64,12', {
      type: 'furnace',
      dimension: 'minecraft:overworld',
      pos: [10, 64, 12],
      state: 'burning',
      output: 'iron_ingot',
      stock: [{ name: 'iron_ingot', count: 2 }, { name: 'raw_iron', count: 1 }],
      fuelStock: { name: 'oak_planks', count: 4 },
      checkAt: nowMs + 8000,
    }]]),
    landmarks: new Map(),
    safePositions: [[8, 64, 10]],
  };

  const taskCtx = buildTaskContext({
    world: {
      status: { dimension: 'minecraft:overworld', pos: [10, 64, 10], health: 16, food: 18, on_ground: true, in_water: false },
      inventory: { cobblestone: 12, iron_ingot: 1, stone_pickaxe: 1 },
      items: [{ name: 'stone_pickaxe', count: 1, durability_used: 31 }],
      at: nowMs,
    },
    ledger,
    memory,
    goal: { key: 'iron_ingot:3', kind: 'item', item: 'iron_ingot', quantity: 3, method: 'smelt', hint: 'check active furnace' },
    work: { blocks: ['oak_log'], needs: [] },
    scan: { blocks: [{ name: 'oak_log', pos: [14, 65, 10], reachability: 'confirmed' }], entities: [], at: nowMs - 2000 },
    now: () => nowMs,
  });

  assert.deepEqual(Object.keys(taskCtx), ['module', 'goal', 'facilities', 'landmarks', 'world', 'memory', 'self']);
  assert.equal(taskCtx.goal.planner_hint, 'check active furnace');
  assert.equal(taskCtx.goal.deficits.iron_ingot, 2);
  assert.equal(taskCtx.facilities[0].output_ready, 2);
  assert.equal(taskCtx.facilities[0].fuel, 'oak_planks:4');
  assert.equal(taskCtx.facilities[0].eta_s, 8);
  assert.equal(taskCtx.world.scan_age_s, 2);
  assert.equal(taskCtx.self.tools.stone_pickaxe.best_durability_left, 100);

  const navCtx = buildNavContext({
    world: {
      status: { dimension: 'minecraft:overworld', pos: [10, 62, 10], vel: [0, -0.1, 0], in_water: true, submerged: true, oxygen: 15, health: 16 },
      inventory: { stone_pickaxe: 1, cobblestone: 12 },
    },
    ledger,
    memory,
    objective: { dest: [20, 64, 10], caller_intent: 'gather_oak' },
    localGeometry: { feet: 'water', head: 'water', above_head: 'oak_leaves', support_below: 'sand' },
    now: () => nowMs,
  });

  assert.deepEqual(Object.keys(navCtx), ['module', 'objective', 'local_geometry', 'recent_nav_failures', 'failed_targets', 'self']);
  assert.equal(navCtx.goal, undefined);
  assert.equal(navCtx.facilities, undefined);
  assert.equal(navCtx.landmarks, undefined);
  assert.equal(navCtx.world, undefined);
  assert.equal(navCtx.recent_nav_failures.length, 1);

  const combatCtx = buildCombatContext({
    state: { health: 14, food: 16, in_water: false },
    inventory: { iron_sword: 1, shield: 1, bread: 4, cobblestone: 8, iron_chestplate: 1 },
    mobs: [{ id: 12, name: 'skeleton', dist: 9.2, health: 18, los: 'clear' }],
    environment: { in_cave: true, hasCover: true, arrow_cover_step: { pos: [9, 64, 10], dist: 1.0 } },
    currentMode: 'engaging',
    hurtAgoS: 1.5,
    hurtSource: 'arrow',
  });

  assert.deepEqual(Object.keys(combatCtx), ['module', 'environment', 'threats', 'self']);
  assert.equal(combatCtx.goal, undefined);
  assert.equal(combatCtx.facilities, undefined);
  assert.equal(combatCtx.landmarks, undefined);
  assert.equal(combatCtx.world, undefined);
  assert.equal(combatCtx.threats[0].ranged, true);
  assert.equal(combatCtx.self.weapon, 'iron_sword');
  assert.equal(combatCtx.self.armor_pieces, 1);
  assert.equal(combatCtx.self.food_ready, 'bread:4');
});

test('packContextForBudget trims bulky scan fields via batch countTokens while preserving safety and deficits', async () => {
  const memory = createJevMemory({ now: () => 10000 });
  for (let i = 0; i < 6; i++) {
    memory.recordAttempt({ intent: 'gather', target: `block:${i}`, outcome: 'failed', reason: 'blocked', endedAt: 5000 + i * 100 });
  }
  const bigResources = Array.from({ length: 16 }, (_, i) => ({ name: 'oak_log', pos: [i * 2, 64, 0], reachability: 'confirmed' }));
  const context = buildTaskContext({
    world: { status: { pos: [0, 64, 0], dimension: 'overworld', health: 14, in_water: true }, inventory: { oak_log: 1 } },
    ledger: {
      final: { key: 'iron_pickaxe:1' },
      facilities: new Map([['f1', { type: 'furnace', dimension: 'overworld', pos: [1, 64, 1], state: 'burning', output: 'iron_ingot' }]]),
      landmarks: new Map([['overworld:cave', Array.from({ length: 6 }, (_, i) => ({ samples: [[i * 5, 60, i * 5]] }))]]),
    },
    memory,
    goal: { key: 'oak_log:4', kind: 'item', item: 'oak_log', quantity: 4, method: 'surface_gather' },
    scan: { blocks: bigResources, entities: Array.from({ length: 8 }, (_, i) => ({ name: 'pig', id: i, pos: [i, 64, 2] })), at: 9000 },
    now: () => 10000,
  });
  const questions = { action: { type: 'choice', instructions: 'Pick one', criteria: { a0: 'first', a1: 'second' } } };

  let batchCalls = 0;
  const packed = await packContextForBudget({
    context,
    questions,
    maxTokens: 1200,
    async countTokens({ requests }) {
      batchCalls++;
      assert.ok(requests.length >= 2);
      // Force tier 0 over budget (1500), tier 1 over budget (1300), tier 2 within budget (950).
      return { results: requests.map((_, idx) => ({ input_tokens: idx === 0 ? 1500 : idx === 1 ? 1300 : 950 })) };
    },
  });

  assert.equal(batchCalls, 1);
  assert.equal(packed.ok, true);
  assert.equal(packed.countedBy, 'gateway');
  assert.equal(packed.inputTokens, 950);
  assert.ok(packed.tierIndex >= 2);
  assert.ok(packed.trimmedFields.length > 0);

  const parsed = JSON.parse(packed.body.state);
  assert.equal(parsed.goal.deficits.oak_log, 3);
  assert.equal(parsed.self.hp, 14);
  assert.equal(parsed.self.in_water, true);
  assert.equal(parsed.facilities.length, 1);
  assert.ok(parsed.world.resources.length <= 4);

  const overBudget = await packContextForBudget({
    context,
    questions,
    maxTokens: 500,
    async countTokens({ requests }) {
      return { results: requests.map(() => ({ input_tokens: 900 })) };
    },
  });
  assert.deepEqual(overBudget, {
    ok: false,
    reason: 'context_over_budget',
    inputTokens: 900,
    maxTokens: 500,
    trimmedFields: overBudget.trimmedFields,
    countedBy: 'gateway',
  });

  const estimateFallback = await packContextForBudget({
    context,
    questions,
    maxTokens: 3072,
    async countTokens() { throw new Error('gateway_down'); },
  });
  assert.equal(estimateFallback.ok, true);
  assert.equal(estimateFallback.countedBy, 'estimate');
});

test('buildTaskCandidates only offers a retreat stand within the executor retreat radius', () => {
  const pos = [0.5, 64, 0.5];
  const offers = stand => buildTaskCandidates({ world: { status: { pos } }, retreatStand: stand })
    .some(candidate => candidate.kind === 'retreat_stand');
  assert.equal(RETREAT_RADIUS, 8);
  assert.ok(offers([6.5, 64, 0.5]), 'a stand within the radius is offered');
  assert.ok(offers([8.5, 64, 0.5]), 'a stand exactly at the radius is offered');
  assert.ok(!offers([10.5, 64, 0.5]), 'a stand beyond the radius is not offered');
  assert.ok(!offers([24.5, 64, 0.5]), 'a stand at the old 24m cap is not offered');
  assert.ok(!offers([1.0, 64, 0.5]), 'a stand closer than 1.5m is not offered');
});

// f13fe302: an unreachable retreat anchor stayed in the menu forever because nothing on the
// policy layer knew the controller had blacklisted it. The menu must not re-offer it.
test('buildTaskCandidates skips a retreat stand the ledger has blacklisted', () => {
  const pos = [0.5, 64, 0.5], stand = [6.5, 64, 0.5];
  const world = { status: { dimension: 'minecraft:overworld', pos } };
  const blocklisted = { blockedAnchor: (dimension, method, target) =>
    dimension === 'minecraft:overworld' && method === 'retreat' && target === stand };
  const retreatIds = menu => menu.filter(candidate => candidate.kind === 'retreat_stand').map(candidate => candidate.id);
  assert.deepEqual(retreatIds(buildTaskCandidates({ world, retreatStand: stand })), ['retreat:6,64,0']);
  assert.deepEqual(retreatIds(buildTaskCandidates({ world, ledger: blocklisted, retreatStand: stand })), [],
    'a blacklisted retreat stand must not be re-offered');
  assert.deepEqual(retreatIds(buildTaskCandidates({ world, ledger: {}, retreatStand: stand })), ['retreat:6,64,0'],
    'callers without a ledger keep the menu contract');
  assert.deepEqual(retreatIds(buildTaskCandidates({ world,
    ledger: { blockedAnchor: (dimension, method, target) => target !== stand }, retreatStand: stand })),
  ['retreat:6,64,0'], 'only the exact blacklisted anchor is filtered');
});

// A furnace whose checkAt has passed is a station the agent can use right now. Offering
// wait:facility beside check_furnace let the 0.6B decider pick the wait 4,733 times in
// ef071d64 and never collect the ingots; the due check must stand alone.
test('a due check_furnace replaces wait:facility and names the output it collects', () => {
  const world = { status: { dimension: 'minecraft:overworld', pos: [0.5, 64, 0.5] }, inventory: { raw_iron: 3, coal: 1 } };
  const burning = { type: 'furnace', dimension: 'minecraft:overworld', pos: [-1, 64, 0],
    state: 'burning', output: 'iron_ingot', checkAt: 50000 };
  const ledger = {
    facilities: new Map([['minecraft:overworld:-1,64,0', burning]]),
    attempted: new Set(),
    blockedAnchor: () => false,
  };
  const goal = { key: 'iron_ingot:3', kind: 'item', item: 'iron_ingot', quantity: 3 };
  const dueWork = { waiting: true, needs: [],
    station: { op: 'check_furnace', ...burning } };
  const selectable = taskCandidates(goal, world, dueWork, null, ledger);
  assert.equal(selectable.length, 1, JSON.stringify(selectable));
  assert.equal(selectable[0].label, 'Check furnace to collect iron_ingot');

  const dueMenu = buildTaskCandidates({ selectable, goal, work: dueWork, world, ledger, allowReplan: false });
  assert.deepEqual(dueMenu.map(candidate => candidate.id), ['station:check_furnace:furnace:-1,64,0:'],
    `the due check must be the only option: ${JSON.stringify(dueMenu.map(candidate => candidate.label))}`);

  const waitingMenu = buildTaskCandidates({ goal, work: { waiting: true, station: null, needs: [] }, world, ledger,
    allowReplan: false });
  assert.ok(waitingMenu.some(candidate => candidate.id === 'wait:facility'),
    'a burning furnace without a due check still offers wait:facility');
});

test('an overdue burning facility reports ready_to_check and the stock still inside', () => {
  const nowMs = 100000;
  const context = buildTaskContext({
    world: { status: { dimension: 'minecraft:overworld', pos: [0.5, 64, 0.5] }, inventory: { raw_iron: 3 } },
    ledger: {
      facilities: new Map([['minecraft:overworld:-1,64,0', { type: 'furnace', dimension: 'minecraft:overworld',
        pos: [-1, 64, 0], state: 'burning', output: 'iron_ingot',
        stock: [{ name: 'raw_iron', count: 3 }], checkAt: nowMs - 45000 }]]),
      landmarks: new Map(),
    },
    goal: { key: 'iron_ingot:3', kind: 'item', item: 'iron_ingot', quantity: 3 },
    now: () => nowMs,
  });
  assert.equal(context.facilities[0].ready_to_check, true);
  assert.equal(context.facilities[0].overdue_s, 45);
  assert.equal(context.facilities[0].eta_s, 0);
  assert.deepEqual(context.facilities[0].stock, ['raw_iron:3']);
});

test('module timeouts match the configured decision budgets', () => {
  assert.equal(MODULE_BUDGETS.task.timeoutMs, 2068);
  assert.equal(MODULE_BUDGETS.nav.timeoutMs, 900);
  assert.equal(MODULE_BUDGETS.combat.timeoutMs, 600);
});

test('selectJevAction handles observe no-op, active mapping, stale rejection, and error fallback', async () => {
  const traces = [];
  const trace = (event, data) => traces.push({ event, data });
  const candidates = buildTaskCandidates({
    selectable: [
      { id: 'gather:1', kind: 'gather', label: 'Cut oak log', pos: [4, 64, 0], distance: 4, reachability: 'confirmed' },
      { id: 'gather:2', kind: 'gather', label: 'Cut birch log', pos: [8, 64, 0], distance: 8, reachability: 'confirmed' },
    ],
    goal: { item: 'oak_log' },
    world: { status: { pos: [0, 64, 0] } },
    allowReplan: true,
  });
  const context = buildNavContext({
    world: { status: { pos: [0, 64, 0], in_water: true }, inventory: {} },
    objective: { dest: [8, 64, 0] },
  });

  let decideCalls = 0;
  const observeRes = await selectJevAction({
    module: 'nav',
    mode: 'observe',
    jev: {
      async decide() { decideCalls++; return { choice: 'a0' }; },
      async choose() { decideCalls++; return 'a0'; },
      async countTokens({ requests }) { return { results: requests.map(() => ({ input_tokens: 200 })) }; },
    },
    context,
    candidates,
    generation: 1,
    trace,
  });
  assert.equal(observeRes.kind, 'observe');
  assert.equal(decideCalls, 0);
  assert.equal(traces.at(-1).event, 'jev_decision_observed');
  assert.equal(traces.at(-1).data.module, 'nav');

  // Active mode maps a1 to second candidate.
  const activeRes = await selectJevAction({
    module: 'task',
    mode: 'active',
    jev: {
      async decide(body, opts) {
        assert.equal(opts.lane, MODULE_BUDGETS.task.lane);
        assert.equal(opts.timeoutMs, MODULE_BUDGETS.task.timeoutMs);
        return { choice: 'a1', model: 'jev-4b-test', probabilities: { a0: 0.2, a1: 0.8 } };
      },
      async countTokens({ requests }) { return { results: requests.map(() => ({ input_tokens: 310 })) }; },
    },
    context,
    candidates,
    generation: 2,
    trace,
  });
  assert.equal(activeRes.kind, 'selected');
  assert.equal(activeRes.key, 'a1');
  assert.equal(activeRes.value.id, 'gather:2');
  const activeTrace = traces.at(-1).data;
  assert.equal(activeTrace.status, 'selected');
  assert.equal(activeTrace.model, 'jev-4b-test');
  assert.equal(activeTrace.inputTokens, 310);

  // Stale generation mid-flight is discarded.
  let currentGen = 3;
  const staleRes = await selectJevAction({
    module: 'combat',
    mode: 'active',
    jev: {
      async decide() {
        currentGen = 4;
        return { choice: 'a0' };
      },
    },
    context: buildCombatContext({ mobs: [{ id: 1, name: 'zombie', dist: 3 }] }),
    candidates: buildCombatCandidates({ mobs: [{ id: 1, name: 'zombie', dist: 3 }], hasFood: true, weapon: 'iron_sword' }),
    generation: 3,
    isCurrent: gen => gen === currentGen,
    trace,
  });
  assert.equal(staleRes.kind, 'fallback');
  assert.equal(staleRes.reason, 'stale');

  // Request timeout / error and invalid choice fall back cleanly.
  const timeoutRes = await selectJevAction({
    module: 'nav',
    mode: 'active',
    jev: { async decide() { throw new Error('request_timeout'); } },
    context,
    candidates: buildNavCandidates({
      shore: { pos: [3, 64, 0], dist: 3 },
      openDirections: [{ name: 'east' }],
    }),
    trace,
  });
  assert.equal(timeoutRes.kind, 'fallback');
  assert.equal(timeoutRes.reason, 'request_timeout');

  const invalidRes = await selectJevAction({
    module: 'nav',
    mode: 'active',
    jev: { async decide() { return { choice: 'z9' }; } },
    context,
    candidates: buildNavCandidates({
      shore: { pos: [3, 64, 0], dist: 3 },
      openDirections: [{ name: 'east' }],
    }),
    trace,
  });
  assert.equal(invalidRes.kind, 'fallback');
  assert.equal(invalidRes.reason, 'invalid_choice');
});

test('an empty-handed unarmed fight still offers one zero-latency local evade candidate', async () => {
  const mobs = [{ id: 1, name: 'zombie', dist: 3 }];
  const candidates = buildCombatCandidates({ mobs });
  assert.deepEqual(candidates.map(candidate => candidate.id), ['combat:local_evade']);
  assert.equal(candidates[0].kind, 'retreat_and_heal');
  assert.equal(candidates[0].evidence, 'local_escape');

  let decideCalls = 0;
  const result = await selectJevAction({
    module: 'combat',
    mode: 'active',
    jev: { async decide() { decideCalls++; return { choice: 'a0' }; } },
    context: buildCombatContext({ mobs }),
    candidates,
  });
  assert.equal(result.kind, 'single');
  assert.equal(result.value.id, 'combat:local_evade');
  assert.equal(decideCalls, 0);
});
