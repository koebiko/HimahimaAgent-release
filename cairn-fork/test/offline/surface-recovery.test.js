import assert from 'node:assert/strict';
import test from 'node:test';

const loadController = () => import('../../src/competition/task-engine/async-controller.js');

const tools = { stone_pickaxe: 1, stone_shovel: 1, stone_axe: 1 };
const key = pos => pos.join(',');
const inventoryItems = inventory => Object.entries(inventory).filter(([, count]) => count > 0)
  .map(([name, count]) => ({ name, count }));

function run(fixture, { task, deadlineMs = 7000 } = {}) {
  const clock = Date.now;
  return loadController().then(({ runAsyncAchievementController }) => runAsyncAchievementController({
    client: fixture.client,
    task,
    scope: { worldId: 'surface-recovery', sessionId: 'fixture' },
    signal: fixture.abort.signal,
    budget: { deadlineAt: clock() + deadlineMs },
    now: clock,
    jev: { async choose() { return 'a0'; } },
    trace: fixture.trace,
  }));
}

// A surface start that is teleported into a shaft once the controller focused a demand. Only the
// recorded surface stand can be walked to with the server move_to.
function shaftFixture({ pillar = false } = {}) {
  const surfaceY = 64;
  const status = { alive: true, ready: true, on_ground: true, in_water: false, busy: null,
    dimension: 'overworld', pos: [0.5, surfaceY, 0.5], time_of_day: 6000, health: 20, food: 20 };
  const inventory = { ...tools, cobblestone: pillar ? 64 : 2, stick: pillar ? 0 : 1 };
  const blocks = new Map();
  const events = [];
  const moves = [];
  const actions = [];
  const places = [];
  const abort = new AbortController();
  let teleported = false;
  const blockAt = pos => {
    const at = key(pos);
    if (blocks.has(at)) return { name: blocks.get(at), diggable: true };
    const [x, y, z] = pos;
    if (pillar) {
      if (x === 0 && z === 0 && y >= 40 && y <= 62) return { name: 'air', diggable: false };
      if (y < 63) return { name: 'bedrock', diggable: false };
      return { name: y === 63 ? 'stone' : 'air', diggable: y === 63 };
    }
    return { name: y < surfaceY ? 'stone' : 'air', diggable: y < surfaceY };
  };
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: inventoryItems(inventory) };
    if (route === 'events') return { events: [], last_seq: 1 };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return blockAt(body.pos);
    if (route === 'move_to') {
      moves.push([body.x, body.y, body.z]);
      if (!pillar && body.x === 0.5 && body.y === surfaceY && body.z === 0.5) {
        status.pos = [0.5, surfaceY, 0.5];
        return {};
      }
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    if (route === 'control') {
      if (body.jump) {
        actions.push(['jump', Math.round(status.pos[1])]);
        status.pos = [status.pos[0], Math.round(status.pos[1]) + 1, status.pos[2]];
      }
      return {};
    }
    if (route === 'place') {
      actions.push(['place', body.y]);
      places.push([body.x, body.y, body.z]);
      blocks.set(key([body.x, body.y, body.z]), body.item);
      inventory[body.item] = (inventory[body.item] ?? 0) - 1;
      return {};
    }
    if (route === 'craft') {
      inventory[body.item] = (inventory[body.item] ?? 0) + (body.count ?? 1);
      return { crafted: body.item, gained: body.count ?? 1 };
    }
    if (route === 'dig') {
      const pos = body.pos ?? [body.x, body.y, body.z];
      blocks.set(key(pos), 'air');
      return {};
    }
    if (route === 'posture' || route === 'stop' || route === 'chat') return {};
    throw new Error('unexpected route ' + route);
  } };
  const trace = (event, data) => {
    events.push([event, data]);
    if (event === 'navigation_step' && !teleported) {
      teleported = true;
      status.pos = [0.5, 40, 0.5];
    }
    if (event === 'surface_return') abort.abort();
  };
  return { client, status, inventory, events, moves, actions, places, abort, trace, blockAt };
}

