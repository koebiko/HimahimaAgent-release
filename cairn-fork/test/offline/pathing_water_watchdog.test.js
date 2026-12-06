import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import {
  awaitGoalReached,
  createPathProgressWatchdog,
  createWaterProgressWatchdog,
  pathingFailureReason,
} from '../../src/skills/_pathing.js';

function makeBot({ x = 0, y = 64, z = 0, isInWater = true, oxygenLevel = 20 } = {}) {
  return {
    entity: {
      isInWater,
      position: { x, y, z },
    },
    oxygenLevel,
  };
}

function makeLogger() {
  const records = [];
  return {
    logger: {
      warn(evt, fields = {}) { records.push({ evt, ...fields }); },
    },
    records,
  };
}

test('water progress watchdog reports waterStall after no movement in water', () => {
  let t = 0;
  const bot = makeBot();
  const watchdog = createWaterProgressWatchdog(bot, { now: () => t, stallMs: 1000 });

  t = 999;
  assert.equal(watchdog.sample(), null);

  t = 1000;
  const result = watchdog.sample();
  assert.equal(result.kind, 'waterStall');
  assert.equal(result.stuckMs, 1000);
});

test('water progress watchdog resets when the bot moves in water', () => {
  let t = 0;
  const bot = makeBot();
  const watchdog = createWaterProgressWatchdog(bot, { now: () => t, stallMs: 1000 });

  t = 900;
  bot.entity.position = { x: 1, y: 64, z: 0 };
  assert.equal(watchdog.sample(), null);

  t = 1500;
  assert.equal(watchdog.sample(), null);

  t = 1900;
  const result = watchdog.sample();
  assert.equal(result.kind, 'waterStall');
  assert.equal(result.stuckMs, 1000);
});

test('water progress watchdog resets when leaving water', () => {
  let t = 0;
  const bot = makeBot();
  const watchdog = createWaterProgressWatchdog(bot, { now: () => t, stallMs: 1000 });

  t = 900;
  bot.entity.isInWater = false;
  assert.equal(watchdog.sample(), null);

  t = 1500;
  bot.entity.isInWater = true;
  assert.equal(watchdog.sample(), null);
});

test('water progress watchdog treats improving oxygen as recovery progress', () => {
  let t = 0;
  const bot = makeBot({ oxygenLevel: 8 });
  const watchdog = createWaterProgressWatchdog(bot, { now: () => t, stallMs: 1000 });

  t = 900;
  bot.oxygenLevel = 10;
  assert.equal(watchdog.sample(), null);

  t = 1500;
  assert.equal(watchdog.sample(), null);
});

test('path progress watchdog reports stuck after no dry-land movement', () => {
  let t = 0;
  const bot = makeBot({ isInWater: false });
  bot.pathfinderOwner = {
    currentOwner: () => 'skill',
    isIdle: () => false,
  };
  const watchdog = createPathProgressWatchdog(bot, { now: () => t, stallMs: 1000 });

  t = 999;
  assert.equal(watchdog.sample(), null);

  t = 1000;
  const result = watchdog.sample();
  assert.equal(result.kind, 'stuck');
  assert.equal(result.stuckMs, 1000);
  assert.deepEqual(result.position, { x: 0, y: 64, z: 0 });
  assert.equal(result.owner, 'skill');
  assert.equal(result.pathfinderIdle, false);
});

test('path progress watchdog isolates pathfinder context read failures', () => {
  let t = 0;
  const bot = makeBot({ isInWater: false });
  bot.pathfinderOwner = {
    currentOwner: () => {
      throw new Error('owner unavailable');
    },
    isIdle: () => {
      throw new Error('idle unavailable');
    },
  };
  const watchdog = createPathProgressWatchdog(bot, { now: () => t, stallMs: 1000 });

  t = 1000;
  const result = watchdog.sample();

  assert.equal(result.kind, 'stuck');
  assert.equal(result.owner, null);
  assert.equal(result.pathfinderIdle, null);
  assert.equal(result.ownerError, 'owner unavailable');
  assert.equal(result.pathfinderIdleError, 'idle unavailable');
});

