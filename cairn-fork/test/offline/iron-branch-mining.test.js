import assert from 'node:assert/strict';
import test from 'node:test';

const loadController = () => import('../../src/competition/task-engine/async-controller.js');
const loadExpedition = () => import('../../src/competition/task-engine/iron-expedition.js');

const stoneKit = { stone_pickaxe: 1, stone_sword: 1, stone_shovel: 1, stone_axe: 1 };

// Deterministic stone world mock: air at/above surfaceY, solid stone below, no natural caves.
// `dig` removes blocks, `control` steps the agent one cell toward the yaw target (mirrors the
// expedition fixture), so proveIronStep / proveIronBranchStep proofs drive real movement.
function branchFixture({ surfaceY = 20, tod = 12000, stock = {}, overrides = [], ores = [],
  pos = [0.5, surfaceY, 0.5], stacks = [], onTrace, onDig } = {}) {
  const deaths = [];
  const status = { alive: true, ready: true, on_ground: true, in_water: false, busy: null,
    dimension: 'overworld', pos: [...pos], time_of_day: tod, health: 20, food: 20 };
  const inventory = { ...stoneKit, crafting_table: 1, cooked_beef: 8, torch: 8, ...stock };
  const blocks = new Map(overrides);
  const key = pos => pos.map(Math.floor).join(',');
  // A sighting is a real block: the branch can cut it and gathering confirms the drop.
  for (const ore of ores) blocks.set(key(ore.pos), ore.name);
  const blockAt = pos => blocks.get(key(pos)) ?? (pos[1] < surfaceY ? 'stone' : 'air');
  const clear = pos => blockAt(pos) === 'air' || blockAt(pos) === 'cave_air';
  const digs = [];
  const places = [];
  const events = [];
  const abort = new AbortController();
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') {
      // `stacks` gives separate pickaxe stacks their own durability: ironTierPickaxeUses sums
      // stacks, so a count-only entry would credit one pickaxe instead of two.
      const stacked = new Set(stacks.map(item => item.name));
      return { items: [
        ...Object.entries(inventory).filter(([name, count]) => count > 0 && !stacked.has(name))
          .map(([name, count]) => ({ name, count })),
        ...stacks.filter(item => item.count > 0),
      ] };
    }
    if (route === 'events') return { events: deaths.splice(0), last_seq: 1 };
    if (route === 'get_entities') return { entities: [] };
    // Ores arrive through the dedicated sighting query; modelling them in the ordinary
    // radius-48 block scan would hand the task menu a gather candidate before the branch starts.
    if (route === 'find_blocks') return { blocks: body.radius >= 72
      ? ores.filter(ore => (body.types ?? []).includes(ore.name)) : [] };
    if (route === 'get_block') return { name: blockAt(body.pos), diggable: blockAt(body.pos) !== 'air' };
    if (route === 'dig') {
      const point = body.pos ?? [body.x, body.y, body.z];
      const name = blockAt(point);
      blocks.set(key(point), 'air');
      digs.push(point);
      if (body.collect && /iron_ore$/.test(name)) inventory.raw_iron = (inventory.raw_iron ?? 0) + 1;
      if (body.collect && /coal_ore$/.test(name)) inventory.coal = (inventory.coal ?? 0) + 1;
      if (body.collect && /diamond_ore$/.test(name)) inventory.diamond = (inventory.diamond ?? 0) + 1;
      onDig?.(point, name, { status, inventory, blocks });
      return {};
    }
    if (route === 'control') {
      const [x, y, z] = status.pos.map(Math.floor);
      const xx = x - Math.round(Math.sin(body.yaw));
      const zz = z - Math.round(Math.cos(body.yaw));
      for (const dy of body.jump ? [1, 0, -1] : [0, -1]) {
        if (clear([xx, y + dy, zz]) && clear([xx, y + dy + 1, zz]) && !clear([xx, y + dy - 1, zz])) {
          status.pos = [xx + 0.5, y + dy, zz + 0.5];
          break;
        }
      }
      return {};
    }
    if (route === 'place') { blocks.set(key([body.x, body.y, body.z]), body.item); places.push([body.x, body.y, body.z]); return {}; }
    if (route === 'use_item') { inventory[body.item] = (inventory[body.item] ?? 0) - 1; status.food = 20; return {}; }
    if (route === 'move_to') throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    if (route === 'posture' || route === 'stop' || route === 'chat') return {};
    throw new Error('unexpected route ' + route);
  } };
  const trace = (event, data) => {
    events.push({ event, data });
    onTrace?.(event, data, { abort, status, digs, events });
  };
  return { client, status, inventory, blocks, digs, places, events, deaths, abort, trace, blockAt, key };
}

const run = (fixture, { task, deadlineMs = 12000, jevActionPolicy, jev, model, now } = {}) => {
  const clock = now ?? Date.now;
  return loadController().then(({ runAsyncAchievementController }) => runAsyncAchievementController({
    client: fixture.client,
    task: task ?? { target: { item: 'raw_iron', quantity: 3 }, goal: {} },
    scope: { worldId: 'iron-branch', sessionId: 'player' },
    signal: fixture.abort.signal,
    budget: { deadlineAt: clock() + deadlineMs },
    now: clock,
    jevActionPolicy,
    jev: jev ?? {},
    model,
    trace: fixture.trace,
  }));
};

test('dusk forces fishbone branch mining to y=16 instead of surface wandering', async () => {
  let mainSteps = 0;
  const fixture = branchFixture({
    surfaceY: 20, tod: 12000,
    onTrace(event, data, { abort }) {
      if (event === 'iron_branch_advanced' && data.kind === 'main' && ++mainSteps >= 2) abort.abort();
    },
  });
  await run(fixture);
  const started = fixture.events.find(entry => entry.event === 'iron_branch_started');
  assert.ok(started, 'expected iron_branch_started under dusk with no natural cave');
  assert.equal(started.data.y, 16);
  assert.equal(started.data.forcedByDusk, true);
  assert.ok(fixture.events.some(entry => entry.event === 'iron_branch_advanced' && entry.data?.phase === 'main'),
    'expected branch to reach the main tunnel at y=16');
  assert.equal(fixture.status.pos[1], 16, `agent should converge to y=16, got ${fixture.status.pos[1]}`);
  assert.ok(fixture.digs.some(point => point[1] < 20), 'expected downward excavation, not surface wandering');
  assert.ok(!fixture.events.some(entry => entry.event === 'iron_exploration_exhausted'),
    'branch must preempt surface-wander exhaustion');
});