// Cave-gate fixture modelled on the existing iron cave fixtures: the agent enters a cave, then
// loses its sword and is moved deep into a shaft; the retreat crumbs are then out of range.
function caveGateFixture() {
  const surfaceY = 64;
  const blocks = new Map();
  const put = (x, y, z, name) => blocks.set(key([x, y, z]), name);
  const stand = (x, y, z, air = 'air') => {
    put(x, y - 1, z, 'stone');
    put(x, y, z, air);
    put(x, y + 1, z, air);
    put(x, y + 2, z, air);
  };
  stand(0, 64, 0);
  stand(1, 64, 0);
  stand(2, 63, 0, 'cave_air');
  stand(3, 63, 0, 'cave_air');
  stand(4, 63, 0, 'cave_air');
  put(4, 63, 0, 'iron_ore');
  put(0, 62, 1, 'cave_air');
  put(0, 61, 1, 'air');
  put(0, 60, 1, 'air');
  const status = { alive: true, ready: true, on_ground: true, in_water: false, busy: null,
    dimension: 'overworld', pos: [0.5, surfaceY, 0.5], time_of_day: 6000, health: 20, food: 20 };
  const inventory = { ...tools, stone_sword: 1 };
  const events = [];
  const moves = [];
  const abort = new AbortController();
  let lostSword = false;
  let deep = false;
  // Open sky above the surface stand: the ground anchor is only recorded from a non-roofed
  // column, so a fixture with a bedrock lid would never record one.
  const blockAt = pos => blocks.get(key(pos)) ?? (pos[1] > surfaceY ? 'air' : 'bedrock');
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: [
      ...inventoryItems(inventory).filter(item => item.name !== 'stone_sword' || !lostSword)] };
    if (route === 'events') return { events: [], last_seq: 1 };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') {
      const caveOnly = body.types.includes('cave_air');
      const found = [...blocks].filter(([, name]) => body.types.includes(name) && (!caveOnly || name === 'cave_air'))
        .map(([pos, name]) => ({ pos: pos.split(',').map(Number), name }));
      return { blocks: found };
    }
    if (route === 'get_block') return { name: blockAt(body.pos), diggable: blockAt(body.pos) !== 'bedrock' };
    if (route === 'move_to') {
      moves.push([body.x, body.y, body.z]);
      if (deep && body.y >= 62) {
        status.pos = [body.x, body.y, body.z];
        return {};
      }
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    if (route === 'control') {
      if (lostSword) return {};
      const [x, y] = status.pos;
      const nx = x - Math.round(Math.sin(body.yaw));
      const nz = status.pos[2] + Math.round(Math.cos(body.yaw));
      const clear = (tx, ty, tz) => ['air', 'cave_air'].includes(blockAt([tx, ty, tz]));
      const landing = [y + Number(body.jump), y, y - 1].find(ny => clear(Math.floor(nx), ny, Math.floor(nz))
        && clear(Math.floor(nx), ny + 1, Math.floor(nz)) && !clear(Math.floor(nx), ny - 1, Math.floor(nz)));
      if (landing !== undefined) status.pos = [nx, landing, nz];
      if (!lostSword && nx === 3.5 && landing === 63) {
        lostSword = true;
        setTimeout(() => {
          status.pos = [3.5, 40, 0.5];
          deep = true;
        }, 20);
      }
      return {};
    }
    if (route === 'dig') {
      const pos = (body.pos ?? [body.x, body.y, body.z]).join(',');
      blocks.set(pos, 'air');
      if (/iron_ore/.test(blocks.get(pos) ?? '')) inventory.raw_iron = (inventory.raw_iron ?? 0) + 1;
      return {};
    }
    if (route === 'craft') {
      inventory[body.item] = (inventory[body.item] ?? 0) + (body.count ?? 1);
      return { crafted: body.item, gained: body.count ?? 1 };
    }
    if (route === 'place') {
      blocks.set(key([body.x, body.y, body.z]), body.item);
      return {};
    }
    if (route === 'posture' || route === 'stop' || route === 'chat') return {};
    throw new Error('unexpected route ' + route);
  } };
  const trace = (event, data) => {
    events.push([event, data]);
    if (event === 'surface_return') abort.abort();
  };
  return { client, status, inventory, events, moves, abort, trace, get lostSword() { return lostSword; } };
}

