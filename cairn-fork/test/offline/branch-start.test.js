import assert from 'node:assert/strict';
import test from 'node:test';

const loadController = () => import('../../src/competition/task-engine/async-controller.js');

const stoneKit = { stone_pickaxe: 1, stone_sword: 1, stone_shovel: 1, stone_axe: 1 };
const key = pos => pos.map(Math.floor).join(',');

// Canopy start: the agent stands on leaves at y=79 with the ground far below. `tree` controls
// whether the start column has a trunk/leaf pile to drop through.
function canopyFixture({ tree = true, headBlocked = false, padNeighbour = false } = {}) {
  const status = { alive: true, ready: true, on_ground: true, in_water: false, busy: null,
    dimension: 'overworld', pos: [0.5, 79, 0.5], time_of_day: 6000, health: 20, food: 20 };
  const inventory = { ...stoneKit, crafting_table: 1, cooked_beef: 8, torch: 8 };
  const placed = new Map();
  const events = [];
  const digs = [];
  const moves = [];
  const abort = new AbortController();
  const blockAt = pos => {
    const at = key(pos);
    if (placed.has(at)) return placed.get(at);
    const [x, y, z] = pos;
    if (y === 79 && x === 0 && z === 0) return 'air';
    if (headBlocked && y === 80 && x === 0 && z === 0) return 'stone';
    if (!headBlocked && y === 80 && x === 0 && z === 0) return 'air';
    if (tree && y === 78 && Math.abs(x) <= 1 && Math.abs(z) <= 1) return 'oak_leaves';
    if (tree) {
      if (x === 0 && z === 0 && y >= 73 && y <= 77) return 'air';
      if (x === 0 && z === 0 && y === 72) return 'stone';
    }
    if (!tree && x === 0 && z === 0 && y === 78) return 'stone';
    if (padNeighbour && x === 1 && z === 0 && (y === 78 || y === 79 || y === 80)) {
      return y === 78 ? 'stone' : 'air';
    }
    return 'bedrock';
  };
  const block = pos => ({ name: blockAt(pos), diggable: blockAt(pos) !== 'bedrock' });
  const clear = pos => ['air', 'cave_air'].includes(blockAt(pos));
  const descend = () => {
    const [x, y, z] = status.pos.map(Math.floor);
    for (let offset = 1; offset <= 12; offset++) {
      const below = [x, y - offset, z];
      if (!clear(below)) {
        status.pos = [status.pos[0], below[1] + 1, status.pos[2]];
        return;
      }
    }
  };
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(inventory).filter(([, count]) => count > 0)
      .map(([name, count]) => ({ name, count })) };
    if (route === 'events') return { events: [], last_seq: 1 };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return block(body.pos);
    if (route === 'move_to') {
      moves.push([body.x, body.y, body.z]);
      const target = [Math.floor(body.x), Math.round(body.y), Math.floor(body.z)];
      if (clear(target) && clear([target[0], target[1] + 1, target[2]]) && !clear([target[0], target[1] - 1, target[2]])) {
        status.pos = [target[0] + 0.5, target[1], target[2] + 0.5];
        return {};
      }
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    if (route === 'dig') {
      const point = (body.pos ?? [body.x, body.y, body.z]).map(Math.floor);
      digs.push(point);
      placed.set(key(point), 'air');
      const [px, , pz] = status.pos.map(Math.floor);
      if (point[0] === px && point[2] === pz && point[1] === Math.floor(status.pos[1]) - 1) descend();
      return {};
    }
    if (route === 'place') {
      placed.set(key([body.x, body.y, body.z]), body.item);
      inventory[body.item] = (inventory[body.item] ?? 0) - 1;
      return {};
    }
    if (route === 'control') {
      if (body.jump && body.yaw === undefined) {
        status.pos = [status.pos[0], Math.floor(status.pos[1]) + 1, status.pos[2]];
        return {};
      }
      const [x, y, z] = status.pos.map(Math.floor);
      const xx = x - Math.round(Math.sin(body.yaw ?? 0));
      const zz = z - Math.round(Math.cos(body.yaw ?? 0));
      for (const dy of body.jump ? [1, 0, -1] : [0, -1]) {
        if (clear([xx, y + dy, zz]) && clear([xx, y + dy + 1, zz]) && !clear([xx, y + dy - 1, zz])) {
          status.pos = [xx + 0.5, y + dy, zz + 0.5];
          break;
        }
      }
      return {};
    }
    if (route === 'posture' || route === 'stop' || route === 'chat') return {};
    throw new Error('unexpected route ' + route);
  } };
  return { client, status, inventory, events, digs, moves, abort,
    trace: (event, data) => events.push([event, data]) };
}

function gravelPitFixture({ pos, overrides = [], defaultBlock, items = null }) {
  const status = { alive: true, ready: true, on_ground: true, in_water: false, busy: null,
    dimension: 'overworld', pos: [...pos], time_of_day: 6000, health: 20, food: 20 };
  const inventory = { ...stoneKit, crafting_table: 1, cooked_beef: 8, torch: 8 };
  const blocks = new Map(overrides);
  const events = [];
  const digs = [];
  const moves = [];
  const abort = new AbortController();
  const blockAt = point => blocks.get(key(point)) ?? defaultBlock(point);
  const clear = point => ['air', 'cave_air'].includes(blockAt(point));
  const fixture = {
    status,
    inventory,
    events,
    digs,
    moves,
    abort,
    getBlockCalls: 0,
    blockAt,
    trace: (event, data) => events.push([event, data]),
  };
  fixture.client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: items ?? Object.entries(inventory).filter(([, count]) => count > 0)
      .map(([name, count]) => ({ name, count })) };
    if (route === 'events') return { events: [], last_seq: 1 };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') {
      fixture.getBlockCalls++;
      const name = blockAt(body.pos);
      return { name, diggable: name !== 'air' && name !== 'cave_air' && name !== 'bedrock', properties: {} };
    }
    if (route === 'move_to') {
      moves.push([body.x, body.y, body.z]);
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    if (route === 'dig') {
      const point = (body.pos ?? [body.x, body.y, body.z]).map(Math.floor);
      digs.push(point);
      blocks.set(key(point), 'air');
      return {};
    }
    if (route === 'place') {
      blocks.set(key([body.x, body.y, body.z]), body.item);
      inventory[body.item] = (inventory[body.item] ?? 0) - 1;
      return {};
    }
    if (route === 'control') {
      const [x, y, z] = status.pos.map(Math.floor);
      if (body.forward === false) {
        if (body.jump && clear([x, y + 1, z]) && clear([x, y + 2, z]) && !clear([x, y - 1, z])) {
          status.pos = [status.pos[0], y + 1, status.pos[2]];
        }
        return {};
      }
      const xx = x - Math.round(Math.sin(body.yaw ?? 0));
      const zz = z - Math.round(Math.cos(body.yaw ?? 0));
      for (const dy of body.jump ? [1, 0, -1] : [0, -1]) {
        const ceilingOk = dy > 0 ? clear([x, y + 2, z]) : dy < 0 ? clear([xx, y + 1, zz]) : true;
        if (ceilingOk && clear([xx, y + dy, zz]) && clear([xx, y + dy + 1, zz]) && !clear([xx, y + dy - 1, zz])) {
          status.pos = [xx + 0.5, y + dy, zz + 0.5];
          break;
        }
      }
      return {};
    }
    if (route === 'posture' || route === 'stop' || route === 'chat') return {};
    throw new Error('unexpected route ' + route);
  } };
  return fixture;
}

