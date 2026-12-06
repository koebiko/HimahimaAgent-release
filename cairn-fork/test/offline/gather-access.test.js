import assert from 'node:assert/strict';
import test from 'node:test';

const loadWork = () => import('../../src/competition/task-engine/plan-work.js');
const loadLedger = () => import('../../src/competition/task-engine/plan-ledger.js');
const loadController = () => import('../../src/competition/task-engine/async-controller.js');
const loadNavigation = () => import('../../src/competition/task-engine/api-navigation.js');

const stoneKit = { stone_pickaxe: 1, stone_sword: 1, stone_shovel: 1, stone_axe: 1 };
const key = pos => pos.map(Math.floor).join(',');
const center = ([x, y, z]) => [x + 0.5, y, z + 0.5];
const distance = (left, right) => Math.hypot(...left.map((value, axis) => value - right[axis]));
const trace = events => events.map(([event, data]) => ({ event, data }));

// Air pocket around the log so stands exist; bedrock elsewhere keeps the local A* from
// digging a tunnel to the canopy.
function canopyWorld(logs = [[6, 64, 0]]) {
  const trees = new Map(logs.map(pos => [key(pos), 'oak_log']));
  return pos => {
    const at = key(pos);
    if (trees.has(at)) return { name: trees.get(at), diggable: true };
    const [x, y, z] = pos;
    if (x >= 5 && x <= 7 && z >= -1 && z <= 1 && y >= 63 && y <= 65) return { name: 'air', diggable: false };
    if (y === 62 && x >= 5 && x <= 7 && z >= -1 && z <= 1) return { name: 'stone', diggable: true };
    return { name: 'bedrock', diggable: false };
  };
}

function accessFixture({ player = [0.5, 62, 0.5], logs = [[6, 64, 0]], standMovesWork = true } = {}) {
  const status = { alive: true, ready: true, on_ground: true, in_water: false, busy: null,
    dimension: 'overworld', pos: [...player], time_of_day: 6000, health: 20, food: 20 };
  const inventory = { ...stoneKit, crafting_table: 1, cooked_beef: 8 };
  const world = canopyWorld(logs);
  const trees = new Set(logs.map(key));
  const moves = [];
  const digs = [];
  const events = [];
  const abort = new AbortController();
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(inventory).filter(([, count]) => count > 0)
      .map(([name, count]) => ({ name, count })) };
    if (route === 'events') return { events: [], last_seq: 1 };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: logs.map(pos => ({ name: 'oak_log', pos: [...pos] })) };
    if (route === 'get_block') return world(body.pos);
    if (route === 'move_to') {
      moves.push([body.x, body.y, body.z]);
      if (standMovesWork && body.y === 63) {
        status.pos = [body.x, body.y, body.z];
        status.on_ground = true;
        return {};
      }
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    if (route === 'dig') {
      const point = [body.x, body.y, body.z];
      digs.push(point);
      if (trees.delete(key(point)) && body.collect) inventory.oak_log = (inventory.oak_log ?? 0) + 1;
      return {};
    }
    if (route === 'control' || route === 'place' || route === 'posture' || route === 'stop' || route === 'chat') return {};
    throw new Error('unexpected route ' + route);
  } };
  const onTrace = (event, data) => events.push([event, data]);
  return { client, status, inventory, moves, digs, events, abort, trace: onTrace };
}

const run = (fixture, { now = Date.now, deadlineMs = 20000, target = 'oak_log:1' } = {}) =>
  loadController().then(({ runAsyncAchievementController }) => runAsyncAchievementController({
    client: fixture.client,
    task: { target: { item: target.split(':')[0], quantity: Number(target.split(':')[1]) }, goal: {} },
    scope: { worldId: 'gather-access', sessionId: 'fixture' },
    signal: fixture.abort.signal,
    budget: { deadlineAt: now() + deadlineMs },
    now,
    jev: { async choose() { return 'a0'; } },
    trace: fixture.trace,
  }));