test('path progress watchdog resets on movement and ignores water', () => {
  let t = 0;
  const bot = makeBot({ isInWater: false });
  const watchdog = createPathProgressWatchdog(bot, { now: () => t, stallMs: 1000 });

  t = 900;
  bot.entity.position = { x: 1, y: 64, z: 0 };
  assert.equal(watchdog.sample(), null);

  t = 1500;
  assert.equal(watchdog.sample(), null);

  t = 1900;
  bot.entity.isInWater = true;
  assert.equal(watchdog.sample(), null);

  t = 2800;
  bot.entity.isInWater = false;
  assert.equal(watchdog.sample(), null);
});

test('awaitGoalReached returns stuck and stops the owned path', async () => {
  const bot = new EventEmitter();
  let stopCalls = 0;
  Object.assign(bot, {
    entity: {
      isInWater: false,
      position: { x: 0, y: 64, z: 0 },
    },
    oxygenLevel: 20,
    pathfinderOwner: {
      stop(token) {
        assert.equal(token.id, 'skill-token');
        stopCalls += 1;
      },
      currentOwner: () => 'skill',
      isIdle: () => false,
    },
  });

  const result = await awaitGoalReached(bot, null, 1000, {
    ownerToken: { id: 'skill-token' },
    pathStallMs: 10,
    watchdogIntervalMs: 5,
  });

  assert.equal(result.kind, 'stuck');
  assert.equal(stopCalls, 1);
  assert.match(pathingFailureReason(result), /^stuck \(\d+ms at 0,64,0\)$/);
});

test('awaitGoalReached stops the owned path on timeout', async () => {
  const bot = new EventEmitter();
  const ownerToken = { id: 'skill-token' };
  let stopCalls = 0;
  Object.assign(bot, {
    entity: {
      isInWater: false,
      position: { x: 0, y: 64, z: 0 },
    },
    oxygenLevel: 20,
    pathfinderOwner: {
      stop(token) {
        assert.equal(token, ownerToken);
        stopCalls += 1;
      },
      currentOwner: () => 'skill',
      isIdle: () => false,
    },
  });

  const result = await awaitGoalReached(bot, null, 10, {
    ownerToken,
    enablePathWatchdog: false,
    watchdogIntervalMs: 5,
  });

  assert.equal(result.kind, 'timeout');
  assert.equal(stopCalls, 1);
});

test('awaitGoalReached preserves pathfinder noPath and timeout statuses', async () => {
  async function runPathStatus(status) {
    const bot = new EventEmitter();
    Object.assign(bot, {
      entity: {
        isInWater: false,
        position: { x: 0, y: 64, z: 0 },
      },
      oxygenLevel: 20,
    });
    const resultPromise = awaitGoalReached(bot, null, 1000, {
      enablePathWatchdog: false,
      watchdogIntervalMs: 5,
    });
    bot.emit('path_update', { status });
    return resultPromise;
  }

  assert.equal((await runPathStatus('noPath')).kind, 'noPath');
  const timeout = await runPathStatus('timeout');
  assert.equal(timeout.kind, 'timeout');
  assert.equal(pathingFailureReason(timeout), 'timeout');
});

test('awaitGoalReached stops the owned path on non-reactive abort', async () => {
  const bot = new EventEmitter();
  const ownerToken = { id: 'skill-token' };
  const controller = new AbortController();
  let stopCalls = 0;
  Object.assign(bot, {
    entity: {
      isInWater: false,
      position: { x: 0, y: 64, z: 0 },
    },
    oxygenLevel: 20,
    pathfinderOwner: {
      stop(token) {
        assert.equal(token, ownerToken);
        stopCalls += 1;
      },
    },
  });

  const resultPromise = awaitGoalReached(bot, controller.signal, 1000, {
    ownerToken,
    enablePathWatchdog: false,
    watchdogIntervalMs: 5,
  });
  controller.abort('skill timed out');
  const result = await resultPromise;

  assert.equal(result.kind, 'preempted');
  assert.equal(stopCalls, 1);
});

test('awaitGoalReached does not duplicate reactive-preempt path stops', async () => {
  const bot = new EventEmitter();
  const ownerToken = { id: 'skill-token' };
  const controller = new AbortController();
  let stopCalls = 0;
  Object.assign(bot, {
    entity: {
      isInWater: false,
      position: { x: 0, y: 64, z: 0 },
    },
    oxygenLevel: 20,
    pathfinderOwner: {
      stop() {
        stopCalls += 1;
      },
    },
  });

  const resultPromise = awaitGoalReached(bot, controller.signal, 1000, {
    ownerToken,
    enablePathWatchdog: false,
    watchdogIntervalMs: 5,
  });
  controller.abort('reactive-preempt');
  const result = await resultPromise;

  assert.equal(result.kind, 'preempted');
  assert.equal(stopCalls, 0);
});