test('branchTargetY gates each layer on its pickaxe and stays on branch-bearing ores', async () => {
  const { branchTargetY, IRON_BRANCH_Y, DIAMOND_BRANCH_Y } = await loadExpedition();
  assert.equal(branchTargetY('raw_iron', {}), null, 'no pickaxe must not open a branch');
  assert.equal(branchTargetY('raw_iron', { wooden_pickaxe: 1 }), null);
  assert.equal(branchTargetY('raw_iron', { stone_pickaxe: 1 }), IRON_BRANCH_Y);
  assert.equal(branchTargetY('raw_iron', { iron_pickaxe: 1 }), IRON_BRANCH_Y);
  assert.equal(branchTargetY('diamond', {}), null);
  assert.equal(branchTargetY('diamond', { iron_pickaxe: 0 }), null);
  assert.equal(branchTargetY('diamond', { iron_pickaxe: 1 }), DIAMOND_BRANCH_Y);
  assert.equal(branchTargetY('diamond', { iron_pickaxe: 1 }), -59);
  assert.equal(branchTargetY('coal', { iron_pickaxe: 1 }), 32);
  assert.equal(branchTargetY('iron_ingot', {}), null);
});

test('daytime starts the branch immediately once a pickaxe exists', async () => {
  let mainSteps = 0;
  const fixture = branchFixture({
    surfaceY: 20, tod: 6000,
    onTrace(event, data, { abort }) {
      if (event === 'iron_branch_advanced' && data.kind === 'main' && ++mainSteps >= 1) abort.abort();
    },
  });
  await run(fixture);
  const startedIndex = fixture.events.findIndex(entry => entry.event === 'iron_branch_started');
  assert.ok(startedIndex >= 0, 'expected a branch without waiting for a stall');
  const surveys = fixture.events.slice(0, startedIndex)
    .filter(entry => entry.event === 'iron_terrain_observation').length;
  assert.equal(surveys, 0, `branch must not wait for surveys, got ${surveys}`);
  assert.equal(fixture.events[startedIndex].data.y, 16);
  assert.equal(fixture.events[startedIndex].data.forcedByDusk, false);
});

test('dawn does not abandon an unfinished iron branch', async () => {
  let mainSteps = 0;
  const fixture = branchFixture({
    surfaceY: 20, tod: 12000,
    onTrace(event, data, { abort, status }) {
      if (event === 'iron_branch_advanced' && data.kind === 'descend') status.time_of_day = 6000;
      if (event === 'iron_branch_advanced' && data.kind === 'main' && ++mainSteps >= 1) abort.abort();
    },
  });
  await run(fixture);
  assert.ok(!fixture.events.some(entry => entry.event === 'iron_branch_exited' && entry.data.reason === 'dawn'),
    'dawn must not send an unfinished iron branch back to the surface');
  assert.ok(fixture.status.pos[1] < 20, `agent must stay underground, got ${fixture.status.pos[1]}`);
});

test('an unmineable side branch backtracks to the main tunnel without aborting', async () => {
  let mainSteps = 0;
  let backSeen = false;
  const fixture = branchFixture({
    surfaceY: 20, tod: 12000,
    // First side-branch cell east of the first junction is bedrock -> proof null -> backtrack.
    overrides: [['1,16,-7', 'bedrock']],
    onTrace(event, data, { abort }) {
      if (event === 'iron_branch_advanced' && data.kind === 'back') backSeen = true;
      if (event === 'iron_branch_advanced' && data.kind === 'main') mainSteps++;
      if (backSeen && mainSteps >= 5) abort.abort();
    },
  });
  const result = await run(fixture);
  assert.ok(backSeen, 'expected a backtrack (kind=back) after the blocked side branch');
  assert.ok(mainSteps >= 5, `main tunnel should continue after backtracking, got ${mainSteps} main steps`);
  assert.ok(!fixture.events.some(entry => entry.event === 'iron_branch_exited'),
    'a side dead-end must backtrack, not exit the branch');
  assert.ok(result.terminal !== 'infra_error', `must not infra_error, got ${result.terminal}`);
});

test('an active branch never offers a surface explore_direction to the task menu', async () => {
  let mainSteps = 0;
  let branchActive = false;
  const offered = [];
  const fixture = branchFixture({
    surfaceY: 20, tod: 12000,
    onTrace(event, data, { abort }) {
      if (event === 'iron_branch_started') branchActive = true;
      if (event === 'iron_branch_exited') branchActive = false;
      if (event === 'iron_branch_advanced' && data.kind === 'main' && ++mainSteps >= 2) abort.abort();
    },
  });
  const jev = {
    async choose(body) {
      for (const candidate of body.candidates ?? []) {
        if (candidate.kind === 'explore_direction' && branchActive) offered.push(candidate);
      }
      return { choice: 'a0' };
    },
    async countTokens({ requests }) { return { results: requests.map(() => ({ input_tokens: 1 })) }; },
  };
  await run(fixture, { jevActionPolicy: 'active', jev });
  assert.ok(fixture.events.some(entry => entry.event === 'iron_branch_started'));
  assert.deepEqual(offered, [], 'no surface explore_direction may be offered while a branch is active');
});

test('a death keeps the mine branch and digging resumes', async () => {
  let started = 0;
  let advancedAfterDeath = 0;
  let died = false;
  const fixture = branchFixture({
    surfaceY: 20, tod: 12000,
    onTrace(event, data, { status }) {
      if (event === 'iron_branch_started') started++;
      if (!died && event === 'iron_branch_advanced' && data.kind === 'descend' && data.steps >= 2) {
        died = true;
        fixture.deaths.push({ type: 'death', pos: [...status.pos], dropped_items_at: [...status.pos] });
      }
      if (died && event === 'iron_branch_advanced' && data.kind === 'descend') advancedAfterDeath++;
    },
  });
  await run(fixture, { deadlineMs: 20000 });
  assert.equal(started, 1, 'a death must not start a second branch from the surface');
  assert.ok(advancedAfterDeath >= 1, 'the branch must continue after the death handoff');
});