test('gatherAccessStands returns sorted dry interactive stands lazily within the read budget', async () => {
  const { gatherAccessStands } = await loadWork();
  const { knownDryStand, canInteractFrom } = await loadNavigation();
  const source = canopyWorld();
  let reads = 0;
  const read = async pos => { reads++; return source(pos); };
  const playerPos = [0.5, 62, 0.5];
  const stands = await gatherAccessStands([6, 64, 0], { read, playerPos, limit: 4 });

  assert.equal(stands.length, 4, JSON.stringify(stands));
  assert.ok(stands.every(stand => stand[1] === 63), `only the ring with support is standable, got ${JSON.stringify(stands)}`);
  assert.ok(stands.every(stand => key(stand) !== '6,64,0'));
  const sorted = [...stands].sort((left, right) =>
    distance(playerPos, center(left)) - distance(playerPos, center(right)));
  assert.deepEqual(stands, sorted);
  for (const stand of stands) {
    assert.ok(await knownDryStand(source, stand), `dry stand ${stand}`);
    assert.ok(await canInteractFrom(source, stand, [6, 64, 0], 3.2), `interactive ${stand}`);
  }
  assert.ok(reads <= 96, `lazy validation must stay within the access read budget, got ${reads}`);
});

test('gatherAccessStands returns nothing without a stand', async () => {
  const { gatherAccessStands } = await loadWork();
  const args = { playerPos: [0.5, 53, 0.5] };
  assert.deepEqual(await gatherAccessStands([6, 64, 0], { ...args, read: async () => ({ name: 'stone' }) }), []);
  assert.deepEqual(await gatherAccessStands([6, 64, 0], { ...args, read: async () => ({ name: 'air' }) }), []);
});

test('gatherAccessStands refuses stands outside the short climb band', async () => {
  const { gatherAccessStands } = await loadWork();
  const source = canopyWorld();
  const read = async pos => source(pos);
  assert.deepEqual(await gatherAccessStands([6, 72, 0], { read, playerPos: [0.5, 62, 0.5] }), []);
  const stands = await gatherAccessStands([6, 64, 0], { read, playerPos: [0.5, 62, 0.5] });
  assert.ok(stands.length > 0);
  assert.ok(stands.every(stand => Math.abs(stand[1] - 62) <= 2), JSON.stringify(stands));
});

test('a stalled cluster block ignores tier and distance escapes until its TTL', async () => {
  const { createPlanLedger } = await loadLedger();
  let clock = 1000;
  const ledger = createPlanLedger({ finalGoal: 'oak_log:1', now: () => clock });
  const pos = [6, 64, 0];
  ledger.failCluster('overworld', 'oak_log', pos, { tier: 1, dist: 20, stalled: true, ttlMs: 300000 });
  // The generic outer failure path reports the same cluster right after the access attempt;
  // it must not shorten the stalled block.
  ledger.failCluster('overworld', 'oak_log', pos, { tier: 1, dist: 20 });
  assert.equal(ledger.blockedCluster('overworld', 'oak_log', pos, { tier: 4, dist: 1 }), true);
  clock += 299000;
  assert.equal(ledger.blockedCluster('overworld', 'oak_log', pos, { tier: 4, dist: 1 }), true);
  clock += 2000;
  assert.equal(ledger.blockedCluster('overworld', 'oak_log', pos, { tier: 1, dist: 20 }), false);
});

test('non-stalled cluster records keep the tier and distance escapes', async () => {
  const { createPlanLedger } = await loadLedger();
  let clock = 1000;
  const ledger = createPlanLedger({ finalGoal: 'oak_log:1', now: () => clock });
  const pos = [6, 64, 0];
  const record = () => {
    ledger.failCluster('overworld', 'oak_log', pos, { tier: 1, dist: 20 });
    ledger.failCluster('overworld', 'oak_log', pos, { tier: 1, dist: 20 });
  };
  record();
  assert.equal(ledger.blockedCluster('overworld', 'oak_log', pos, { tier: 1, dist: 20 }), true);
  assert.equal(ledger.blockedCluster('overworld', 'oak_log', pos, { tier: 2, dist: 20 }), false, 'tier escape');
  record();
  assert.equal(ledger.blockedCluster('overworld', 'oak_log', pos, { tier: 1, dist: 9 }), false, 'distance escape');
  record();
  clock += 91000;
  assert.equal(ledger.blockedCluster('overworld', 'oak_log', pos, { tier: 1, dist: 20 }), false, 'default TTL');
});