// A canopy start: the spawn column holds the tree (leaves at 71..80 over the ground cell). The
// anchor probe must return the ground stand, and a later tunnel must climb back to that layer,
// not to the canopy the agent spawned on.
function canopyFixture({ tunnelY = 48, drop = true, slope = false, anchorY = 64 } = {}) {
  const groundY = anchorY - 1;
  const status = { alive: true, ready: true, on_ground: true, in_water: false, busy: null,
    dimension: 'overworld', pos: [0.5, 77, 0.5], time_of_day: 6000, health: 20, food: 20 };
  const inventory = { ...tools, cobblestone: 2, stick: 1 };
  const events = [];
  const moves = [];
  const abort = new AbortController();
  let teleported = false;
  const blockAt = pos => {
    const [x, y, z] = pos;
    if (x === 0 && z === 0 && y >= 71 && y <= 80) return { name: 'oak_leaves', diggable: true };
    // An open slope: the drop column has sky above the stand, five blocks below the hill anchor.
    if (slope && x === 0 && z === 2 && y > tunnelY - 1) return { name: 'air', diggable: false };
    if (y <= groundY) return { name: 'stone', diggable: true };
    return { name: 'air', diggable: false };
  };
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: inventoryItems(inventory) };
    if (route === 'events') return { events: [], last_seq: 1 };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return blockAt(body.pos);
    if (route === 'move_to') {
      moves.push([body.x, body.y, body.z]);
      if (body.y >= groundY) {
        status.pos = [body.x, body.y, body.z];
        return {};
      }
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    if (route === 'dig' || route === 'place' || route === 'control'
      || route === 'posture' || route === 'stop' || route === 'chat') return {};
    throw new Error('unexpected route ' + route);
  } };
  const trace = (event, data) => {
    events.push([event, data]);
    // Drop the agent into the tunnel once the ground anchor has been probed.
    if (drop && event === 'surface_anchor' && !teleported) {
      teleported = true;
      status.pos = [0.5, tunnelY, 2.5];
    }
    if (event === 'surface_return') abort.abort();
  };
  return { client, status, inventory, events, moves, abort, trace };
}

// random-1: a shallow roofed cave under a hill anchor. Every move_to nudges the agent 0.8 m
// sideways at the same height and fails; the next attempt nudges it back. This is the
// 45-minute surface_return ping-pong (1.7M journal lines) the vertical-progress gate must break.
function surfacePingPongFixture({ pillar = false } = {}) {
  const surfaceY = 64;
  const caveY = 56;
  const blocks = new Map();
  const status = { alive: true, ready: true, on_ground: true, in_water: false, busy: null,
    dimension: 'overworld', pos: [0.5, surfaceY, 0.5], time_of_day: 6000, health: 20, food: 20 };
  const inventory = { ...tools, cobblestone: pillar ? 64 : 0 };
  const events = [];
  const moves = [];
  const places = [];
  const abort = new AbortController();
  const stall = { movesAfter: null };
  let teleported = false;
  const blockAt = pos => {
    const [x, y, z] = pos;
    const at = key([x, y, z]);
    if (blocks.has(at)) return { name: blocks.get(at), diggable: true };
    if (y <= 55) return { name: 'stone', diggable: true };
    // The teleported pocket: a two-cell-wide shaft with headroom under a stone roof at y=60.
    if (z === 2 && (x === 0 || x === 1) && y >= 56 && y <= 59) return { name: 'air', diggable: false };
    if (y <= 63) return { name: 'stone', diggable: true };
    return { name: 'air', diggable: false };
  };
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: inventoryItems(inventory) };
    if (route === 'events') return { events: [], last_seq: 1 };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return blockAt(body.pos);
    if (route === 'move_to') {
      moves.push([body.x, body.y, body.z]);
      if (teleported) status.pos = [status.pos[0] === 0.5 ? 1.3 : 0.5, caveY, 2.5];
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    if (route === 'control') {
      // Pillar jumps are bare controls; navigation pulses always carry a yaw.
      if (body.jump && body.yaw === undefined) {
        status.pos = [status.pos[0], Math.round(status.pos[1]) + 1, status.pos[2]];
      }
      return {};
    }
    if (route === 'place') {
      places.push([body.x, body.y, body.z]);
      blocks.set(key([body.x, body.y, body.z]), body.item);
      inventory[body.item] = (inventory[body.item] ?? 0) - 1;
      return {};
    }
    if (route === 'dig') return {};
    if (route === 'craft') {
      inventory[body.item] = (inventory[body.item] ?? 0) + (body.count ?? 1);
      return { crafted: body.item, gained: body.count ?? 1 };
    }
    if (route === 'posture' || route === 'stop' || route === 'chat' || route === 'equip') return {};
    throw new Error('unexpected route ' + route);
  } };
  const trace = (event, data) => {
    events.push([event, data]);
    // Drop the agent into the roofed cave once the hill anchor has been probed; a later
    // navigation step also lands it in the pocket when the refresh happens first.
    if ((event === 'surface_anchor' || event === 'navigation_step') && !teleported) {
      teleported = true;
      status.pos = [0.5, caveY, 2.5];
    }
    if (event === 'surface_return' && data.method === 'pillar') abort.abort();
    if (event === 'surface_return_stalled' && stall.mark === undefined) {
      // Deterministic observation: the next three traced turns are the cooldown window. A timer
      // only backstops a controller that stops emitting events; wall-clock load cannot empty it.
      stall.mark = moves.length;
      stall.turns = 0;
      setTimeout(() => {
        if (stall.movesAfter !== null) return;
        stall.movesAfter = moves.slice(stall.mark);
        abort.abort();
      }, 3000);
    } else if (stall.mark !== undefined && event !== 'surface_return_stalled') {
      stall.turns = (stall.turns ?? 0) + 1;
      if (stall.turns >= 3 && stall.movesAfter === null) {
        stall.movesAfter = moves.slice(stall.mark);
        abort.abort();
      }
    }
  };
  return { client, status, inventory, events, moves, places, abort, trace, stall };
}