const run = (fixture, { deadlineMs = 8000, now = Date.now, task = null } = {}) =>
  loadController().then(({ runAsyncAchievementController }) => runAsyncAchievementController({
    client: fixture.client,
    task: task ?? { target: { item: 'raw_iron', quantity: 3 }, goal: {} },
    scope: { worldId: 'branch-start', sessionId: 'fixture' },
    signal: fixture.abort.signal,
    budget: { deadlineAt: now() + deadlineMs },
    now,
    jev: {},
    trace: fixture.trace,
  }));

test('a blocked canopy descent drops through the tree instead of reopening the same branch', async () => {
  const fixture = canopyFixture();
  const original = fixture.trace;
  fixture.trace = (event, data) => {
    original(event, data);
    if (event === 'tree_pillar_descended') fixture.abort.abort();
  };
  await run(fixture);
  const events = fixture.events;
  const started = events.filter(([event]) => event === 'iron_branch_started');
  const exited = events.find(([event]) => event === 'iron_branch_exited');

  assert.equal(started.length, 1, JSON.stringify(started.map(([, data]) => data)));
  assert.ok(exited, 'the branch must exit after a blocked descent');
  assert.equal(exited[1].reason, 'descend_blocked');
  assert.ok(events.some(([event]) => event === 'tree_pillar_descended'),
    JSON.stringify(events.map(([event]) => event).slice(-20)));
  assert.equal(Math.round(fixture.status.pos[1]), 73, 'the agent drops to the ground under the canopy');
});

test('a starting cell without a descendable floor is quarantined for a minute', async () => {
  const fixture = canopyFixture({ tree: false });
  const original = fixture.trace;
  fixture.trace = (event, data) => {
    original(event, data);
    if (event === 'iron_branch_cell_blocked') fixture.abort.abort();
  };
  await run(fixture);
  const events = fixture.events;
  const started = events.filter(([event]) => event === 'iron_branch_started');
  const blocked = events.find(([event]) => event === 'iron_branch_cell_blocked');

  assert.equal(started.length, 1, 'only the first attempt may start');
  assert.ok(blocked, JSON.stringify(events.map(([event]) => event).slice(-20)));
  assert.deepEqual(blocked[1].cell, [0, 79, 0]);
  assert.ok(blocked[1].until >= 60000, `blocked until ${blocked[1].until}`);
  assert.ok(!events.some(([event]) => event === 'tree_pillar_descended'));
});

test('the quarantined cell is retried after the block expires', async () => {
  let t0 = Date.now();
  const now = () => t0 + (Date.now() - t0) * 40;
  const fixture = canopyFixture({ tree: false });
  const original = fixture.trace;
  let starts = 0;
  fixture.trace = (event, data) => {
    original(event, data);
    if (event === 'iron_branch_started' && ++starts >= 2) fixture.abort.abort();
  };
  t0 = now();
  await run(fixture, { now, deadlineMs: 120000 });
  const events = fixture.events;
  assert.equal(starts, 2, JSON.stringify(events.map(([event, data]) => [event, data?.reason ?? data?.cell]).slice(-25)));
  assert.ok(events.some(([event]) => event === 'iron_branch_cell_blocked'));
});

test('a blocked descent quarantines its start patch even when a stand is available', async () => {
  // The online run walked one cell sideways and reopened the same surface cell every 30 s, so a
  // successful stand step must not cancel the quarantine.
  const fixture = canopyFixture({ tree: false, padNeighbour: true });
  const original = fixture.trace;
  fixture.trace = (event, data) => {
    original(event, data);
    if (event === 'iron_branch_cell_blocked') fixture.abort.abort();
  };
  await run(fixture);
  const events = fixture.events;
  const blocked = events.find(([event]) => event === 'iron_branch_cell_blocked');

  assert.equal(events.filter(([event]) => event === 'iron_branch_started').length, 1);
  assert.ok(blocked, JSON.stringify(events.map(([event]) => event).slice(-20)));
  assert.deepEqual(blocked[1].cell, [0, 79, 0]);
  assert.equal(blocked[1].radius, 1);
});

test('a starting cell whose head is blocked walks to a dry stand instead of branching', async () => {
  const fixture = canopyFixture({ tree: false, headBlocked: true, padNeighbour: true });
  const original = fixture.trace;
  fixture.trace = (event, data) => {
    original(event, data);
    if (event === 'navigation_step') fixture.abort.abort();
  };
  await run(fixture);
  const events = fixture.events;
  assert.ok(!events.some(([event]) => event === 'iron_branch_started'),
    JSON.stringify(events.map(([event]) => event).slice(-20)));
  assert.ok(fixture.moves.length >= 1, 'the agent must step toward a dry stand');
});

test('a gravel-supported pit with a stable stone neighbour starts a branch and descends into stone', async () => {
  const fixture = gravelPitFixture({
    pos: [52.6, 50, -101.5],
    overrides: [
      ['52,49,-102', 'gravel'], ['52,50,-102', 'air'], ['52,51,-102', 'air'], ['52,52,-102', 'air'],
      ['51,48,-102', 'stone'], ['51,49,-102', 'gravel'], ['51,50,-102', 'gravel'], ['51,51,-102', 'air'], ['51,52,-102', 'stone'],
      ['52,48,-103', 'gravel'], ['52,49,-103', 'gravel'], ['52,50,-103', 'gravel'], ['52,51,-103', 'air'], ['52,52,-103', 'air'],
      ['52,48,-101', 'andesite'], ['52,49,-101', 'stone'], ['52,50,-101', 'stone'], ['52,51,-101', 'stone'], ['52,52,-101', 'stone'],
      ['53,48,-102', 'stone'], ['53,49,-102', 'stone'], ['53,50,-102', 'gravel'], ['53,51,-102', 'stone'], ['53,52,-102', 'air'],
    ],
    defaultBlock: ([, y]) => (y <= 52 ? 'stone' : 'air'),
  });
  const original = fixture.trace;
  fixture.trace = (event, data) => {
    original(event, data);
    if (event === 'iron_branch_advanced' && data?.kind === 'descend') fixture.abort.abort();
  };
  await run(fixture, { deadlineMs: 6000 });
  const events = fixture.events;
  assert.ok(events.some(([event]) => event === 'iron_branch_started'),
    'expected iron_branch_started from the gravel stand');
  assert.ok(events.some(([event, data]) => event === 'iron_branch_advanced' && data?.kind === 'descend'),
    'expected a descend step off gravel into stone');
  assert.ok(Math.round(fixture.status.pos[1]) < 50,
    `expected agent to descend below y=50, got ${JSON.stringify(fixture.status.pos)}`);
  assert.ok(!events.some(([event]) => event === 'iron_branch_cell_blocked'));
});