test('a gather whose route budget is exhausted approaches a stand and digs from there', async () => {
  const fixture = accessFixture();
  const result = await run(fixture);
  const events = trace(fixture.events);
  const access = events.find(entry => entry.event === 'gather_access');

  assert.equal(result.ok, true, JSON.stringify({ result, events: events.slice(-10) }));
  assert.ok(access, 'gather_access trace');
  assert.equal(access.data.target.join(','), '6,64,0');
  assert.equal(access.data.outcome, 'access_ok');
  assert.ok(access.data.stand, 'the chosen stand is reported');
  assert.ok(fixture.moves.some(([, y]) => y === 63), `expected a stand approach at y=63, got ${JSON.stringify(fixture.moves)}`);
  assert.deepEqual(fixture.digs, [[6, 64, 0]]);
  assert.equal(fixture.inventory.oak_log, 1);
  assert.ok(events.some(entry => entry.event === 'action_dispatched' && entry.data.route === 'dig'));
});

test('an access failure blocks the cluster instead of re-querying it every turn', async () => {
  let t0 = Date.now();
  const now = () => t0 + (Date.now() - t0) * 100;
  const fixture = accessFixture({ standMovesWork: false });
  // Five minutes of controller time: a stalled block must hold; the attempted gather id
  // also keeps the leaf out of the candidate list after the block expires.
  t0 = now();
  const result = await run(fixture, { now, deadlineMs: 300000 });
  const events = trace(fixture.events);
  const access = events.filter(entry => entry.event === 'gather_access');
  const failures = events.filter(entry => entry.event === 'task_action_failed');

  assert.equal(result.reason, 'deadline');
  assert.equal(access.length, 1, JSON.stringify(access.map(entry => entry.data)));
  assert.equal(access[0].data.outcome, 'access_failed');
  // Only the failed access attempt approaches the canopy; later explore anchors are a different
  // (bounded) behaviour and must not re-drive the gather cluster.
  const canopyMoves = fixture.moves.filter(([, y]) => y >= 63);
  assert.ok(canopyMoves.length <= 10, `gather move storm: ${JSON.stringify(canopyMoves)}`);
  assert.ok(failures.length <= 2, `failure storm: ${JSON.stringify(failures)}`);
});