test('a surface-material gate underground walks back to a recorded surface stand', async () => {
  const fixture = shaftFixture();
  const result = await run(fixture, { task: { target: { item: 'cobblestone', quantity: 6 }, goal: {} } });
  const events = fixture.events.map(([event, data]) => ({ event, data }));
  const returned = events.find(entry => entry.event === 'surface_return');
  const anchor = events.find(entry => entry.event === 'surface_anchor');

  assert.ok(anchor, JSON.stringify({ result, events: events.map(entry => entry.event).slice(-20) }));
  assert.equal(anchor.data.pos[1], 64);
  assert.ok(returned, JSON.stringify({ result, events: events.map(entry => entry.event).slice(-20) }));
  assert.equal(returned.data.method, 'stand');
  assert.equal(Math.round(returned.data.from[1]), 40);
  assert.equal(Math.round(returned.data.to[1]), 64);
  assert.ok(fixture.moves.some(([x, y, z]) => x === 0.5 && y === 64 && z === 0.5));
  assert.equal(Math.round(fixture.status.pos[1]), 64);
});

test('crumb retreats that all fail hand over to the surface return', async () => {
  const fixture = caveGateFixture();
  const result = await run(fixture, { task: { target: { item: 'raw_iron', quantity: 1 }, goal: {} }, deadlineMs: 8000 });
  const events = fixture.events.map(([event, data]) => ({ event, data }));
  const returned = events.find(entry => entry.event === 'surface_return');

  assert.ok(fixture.lostSword, 'the cave fixture must have lost the sword');
  assert.ok(returned, JSON.stringify({ result, events: events.map(entry => entry.event).slice(-25) }));
  assert.equal(returned.data.method, 'stand');
  assert.ok(Math.round(fixture.status.pos[1]) >= 62, JSON.stringify(fixture.status.pos));
  assert.ok(!events.some(entry => entry.event === 'tool_gate_retreat'), 'the failed retreat must not be reported as success');
});

test('a canopy spawn records the ground anchor and a later tunnel returns to it', async () => {
  const fixture = canopyFixture();
  const result = await run(fixture, { task: { target: { item: 'cobblestone', quantity: 6 }, goal: {} }, deadlineMs: 8000 });
  const events = fixture.events.map(([event, data]) => ({ event, data }));
  const anchor = events.find(entry => entry.event === 'surface_anchor');
  const returned = events.find(entry => entry.event === 'surface_return');

  assert.ok(anchor, JSON.stringify({ result, events: events.map(entry => entry.event).slice(-20) }));
  assert.deepEqual(anchor.data.pos, [0, 64, 0]);
  assert.ok(returned, JSON.stringify({ result, events: events.map(entry => entry.event).slice(-20) }));
  assert.equal(Math.round(returned.data.to[1]), 64, 'the return targets the ground anchor, not the canopy');
  assert.equal(Math.round(fixture.status.pos[1]), 64);
});