test('an all-gravel pocket blocked on all four descents climbs out onto dry stone instead of stalling', async () => {
  const fixture = gravelPitFixture({
    pos: [0.5, 50, 0.5],
    defaultBlock([x, y, z]) {
      if (z <= -2) return y <= 50 ? 'stone' : 'air';
      if (x === 0 && z === 0) return y <= 49 ? 'gravel' : 'air';
      if (x === 0 && z === -1) return y <= 50 ? 'gravel' : 'air';
      return y <= 52 ? 'gravel' : 'air';
    },
  });
  const original = fixture.trace;
  fixture.trace = (event, data) => {
    original(event, data);
    const cell = [Math.floor(fixture.status.pos[0]), Math.round(fixture.status.pos[1]), Math.floor(fixture.status.pos[2])];
    if (fixture.blockAt([cell[0], cell[1] - 1, cell[2]]) === 'stone'
      && Math.hypot(fixture.status.pos[0] - 0.5, fixture.status.pos[2] - 0.5) >= 1.8) {
      fixture.abort.abort();
    }
  };
  await run(fixture, { deadlineMs: 6000 });
  const cell = [Math.floor(fixture.status.pos[0]), Math.round(fixture.status.pos[1]), Math.floor(fixture.status.pos[2])];
  assert.ok(Math.hypot(fixture.status.pos[0] - 0.5, fixture.status.pos[2] - 0.5) >= 1.8,
    `expected agent to climb out of gravel pocket, stayed at ${JSON.stringify(fixture.status.pos)}`);
  assert.equal(fixture.blockAt([cell[0], cell[1] - 1, cell[2]]), 'stone');
});

test('a boxed-in exploreIron station backs off instead of flooding get_block at 10 Hz', async () => {
  const fixture = canopyFixture({ tree: false });
  const originalCall = fixture.client.call.bind(fixture.client);
  let blocked = false;
  let getBlockAfterBlock = 0;
  let obsAfterBlock = 0;
  fixture.client.call = (route, body) => {
    if (blocked && route === 'get_block') getBlockAfterBlock++;
    return originalCall(route, body);
  };
  const originalTrace = fixture.trace;
  fixture.trace = (event, data) => {
    originalTrace(event, data);
    if (event === 'iron_branch_cell_blocked') blocked = true;
    else if (blocked && event === 'iron_terrain_observation') obsAfterBlock++;
  };
  await run(fixture, { deadlineMs: 1500 });
  assert.ok(blocked, 'expected iron_branch_cell_blocked');
  assert.ok(getBlockAfterBlock <= 60,
    `expected <= 60 get_block calls after block, got ${getBlockAfterBlock}`);
  assert.ok(obsAfterBlock <= 8,
    `expected <= 8 terrain observations after block, got ${obsAfterBlock}`);
});

// random-1 (40 m night run): the two stands (60,44,-81) and (60,45,-82) are one block apart
// vertically, so the horizontal-only 3x3 quarantine left the upper step open and the branch
// reopened it every 30 s cooldown-until the whole session was gone. The upper step is a dry
// stone stand; its descent back into the lower gravel stand is not a legal step, and every other
// descent below both stands is bedrock.
test('a blocked descent quarantines the step above it and abandons the pocket after three failures', async () => {
  const fixture = gravelPitFixture({
    pos: [0.5, 44, 0.5],
    overrides: [
      ['0,44,0', 'air'],
      ['0,43,0', 'gravel'],
      ['0,44,-1', 'stone'],
    ],
    defaultBlock: ([, y]) => (y <= 44 ? 'bedrock' : 'air'),
  });
  const startedAt = Date.now();
  const clock = () => startedAt + (Date.now() - startedAt) * 40;
  let firstBlockCell = null;
  let firstBlockUntil = null;
  const starts = [];
  const earlyStarts = [];
  let abandoned = false;
  const original = fixture.trace;
  fixture.trace = (event, data) => {
    original(event, data);
    if (event === 'iron_branch_cell_blocked' && firstBlockUntil === null) {
      firstBlockCell = data.cell;
      firstBlockUntil = data.until;
    }
    if (event === 'iron_branch_started') {
      starts.push(data.pos);
      const insideBox = firstBlockCell && data.pos.every((value, axis) =>
        Math.abs(value - firstBlockCell[axis]) <= 1);
      if (insideBox && clock() < firstBlockUntil) earlyStarts.push([data.pos, clock()]);
    }
    if (event === 'iron_branch_area_abandoned') { abandoned = true; fixture.abort.abort(); }
    if (Date.now() - startedAt > 25000) fixture.abort.abort();
  };
  await run(fixture, { deadlineMs: 320000, now: clock });
  assert.ok(firstBlockUntil !== null, 'the first descend_blocked must quarantine its start patch');
  assert.deepEqual(earlyStarts, [],
    `a stand inside the 3D quarantine must not reopen a branch before it expires: ${JSON.stringify(earlyStarts)}`);
  assert.ok(starts.length >= 2 && starts.length <= 5,
    `three zero-step blocks then abandon; got ${starts.length} starts at ${JSON.stringify(starts)}`);
  assert.ok(abandoned, 'three consecutive zero-step descend blocks must abandon the pocket');
});

test('a diamond goal starts a Y=-59 fishbone branch from the surface', async () => {
  const fixture = gravelPitFixture({
    pos: [0.5, 70, 0.5],
    overrides: [
      ['0,70,0', 'air'], ['0,71,0', 'air'], ['0,69,0', 'stone'],
      ['1,70,0', 'air'], ['1,71,0', 'air'], ['1,69,0', 'stone'],
    ],
    defaultBlock: ([, y]) => (y <= 70 ? 'stone' : 'air'),
  });
  Object.assign(fixture.inventory, { iron_pickaxe: 1, iron_ingot: 3, oak_log: 2, stick: 2 });
  let started = null;
  let deepSupply = false;
  const original = fixture.trace;
  fixture.trace = (event, data) => {
    original(event, data);
    if (event === 'iron_branch_deep_supply_required') deepSupply = true;
    if (event === 'iron_branch_started') {
      started = data;
      fixture.abort.abort();
    }
  };
  await run(fixture, { deadlineMs: 6000,
    task: { target: { item: 'diamond', quantity: 4 }, goal: {} } });
  assert.ok(started, JSON.stringify(fixture.events.map(([event]) => event).slice(-20)));
  assert.equal(started.item, 'diamond');
  assert.equal(started.y, -59, 'the branch target must be the diamond layer');
  assert.equal(deepSupply, false, 'the spare pickaxe + ingots + wood budget is satisfied');
});

test('a single fresh iron pickaxe starts the Y=-59 diamond branch', async () => {
  const fixture = gravelPitFixture({
    pos: [0.5, 70, 0.5],
    overrides: [
      ['0,70,0', 'air'], ['0,71,0', 'air'], ['0,69,0', 'stone'],
      ['1,70,0', 'air'], ['1,71,0', 'air'], ['1,69,0', 'stone'],
    ],
    defaultBlock: ([, y]) => (y <= 70 ? 'stone' : 'air'),
  });
  // 250 fresh uses are above the 120-use descent floor.
  fixture.inventory.iron_pickaxe = 1;
  delete fixture.inventory.crafting_table;
  const starts = [];
  const original = fixture.trace;
  fixture.trace = (event, data) => {
    original(event, data);
    if (event === 'iron_branch_started') starts.push(data);
  };
  await run(fixture, { deadlineMs: 4000,
    task: { target: { item: 'diamond', quantity: 4 }, goal: {} } });
  assert.equal(starts.length, 1, 'one healthy iron pickaxe is enough for the descent');
  assert.equal(starts[0].y, -59);
});