test('a sighted ore turns the branch into a targeted descent', async () => {
  let started = null;
  const fixture = branchFixture({
    surfaceY: 20, tod: 12000,
    ores: [{ name: 'iron_ore', pos: [6, 12, 0], dist: 26 }],   // 距地表 8 格，刚好通过 minDrop
    onTrace(event, data, { abort }) {
      if (event === 'iron_branch_started' && !started) started = data;
      if (event === 'iron_branch_exited' || (event === 'iron_branch_advanced' && data.kind === 'main')) abort.abort();
    },
  });
  await run(fixture, { deadlineMs: 20000 });
  assert.ok(started, 'expected a branch');
  assert.deepEqual(started.target, [6, 12, 0], `branch must carry the sighted ore as its target: ${
    JSON.stringify(fixture.events.map(({ event, data }) => [event, data?.pos ?? data?.target ?? data?.goal ?? data?.reason]))}`);
  assert.ok(fixture.digs.some(point => point[1] < 20), 'expected downward excavation');
});

test('a ready ore focuses the wood/furnace chain as a demand leaf', async () => {
  const events = [];
  const fixture = branchFixture({
    surfaceY: 20, tod: 6000,
    stock: { raw_iron: 3, coal: 3, cobblestone: 8 },
    onTrace(event, data, { abort }) {
      events.push([event, data]);
      if (event === 'demand_focused') abort.abort();
    },
  });
  await run(fixture, { task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {} }, deadlineMs: 8000 });
  const focused = events.find(([event]) => event === 'demand_focused');
  assert.ok(focused, 'expected a graph-focused demand');
  // With the fixture's crafting table and eight cobblestone the furnace recipe is ready, so the
  // leaf is the furnace itself (station: place crafting_table) — not another mining round.
  assert.equal(focused[1].goal, 'furnace:1', `got ${focused[1].goal}`);
  assert.ok(focused[1].path.includes('iron_ingot:3'), `path was ${focused[1].path.join(' -> ')}`);
});

test('an underground wood demand targets the surface, not the current y', async () => {
  let focused = null;
  const traces = [];
  const fixture = branchFixture({
    surfaceY: 20, tod: 6000,
    stock: { raw_iron: 3, coal: 3, cobblestone: 8, crafting_table: 0 },
    onTrace(event, data, { abort }) {
      if (event === 'demand_focused') {
        focused ??= data;
        fixture.status.pos = [0.5, 12, 0.5];
      }
      if (event === 'explore_targets') {
        traces.push(data);
        if (data.from?.[1] < 20 && data.targets.every(pos => pos[1] === 20)) abort.abort();
      }
    },
  });
  const jev = {
    async choose() { return { choice: 'a0' }; },
    async countTokens({ requests }) { return { results: requests.map(() => ({ input_tokens: 1 })) }; },
  };
  await run(fixture, { task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {} },
    deadlineMs: 8000, jevActionPolicy: 'active', jev });
  assert.equal(focused?.goal, 'oak_log:1', `focus was ${focused?.goal}`);
  assert.equal(focused?.strategy?.surfaceY, 20);
  assert.ok(traces.some(data => data.from?.[1] < 20 && data.targets.every(pos => pos[1] === 20)),
    `expected surface-anchored explore candidates while underground, got ${JSON.stringify(traces)}`);
});

test('an off-graph furnace push is rejected while the graph mines ore', async () => {
  const t0 = Date.now();
  const now = () => t0 + (Date.now() - t0) * 40;
  const rejections = [];
  let branchStarted = false;
  const fixture = branchFixture({
    surfaceY: 20, tod: 6000,
    onTrace(event, data, { abort }) {
      if (event === 'iron_branch_started') branchStarted = true;
      if (event === 'planner_rejected') {
        rejections.push(data.reason);
        if (data.reason === 'subgoal_not_offered' && branchStarted) abort.abort();
      }
    },
  });
  await run(fixture, {
    task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {} },
    deadlineMs: 600000,
    now,
    model: { async complete() {
      return { op: 'push_subgoal', final_goal: 'iron_pickaxe:1', active_goal: 'furnace:1',
        method: 'surface_gather', hint: 'Craft a furnace' };
    } },
  });
  assert.ok(rejections.includes('subgoal_not_offered'),
    `expected subgoal_not_offered, got ${rejections.join(',')}`);
  assert.ok(branchStarted, 'the graph leaf must keep mining while the push is rejected');
});

test('a satisfied ore demand exits the stale branch before the next demand', async () => {
  let mainSteps = 0;
  let exited = null;
  let focused = null;
  const fixture = branchFixture({
    surfaceY: 20, tod: 12000,
    stock: { raw_iron: 0, cobblestone: 8 },
    onTrace(event, data, { abort }) {
      if (event === 'iron_branch_advanced' && data.kind === 'main' && ++mainSteps >= 1) {
        fixture.inventory.raw_iron = 3;
      }
      if (event === 'iron_branch_exited') exited = data;
      if (event === 'demand_focused') focused = data;
      if (exited && focused?.goal === 'furnace:1') abort.abort();
    },
  });
  await run(fixture, { task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {} }, deadlineMs: 20000 });
  assert.ok(exited, 'the branch must exit once the ore demand is satisfied');
  assert.equal(focused?.goal, 'furnace:1',
    `expected the next demand after the ore, got ${focused?.goal}`);
});

test('a main tunnel blocked by a hole turns left and its side branch never reuses the main path', async () => {
  const mainPath = [];
  const outSteps = [];
  let exited = null;
  const fixture = branchFixture({
    surfaceY: 20, tod: 12000,
    // One unsupported cell directly north of the y=16 main start: no support below the feet.
    overrides: [['0,15,-5', 'air']],
    onTrace(event, data, { abort }) {
      if (event === 'iron_branch_advanced' && data.kind === 'main') mainPath.push([data.from, data.to]);
      if (event === 'iron_branch_advanced' && data.kind === 'out') outSteps.push(data.to);
      if (event === 'iron_branch_exited') exited = data;
      if (outSteps.length >= 2) abort.abort();
    },
  });
  await run(fixture, { deadlineMs: 20000 });
  assert.equal(exited, null, `a single hole must not exit the branch: ${JSON.stringify(exited)}`);
  assert.ok(mainPath.some(([, to]) => to[1] === 16 && to[0] === -1 && to[2] === -4),
    `expected a left (west) turn at y=16, got ${JSON.stringify(mainPath)}`);
  const pathCells = new Set([...mainPath.flat(), ...fixture.events
    .filter(entry => entry.event === 'iron_branch_advanced' && entry.data.kind === 'descend')
    .flatMap(entry => [entry.data.from, entry.data.to])].map(pos => pos.join(',')));
  assert.ok(outSteps.length >= 2, 'expected the side branch to keep digging');
  for (const point of outSteps) {
    assert.equal(pathCells.has(point.join(',')), false, `out step ${point} reuses the main path`);
  }
});