test('a canopy stand above the anchor does not trigger a surface return', async () => {
  const fixture = canopyFixture({ drop: false });
  await run(fixture, { task: { target: { item: 'cobblestone', quantity: 6 }, goal: {} }, deadlineMs: 3000 });
  const events = fixture.events.map(([event, data]) => ({ event, data }));
  assert.ok(events.some(entry => entry.event === 'surface_anchor'), 'the ground anchor is still recorded');
  assert.ok(!events.some(entry => entry.event === 'surface_return'),
    `canopy must not return to the surface: ${JSON.stringify(events.map(entry => entry.event).slice(-20))}`);
});

test('open ground a few blocks below the anchor is not treated as underground', async () => {
  // The surface return used to fire on every shallow dip under a hill anchor, which walked the
  // agent out of its own wood search and back again (14 returns in 20 minutes online).
  const fixture = canopyFixture({ tunnelY: 59, slope: true });
  await run(fixture, { task: { target: { item: 'cobblestone', quantity: 6 }, goal: {} }, deadlineMs: 4000 });
  const events = fixture.events.map(([event, data]) => ({ event, data }));
  assert.ok(events.some(entry => entry.event === 'surface_anchor'), 'the ground anchor is recorded');
  assert.ok(!events.some(entry => entry.event === 'surface_return'),
    `shallow open ground must not return: ${JSON.stringify(events.map(entry => entry.event).slice(-20))}`);
});

test('a deep open valley below a hill anchor is not treated as underground', async () => {
  // The old depth > 8 shortcut called a 10-block exposed dip under a hill anchor "underground"
  // even with open sky overhead. Only a roofed column or a genuinely deep exit may return.
  const fixture = canopyFixture({ anchorY: 66, tunnelY: 56, slope: true });
  await run(fixture, { task: { target: { item: 'cobblestone', quantity: 6 }, goal: {} }, deadlineMs: 4000 });
  const events = fixture.events.map(([event, data]) => ({ event, data }));
  const anchor = events.find(entry => entry.event === 'surface_anchor');
  assert.equal(anchor?.data.pos[1], 66, 'the hill anchor is recorded two blocks above the old ground');
  assert.ok(!events.some(entry => entry.event === 'surface_return'),
    `an open valley must not return: ${JSON.stringify(events.map(entry => entry.event).slice(-20))}`);
});

test('a bounded jump-then-place pillar climbs when no stand is reachable', async () => {
  const fixture = shaftFixture({ pillar: true });
  const result = await run(fixture, { task: { target: { item: 'cobblestone', quantity: 6 }, goal: {} }, deadlineMs: 8000 });
  const events = fixture.events.map(([event, data]) => ({ event, data }));
  const returned = events.find(entry => entry.event === 'surface_return');

  assert.ok(returned, JSON.stringify({ result, events: events.map(entry => entry.event).slice(-20) }));
  assert.equal(returned.data.method, 'pillar');
  assert.ok(returned.data.placed >= 4, `placed ${returned.data.placed}`);
  assert.ok(fixture.places.length >= 4, JSON.stringify(fixture.places));
  assert.ok(Math.round(fixture.status.pos[1]) >= 44, `final y ${fixture.status.pos[1]}`);
  // Each place fills the cell the agent just jumped out of, after the jump.
  for (let index = 0; index < fixture.places.length; index++) {
    const jump = fixture.actions[index * 2];
    const place = fixture.actions[index * 2 + 1];
    assert.deepEqual(jump, ['jump', 40 + index], `sequence ${JSON.stringify(fixture.actions)}`);
    assert.deepEqual(place, ['place', 40 + index]);
  }
});