test('a failed rare scan retries the same 32-block grid and records the diamond', async () => {
  const fixture = gravelPitFixture({
    pos: [0.5, 70, 0.5],
    overrides: [
      ['0,70,0', 'air'], ['0,71,0', 'air'], ['0,69,0', 'stone'],
      ['1,70,0', 'air'], ['1,71,0', 'air'], ['1,69,0', 'stone'],
    ],
    defaultBlock: ([, y]) => (y <= 70 ? 'stone' : 'air'),
  });
  Object.assign(fixture.inventory, { iron_pickaxe: 1, iron_ingot: 3, oak_log: 2, stick: 2 });
  const baseCall = fixture.client.call;
  let rareCalls = 0;
  let commonCalls = 0;
  fixture.client.call = async (route, body, options) => {
    if (route === 'find_blocks' && body.radius === 72) {
      commonCalls++;
      return { blocks: [] };
    }
    if (route === 'find_blocks' && body.radius === 104) {
      rareCalls++;
      if (rareCalls === 1) throw Object.assign(new Error('request_timeout'), { code: 'request_timeout' });
      return { blocks: [{ name: 'deepslate_diamond_ore', pos: [4, -20, 0] }] };
    }
    if (route === 'find_blocks') return { blocks: [] };
    return baseCall(route, body, options);
  };
  let clock = 1_000_000;
  const now = () => { clock += 1000; return clock; };
  let recorded = null;
  const retries = [];
  const original = fixture.trace;
  fixture.trace = (event, data) => {
    original(event, data);
    if (event === 'ore_scan_retry' && data.rare) retries.push(data);
    if (event === 'ore_sightings_recorded' && data.rare) {
      recorded = data;
      fixture.abort.abort();
    }
  };
  const guard = setTimeout(() => fixture.abort.abort(), 5000);
  await run(fixture, { deadlineMs: 600000, now,
    task: { target: { item: 'diamond', quantity: 3 }, goal: {} } });
  clearTimeout(guard);
  assert.ok(recorded, JSON.stringify(fixture.events.map(([event]) => event).slice(-30)));
  assert.equal(recorded.count, 1);
  assert.ok(retries.length >= 1, 'the failed rare scan must schedule a retry');
  assert.ok(retries.every(retry => retry.grid === recorded.grid),
    `retry grids ${retries.map(retry => retry.grid)} vs recorded ${recorded.grid}`);
  assert.ok(rareCalls >= 2, `expected a retry after the failed rare scan, got ${rareCalls}`);
  assert.ok(commonCalls >= 1, 'the common radar still ran once');
});

test('the deep-supply budget descends on a healthy pickaxe and only supplies a fragile one', async () => {
  const { deepSupplyDecision } = await loadController();
  assert.deepEqual(deepSupplyDecision({ uses: 320 }),
    { ready: true, descent: true, route: 'uses' });
  assert.deepEqual(deepSupplyDecision({ uses: 120 }),
    { ready: true, descent: true, route: 'repair', need: null },
    '120 uses are enough for the descent and a few ore blocks');
  assert.equal(deepSupplyDecision({ uses: 196, ingots: 0, wood: 0 }).descent, true,
    'a fresh first iron pickaxe descends instead of stockpiling a spare');
  assert.deepEqual(deepSupplyDecision({ uses: 119, ingots: 3, wood: 8, spareCraftable: true }),
    { ready: false, descent: false, route: 'spare' });
  assert.equal(deepSupplyDecision({ uses: 0, ingots: 9, wood: 64 }).ready, false,
    'a fully used pickaxe detail must not reopen the budget through counts');
});

test('two iron pickaxe stacks with 471 combined uses start the diamond branch', async () => {
  const fixture = gravelPitFixture({
    pos: [0.5, 70, 0.5],
    overrides: [
      ['0,70,0', 'air'], ['0,71,0', 'air'], ['0,69,0', 'stone'],
      ['1,70,0', 'air'], ['1,71,0', 'air'], ['1,69,0', 'stone'],
    ],
    defaultBlock: ([, y]) => (y <= 70 ? 'stone' : 'air'),
    items: [
      { name: 'stone_pickaxe', count: 1 },
      { name: 'stone_sword', count: 1 },
      { name: 'stone_shovel', count: 1 },
      { name: 'stone_axe', count: 1 },
      { name: 'crafting_table', count: 1 },
      { name: 'cooked_beef', count: 8 },
      { name: 'torch', count: 8 },
      { name: 'iron_pickaxe', count: 1, durability_used: 29 },
      { name: 'iron_pickaxe', count: 1, durability_used: 0 },
      { name: 'oak_log', count: 2 },
    ],
  });
  Object.assign(fixture.inventory, { iron_pickaxe: 2, oak_planks: 3 });
  let started = null;
  let deepSupply = null;
  const original = fixture.trace;
  fixture.trace = (event, data) => {
    original(event, data);
    if (event === 'iron_branch_deep_supply_required') deepSupply = data;
    if (event === 'iron_branch_started') {
      started = data;
      fixture.abort.abort();
    }
  };
  await run(fixture, { deadlineMs: 6000,
    task: { target: { item: 'diamond', quantity: 4 }, goal: {} } });
  assert.ok(started, JSON.stringify(fixture.events.map(([event]) => event).slice(-20)));
  assert.equal(started.item, 'diamond');
  assert.equal(started.y, -59, 'the combined 471 uses cover the spare-pickaxe budget');
  assert.equal(deepSupply, null, 'the deep supply gate must read the combined durability');
});

test('a deep iron supply never enters preparation and focuses the Y=32 raw iron demand', async () => {
  const fixture = gravelPitFixture({
    pos: [0.5, 70, 0.5],
    overrides: [
      ['0,70,0', 'air'], ['0,71,0', 'air'], ['0,69,0', 'stone'],
      ['1,70,0', 'air'], ['1,71,0', 'air'], ['1,69,0', 'stone'],
    ],
    defaultBlock: ([, y]) => (y <= 70 ? 'stone' : 'air'),
    items: [
      { name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 },
      { name: 'stone_shovel', count: 1 }, { name: 'stone_axe', count: 1 },
      { name: 'crafting_table', count: 1 }, { name: 'cooked_beef', count: 8 }, { name: 'torch', count: 8 },
      { name: 'iron_pickaxe', count: 1, durability_used: 150 },
      { name: 'oak_log', count: 2 },
    ],
  });
  Object.assign(fixture.inventory, { iron_pickaxe: 1, oak_log: 2, crafting_table: 1 });
  const preparations = [];
  const focused = [];
  let started = null;
  const original = fixture.trace;
  fixture.trace = (event, data) => {
    original(event, data);
    if (event === 'supply_base_selected') preparations.push(data.target);
    if (event === 'demand_focused') focused.push(data.goal);
    if (event === 'iron_branch_started') {
      started = data;
      fixture.abort.abort();
    }
  };
  await run(fixture, { deadlineMs: 6000,
    task: { target: { item: 'diamond', quantity: 3 }, goal: {} } });
  assert.ok(started, JSON.stringify(fixture.events.map(([event]) => event).slice(-24)));
  assert.equal(started.item, 'raw_iron', 'the deep supply must expand into raw iron');
  assert.equal(started.y, 16, 'raw iron uses the iron branch layer (16)');
  assert.ok(!preparations.some(target => target?.startsWith('iron_ingot:')),
    `iron supply must not enter preparation: ${JSON.stringify(preparations)}`);
  assert.ok(focused.every(goal => goal !== 'diamond:3'),
    `the diamond leaf must not be focused while the supply corridor runs: ${JSON.stringify(focused)}`);
  assert.ok(focused.includes('raw_iron:3'), JSON.stringify(focused));
});