test('a blocked shallow sighting is blacklisted and the branch descends to y=16', async () => {
  const blocked = [];
  let exitedBeforeDescent = false;
  let reached16 = false;
  const fixture = branchFixture({
    surfaceY: 46, tod: 12000,
    // The targeted descent stacks down to [2,39,-5] one step above the ore. Bedrock at the three
    // cells that would land within reach forces the main phase to [2,38,-6], two cells short;
    // the north main step [2,38,-7] is bedrock too, so both target directions fail there and the
    // sighting at [2,37,-4] must be dropped for a fresh descent.
    overrides: [['2,38,-4', 'bedrock'], ['3,38,-5', 'bedrock'], ['1,38,-5', 'bedrock'], ['2,38,-7', 'bedrock']],
    ores: [{ name: 'iron_ore', pos: [2, 37, -4], dist: 9 }],
    onTrace(event, data, { abort, status }) {
      if (event === 'iron_sighting_blocked') blocked.push(data);
      if (event === 'iron_branch_exited') exitedBeforeDescent = true;
      if (event === 'iron_branch_advanced' && data.to[1] <= 16) reached16 = true;
      if (reached16) abort.abort();
    },
  });
  await run(fixture, { deadlineMs: 30000 });
  assert.equal(blocked.length, 1, `expected one iron_sighting_blocked, got ${JSON.stringify(blocked)}`);
  assert.equal(blocked[0].key, 'overworld:2,37,-4');
  assert.equal(blocked[0].reason, 'main_blocked');
  assert.equal(exitedBeforeDescent, false, 'the branch must reset to descend instead of exiting');
  assert.equal(fixture.status.pos[1], 16, `expected a fresh descent to y=16, got ${fixture.status.pos[1]}`);
});

test('a zero-cut main_blocked quarantines its start patch and rotates the next heading', async () => {
  const started = [];
  const blockedCells = [];
  let exited = null;
  let clock = () => 0;
  let firstExitAt = null;
  const fixture = branchFixture({
    surfaceY: 20, tod: 12000,
    // Pre-dug stair: feet, head and the descend clearance are air on every step, so the branch
    // walks all the way to y=16 without cutting a single block.
    overrides: [
      ['0,19,-1', 'air'], ['0,20,-1', 'air'],
      ['0,18,-2', 'air'], ['0,19,-2', 'air'],
      ['0,17,-3', 'air'], ['0,18,-3', 'air'], ['0,19,-3', 'air'],
      ['0,16,-4', 'air'], ['0,17,-4', 'air'], ['0,18,-4', 'air'],
      // All four main directions at y=16 are unsupported holes.
      ['0,15,-5', 'air'], ['0,15,-3', 'air'], ['1,15,-4', 'air'], ['-1,15,-4', 'air'],
    ],
    onTrace(event, data, { abort }) {
      if (event === 'iron_branch_started') {
        started.push({ heading: data.heading, pos: data.pos, at: clock() });
        if (started.length === 2) abort.abort();
      }
      if (event === 'iron_branch_exited' && firstExitAt === null) {
        exited = data;
        firstExitAt = clock();
      }
      if (event === 'iron_branch_cell_blocked') blockedCells.push({ ...data, at: clock() });
    },
  });
  const t0 = Date.now();
  clock = () => t0 + (Date.now() - t0) * 40;
  await run(fixture, { deadlineMs: 3000000, now: clock });
  assert.equal(exited?.cuts, 0, `expected a zero-cut exit, got ${JSON.stringify(exited)}`);
  assert.equal(started.length, 2, `expected a second branch after the cooldown, got ${JSON.stringify(started)}`);
  assert.equal(started[0].heading, 'north');
  assert.equal(blockedCells.length, 1, `expected one quarantined start patch, got ${JSON.stringify(blockedCells)}`);
  assert.equal(blockedCells[0].reason, 'main_blocked');
  assert.equal(blockedCells[0].radius, 1);
  assert.deepEqual(blockedCells[0].cell, [0, 20, 0]);
  assert.ok(blockedCells[0].until - blockedCells[0].at >= 119000,
    `expected a 120s quarantine, got ${blockedCells[0].until - blockedCells[0].at}ms`);
  assert.ok(started[1].at - firstExitAt >= 30000,
    `expected at least 30s of cooldown, got ${started[1].at - firstExitAt}ms`);
  assert.equal(started[1].heading, 'east', 'a no-target branch must rotate its initial heading');
});

test('a branch that reaches its sighted ore mines it and keeps the tunnel instead of blacklisting', async () => {
  const blocked = [];
  let mined = null;
  let advancedAfter = 0;
  let exited = null;
  const fixture = branchFixture({
    surfaceY: 30, tod: 12000,
    // The descent lands at [0,21,-9]; the main tunnel reaches [0,21,-12], directly above the
    // sighted ore at [0,20,-12]. Mining it removes the last cell's floor; the branch must rejoin
    // at the body's real stand and keep cutting instead of exiting or blacklisting the sighting.
    ores: [{ name: 'iron_ore', pos: [0, 20, -12], dist: 12 }],
    onTrace(event, data, { abort }) {
      if (event === 'iron_sighting_blocked') blocked.push(data);
      if (event === 'iron_branch_target_mined') mined = data;
      if (mined && event === 'iron_branch_advanced') {
        advancedAfter++;
        abort.abort();
      }
      if (event === 'iron_branch_exited') {
        exited = data;
        abort.abort();
      }
    },
  });
  await run(fixture, { deadlineMs: 40000 });
  assert.equal(mined?.gained, 1, `expected the reached ore to be mined: ${JSON.stringify(mined)}`);
  assert.ok(advancedAfter >= 1, 'the branch must keep cutting after the ore is taken');
  assert.equal(exited, null, `the branch must not exit on the reached ore: ${JSON.stringify(exited)}`);
  assert.deepEqual(blocked, [], 'a reached sighting must stay available for the gather flow');
});