test('same-height surface-return ping-pong degrades to a pillar climb', async () => {
  const fixture = surfacePingPongFixture({ pillar: true });
  const result = await run(fixture, { task: { target: { item: 'cobblestone', quantity: 6 }, goal: {} }, deadlineMs: 9000 });
  const events = fixture.events.map(([event, data]) => ({ event, data }));
  const returned = events.find(entry => entry.event === 'surface_return');
  assert.ok(returned, JSON.stringify({ result, events: events.map(entry => entry.event).slice(-20) }));
  assert.equal(returned.data.method, 'pillar',
    'the 0.8-cell stand/anchor nudges must not count as a return');
  assert.ok(returned.data.placed >= 1, `placed ${returned.data.placed}`);
  assert.ok(fixture.places.length >= 1, JSON.stringify(fixture.places));
  assert.ok(fixture.status.pos[1] > 56, `final y ${fixture.status.pos[1]}`);
});

test('three surface-return rounds without climbing cool the gate and release the main loop', async () => {
  const fixture = surfacePingPongFixture();
  const result = await run(fixture, { task: { target: { item: 'cobblestone', quantity: 6 }, goal: {} }, deadlineMs: 20000 });
  const events = fixture.events.map(([event, data]) => ({ event, data }));
  const stalled = events.find(entry => entry.event === 'surface_return_stalled');
  assert.ok(stalled, JSON.stringify({ result, events: events.map(entry => entry.event).slice(-30) }));
  assert.ok(stalled.data.stalls >= 3, `stalls ${stalled.data.stalls}`);
  assert.ok(Array.isArray(fixture.stall.movesAfter), 'the 30 s cooldown window is observed');
  const surfaceMoves = fixture.stall.movesAfter.filter(([, y]) => y >= 60);
  assert.deepEqual(surfaceMoves, [],
    `no surface moves during the cooldown: ${JSON.stringify(fixture.stall.movesAfter)}`);
  assert.ok(!events.some(entry => entry.event === 'surface_return_started'
    && events.indexOf(entry) > events.indexOf(stalled)), 'the stalled run must not restart in-cooldown');
});

// random-4: a 2x2 spruce top has neighbouring pads, so the isolated-pillar rule refused every
// canopy descent and the first failed log access cooled the whole trunk cluster for 300 s.
// This fixture puts the log eight blocks below the leaves and only a single stone platform in
// the 2-7 block drop window. The agent must drop through the canopy, then walk to the trunk and
// collect the log.
function canopyLogFixture() {
  const status = { alive: true, ready: true, on_ground: true, in_water: false, busy: null,
    dimension: 'overworld', pos: [0.5, 68, 0.5], time_of_day: 6000, health: 20, food: 20 };
  const inventory = { ...tools, cobblestone: 2, stick: 1 };
  const blocks = new Map();
  const put = (x, y, z, name) => blocks.set(key([x, y, z]), name);
  for (const x of [0, 1]) {
    for (const z of [0, 1]) put(x, 67, z, 'oak_leaves');
  }
  put(0, 64, 0, 'stone');
  put(2, 60, 0, 'oak_log');
  put(2, 59, 0, 'stone');
  const blockAt = pos => {
    const [x, y, z] = pos;
    const known = blocks.get(key([x, y, z]));
    if (known) return known;
    if (y <= 55) return 'stone';
    return 'air';
  };
  const clear = pos => ['air', 'cave_air'].includes(blockAt(pos));
  const block = pos => ({ name: blockAt(pos), diggable: blockAt(pos) !== 'bedrock' });
  const events = [];
  const moves = [];
  const abort = new AbortController();
  const descendToLanding = () => {
    const x = Math.floor(status.pos[0]);
    const z = Math.floor(status.pos[2]);
    let y = Math.floor(status.pos[1]) - 1;
    while (y > -64 && clear([x, y, z])) y--;
    status.pos = [status.pos[0], y + 1, status.pos[2]];
  };
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: inventoryItems(inventory) };
    if (route === 'events') return { events: [], last_seq: 1 };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [{ name: 'oak_log', pos: [2, 60, 0] }] };
    if (route === 'get_block') return block(body.pos);
    if (route === 'move_to') {
      moves.push([body.x, body.y, body.z]);
      const target = [Math.floor(body.x), Math.round(body.y), Math.floor(body.z)];
      if (clear(target) && clear([target[0], target[1] + 1, target[2]])
        && !clear([target[0], target[1] - 1, target[2]])) {
        status.pos = [target[0] + 0.5, target[1], target[2] + 0.5];
        return {};
      }
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    if (route === 'dig') {
      const point = (body.pos ?? [body.x, body.y, body.z]).map(Math.floor);
      const was = blockAt(point);
      blocks.set(key(point), 'air');
      if (was === 'oak_log') inventory.oak_log = (inventory.oak_log ?? 0) + 1;
      const [px, , pz] = status.pos.map(Math.floor);
      if (point[0] === px && point[2] === pz && point[1] === Math.floor(status.pos[1]) - 1) {
        descendToLanding();
      }
      return {};
    }
    if (route === 'place' || route === 'control' || route === 'posture'
      || route === 'stop' || route === 'chat') return {};
    if (route === 'craft') {
      inventory[body.item] = (inventory[body.item] ?? 0) + (body.count ?? 1);
      return { crafted: body.item, gained: body.count ?? 1 };
    }
    throw new Error('unexpected route ' + route);
  } };
  const trace = (event, data) => {
    events.push([event, data]);
    if (event === 'surface_return') abort.abort();
  };
  return { client, status, inventory, events, moves, abort, trace };
}