test('an underground body with a complete stone kit and missing wood takes the surface gate', async () => {
  const { preparationNeedsSurface } = await import('../../src/competition/task-engine/plan-work.js');
  const world = {
    inventory: { stone_pickaxe: 1, stone_sword: 1, stone_shovel: 1, stone_axe: 1,
      iron_pickaxe: 1, oak_log: 1, crafting_table: 1 },
    status: { dimension: 'overworld', pos: [0.5, 22, 0.5] },
  };
  const ledger = { landmarks: new Map(), blockedAnchor: () => false };
  assert.equal(preparationNeedsSurface(world, ledger, 'oak_log:2'), true,
    'one log against a two-log reserve must require the surface');
  assert.equal(preparationNeedsSurface(world, ledger, 'oak_log:1'), false,
    'a satisfied wood target does not require the surface');
});

test('a spare-pickaxe demand with carried sticks skips the surface-return gate and focuses raw iron', async () => {
  const status = { alive: true, ready: true, on_ground: true, busy: null, in_water: false,
    dimension: 'overworld', pos: [0.5, 64, 0.5], time_of_day: 6000, health: 20, food: 20 };
  const inventory = { ...stoneKit, crafting_table: 1, cooked_beef: 8, torch: 8,
    iron_pickaxe: 1, oak_log: 1, stick: 4 };
  const events = [];
  const abort = new AbortController();
  const logs = [];
  const dug = new Set();
  let teleported = false;
  const key = point => point.map(Math.floor).join(',');
  const blockAt = point => {
    const [x, y, z] = point;
    if (x === 12 && z === 0 && y === 64) return dug.has(key(point)) ? 'air' : 'oak_log';
    if (y >= 64) return 'air';
    // The shaft is open at the start column; everywhere else underground is solid rock.
    return 'stone';
  };
  const client = { async call(route, body = {}) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(inventory)
      .filter(([, count]) => count > 0).map(([name, count]) => ({ name, count,
        ...(name === 'iron_pickaxe' ? { durability_used: 150 } : {}) })) };
    if (route === 'events') return { events: [], last_seq: 1 };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') {
      if (body.types?.some(type => /_log$/.test(type)) && status.pos[1] >= 60) {
        return { blocks: [{ name: 'oak_log', pos: [12, 64, 0] }] };
      }
      return { blocks: [] };
    }
    if (route === 'get_block') return { name: blockAt(body.pos), diggable: blockAt(body.pos) !== 'bedrock' };
    if (route === 'move_to') {
      status.pos = [body.x, body.y, body.z];
      return {};
    }
    if (route === 'control') return {};
    if (route === 'dig') {
      const point = (body.pos ?? [body.x, body.y, body.z]).map(Math.floor);
      logs.push(point);
      if (blockAt(point) === 'oak_log') inventory.oak_log = (inventory.oak_log ?? 0) + 1;
      dug.add(key(point));
      return {};
    }
    if (route === 'place' || route === 'posture' || route === 'stop' || route === 'chat') return {};
    return {};
  } };
  await runAsyncAchievementControllerForWood({ client, status, abort, events,
    trace: (event, data) => {
      events.push([event, data]);
      // The controller refreshes the world after every dispatched action: teleport once the
      // first approach step settles, before any wood is actually collected.
      if (event === 'step_receipt' && !teleported) {
        teleported = true;
        status.pos = [0.5, 22, 0.5];
      }
      // The surface gather is simulated at the moment the climb completes: the contract under
      // test is that the wood reserve refills on the surface and the demand then switches.
      if (event === 'surface_return_complete') inventory.oak_log = 2;
      if (event === 'iron_branch_started') abort.abort();
    } });
  const names = events.map(([event]) => event);
  assert.ok(!names.includes('surface_return_started'),
    `the spare recipe only misses ingots, so no surface wood trip may start: ${JSON.stringify(names.slice(-40))}`);
  assert.deepEqual(logs.filter(([, y]) => y >= 60), [],
    `no surface log may be cut: ${JSON.stringify(logs)}`);
  assert.ok(events.some(([event, data]) => event === 'demand_focused' && data.goal === 'raw_iron:3'),
    JSON.stringify(events.filter(([event]) => event === 'demand_focused').map(([, data]) => data.goal)));
  assert.ok(names.includes('iron_branch_started'), JSON.stringify(names.slice(-40)));
});

async function runAsyncAchievementControllerForWood({ client, status, abort, trace }) {
  const { runAsyncAchievementController } = await loadController();
  return runAsyncAchievementController({
    client,
    task: { target: { item: 'diamond', quantity: 3 }, goal: {} },
    scope: { worldId: 'wood-return', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: Date.now() + 9000 },
    trace,
  });
}

test('idle streak counts only completed searches and the L3 reset keeps quarantine tables', async () => {
  const { noteIronIdle, ironDeadEndPending, resetExplorationForHardReset } = await loadController();
  const state = { idleStreak: 0, escapeDeadEnd: false };
  noteIronIdle(state, { completedSearch: false });
  noteIronIdle(state, { completedSearch: false });
  assert.equal(state.idleStreak, 0, 'the 2 s cooldown early return must not count');
  assert.equal(ironDeadEndPending(state), false);
  noteIronIdle(state, { completedSearch: true });
  noteIronIdle(state, { completedSearch: true });
  assert.equal(ironDeadEndPending(state), false, 'two dead-end searches are below the threshold');
  noteIronIdle(state, { completedSearch: true });
  assert.equal(ironDeadEndPending(state), true, 'the third completed search forces the escape');

  const now = 1000;
  const exploration = {
    idleStreak: 2,
    idlePos: '0,50,0',
    idleUntil: now + 2000,
    headingIndex: 0,
    branchBlocked: new Map([['0,50,0', now + 60000], ['1,50,0', now + 60000]]),
    blockedDescendCells: new Map([['0,49,0', now + 300000]]),
  };
  resetExplorationForHardReset(exploration, [0.5, 50, 0.5], now);
  assert.equal(exploration.idlePos, null);
  assert.equal(exploration.idleUntil, 0);
  assert.equal(exploration.idleStreak, 0);
  assert.equal(exploration.headingIndex, 1);
  assert.equal(exploration.escapeDeadEnd, true, 'a quarantined cell forces the escape after L3');
  assert.equal(exploration.branchBlocked.get('0,50,0'), now + 60000, 'quarantine must survive L3');
  assert.equal(exploration.blockedDescendCells.get('0,49,0'), now + 300000,
    'blocked descend cells must survive L3');
});