test('a targeted descent converges on the ore without overshooting or opening a side branch', async () => {
  const outSteps = [];
  let mainEntry = null;
  let exited = null;
  const ore = [3, 20, -2];
  const fixture = branchFixture({
    surfaceY: 36, tod: 12000,
    ores: [{ name: 'iron_ore', pos: ore, dist: 16 }],
    onTrace(event, data, { abort }) {
      if (event === 'iron_branch_advanced' && data.kind === 'out') outSteps.push(data);
      if (event === 'iron_branch_advanced' && data.phase === 'main' && !mainEntry) mainEntry = data.to;
      if (event === 'iron_branch_exited') {
        exited = data;
        abort.abort();
      }
    },
  });
  await run(fixture, { deadlineMs: 25000 });
  const horizontal = mainEntry ? Math.hypot(mainEntry[0] - ore[0], mainEntry[2] - ore[2]) : Infinity;
  assert.ok(mainEntry, 'expected the targeted branch to reach the main phase');
  assert.ok(horizontal <= 4, `the descent overshot the ore: main entry ${mainEntry} is ${horizontal} away`);
  assert.deepEqual(outSteps, [], 'a targeted branch must not open 12-cell fishbone side tunnels');
  assert.equal(exited?.reason === 'complete' || exited?.reason === undefined, true,
    `expected a complete or still-running branch, got ${JSON.stringify(exited)}`);
});

test('a same-level ore beside the branch is taken over and mined instead of walking past it', async () => {
  let acquired = null;
  let exited = null;
  const fixture = branchFixture({
    surfaceY: 20, tod: 12000,
    // Blind descent lands at [0,16,-4]; the ore sits four cells further north at the same level,
    // so the sighting appears only after the branch reaches the iron layer.
    ores: [{ name: 'iron_ore', pos: [0, 16, -8], dist: 12 }],
    onTrace(event, data, { abort }) {
      if (event === 'iron_branch_target_acquired') acquired = data;
      if (event === 'iron_branch_exited') exited = data;
      if (fixture.inventory.raw_iron >= 1) abort.abort();
    },
  });
  await run(fixture, { deadlineMs: 20000 });
  assert.ok(acquired, `expected a nearby sighting takeover, got ${fixture.events.map(entry => entry.event).join(',')}`);
  assert.deepEqual(acquired.pos, [0, 16, -8]);
  assert.ok((fixture.inventory.raw_iron ?? 0) >= 1, 'the taken-over ore must end up in the inventory');
  assert.ok(fixture.digs.some(point => point.join(',') === '0,16,-8'), 'the ore block itself must be mined');
  assert.equal(exited === null || exited.reason === 'complete', true,
    `expected a complete exit or still digging, got ${JSON.stringify(exited)}`);
});

test('a deep descend_blocked turns into a horizontal main tunnel instead of exiting', async () => {
  const blocked = [];
  let exited = null;
  let mainEntry = null;
  const fixture = branchFixture({
    surfaceY: 36, tod: 12000,
    // The blind stair lands on [0,20,-16]; every step down is bedrock, but sixteen descents put
    // the branch at iron depth, where a wall must be mined around rather than climbed out of.
    overrides: [['0,19,-17', 'bedrock'], ['1,19,-16', 'bedrock'], ['0,19,-15', 'bedrock'], ['-1,19,-16', 'bedrock']],
    onTrace(event, data, { abort }) {
      if (event === 'iron_branch_descend_blocked') blocked.push(data);
      if (event === 'iron_branch_exited') exited = data;
      if (event === 'iron_branch_advanced' && data.kind === 'main') {
        mainEntry = data.to;
        abort.abort();
      }
    },
  });
  await run(fixture, { deadlineMs: 30000 });
  assert.equal(blocked.length, 1, `expected one descend_blocked, got ${JSON.stringify(blocked)}`);
  assert.equal(blocked[0].switchTo, 'main');
  assert.equal(exited, null, `a deep blocked descent must not exit, got ${JSON.stringify(exited)}`);
  assert.equal(mainEntry?.[1], 20, `expected main mining at y=20, got ${JSON.stringify(mainEntry)}`);
});

test('a shallow dead-end stair is blocked so the next branch does not walk it again', async () => {
  let firstExit = null;
  let secondStarted = false;
  let revisited = false;
  const fixture = branchFixture({
    surfaceY: 30, tod: 12000,
    // Pre-dug stair (no cuts) north to [0,25,-5]; all four descent cells below it are bedrock.
    overrides: [
      ['0,29,-1', 'air'], ['0,30,-1', 'air'],
      ['0,28,-2', 'air'], ['0,29,-2', 'air'],
      ['0,27,-3', 'air'], ['0,28,-3', 'air'],
      ['0,26,-4', 'air'], ['0,27,-4', 'air'],
      ['0,25,-5', 'air'], ['0,26,-5', 'air'],
      ['0,24,-6', 'bedrock'], ['1,24,-5', 'bedrock'], ['0,24,-4', 'bedrock'], ['-1,24,-5', 'bedrock'],
    ],
    onTrace(event, data, { abort }) {
      if (event === 'iron_branch_started' && firstExit) secondStarted = true;
      if (event === 'iron_branch_exited' && !firstExit) firstExit = data;
      if (secondStarted && event === 'iron_branch_advanced'
        && data.to.join(',') === '0,25,-5') revisited = true;
      if (secondStarted && event === 'iron_branch_advanced' && data.to[1] <= 20) abort.abort();
      if (revisited) abort.abort();
    },
  });
  const t0 = Date.now();
  const clock = () => t0 + (Date.now() - t0) * 40;
  await run(fixture, { deadlineMs: 3000000, now: clock });
  assert.equal(firstExit?.reason, 'descend_blocked', `expected a descend_blocked exit, got ${JSON.stringify(firstExit)}`);
  assert.ok(secondStarted, 'expected a second branch after the quarantine');
  assert.equal(revisited, false, 'the recorded dead-end cells must block the same stair');
});

test('a branch exit with a lost path point releases the branch instead of stalling', async () => {
  let teleportedAt = null;
  let exitRequestedAt = null;
  let exitedAt = null;
  let exitReason = null;
  const fixture = branchFixture({
    // Daytime: after the teleport to open ground the night gate would otherwise divert into
    // shelter; this test owns the lost-path exit mechanics.
    surfaceY: 20, tod: 6000,
    onTrace(event, data, { abort, status }) {
      // Lose the pickaxe to start a tool exit, then move far away from the recorded path: the
      // exit must release the branch at once instead of wheeling through path_not_found.
      if (event === 'iron_branch_advanced' && data.kind === 'descend' && data.steps >= 5 && !teleportedAt) {
        teleportedAt = Date.now();
        fixture.inventory.stone_pickaxe = 0;
        status.pos = [40.5, 40, 40.5];
      }
      if (event === 'iron_branch_exit_requested') exitRequestedAt = Date.now();
      if (event === 'iron_branch_exited') {
        exitedAt = Date.now();
        exitReason = data.reason;
        abort.abort();
      }
    },
  });
  await run(fixture, { deadlineMs: 20000 });
  assert.ok(teleportedAt, 'expected a descent before the teleport');
  assert.equal(exitReason, 'tools');
  assert.ok(exitedAt && exitRequestedAt, 'expected the branch to exit after losing its path');
  assert.ok(exitedAt - exitRequestedAt < 5000,
    `the exit took ${exitedAt - exitRequestedAt}ms; it must not wait for the 90s stall timeout`);
});