test('a 2x2 canopy with a log below drops through the leaves and gathers the log', async () => {
  const fixture = canopyLogFixture();
  const result = await run(fixture, { task: { target: { item: 'oak_log', quantity: 1 }, goal: {} },
    deadlineMs: 9000 });
  const events = fixture.events.map(([event, data]) => ({ event, data }));
  const descended = events.find(entry => entry.event === 'canopy_escape_descended'
    || entry.event === 'tree_pillar_descended');

  assert.ok(descended, JSON.stringify(events.map(entry => entry.event).slice(-25)));
  assert.ok((fixture.inventory.oak_log ?? 0) >= 1, JSON.stringify({ result, inventory: fixture.inventory }));
  assert.ok(Math.round(fixture.status.pos[1]) <= 65, `final y ${fixture.status.pos[1]}`);
  assert.ok(Math.abs(fixture.status.pos[1] - 68) > 2
    || Math.hypot(fixture.status.pos[0] - 0.5, fixture.status.pos[2] - 0.5) > 2,
  'the agent must leave the original canopy cell');
  assert.ok(!events.some(entry => entry.event === 'iron_branch_cell_blocked'),
    'the canopy descent must happen before a cluster/start quarantine');
});

test('a new surface return starts its best height at the body and keeps climbing', async () => {
  const { surfaceReturnStart, surfaceReturnAdvance } = await loadController();
  const state = { active: false, bestY: -Infinity, stalls: 0, cooldownUntil: 0, recentCells: [] };
  // The previous return reached 67 and left that best height behind.
  surfaceReturnStart(state, 67);
  assert.equal(surfaceReturnAdvance(state, 67), true);
  assert.equal(state.bestY, 67);
  // A new descent starts a new return at 37; 43 → 49 → 55 is real progress, not a stall.
  surfaceReturnStart(state, 37);
  for (const y of [37, 43, 49, 55]) {
    assert.equal(surfaceReturnAdvance(state, y), true, `y=${y} must keep the return alive`);
  }
  assert.equal(state.bestY, 55);
  // A genuinely flat run still cools the gate on the third round.
  surfaceReturnStart(state, 55);
  assert.equal(surfaceReturnAdvance(state, 55), true);
  assert.equal(surfaceReturnAdvance(state, 55), true);
  assert.equal(surfaceReturnAdvance(state, 55), false);
});

test('supply candidates are measured from the fixed base, not the previous step', async () => {
  const { supplyCandidateAllowed } = await loadController();
  const base = { pos: [0, 64, 0] };
  // Every step is within 32 of the previous point, but the second one is 45 from the base.
  assert.equal(supplyCandidateAllowed({ base, fallback: [0, 64, 0], candidatePos: [25, 64, 0] }), true);
  assert.equal(supplyCandidateAllowed({ base, fallback: [25, 64, 0], candidatePos: [45, 64, 0] }), false);
  // A hand craft has no position and is never filtered.
  assert.equal(supplyCandidateAllowed({ base, fallback: [45, 64, 0], candidatePos: null }), true);
});