// The 55-minute iron pickaxe in the baseline run: a used pickaxe, 3 ingots and 2 sticks beside a
// nearby table must become a second pickaxe (216 + 250 = 466 uses) before the diamond branch.
test('a spare iron pickaxe is crafted at a nearby table before the diamond branch starts', async () => {
  const table = [1, 36, 0];
  const fixture = gravelPitFixture({
    pos: [0.5, 36, 0.5],
    overrides: [
      ['0,36,0', 'air'], ['0,37,0', 'air'], ['0,35,0', 'stone'],
      ['1,36,0', 'crafting_table'], ['1,35,0', 'stone'], ['1,37,0', 'air'],
    ],
    defaultBlock: ([, y]) => (y <= 35 ? 'stone' : 'air'),
  });
  for (const name of Object.keys(fixture.inventory)) delete fixture.inventory[name];
  let crafted = false;
  const actions = [];
  const baseCall = fixture.client.call.bind(fixture.client);
  fixture.client.call = async (route, body, options) => {
    if (route === 'inventory') {
      return { items: [
        { name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 },
        { name: 'stone_shovel', count: 1 }, { name: 'stone_axe', count: 1 },
        { name: 'iron_ingot', count: 3 }, { name: 'stick', count: 2 },
        { name: 'spruce_planks', count: 1 }, { name: 'cooked_beef', count: 8 }, { name: 'torch', count: 8 },
        { name: 'iron_pickaxe', count: 1, durability_used: 150 },
        ...(crafted ? [{ name: 'iron_pickaxe', count: 1, durability_used: 0 }] : []),
      ] };
    }
    if (route === 'find_blocks') {
      return { blocks: (body.types ?? []).includes('crafting_table') ? [{ name: 'crafting_table', pos: table }] : [] };
    }
    if (route === 'craft') {
      actions.push({ item: body.item, count: body.count, pos: [...fixture.status.pos] });
      if (body.item === 'iron_pickaxe') crafted = true;
      return { crafted: body.item, gained: body.count ?? 1 };
    }
    return baseCall(route, body, options);
  };
  let started = null;
  const original = fixture.trace;
  fixture.trace = (event, data) => {
    original(event, data);
    if (event === 'iron_branch_started') {
      started = data;
      fixture.abort.abort();
    }
  };
  await run(fixture, { deadlineMs: 6000,
    task: { finalGoal: 'diamond_pickaxe:1', target: { item: 'diamond_pickaxe', quantity: 1 }, goal: {} } });
  assert.ok(started, JSON.stringify(fixture.events.map(([event, data]) =>
    [event, data?.goal ?? data?.target ?? data?.reason ?? data?.item])));
  assert.deepEqual(actions.filter(action => action.item === 'iron_pickaxe').length, 1,
    `exactly one spare pickaxe craft: ${JSON.stringify(actions)}`);
  assert.equal(started.item, 'diamond');
  assert.equal(started.y, -59, 'the 400 combined uses unlock the diamond layer');
});
// The diamond endpoint: three diamonds and sticks in a roofed cave, no table landmark, a carried
// table. The finished pickaxe in the bag is the acceptance condition, not the craft receipt.
test('three diamonds end in a diamond pickaxe crafted at a locally placed table', async () => {
  const fixture = workshopFixture({
    pos: [18.5, 24, -6.5],
    inventory: { iron_pickaxe: 1, stone_sword: 1, stone_shovel: 1, stone_axe: 1,
      diamond: 3, stick: 2, crafting_table: 1, cooked_beef: 8 },
  });
  const actions = [];
  const baseCall = fixture.client.call.bind(fixture.client);
  fixture.client.call = async (route, body, options) => {
    if (route === 'craft' && body.item === 'diamond_pickaxe') {
      actions.push({ op: 'craft', item: body.item, pos: [...fixture.status.pos] });
      if ((fixture.inventory.diamond ?? 0) < 3 || (fixture.inventory.stick ?? 0) < 2) {
        throw Object.assign(new Error('missing_material'), { code: 'missing_material' });
      }
      fixture.inventory.diamond -= 3;
      fixture.inventory.stick -= 2;
      fixture.inventory.diamond_pickaxe = (fixture.inventory.diamond_pickaxe ?? 0) + 1;
      setTimeout(() => fixture.abort.abort(), 100);
      return { crafted: body.item, gained: 1 };
    }
    if (route === 'craft') return baseCall(route, body, options);
    if (route === 'place' && body.item === 'crafting_table') {
      actions.push({ op: 'place', item: body.item, pos: [body.x, body.y, body.z] });
    }
    return baseCall(route, body, options);
  };
  await run(fixture, { deadlineMs: 9000,
    task: { finalGoal: 'diamond_pickaxe:1', target: { item: 'diamond_pickaxe', quantity: 1 }, goal: {} } });
  assert.ok(actions.some(action => action.op === 'craft' && action.item === 'diamond_pickaxe'),
    `expected a diamond pickaxe craft: ${JSON.stringify({ actions, events: fixture.events.slice(-20)
      .map(([event, data]) => [event, data?.reason ?? data?.target ?? data?.goal]) })}`);
  assert.equal(fixture.inventory.diamond_pickaxe, 1, 'the finished pickaxe must be in the bag');
  assert.equal(fixture.inventory.diamond ?? 0, 0, 'all three diamonds went into the recipe');
});
// random-2 (de89c44): a night underground repair held wood=7/8 and ingots=0, so the deep-supply
// gate produced `oak_log:2`, which locked the whole cave night on a surface target.
test('a night underground repair keeps the iron chain instead of taking a surface wood target', async () => {
  const fixture = gravelPitFixture({
    pos: [0.5, 40, 0.5],
    defaultBlock: ([, y]) => (y === 43 ? 'stone' : y <= 39 ? 'stone' : 'air'),
    items: [
      { name: 'stone_pickaxe', count: 1 }, { name: 'stone_shovel', count: 1 },
      { name: 'crafting_table', count: 1 }, { name: 'cooked_beef', count: 8 }, { name: 'torch', count: 8 },
      { name: 'iron_pickaxe', count: 1, durability_used: 200 },
      { name: 'oak_log', count: 1 }, { name: 'oak_planks', count: 3 },
      { name: 'coal', count: 2 }, { name: 'cobblestone', count: 64 },
    ],
  });
  fixture.status.time_of_day = 14000;
  const focused = [];
  const preparations = [];
  let held = false;
  const original = fixture.trace;
  fixture.trace = (event, data) => {
    original(event, data);
    if (event === 'demand_focused') focused.push(data.goal);
    if (event === 'supply_base_selected') preparations.push(data.target);
    if (event === 'night_shelter_hold' && data?.reason === 'night_surface_preparation') held = true;
    if (event === 'demand_focused' && data?.goal === 'raw_iron:3') fixture.abort.abort();
  };
  await run(fixture, { deadlineMs: 5000,
    task: { target: { item: 'diamond', quantity: 3 }, goal: {} } });
  assert.ok(focused.includes('raw_iron:3'),
    `the repair must expand into raw iron: ${JSON.stringify({ focused, preparations })}`);
  assert.ok(!preparations.some(target => /_(?:log|stem):/.test(target ?? '')),
    `no surface wood supply base may take over the night: ${JSON.stringify(preparations)}`);
  assert.equal(held, false, 'night underground work must not enter the surface-preparation hold');
  assert.ok(!fixture.events.some(([event]) => event === 'iron_branch_exit_requested'),
    'the cave must not be abandoned for tools at night');
});