test('awaitGoalReached fails closed when abort listener registration throws', async () => {
  const bot = new EventEmitter();
  Object.assign(bot, {
    entity: {
      isInWater: false,
      position: { x: 0, y: 64, z: 0 },
    },
    oxygenLevel: 20,
  });
  const signal = {
    aborted: false,
    addEventListener() {
      throw new Error('abort listener unavailable');
    },
    removeEventListener() {},
  };

  const result = await awaitGoalReached(bot, signal, 10, {
    enablePathWatchdog: false,
    watchdogIntervalMs: 5,
  });

  assert.equal(result.kind, 'signalError');
  assert.equal(result.err, 'abort listener unavailable');
});

test('awaitGoalReached logs abort listener cleanup failures', async () => {
  const bot = new EventEmitter();
  Object.assign(bot, {
    entity: {
      isInWater: false,
      position: { x: 0, y: 64, z: 0 },
    },
    oxygenLevel: 20,
  });
  const signal = {
    aborted: false,
    addEventListener() {},
    removeEventListener() {
      throw new Error('abort listener cleanup failed');
    },
  };
  const { logger, records } = makeLogger();

  const resultPromise = awaitGoalReached(bot, signal, 1000, {
    enablePathWatchdog: false,
    logger,
  });
  bot.emit('goal_reached');
  const result = await resultPromise;

  assert.equal(result.kind, 'reached');
  assert.deepEqual(records, [
    { evt: 'path.abort-listener-remove-error', err: 'abort listener cleanup failed' },
  ]);
});

test('awaitGoalReached fails closed when bot listener registration throws', async () => {
  class ListenerFailureBot extends EventEmitter {
    on(eventName, listener) {
      if (eventName === 'path_update') throw new Error('path listener unavailable');
      return super.on(eventName, listener);
    }
  }
  const bot = new ListenerFailureBot();
  Object.assign(bot, {
    entity: {
      isInWater: false,
      position: { x: 0, y: 64, z: 0 },
    },
    oxygenLevel: 20,
  });

  const result = await awaitGoalReached(bot, null, 1000, {
    enablePathWatchdog: false,
    watchdogIntervalMs: 5,
  });

  assert.equal(result.kind, 'eventError');
  assert.equal(result.err, 'path listener unavailable');
  assert.equal(pathingFailureReason(result), 'eventError (path listener unavailable)');
  assert.equal(bot.listenerCount('goal_reached'), 0);
});

test('awaitGoalReached logs bot listener cleanup failures', async () => {
  class RemoveFailureBot extends EventEmitter {
    removeListener(eventName, listener) {
      if (eventName === 'path_update') throw new Error('path listener cleanup failed');
      return super.removeListener(eventName, listener);
    }
  }
  const bot = new RemoveFailureBot();
  Object.assign(bot, {
    entity: {
      isInWater: false,
      position: { x: 0, y: 64, z: 0 },
    },
    oxygenLevel: 20,
  });
  const { logger, records } = makeLogger();

  const resultPromise = awaitGoalReached(bot, null, 1000, {
    enablePathWatchdog: false,
    logger,
  });
  bot.emit('goal_reached');
  const result = await resultPromise;

  assert.equal(result.kind, 'reached');
  assert.deepEqual(records, [
    { evt: 'path.listener-remove-error', event: 'path_update', err: 'path listener cleanup failed' },
  ]);
});

test('awaitGoalReached reports owner stop failures on path stalls', async () => {
  const bot = new EventEmitter();
  const ownerToken = { id: 'skill-token' };
  let stopCalls = 0;
  Object.assign(bot, {
    entity: {
      isInWater: false,
      position: { x: 0, y: 64, z: 0 },
    },
    oxygenLevel: 20,
    pathfinderOwner: {
      stop(token) {
        assert.equal(token, ownerToken);
        stopCalls += 1;
        throw new Error('owner stop failed');
      },
      currentOwner: () => 'skill',
      isIdle: () => false,
    },
  });

  const result = await awaitGoalReached(bot, null, 1000, {
    ownerToken,
    pathStallMs: 10,
    watchdogIntervalMs: 5,
  });

  assert.equal(result.kind, 'stuck');
  assert.equal(stopCalls, 1);
  assert.equal(result.stopError, 'owner stop failed');
});