test('a completed tool gate cancels a pending tool exit and mining continues', async () => {
  let cancelSeen = false;
  let exitSeen = false;
  let advancedAtCancel = null;
  let removed = false;
  const fixture = branchFixture({
    surfaceY: 20, tod: 6000,
    onTrace(event, data, { abort }) {
      // Five descents put the branch four cells below the surface: an exit has to walk a step,
      // so the in-place cancel is observable instead of finishing at the start cell instantly.
      if (event === 'iron_branch_advanced' && data.kind === 'descend' && data.steps >= 5 && !removed) {
        removed = true;
        fixture.inventory.stone_pickaxe = 0;
      }
      if (event === 'iron_branch_exit_requested' && data.reason === 'tools') {
        fixture.inventory.stone_pickaxe = 1;
      }
      if (event === 'iron_branch_exit_cancelled') { cancelSeen = true; advancedAtCancel = null; }
      if (event === 'iron_branch_exited') exitSeen = true;
      if (cancelSeen && event === 'iron_branch_advanced') advancedAtCancel = (advancedAtCancel ?? 0) + 1;
      if (cancelSeen && advancedAtCancel >= 2) abort.abort();
    },
  });
  await run(fixture, { deadlineMs: 20000 });
  assert.ok(cancelSeen, 'expected the tool exit to be cancelled once the pickaxe is back');
  assert.equal(exitSeen, false, 'the branch must not climb back to the surface');
  assert.ok((advancedAtCancel ?? 0) >= 2, `expected mining to continue, got ${advancedAtCancel} steps`);
});

test('walkBranchExit reconnects 2-step displacement via moveSegment without doomed walkIron path_not_found', async () => {
  let displaced = false;
  let exitRequestedPos = null;
  let exitReason = null;
  let exited = false;
  const navErrors = [];
  const fixture = branchFixture({
    surfaceY: 20, tod: 6000,
    onTrace(event, data, { abort, status }) {
      if (event === 'iron_branch_advanced' && data.kind === 'descend' && data.steps >= 5 && !displaced) {
        displaced = true;
        // Drop pickaxe to trigger a tools exit, and displace the player 2 stair steps down off the path
        // (keeping the recorded steps air-walkable so moveSegment can climb back).
        const [tx, ty, tz] = data.to;
        fixture.blocks.set(fixture.key([tx + 1, ty - 1, tz]), 'air');
        fixture.blocks.set(fixture.key([tx + 1, ty, tz]), 'air');
        fixture.blocks.set(fixture.key([tx + 2, ty - 2, tz]), 'air');
        fixture.blocks.set(fixture.key([tx + 2, ty - 1, tz]), 'air');
        fixture.inventory.stone_pickaxe = 0;
        status.pos = [tx + 2.5, ty - 2, tz + 0.5];
      }
      if (event === 'iron_branch_exit_requested' && data.reason === 'tools') {
        exitRequestedPos = [...data.pos];
      }
      if (exitRequestedPos && event === 'navigation_step' && data.failure === 'path_not_found' && data.blockReads === 0) {
        navErrors.push(data);
      }
      if (event === 'iron_branch_exited') {
        exitReason = data.reason;
        exited = true;
        abort.abort();
      }
    },
  });
  await run(fixture, { deadlineMs: 20000 });
  assert.ok(displaced, 'expected 2-step displacement during descent');
  assert.ok(exitRequestedPos && exitRequestedPos[0] >= 2,
    `expected tools exit to start from displaced off-path pos, got ${JSON.stringify(exitRequestedPos)}`);
  assert.equal(exitReason, 'tools');
  assert.ok(exited, 'expected branch to finish exiting to surface');
  assert.equal(navErrors.length, 0, `expected zero doomed 0-read walkIron path_not_found errors, got ${JSON.stringify(navErrors)}`);
});

test('tools branch exit completes even if a distant surface crafting table is within 48 blocks 3D distance', async () => {
  // Place a crafting_table at surfaceY=20 ([28, 20, 0]) and descend deep enough that 3D distance
  // crosses around 48 blocks while |dy| > 16; once tools exit starts, it must complete to the surface.
  let triggered = false;
  let exited = false;
  let exitReason = null;
  const fixture = branchFixture({
    surfaceY: 40, tod: 6000,
    overrides: [['28,40,0', 'crafting_table'], ['28,41,0', 'air']],
    onTrace(event, data, { abort }) {
      if (event === 'iron_branch_advanced' && data.kind === 'descend' && data.steps >= 22 && !triggered) {
        triggered = true;
        fixture.inventory.stone_pickaxe = 0;
        fixture.inventory.crafting_table = 0;
      }
      if (event === 'iron_branch_exited') {
        exited = true;
        exitReason = data.reason;
        abort.abort();
      }
    },
  });
  await run(fixture, { deadlineMs: 30000 });
  assert.ok(triggered, 'expected descent before triggering tools exit');
  assert.equal(exitReason, 'tools');
  assert.ok(exited, 'expected tools exit to complete all the way to the surface');
});

test('a proven failed descend edge is shared by an adjacent branch for 300 s', async () => {
  const { descendEdgeKey, descendEdgeActive } = await loadController();
  const edges = new Map();
  const from = [4, 40, 4];
  const blocked = [5, 39, 4];
  edges.set(descendEdgeKey(from, blocked), 1000 + 300000);
  assert.equal(descendEdgeActive(edges, from, blocked, 1000), true);
  assert.equal(descendEdgeActive(edges, from, blocked, 1000 + 300000), false);
  assert.equal(descendEdgeActive(edges, from, [5, 39, 5], 1000), false,
    'the other three directions at the same stand stay open');
  // A second branch at the same stand uses the same edge key, so an adjacent ore cannot retry it.
  const adjacentFrom = [4, 40, 4];
  assert.equal(descendEdgeKey(adjacentFrom, blocked), descendEdgeKey(from, blocked));
});