test('a night underground surface target holds in place and resumes after dawn', async () => {
  const fixture = gravelPitFixture({
    pos: [0.5, 40, 0.5],
    defaultBlock: ([, y]) => (y === 43 ? 'stone' : y <= 39 ? 'stone' : 'air'),
    items: [
      { name: 'stone_pickaxe', count: 1 }, { name: 'stone_shovel', count: 1 },
      { name: 'crafting_table', count: 1 }, { name: 'cooked_beef', count: 8 }, { name: 'torch', count: 8 },
      { name: 'iron_pickaxe', count: 1, durability_used: 29 },
      { name: 'iron_pickaxe', count: 1, durability_used: 0 },
    ],
  });
  fixture.status.time_of_day = 14000;
  const holds = [];
  const original = fixture.trace;
  fixture.trace = (event, data) => {
    original(event, data);
    if (event === 'night_shelter_hold' && data?.reason === 'night_surface_preparation') {
      holds.push({ at: Date.now(), target: data.target });
      fixture.status.time_of_day = 23020;
    }
    if (event === 'night_activity_summary' && data?.reason === 'dawn') {
      setTimeout(() => fixture.abort.abort(), 300);
    }
  };
  await run(fixture, { deadlineMs: 6000 });
  assert.ok(holds.length >= 1, `expected a night_surface_preparation hold: ${JSON.stringify(
    fixture.events.map(([event, data]) => [event, data?.reason ?? data?.target]))}`);
  assert.equal(holds[0].target, 'oak_log:1');
  assert.ok(fixture.events.some(([event, data]) => event === 'night_activity_summary' && data?.reason === 'dawn'),
    'dawn must release the hold');
  assert.ok(!fixture.events.some(([event]) => event === 'tool_gate_retreat'),
    'the body must not retreat for tools during the night');
  assert.ok(!fixture.events.some(([event]) => event === 'surface_return_started'),
    'no surface return may start during the night');
  assert.ok(!fixture.events.some(([event]) => event === 'iron_branch_exit_requested'),
    'the cave branch must not be exited for tools during the night');
});

// ---- Night underground workstation regression ------------------------------------------------
// A roofed cave cell with a solid floor, clear feet/head and an open surface column for the
// remembered table/furnace. The requested inventory replaces the fixture's default stone kit.
function workshopFixture({ pos, inventory = {}, surfaceTable = null, surfaceFurnaces = [],
  defaultBlock, overrides = [], walkTo = null } = {}) {
  const fixture = gravelPitFixture({
    pos,
    overrides,
    defaultBlock: defaultBlock ?? (([x, y, z]) => {
      const [px, py, pz] = pos.map(Math.floor);
      const inside = Math.abs(x - px) <= 10 && Math.abs(z - pz) <= 10;
      if (inside && y === py + 2) return 'stone';
      if (y <= py - 1) return 'stone';
      return 'air';
    }),
  });
  for (const name of Object.keys(fixture.inventory)) delete fixture.inventory[name];
  Object.assign(fixture.inventory, inventory);
  fixture.actions = [];
  fixture.furnaceStates = new Map();
  const baseCall = fixture.client.call.bind(fixture.client);
  const gains = {
    wooden_sword: { spruce_planks: -2, stick: -1, wooden_sword: 1 },
    oak_planks: { oak_log: -1, oak_planks: 4 },
    crafting_table: { oak_planks: -4, crafting_table: 1 },
    furnace: { cobblestone: -8, furnace: 1 },
    stick: { oak_planks: -2, stick: 4 },
  };
  fixture.client.call = async (route, body) => {
    if (route === 'find_blocks') {
      const types = body?.types ?? [];
      const blocks = [];
      if (surfaceTable && types.includes('crafting_table')) {
        blocks.push({ name: 'crafting_table', pos: surfaceTable });
      }
      for (const point of surfaceFurnaces) {
        if (types.includes('furnace') || types.includes('blast_furnace')) blocks.push({ name: 'furnace', pos: point });
      }
      return { blocks };
    }
    if (route === 'craft') {
      fixture.actions.push({ op: 'craft', item: body.item, count: body.count, pos: [...fixture.status.pos] });
      const recipe = gains[body.item];
      if (!recipe) throw Object.assign(new Error('unknown_recipe'), { code: 'unknown_recipe' });
      for (const [item, delta] of Object.entries(recipe)) {
        fixture.inventory[item] = (fixture.inventory[item] ?? 0) + delta;
      }
      return { crafted: body.item, gained: 1 };
    }
    if (route === 'place') {
      fixture.actions.push({ op: 'place', item: body.item, pos: [body.x, body.y, body.z] });
      return baseCall(route, body);
    }
    if (route === 'window/view') {
      const state = fixture.furnaceStates.get(body.pos.join(',')) ?? { loaded: false };
      return { sections: state.loaded
        ? { input: [], output: [{ name: 'iron_ingot', count: 3 }], fuel: [] }
        : { input: [], output: [], fuel: [] } };
    }
    if (route === 'window/act') {
      fixture.actions.push({ op: 'window/act', pos: [...body.pos], ops: body.ops });
      const state = fixture.furnaceStates.get(body.pos.join(',')) ?? { loaded: false };
      if (body.ops.some(op => op.op === 'put' && op.to === 'input')) state.loaded = true;
      for (const op of body.ops) {
        if (op.op === 'take' && op.from === 'output') fixture.inventory[op.item] = (fixture.inventory[op.item] ?? 0) + 3;
        if (op.op === 'put') fixture.inventory[op.item] = Math.max(0, (fixture.inventory[op.item] ?? 0) - op.count);
      }
      fixture.furnaceStates.set(body.pos.join(','), state);
      return { window: { window: 'furnace' }, done: body.ops };
    }
    if (route === 'move_to' && walkTo && walkTo([body.x, body.y, body.z])) {
      fixture.moves.push([body.x, body.y, body.z]);
      fixture.status.pos = [Math.floor(body.x) + 0.5, Math.round(body.y), Math.floor(body.z) + 0.5];
      return {};
    }
    return baseCall(route, body);
  };
  return fixture;
}

// The night-1 wood sword baseline: a table and four spruce planks in the bag, a remembered
// surface table at [68,71,-92]. Only the underground placement may serve the craft.
test('a night underground sword places its own table and crafts the sword there', async () => {
  const fixture = workshopFixture({
    pos: [90.5, 56, -94.4],
    inventory: { crafting_table: 1, spruce_planks: 4, stick: 9, cooked_beef: 8 },
    surfaceTable: [68, 71, -92],
  });
  fixture.status.time_of_day = 14000;
  fixture.trace = (event, data) => {
    fixture.events.push([event, data]);
    if (event === 'step_receipt' && data?.route === 'craft'
      && fixture.actions.some(action => action.op === 'craft' && action.item === 'wooden_sword')) {
      fixture.abort.abort();
    }
  };
  await run(fixture, { deadlineMs: 8000,
    task: { target: { item: 'wooden_sword', quantity: 1 }, goal: {} } });
  const ops = fixture.actions.map(action => `${action.op} ${action.item}`.trim());
  assert.ok(ops.includes('place crafting_table'), `expected a local table placement: ${JSON.stringify(ops)}`);
  assert.ok(ops.includes('craft wooden_sword'), `expected a local sword craft: ${JSON.stringify(ops)}`);
  const placed = fixture.actions.find(action => action.op === 'place' && action.item === 'crafting_table');
  assert.equal(placed.pos[1], 56, 'the table must stay on the cave level');
  assert.equal(fixture.inventory.wooden_sword, 1);
});