// Controller-level bounded water episode: a fully enclosed 1x1 water pit has no shore, no
// material and no diggable exit. After the unified 20 s stall the recovery may bypass its old
// cooldown once (stage 2), then falls back to a bounded directional drift (stage 3).
test('the water episode escalates through the forced escape and a bounded drift without exploring land', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  let clock = 100000;
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 62, 0.5], dimension: 'overworld',
    on_ground: true, in_water: true, submerged: false, oxygen: 20, health: 20, food: 20, time_of_day: 6000 };
  const events = [];
  const abort = new AbortController();
  const backstop = setTimeout(() => abort.abort(), 15000);
  const client = { async call(route, body = {}) {
    if (route === 'status') { clock += 5000; return { ...status }; }
    if (route === 'inventory') return { items: [{ name: 'stone_pickaxe', count: 1 }] };
    if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') {
      const [x, y, z] = body.pos;
      if (x === 0 && z === 0 && y <= 62) return { name: 'water', properties: { level: 0 } };
      return { name: 'stone', diggable: false };
    }
    if (route === 'move_to') throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    if (route === 'control') {
      // Yield so the abort timer and the guard interval can run under the virtual clock.
      await new Promise(resolve => setTimeout(resolve, 0));
      return {};
    }
    if (['posture', 'stop', 'chat'].includes(route)) return {};
    if (route === 'place') return {};
    return {};
  } };
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {}, initialMethod: 'surface_gather' },
    scope: { worldId: 'water-stage-episode', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: clock + 300000 },
    now: () => clock,
    jevActionPolicy: 'active',
    jev: { async decide() { return { choice: 'a0' }; },
      async countTokens({ requests }) { return { results: requests.map(() => ({ input_tokens: 200 })) }; } },
    trace(event, data) {
      events.push([event, data]);
      if (event === 'water_stage_upgraded' && data?.stage === 3) {
        setTimeout(() => abort.abort(), 400);
      }
    },
  });
  clearTimeout(backstop);
  const stages = events.filter(([event]) => event === 'water_stage_upgraded').map(([, data]) => data.stage);
  assert.ok(stages.includes(2), `the forced escape stage must run: ${JSON.stringify(stages)}`);
  assert.ok(stages.includes(3), `the bounded drift stage must follow a failed escape: ${JSON.stringify(stages)}`);
  assert.ok(!events.some(([event]) => event === 'explore_targets'),
    'no land explore may be dispatched while the body is in water');
});

// night-1 (de89c44): the body floated under a solid andesite cap at (61,-65) while the nearest
// air shaft was one column west at (60,-65). Suspended clear_head digs were 25x slower and
// always interrupted by the oxygen tick.
const cappedColumnTerrain = (x, y, z) => {
  if (x === 60 && z === -65 && y >= 43 && y <= 46) return 'air';
  if ((x === 61 || x === 60) && z === -65) return y >= 40 && y <= 42 ? 'water' : 'stone';
  return 'stone';
};

test('connected water air pockets are found across columns and beat a suspended ceiling cut', async () => {
  const { findWaterAirPocket, canDigWaterCeiling, survivalChoices } =
    await import('../../src/competition/task-engine/tactical-safety.js');
  const block = pos => ({ name: cappedColumnTerrain(...pos), diggable: cappedColumnTerrain(...pos) === 'stone' });
  const read = async pos => block(pos);
  const pocket = await findWaterAirPocket(read, [61.5, 40, -64.5], { radius: 3, maxRise: 4 });
  assert.ok(pocket, 'expected a cross-column air pocket');
  assert.deepEqual(pocket.column, [60, 40, -65]);
  assert.equal(pocket.rise, 43);
  assert.equal(canDigWaterCeiling({ on_ground: false }, block([61, 43, -64])), false,
    'a floating body may not dig its ceiling');
  assert.equal(canDigWaterCeiling({ on_ground: true }, block([61, 43, -64])), true);

  const client = { async call(route, body) { return block(body.pos); } };
  const suspended = await survivalChoices(client, { status: { pos: [61.5, 40, -64.5], on_ground: false,
    submerged: true, in_water: true, oxygen: 10 } }, { hazard: 'water', failed: new Set() }, null, []);
  assert.ok(!suspended.some(choice => choice.id === 'clear_head'),
    `no suspended clear_head: ${JSON.stringify(suspended)}`);
  assert.ok(suspended.some(choice => /air pocket/.test(choice.label)
    && choice.pos[0] === 60.5 && choice.pos[2] === -64.5), JSON.stringify(suspended));

  const grounded = await survivalChoices(client, { status: { pos: [61.5, 40, -64.5], on_ground: true,
    submerged: true, in_water: true, oxygen: 10 } }, { hazard: 'water', failed: new Set() }, null, []);
  const pocketIndex = grounded.findIndex(choice => /air pocket/.test(choice.label));
  const cutIndex = grounded.findIndex(choice => choice.id === 'clear_head');
  assert.ok(pocketIndex >= 0, JSON.stringify(grounded));
  assert.ok(cutIndex >= 0, 'a grounded body may still clear its ceiling');
  assert.ok(pocketIndex < cutIndex, `the pocket must precede clear_head: ${JSON.stringify(grounded)}`);
});