test('a blocked ore keeps one acquisition while its stand and reads stay unchanged', async () => {
  const acquired = [], blocked = [];
  const fixture = branchFixture({
    surfaceY: 35, tod: 12000, pos: [136.5, 35, 10.5],
    ores: [{ name: 'coal_ore', pos: [135, 31, 9], dist: 12 }],
    // Bedrock above the ore cannot be cut by the tunnel, so the blocked ray stays unchanged.
    overrides: [['135,32,9', 'bedrock']],
    onTrace(event, data, { abort }) {
      if (event === 'iron_branch_target_acquired') acquired.push(data);
      if (event === 'iron_branch_target_blocked') {
        blocked.push(data);
        setTimeout(() => abort.abort(), 1400);
      }
    },
  });
  await run(fixture, { deadlineMs: 6000, task: { target: { item: 'coal', quantity: 1 }, goal: {} } });
  assert.ok(blocked.length >= 1, JSON.stringify(fixture.events.map(({ event, data }) =>
    [event, data?.pos ?? data?.to ?? data?.reason ?? data?.phase ?? data?.item])));
  assert.deepEqual(blocked[0].occluder, [135, 32, 9]);
  assert.equal(blocked[0].occluderRead, 'bedrock');
  assert.equal(acquired.length, 1, `an unchanged blocked sighting must not re-acquire: ${JSON.stringify(acquired)}`);
  assert.ok(!fixture.digs.some(point => point.join(',') === '135,31,9'),
    'the blocked ore must not be cut through the tunnel');
  assert.ok(fixture.digs.length >= 1, 'the tunnel must keep advancing');
});

test('clearing the blocking block re-acquires and mines the ore', async () => {
  const acquired = [], blocked = [];
  const fixture = branchFixture({
    surfaceY: 35, tod: 12000, pos: [136.5, 35, 10.5],
    ores: [{ name: 'coal_ore', pos: [135, 31, 9], dist: 12 }],
    overrides: [['135,32,9', 'diorite']],
    onTrace(event, data, { abort }) {
      if (event === 'iron_branch_target_acquired') acquired.push(data);
      if (event === 'iron_branch_target_blocked') {
        blocked.push(data);
        // The test removes the ray blocker; the next validation must re-acquire from the same
        // area instead of waiting for a sighting cooldown.
        fixture.blocks.set('135,32,9', 'air');
      }
      if ((fixture.inventory.coal ?? 0) >= 1) abort.abort();
    },
  });
  await run(fixture, { deadlineMs: 12000, task: { target: { item: 'coal', quantity: 1 }, goal: {} } });
  assert.ok(blocked.length >= 1, JSON.stringify(fixture.events.map(({ event, data }) =>
    [event, data?.pos ?? data?.to ?? data?.reason ?? data?.phase ?? data?.item])));
  assert.ok(acquired.length >= 2, `clearing the occluder must allow re-acquisition: ${JSON.stringify(acquired)}`);
  assert.ok(fixture.digs.some(point => point.join(',') === '135,32,9')
    || fixture.digs.some(point => point.join(',') === '135,31,9'),
  'the ore or its blocker must be mined after the ray clears');
  assert.ok((fixture.inventory.coal ?? 0) >= 1, 'the acquired ore must end up in the inventory');
});

// The online run mined [109,-11,-82] from [109,-11,-83], the pickup pulled the body to
// [108,-11,-83], and the same turn still generated four directions from the old cell.
function diamondPickupFixture(onTrace) {
  const ore = [109, -11, -82];
  return branchFixture({
    surfaceY: 20, tod: 12000, pos: [109.5, 20, -114.5],
    overrides: [
      // The descent lands on the east cell; the west cell is the displaced rejoin stand.
      ['109,-11,-83', 'air'], ['109,-10,-83', 'air'],
      ['108,-11,-83', 'air'], ['108,-10,-83', 'air'],
    ],
    stock: { iron_pickaxe: 2 },
    stacks: [{ name: 'iron_pickaxe', count: 1, durability_used: 0 },
      { name: 'iron_pickaxe', count: 1, durability_used: 0 }],
    ores: [{ name: 'deepslate_diamond_ore', pos: ore, dist: 40 }],
    onDig(point, name, { status }) {
      if (point.join(',') === ore.join(',')) status.pos = [108.5, -11, -82.5];
    },
    onTrace,
  });
}

test('a pickup that moves the body ends the turn instead of blacklisting the old stand', async () => {
  const { ironCell, ironCenter } = await loadExpedition();
  const stand = [109, -11, -83];
  const ore = [109, -11, -82];
  let mined = null;
  let exit = null;
  let advanced = 0;
  const fixture = diamondPickupFixture((event, data, { abort }) => {
    if (event === 'iron_branch_target_mined') mined = data;
    if (event === 'iron_branch_exit_requested') { exit = data; abort.abort(); }
    if (mined && event === 'iron_branch_advanced') { advanced++; abort.abort(); }
  });
  assert.deepEqual(ironCell(ironCenter(stand)), stand, 'the stand center must round back to its cell');
  assert.deepEqual([ore[0] - stand[0], ore[2] - stand[2]], [0, 1], 'the ore must be the south neighbour');
  assert.equal(fixture.blockAt(stand), 'air');
  assert.equal(fixture.blockAt([109, -10, -83]), 'air');
  await run(fixture, { task: { target: { item: 'diamond', quantity: 3 }, goal: {} }, deadlineMs: 30000 });
  assert.equal(mined?.gained, 1, `expected one mined diamond: ${JSON.stringify(mined)}`);
  assert.equal(exit, null, `a pickup displacement must not exit the branch: ${JSON.stringify(exit)}`);
  assert.ok(advanced >= 1, 'the branch must resume from the re-verified stand');
});

test('a pickup that completes the target still exits as complete in the same turn', async () => {
  let mined = null;
  let exit = null;
  const fixture = diamondPickupFixture((event, data, { abort }) => {
    if (event === 'iron_branch_target_mined') mined = data;
    if (event === 'iron_branch_exit_requested') { exit = data; abort.abort(); }
  });
  fixture.inventory.diamond = 2;
  await run(fixture, { task: { target: { item: 'diamond', quantity: 3 }, goal: {} }, deadlineMs: 30000 });
  assert.equal(mined?.gained, 1, `expected the third diamond to be mined: ${JSON.stringify(mined)}`);
  assert.equal(exit?.reason, 'complete', `expected a complete exit, got ${JSON.stringify(exit)}`);
});