test('a night underground furnace chain crafts, places and smelts without the surface station', async () => {
  const start = Date.now();
  const clock = () => start + (Date.now() - start) * 40;
  const fixture = workshopFixture({
    pos: [135.5, 23, 10.6],
    inventory: {
      ...stoneKit, cooked_beef: 8, raw_iron: 3, coal: 3, oak_log: 2, cobblestone: 157,
      iron_pickaxe: 1,
    },
    surfaceTable: [130, 66, 14],
    surfaceFurnaces: [[130, 66, 14]],
  });
  fixture.status.time_of_day = 14000;
  fixture.trace = (event, data) => {
    fixture.events.push([event, data]);
    if (event === 'step_receipt' && data?.route === 'window/act'
      && (fixture.inventory.iron_ingot ?? 0) >= 3) fixture.abort.abort();
  };
  await run(fixture, { deadlineMs: 160000, now: clock,
    task: { target: { item: 'iron_ingot', quantity: 3 }, goal: {} } });
  const ops = fixture.actions.map(action => `${action.op} ${action.item ?? ''}`.trim());
  const order = ['craft oak_planks', 'craft crafting_table', 'place crafting_table', 'craft furnace', 'place furnace'];
  const indexes = order.map(op => ops.indexOf(op));
  assert.ok(indexes.every(index => index >= 0), `missing station step: ${JSON.stringify({ ops, events:
    fixture.events.map(([event, data]) => [event, data?.reason ?? data?.target ?? data?.goal]) })}`);
  assert.deepEqual(indexes, [...indexes].sort((left, right) => left - right), 'station steps must stay ordered');
  assert.equal(fixture.inventory.iron_ingot, 3, `expected three smelted ingots: ${JSON.stringify(fixture.inventory)}`);
  for (const action of fixture.actions.filter(entry => entry.op === 'window/view' || entry.op === 'window/act'
    || (entry.op === 'place' && entry.item === 'furnace'))) {
    assert.ok(action.pos[1] < 60, `surface station must not be operated at night: ${JSON.stringify(action)}`);
  }
});

test('a night body with only a surface furnace holds slowly and operates it after dawn', async () => {
  const start = Date.now();
  const clock = () => start + (Date.now() - start) * 40;
  const furnace = [135, 40, 10];
  const kit = { ...stoneKit };
  delete kit.stone_shovel;
  const fixture = workshopFixture({
    pos: [135.5, 23, 10.6],
    // One missing stone tool keeps the ordinary turn out of the cave survey while the carried
    // table and sticks keep the preparation gate from demanding a surface trip.
    inventory: { ...kit, stick: 2, crafting_table: 1, cooked_beef: 8, raw_iron: 3, coal: 3 },
    surfaceTable: [130, 40, 10],
    surfaceFurnaces: [furnace],
    overrides: [
      ['135,39,10', 'stone'], ['135,40,10', 'air'], ['135,41,10', 'air'],
      ['130,39,10', 'stone'], ['130,40,10', 'air'], ['130,41,10', 'air'],
    ],
    walkTo: point => Math.abs(point[0] - 135.5) <= 1.5 && Math.round(point[1]) === 40
      && Math.abs(point[2] - 10.5) <= 1.5,
  });
  fixture.status.time_of_day = 14000;
  let dawnAt = 0;
  let dawnIndex = -1;
  let posAtDawn = null;
  const holds = [];
  const dawnTimer = setTimeout(() => {
    posAtDawn = [...fixture.status.pos];
    dawnAt = clock();
    fixture.status.time_of_day = 23020;
  }, 4800);
  const original = fixture.trace;
  fixture.trace = (event, data) => {
    original(event, data);
    if (event === 'night_shelter_hold' && data?.reason === 'night_underground_no_action') {
      holds.push(data);
    }
    if (event === 'night_activity_summary' && data?.reason === 'dawn') {
      dawnIndex = fixture.events.length - 1;
      fixture.inventory.stone_shovel = 1;
    }
    if (dawnIndex >= 0 && event === 'action_dispatched' && data?.route === 'window/act'
      && data.body?.pos?.[0] === furnace[0] && data.body?.pos?.[1] === furnace[1]
      && data.body?.pos?.[2] === furnace[2]) {
      fixture.abort.abort();
    }
  };
  await run(fixture, { deadlineMs: 400000, now: clock,
    task: { target: { item: 'iron_ingot', quantity: 3 }, goal: {} } });
  clearTimeout(dawnTimer);
  assert.ok(holds.length >= 1, 'expected a night underground no-action hold');
  assert.ok(!fixture.events.some(([event]) => event === 'watchdog_l3_hard_reset'),
    'the hold must not trigger a watchdog hard reset');
  assert.ok(!fixture.events.some(([event, data]) => event === 'night_target_rejected'
    && data?.pos?.join(',') === furnace.join(',')),
    'the same surface furnace must not be rejected every turn');
  assert.equal(Math.round(posAtDawn?.[1] ?? NaN), 23, `the body must stay underground during the hold: ${
    JSON.stringify({ holds: holds.length, events: fixture.events.slice(-30)
      .map(([event, data]) => [event, data?.reason ?? data?.target ?? data?.goal]) })}`);
  assert.ok(dawnAt > 0 && dawnAt - start >= 180000, `the controlled clock must pass 180 s: ${
    JSON.stringify(fixture.events.slice(-25).map(([event, data]) => [event, data?.reason ?? data?.target ?? data?.goal]))}`);
  const viewIndex = fixture.events.findIndex(([event, data]) => event === 'action_dispatched'
    && data?.route === 'window/view' && data.body?.pos?.[0] === furnace[0]
    && data.body?.pos?.[1] === furnace[1] && data.body?.pos?.[2] === furnace[2]);
  const actIndex = fixture.events.findIndex(([event, data]) => event === 'action_dispatched'
    && data?.route === 'window/act' && data.body?.pos?.[0] === furnace[0]
    && data.body?.pos?.[1] === furnace[1] && data.body?.pos?.[2] === furnace[2]);
  assert.ok(viewIndex > dawnIndex, 'dawn must release the hold into the surface furnace');
  assert.ok(actIndex > viewIndex, 'the original surface furnace must be loaded after dawn');
});
// The shared night supply window: a surface-preparation hold must hand the turn back after
// 45 s so the demand graph can retry an underground step instead of freezing until dawn.
test('a night surface-preparation hold releases the supply turn after 45 s', async () => {
  const start = Date.now();
  const clock = () => start + (Date.now() - start) * 200;
  const fixture = workshopFixture({
    pos: [40.5, 33, 12.5],
    inventory: { iron_pickaxe: 1, stone_shovel: 1, stone_axe: 1, cooked_beef: 8, cobblestone: 3 },
  });
  fixture.status.time_of_day = 14000;
  const holds = [];
  const releases = [];
  const original = fixture.trace;
  fixture.trace = (event, data) => {
    original(event, data);
    if (event === 'night_shelter_hold') holds.push({ ...data, at: clock() });
    if (event === 'night_supply_released') {
      releases.push({ ...data, at: clock() });
      setTimeout(() => fixture.abort.abort(), 300);
    }
  };
  await run(fixture, { deadlineMs: 900000, now: clock,
    task: { target: { item: 'stone_pickaxe', quantity: 1 }, goal: {} } });
  const hold = holds.find(entry => entry.reason === 'night_surface_preparation');
  assert.ok(hold, `expected a night surface-preparation hold: ${JSON.stringify(holds)}`);
  assert.ok(releases.length >= 1, `expected the shared window to release: ${JSON.stringify({
    holds, events: fixture.events.map(([event, data]) => [event, data?.reason ?? data?.target]) })}`);
  assert.ok(releases[0].at - start >= 45000,
    `the hold released before its 45 s window: ${releases[0].at - start}ms`);
  assert.ok(!fixture.events.some(([event]) => event === 'surface_return_started'),
    'the released supply turn must not start a night surface return');
});