test('the controller swims to the neighbouring air pocket and then up, without a suspended ceiling dig', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const status = { alive: true, ready: true, busy: null, pos: [61.5, 40, -64.5], dimension: 'overworld',
    on_ground: false, in_water: true, submerged: true, oxygen: 15, health: 20, food: 20, time_of_day: 6000 };
  const controls = [];
  const digs = [];
  const events = [];
  const abort = new AbortController();
  const backstop = setTimeout(() => abort.abort(), 12000);
  const client = { async call(route, body = {}) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: [{ name: 'stone_pickaxe', count: 1 }] };
    if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') {
      const name = cappedColumnTerrain(...body.pos);
      return { name, diggable: name === 'stone', properties: {} };
    }
    if (route === 'dig') {
      digs.push([...(body.pos ?? [body.x, body.y, body.z])]);
      return {};
    }
    if (route === 'move_to') throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    if (route === 'control') {
      controls.push({ body: { ...body }, pos: [...status.pos], oxygen: status.oxygen });
      if (status.oxygen > 12 && body.forward && !body.jump) {
        // The first west swim arrives on the pocket column at (60,-65).
        status.pos = [60.5, 40, -64.5];
        status.oxygen = 11;
      } else if (status.oxygen <= 12 && body.jump && !body.forward) {
        status.pos = [60.5, 43.5, -64.5];
        status.oxygen = 16;
        setTimeout(() => abort.abort(), 600);
      }
      return {};
    }
    if (['posture', 'stop', 'chat', 'place'].includes(route)) return {};
    return {};
  } };
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {}, initialMethod: 'surface_gather' },
    scope: { worldId: 'water-air-pocket', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: Date.now() + 10000 },
    jevActionPolicy: 'active',
    jev: { async decide() { return { choice: 'a0' }; },
      async countTokens({ requests }) { return { results: requests.map(() => ({ input_tokens: 200 })) }; } },
    trace(event, data) { events.push([event, data]); },
  });
  clearTimeout(backstop);
  assert.ok(events.some(([event, data]) => event === 'water_air_pocket'
    && data.column[0] === 60 && data.column[2] === -65), JSON.stringify(
    events.filter(([event]) => event.startsWith('water')).map(([event, data]) => [event, data?.column])));
  const west = controls.find(({ body, pos }) => body.forward && !body.jump
    && Math.abs(pos[0] - 61.5) < 0.6 && Math.abs(body.yaw - Math.PI / 2) < 0.5);
  assert.ok(west, `expected a west swim pulse: ${JSON.stringify(controls)}`);
  const up = controls.find(({ body, oxygen }) => oxygen <= 12 && body.jump && !body.forward);
  assert.ok(up, `the low-oxygen takeover must swim up: ${JSON.stringify(controls)}`);
  assert.ok(!digs.some(([, y]) => y >= 43), `no suspended ceiling dig may be dispatched: ${JSON.stringify(digs)}`);
  assert.ok(!events.some(([event]) => event === 'water_recovery_exhausted'), 'the recovery must finish');
});