// A 1-wide shaft under a canopy log: the A* has no route, so the agent must climb with a
// jump-place column. `lift` makes the server move_to a partial route that parks the agent closer
// to the log without arriving, which is the canopy case the ascent continuation recovers from.
function shaftFixture({ player = [6.5, 62, 0.5], log = [6, 70, 0], lift = false } = {}) {
  const status = { alive: true, ready: true, on_ground: true, in_water: false, busy: null,
    dimension: 'overworld', pos: [...player], time_of_day: 6000, health: 20, food: 20 };
  const inventory = { ...stoneKit, crafting_table: 1, cooked_beef: 8, cobblestone: 64 };
  const [px, py, pz] = player.map(Math.floor);
  const logKey = key(log);
  const placed = new Map();
  const dug = new Set();
  const digs = [];
  const places = [];
  const events = [];
  const abort = new AbortController();
  const blockAt = pos => {
    const at = key(pos);
    if (placed.has(at)) return placed.get(at);
    if (dug.has(at)) return 'air';
    if (at === logKey) return 'oak_log';
    const [x, y, z] = pos;
    if (x === px && z === pz && y >= py && y < log[1]) return 'air';
    return 'bedrock';
  };
  const block = pos => ({ name: blockAt(pos), diggable: blockAt(pos) !== 'bedrock' });
  const clear = pos => ['air', 'cave_air'].includes(blockAt(pos));
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(inventory).filter(([, count]) => count > 0)
      .map(([name, count]) => ({ name, count })) };
    if (route === 'events') return { events: [], last_seq: 1 };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') {
      return { blocks: body.types?.includes('oak_log') ? [{ name: 'oak_log', pos: [...log] }] : [] };
    }
    if (route === 'get_block') return block(body.pos);
    if (route === 'move_to') {
      if (lift) status.pos = [status.pos[0], Math.min(log[1] - 1, Math.floor(status.pos[1]) + 3), status.pos[2]];
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    if (route === 'dig') {
      const point = (body.pos ?? [body.x, body.y, body.z]).map(Math.floor);
      const name = blockAt(point);
      digs.push(point);
      dug.add(key(point));
      if (body.collect && name === 'oak_log') inventory.oak_log = (inventory.oak_log ?? 0) + 1;
      return {};
    }
    if (route === 'place') {
      const point = [body.x, body.y, body.z];
      places.push(point);
      placed.set(key(point), body.item);
      inventory[body.item] = (inventory[body.item] ?? 0) - 1;
      return {};
    }
    if (route === 'control') {
      if (body.jump && body.yaw === undefined) {
        status.pos = [status.pos[0], Math.floor(status.pos[1]) + 1, status.pos[2]];
        return {};
      }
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
    if (route === 'posture' || route === 'stop' || route === 'chat') return {};
    throw new Error('unexpected route ' + route);
  } };
  const trace = (event, data) => events.push([event, data]);
  return { client, status, inventory, blockAt, digs, places, events, abort, trace };
}

test('a canopy log above the agent is reached by pillaring and then dug', async () => {
  const fixture = shaftFixture();
  const result = await run(fixture);
  const events = trace(fixture.events);
  const access = events.find(entry => entry.event === 'gather_access');

  assert.equal(result.ok, true, JSON.stringify({ result, events: events.slice(-8) }));
  assert.ok(access, 'gather_access trace');
  assert.equal(access.data.method, 'pillar');
  assert.ok(access.data.placed >= 4, `placed ${access.data.placed}`);
  assert.ok(fixture.places.length >= 4, JSON.stringify(fixture.places));
  assert.deepEqual(fixture.digs, [[6, 70, 0]]);
});

test('a partial climb is continued, then a pillar finishes the reach', async () => {
  const fixture = shaftFixture({ lift: true });
  const result = await run(fixture, { deadlineMs: 20000 });
  const events = trace(fixture.events);
  const ascents = events.filter(entry => entry.event === 'gather_ascent');
  const access = events.find(entry => entry.event === 'gather_access');

  assert.ok(ascents.length >= 1, JSON.stringify({ result, events: events.map(entry => entry.event).slice(-12) }));
  assert.ok(ascents.length <= 2, `ascent attempts ${ascents.length}`);
  assert.ok(access, 'gather_access trace');
  assert.equal(access.data.method, 'pillar');
  assert.equal(access.data.outcome, 'access_ok');
  assert.equal(result.ok, true, JSON.stringify({ result, events: events.slice(-8) }));
  assert.deepEqual(fixture.digs, [[6, 70, 0]]);
});

test('a gather already in reach digs without walking onto the block', async () => {
  const fixture = accessFixture({ player: [5.5, 62, 0.5] });
  const result = await run(fixture);
  const events = trace(fixture.events);

  assert.equal(result.ok, true, JSON.stringify({ result, events: events.slice(-8) }));
  assert.equal(fixture.moves.length, 0, `no move should be issued, got ${JSON.stringify(fixture.moves)}`);
  assert.deepEqual(fixture.digs, [[6, 64, 0]]);
  assert.equal(fixture.inventory.oak_log, 1);
});