// A blind fishbone would open a side tunnel at every third main step; the sighting keeps this
// branch on its target headings so only the final dead end matters. The target sits at the same
// layer as the tunnel, so the failed direction cannot reset the branch to a fresh descent.
function junctionFixture({ blockSides = [1, 2, 3, 4], onBacktrack } = {}) {
  const overrides = [
    // Dead end at [0,16,-15]: only the path back to +z stays walkable.
    ['0,15,-16', 'air'], ['0,16,-16', 'air'], ['0,17,-16', 'air'],
    ['1,15,-15', 'air'], ['1,16,-15', 'air'], ['1,17,-15', 'air'],
    ['-1,15,-15', 'air'], ['-1,16,-15', 'air'], ['-1,17,-15', 'air'],
  ];
  // Candidate junctions are the four stands before the end: -14, -13, -12 and -11.
  for (const back of blockSides) {
    const z = -15 + back;
    // Air gaps keep the neighbouring tunnel cut legal; water next to a dug cell makes
    // canClearNavigationBlock reject the *tunnel* step too.
    overrides.push(['1,15,' + z, 'air'], ['1,16,' + z, 'air'], ['1,17,' + z, 'air'],
      ['-1,15,' + z, 'air'], ['-1,16,' + z, 'air'], ['-1,17,' + z, 'air']);
  }
  // The intended junction [0,16,-13] keeps only its east side; the west side stays a gap so
  // the single proven side step is deterministic.
  if (!blockSides.includes(2)) {
    overrides.push(['-1,15,-13', 'air'], ['-1,16,-13', 'air'], ['-1,17,-13', 'air']);
  }
  return branchFixture({
    surfaceY: 26, tod: 12000, pos: [0.5, 26, 0.5], overrides,
    ores: [{ name: 'iron_ore', pos: [0, 15, -30], dist: 40 }],
    onTrace(event, data, extra) {
      if (event === 'iron_branch_backtrack') onBacktrack?.(data, extra);
    },
  });
}

test('a blocked main tunnel backtracks to a walked junction and digs a new side route', async () => {
  const backtracks = [];
  const backs = [];
  const mains = [];
  const exits = [];
  const fixture = junctionFixture({ blockSides: [1], onBacktrack(data) { backtracks.push(data); } });
  const baseTrace = fixture.trace;
  fixture.trace = (event, data, extra) => {
    if (event === 'iron_branch_advanced' && data.kind === 'back') backs.push(data);
    if (event === 'iron_branch_advanced' && data.kind === 'main'
      && data.to?.join(',') === '1,16,-13') mains.push(data);
    if (event === 'iron_branch_exit_requested') exits.push(data);
    baseTrace(event, data, extra);
    if (mains.length) fixture.abort.abort();
  };
  await run(fixture, { deadlineMs: 30000 });
  assert.equal(backtracks.length, 1, JSON.stringify(backtracks));
  assert.deepEqual(backtracks[0].from, [0, 16, -15]);
  assert.deepEqual(backtracks[0].junction, [0, 16, -13]);
  assert.equal(backtracks[0].edges, 2);
  assert.deepEqual(backtracks[0].abandoned, [0, 16, -14]);
  assert.ok(backs.some(data => data.pos.join(',') === '0,16,-13'),
    `expected the walk back to reach the junction: ${JSON.stringify(backs)}`);
  assert.ok(mains.some(data => data.to.join(',') === '1,16,-13'),
    `expected a new side step at the junction: ${JSON.stringify(mains)}`);
  assert.deepEqual(exits, []);
});

test('four dead junctions still exit the branch exactly once', async () => {
  const backtracks = [];
  const exits = [];
  const fixture = junctionFixture({ blockSides: [1, 2, 3, 4],
    onBacktrack(data) { backtracks.push(data); } });
  const baseTrace = fixture.trace;
  fixture.trace = (event, data, extra) => {
    if (event === 'iron_branch_exit_requested') exits.push(data);
    baseTrace(event, data, extra);
    if (exits.length) fixture.abort.abort();
  };
  await run(fixture, { deadlineMs: 30000 });
  assert.deepEqual(backtracks, []);
  assert.equal(exits.length, 1, JSON.stringify(exits));
  assert.equal(exits[0].reason, 'main_blocked');
});

test('a junction backtrack that cannot walk back requests the exit after six failures', async () => {
  let failed = null;
  const exits = [];
  const fixture = junctionFixture({ blockSides: [1], onBacktrack() {
    // The tunnel behind the body closes: every step toward the junction fails.
    fixture.blocks.set('0,16,-14', 'stone');
    fixture.blocks.set('0,17,-14', 'stone');
  } });
  const baseTrace = fixture.trace;
  fixture.trace = (event, data, extra) => {
    if (event === 'iron_branch_backtrack_failed') failed = data;
    if (event === 'iron_branch_exit_requested') exits.push(data);
    baseTrace(event, data, extra);
    if (exits.length) fixture.abort.abort();
  };
  await run(fixture, { deadlineMs: 30000 });
  assert.ok(failed, 'expected six fruitless back steps to give up');
  assert.equal(failed.failures, 6);
  assert.equal(exits.length, 1, JSON.stringify(exits));
  assert.equal(exits[0].reason, 'main_blocked');
});

test('a body displaced while walking back re-confirms its path cell before continuing', async () => {
  const backs = [];
  const mains = [];
  const fixture = junctionFixture({ blockSides: [1], onBacktrack(data, { status }) {
    // A handoff displaced the body within the back route, between the dead end and its junction.
    status.pos = [0.5, 16, -13.5];
  } });
  const baseTrace = fixture.trace;
  fixture.trace = (event, data, extra) => {
    if (event === 'iron_branch_advanced' && data.kind === 'back') backs.push(data);
    if (event === 'iron_branch_advanced' && data.kind === 'main'
      && data.to?.join(',') === '1,16,-13') mains.push(data);
    baseTrace(event, data, extra);
    if (mains.length) fixture.abort.abort();
  };
  await run(fixture, { deadlineMs: 30000 });
  assert.ok(backs.some(data => data.pos.join(',') === '0,16,-13'),
    `expected the junction to be re-confirmed after displacement: ${JSON.stringify(backs)}`);
  assert.ok(mains.some(data => data.to.join(',') === '1,16,-13'), JSON.stringify(mains));
});