// night-1: the report's fall dug the iron ore under the feet and dropped the body through the
// water shaft beneath it. The gather path must re-check the live stand before /dig.
function footDigFixture({ walled = false } = {}) {
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 40, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, oxygen: 20, health: 20, food: 20, time_of_day: 6000 };
  const blocks = new Map([['0,39,0', 'stone'], ['0,38,0', 'water']]);
  const digs = [];
  const digPositions = [];
  const moves = [];
  const abort = new AbortController();
  const key = pos => pos.map(Math.floor).join(',');
  const blockAt = pos => {
    const [x, y, z] = pos.map(Math.floor);
    const known = blocks.get(`${x},${y},${z}`);
    if (known) return known;
    if (x === 0 && z === 0 && (y === 40 || y === 41)) return 'air';
    if (walled && Math.abs(x) <= 1 && Math.abs(z) <= 1 && (y === 40 || y === 41)) return 'stone';
    return y >= 40 ? 'air' : 'stone';
  };
  const client = { async call(route, body = {}) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: [
      { name: 'stone_pickaxe', count: 1 }, { name: 'stone_sword', count: 1 },
      { name: 'cooked_beef', count: 8 }, { name: 'torch', count: 8 },
    ] };
    if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
    if (route === 'find_blocks') {
      return body.types?.includes('stone') ? { blocks: [{ name: 'stone', pos: [0, 39, 0] }] } : { blocks: [] };
    }
    if (route === 'get_block') {
      const name = blockAt(body.pos);
      return { name, diggable: name !== 'air' && name !== 'water', properties: {} };
    }
    if (route === 'dig') {
      const point = (body.pos ?? [body.x, body.y, body.z]).map(Math.floor);
      digs.push(point);
      digPositions.push([...status.pos]);
      blocks.set(key(point), 'air');
      return {};
    }
    if (route === 'move_to') {
      const target = [Math.floor(body.x), Math.round(body.y), Math.floor(body.z)];
      moves.push(target);
      if (blockAt(target) === 'air' && blockAt([target[0], target[1] - 1, target[2]]) !== 'air'
        && blockAt([target[0], target[1] - 1, target[2]]) !== 'water') {
        status.pos = [target[0] + 0.5, target[1], target[2] + 0.5];
        return {};
      }
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    if (route === 'control') {
      moves.push(['control', body]);
      return {};
    }
    if (['posture', 'stop', 'chat', 'place'].includes(route)) return {};
    return {};
  } };
  return { client, status, digs, digPositions, moves, abort, blockAt, trace: () => {} };
}

test('a gather target under the feet with water beneath is skipped instead of dropping the body', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const fixture = footDigFixture({ walled: true });
  // Daytime: the night gate would divert the surface body into a shelter before the gather.
  const backstop = setTimeout(() => fixture.abort.abort(), 3500);
  await runAsyncAchievementController({
    client: fixture.client,
    task: { target: { item: 'cobblestone', quantity: 8 }, goal: {} },
    scope: { worldId: 'foot-dig-unsafe', sessionId: 'player' },
    signal: fixture.abort.signal,
    budget: { deadlineAt: Date.now() + 3000 },
    trace: fixture.trace,
  });
  clearTimeout(backstop);
  assert.deepEqual(fixture.digs, [], 'the foot target with water below must never be dug');
  assert.ok(fixture.moves.length >= 1, 'the gather access attempt must run before the guard');
  assert.deepEqual([Math.floor(fixture.status.pos[0]), Math.round(fixture.status.pos[1])], [0, 40],
    'the body must remain on its original stand');
});

test('a safe side column is used before digging a block under the original feet', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const fixture = footDigFixture({ walled: false });
  const backstop = setTimeout(() => fixture.abort.abort(), 4000);
  await runAsyncAchievementController({
    client: fixture.client,
    task: { target: { item: 'cobblestone', quantity: 8 }, goal: {} },
    scope: { worldId: 'foot-dig-side', sessionId: 'player' },
    signal: fixture.abort.signal,
    budget: { deadlineAt: Date.now() + 3500 },
    trace(event) {
      if (event === 'step_receipt') setTimeout(() => fixture.abort.abort(), 200);
    },
  });
  clearTimeout(backstop);
  const digIndex = fixture.digs.findIndex(([x, y, z]) => x === 0 && y === 39 && z === 0);
  assert.ok(digIndex >= 0, `the block must eventually be dug from a safe column: ${JSON.stringify(fixture.digs)}`);
  const [px, , pz] = fixture.digPositions[digIndex].map(Math.floor);
  assert.ok(px !== 0 || pz !== 0,
    `the /dig must be issued from a different horizontal column: ${JSON.stringify(fixture.digPositions)}`);
});
