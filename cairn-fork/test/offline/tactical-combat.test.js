import assert from 'node:assert/strict';
import test from 'node:test';
import { createExecutionBoundary } from '../../src/competition/task-engine/execution-boundary.js';
import { clearHostiles, climbTactical, createTacticalTerrain, attackCooldown, selectWeapon, safeToLeaveRecovery } from '../../src/competition/task-engine/tactical-combat.js';

const mob = (pos, name = 'zombie') => ({ id: 1, name, pos, dist: Math.hypot(...pos) });
const state = { ready: true, alive: true, on_ground: true, pos: [0.5, 0, 0.5],
  health: 20, food: 20, held: { name: 'stone_sword' } };
const air = { name: 'air' };
const stone = { name: 'stone' };
const target = (id, x, name = 'zombie') => ({ id, name, pos: [x, 0, 0.5], dist: Math.abs(x - state.pos[0]) });

function scenario({ observe, initial = state, items = [{ name: 'stone_sword', count: 1 }], action, block, events = [] }) {
  const writes = [];
  const api = { async call(route, args) {
    if (route === 'status') return { ...initial };
    if (route === 'get_entities') return { entities: observe(writes) };
    if (route === 'inventory') return { items };
    if (route === 'events') return { events };
    if (route === 'get_block') return block ? block(args.pos) : args.pos[1] < 0 ? stone : air;
    writes.push([route, args]);
    if (route === 'stop') return { stopped: true };
    return action?.(route, args, writes) ?? {};
  } };
  return { api, writes };
}

test('short engagement sees a replacement threat and kites an intervening creeper', async () => {
  const zombie = target(1, 2.5);
  const creeper = target(2, 3.4, 'creeper');
  const simulation = scenario({ observe(writes) {
    const swings = writes.filter(([, args]) => args.hit).length;
    const withdrew = swings >= 2 && writes.at(-1)?.[1].forward;
    return swings === 0 ? [zombie] : withdrew ? [] : [creeper];
  } });
  const states = [];
  const result = await clearHostiles(simulation.api, { short: true, onState: mode => states.push(mode) });
  assert.equal(result.status, 'engagement_ended');
  assert.equal(simulation.writes.filter(([, args]) => args.hit).length, 2);
  assert(states.includes('creeper_retreat'));
});

test('short mode recognizes a monster on the middle of the planned segment', async () => {
  const simulation = scenario({ observe: () => [target(1, 4.5)] });
  const result = await clearHostiles(simulation.api, { short: true, routePoint: [8.5, 0, 0.5], budgetMs: 220 });
  assert.notEqual(result.status, 'no_engagement');
  assert(simulation.writes.some(([route, args]) => route === 'control' && args.forward));
});

test('terrain reloads transient missing blocks and expires positive cache entries', async () => {
  let time = 0;
  let reads = 0;
  const terrain = createTacticalTerrain(async () => {
    reads++;
    if (reads === 1) throw Object.assign(new Error(), { code: 'not_loaded' });
    return reads === 2 ? stone : air;
  }, { now: () => time, ttlMs: 100 });
  assert.equal(await terrain.read([1, 0, 0]), null);
  assert.equal(await terrain.read([1, 0, 0]), stone);
  assert.equal(await terrain.read([1, 0, 0]), stone);
  time = 100;
  assert.equal(await terrain.read([1, 0, 0]), air);
});

test('blocked hungry recovery reports escape_blocked within its recovery window', async () => {
  const simulation = scenario({ observe: () => [target(1, 12.5)], initial: { ...state, health: 3, food: 15 },
    block: ([x, y, z]) => y < 0 || (x !== 0 || z !== 0) && y <= 1 ? stone : air });
  const result = await clearHostiles(simulation.api, { budgetMs: 3600 });
  assert.equal(result.status, 'escape_blocked');
  assert(!simulation.writes.some(([route]) => route === 'control'));
});

test('failed pillar placement releases jumping before returning blocked', async () => {
  let jumping = false;
  const writes = [];
  const result = await climbTactical({ async call(route, args) {
    if (route === 'status') return jumping ? { ...state, pos: [0.5, 1, 0.5], on_ground: false } : state;
    if (route === 'get_block') return air;
    if (route === 'inventory') return { items: [{ name: 'dirt', count: 1 }] };
    writes.push([route, args]);
    if (route === 'stop') return { stopped: true };
    if (route === 'posture') { jumping = args.jump; return {}; }
    throw Object.assign(new Error('no_support'), { code: 'no_support' });
  } }, [0.5, 1, 0.5]);
  assert.equal(result.status, 'blocked');
  assert.deepEqual(writes.filter(([route]) => route === 'posture').map(([, args]) => args.jump), [true, false]);
});

test('placement failure preserves original error even if jump release also fails', async () => {
  let jumping = false;
  let released = false;
  await assert.rejects(climbTactical({ async call(route, args) {
    if (route === 'status') return jumping ? { ...state, pos: [0.5, 1, 0.5], on_ground: false } : state;
    if (route === 'get_block') return air;
    if (route === 'inventory') return { items: [{ name: 'dirt', count: 1 }] };
    if (route === 'stop') return { stopped: true, released: false };
    if (route === 'posture') {
      jumping = args.jump;
      if (!jumping) {
        released = true;
        throw Object.assign(new Error(), { code: 'posture_failed' });
      }
      return {};
    }
    throw Object.assign(new Error(), { code: 'request_failed' });
  } }, [0.5, 1, 0.5], { boundary: {
    confirmStop: async () => true,
    executePrimitive: ({ perform }) => perform({}),
  } }), { code: 'request_failed' });
  assert.equal(released, true);
});

test('short mode enters recovery after a recent long-range hit', async () => {
  const simulation = scenario({ observe: () => [target(1, 15.5, 'skeleton')],
    initial: { ...state, health: 8, food: 15 },
    events: [{ type: 'hurt', t: Date.now() }] });
  await clearHostiles(simulation.api, { short: true, budgetMs: 220 });
  assert(simulation.writes.some(([route, args]) => route === 'control' && args.forward));
  assert(!simulation.writes.some(([, args]) => args.hit));
});

test('weapon loss during equipment selection refreshes inventory and uses the fallback', async () => {
  const initial = { ...state, held: null };
  const items = [{ name: 'iron_sword', count: 1 }, { name: 'stone_axe', count: 1 }];
  const simulation = scenario({ initial, items, observe: writes => writes.some(([, args]) => args.hit) ? [] : [target(1, 2.5)],
    action(route, args) {
      if (route === 'equip' && args.item === 'iron_sword') {
        items.shift();
        throw Object.assign(new Error(), { code: 'missing_item' });
      }
      if (route === 'equip') initial.held = { name: args.item };
      return {};
    } });
  const result = await clearHostiles(simulation.api);
  assert.equal(result.status, 'area_clear');
  assert.deepEqual(simulation.writes.filter(([route]) => route === 'equip').map(([, args]) => args.item),
    ['iron_sword', 'stone_axe']);
});

test('climb respects reserved blocks when allocating the entire rise', async () => {
  const simulation = scenario({ observe: () => [], items: [{ name: 'dirt', count: 2 }] });
  const result = await climbTactical(simulation.api, [0.5, 2, 0.5], { reservations: { dirt: 1 } });
  assert.equal(result.status, 'missing_material');
  assert(!simulation.writes.some(([route]) => route === 'place'));
});

test('interrupt checks remote activity even when there is no local primitive', async () => {
  let idle = false;
  let stops = 0;
  const noop = () => {};
  const boundary = createExecutionBoundary({ laneKey: 'tactical-interrupt-held', persistIntent: noop,
    perform: noop, verifyEffect: noop, readState: async () => ({ alive: true, safe: true, idle }),
    stop: async () => { stops++; idle = true; return { stopped: true }; } });
  assert.equal((await boundary.interrupt()).status, 'idle');
  assert.equal(stops, 1);
});

test('tactical terrain permits one-step ascents and two-block drops with known clearance', async () => {
  const blocks = new Map([['0,-1,0', stone], ['1,0,0', stone], ['2,1,0', stone], ['3,-1,0', stone]]);
  const terrain = () => createTacticalTerrain(async (_, { pos }) => blocks.get(pos.join(',')) ?? air);
  let nodes = await terrain().reachable(state.pos, 3);
  assert.deepEqual(nodes.find(node => node.pos.join() === '2,2,0').first, [1.5, 1, 0.5]);
  assert(nodes.some(node => node.pos.join() === '3,0,0'));
  blocks.set('0,2,0', stone);
  assert(!((await terrain().reachable(state.pos, 2)).some(node => node.pos[1] > 0)));
  blocks.delete('0,2,0');
  blocks.set('3,1,0', { name: 'unknown' });
  nodes = await terrain().reachable(state.pos, 3);
  assert(!nodes.some(node => node.pos.join() === '3,0,0'));
});

test('weapon selection and cooldown use the actual weapon', () => {
  for (const name of ['wooden_sword', 'stone_sword', 'iron_sword', 'stone_axe', 'iron_axe']) {
    assert.equal(selectWeapon([{ name, count: 1 }]), name);
  }
  assert.equal(selectWeapon([{ name: 'stone_axe', count: 1 }, { name: 'iron_sword', count: 1 }]), 'iron_sword');
  assert.equal(selectWeapon([{ name: 'stone_pickaxe', count: 1 }]), undefined);
  assert.deepEqual(['wooden_sword', 'stone_sword', 'iron_sword', 'stone_axe', 'iron_axe'].map(attackCooldown),
    [625, 625, 625, 1250, 1111]);
});

test('three-block descent is allowed with clear landing, four-block descent is excluded', async () => {
  const pos = [0.5, 3, 0.5];
  const terrain = createTacticalTerrain(async (_, { pos }) =>
    ['0,2,0', '1,-1,0', '-1,-2,0'].includes(pos.join(',')) ? stone : air);
  const nodes = await terrain.reachable(pos, 1);
  assert(nodes.some(node => node.pos.join() === '1,0,0'));
  assert(!nodes.some(node => node.pos.join() === '-1,-1,0'));
});

test('no-food release checks 16-block melee and 18-block ranged boundaries', async () => {
  const low = { ...state, health: 3 };
  const decide = (threats, line = 'clear') => safeToLeaveRecovery(low, threats, async () => line);
  assert.equal(await decide([{ ...mob([0, 0, 0]), dist: 15.9 }]), false);
  assert.equal(await decide([{ ...mob([0, 0, 0]), dist: 16 }]), true);
  const shooter = { ...mob([18, 0, 0], 'skeleton'), dist: 18 };
  assert.equal(await decide([shooter]), false);
  assert.equal(await decide([shooter], 'unknown'), false);
  assert.equal(await decide([shooter], 'blocked'), true);
  assert.equal(await decide(null), false);
});

test('short engagement ignores remote and wall-hidden mobs without action', async () => {
  for (const [target, wall] of [[{ ...mob([8.5, 0, 0.5]), dist: 8 }, false],
    [{ ...mob([2.5, 0, 0.5]), dist: 2 }, true]]) {
    const writes = [];
    const result = await clearHostiles({ async call(route, args) {
      if (route === 'status') return state;
      if (route === 'inventory') return { items: [{ name: 'stone_sword', count: 1 }] };
      if (route === 'get_entities') return { entities: [target] };
      if (route === 'get_block') return wall && args.pos[0] === 1 ? stone : air;
      writes.push(route);
      return {};
    } }, { budgetMs: 500, short: true });
    assert.equal(result.status, 'no_engagement');
    assert.deepEqual(writes, []);
  }
});

test('short engagement stops following a fleeing route blocker at the original five-block limit', async () => {
  let player = { ...state };
  let moved = 0;
  const writes = [];
  const result = await clearHostiles({ async call(route, args) {
    if (route === 'status') return player;
    if (route === 'inventory') return { items: [{ name: 'stone_sword', count: 1 }] };
    if (route === 'get_entities') return { entities: [{ ...mob([4.5 + moved, 0, 0.5]), dist: 4 }] };
    if (route === 'get_block') return args.pos[1] < 0 ? stone : air;
    if (route === 'stop') return { stopped: true };
    writes.push({ route, args });
    moved++;
    player = { ...player, pos: [0.5 + moved, 0, 0.5] };
    return {};
  } }, { short: true, routePoint: [4.5, 0, 0.5] });
  assert.equal(result.status, 'engagement_ended');
  assert.equal(moved, 2);
  assert(writes.every(entry => entry.args.forward && !entry.args.hit));
});

test('uncertain stop quarantines primitive until a new confirmed handoff', async () => {
  let idle = true;
  let released = false;
  let dispatched = 0;
  const noop = () => {};
  const boundary = createExecutionBoundary({ laneKey: 'tactical-stop-test', persistIntent: noop,
    perform: noop, verifyEffect: noop, readState: async () => ({ alive: true, safe: true, idle }),
    stop: async () => ({ stopped: true, released }) });
  assert.equal(await boundary.confirmStop(), false);
  const action = () => boundary.executePrimitive({ deadlineAt: Date.now() + 500, perform: () => dispatched++ });
  await assert.rejects(action(), { code: 'reconcile_required' });
  assert.equal(dispatched, 0);
  released = true;
  idle = false;
  assert.equal(await boundary.confirmStop(), false);
  idle = true;
  assert.equal(await boundary.confirmStop(), true);
  await action();
  assert.equal(dispatched, 1);
});

test('an interrupted primitive cannot dispatch again or settle from a late receipt', async () => {
  const calls = [];
  const controller = new AbortController();
  let dispatch;
  let finish;
  let releaseStop;
  const started = new Promise(resolve => { dispatch = resolve; });
  const oldReceipt = new Promise(resolve => { finish = resolve; });
  const stopReceipt = new Promise(resolve => { releaseStop = resolve; });
  const noop = () => {};
  const boundary = createExecutionBoundary({ laneKey: 'tactical-cancel-test', persistIntent: noop,
    perform: noop, verifyEffect: noop, readState: async () => ({ alive: true, safe: true, idle: true }),
    stop: async () => { calls.push('stop'); return stopReceipt; } });
  const deadlineAt = Date.now() + 1000;
  const old = boundary.executePrimitive({ deadlineAt, signal: controller.signal, perform: async () => {
    calls.push('old');
    dispatch();
    return oldReceipt;
  } });
  await started;
  controller.abort();
  await assert.rejects(boundary.executePrimitive({ deadlineAt, perform: () => calls.push('new') }), { code: 'not_idle' });
  releaseStop({ stopped: true, released: true });
  await assert.rejects(old, { code: 'cancelled' });
  assert.equal(await boundary.confirmStop(), true);
  await boundary.executePrimitive({ deadlineAt, perform: () => calls.push('new') });
  finish({ ok: true });
  assert.deepEqual(calls, ['old', 'stop', 'stop', 'new']);
});

test('short mode takes cover after a ranged arrow trigger even if the arrow disappears before the next scan', async () => {
  const player = { ...state, pos: [0.5, 0, 0.5] };
  const shooter = { id: 1, name: 'skeleton', pos: [15.5, 0, 0.5], dist: 15 };
  const arrow = { id: 99, name: 'arrow', pos: [14.5, 1.5, 0.5], dist: 14 };
  let scans = 0;
  const writes = [];
  const states = [];
  const api = { async call(route, args) {
    if (route === 'status') return player;
    if (route === 'inventory') return { items: [{ name: 'stone_sword', count: 1 }] };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') {
      const dist = Math.hypot(shooter.pos[0] - player.pos[0], shooter.pos[2] - player.pos[2]);
      return { entities: scans++ === 0 ? [{ ...shooter, dist }, arrow] : [{ ...shooter, dist }] };
    }
    if (route === 'get_block') {
      const [x, y, z] = args.pos;
      if (y < 0 || (x === 2 && z === 1 && y <= 2)) return stone;
      return air;
    }
    writes.push([route, args]);
    if (route === 'stop') return { stopped: true };
    if (route === 'control' && args.forward) player.pos = [0.5, 0, 1.5];
    return {};
  } };
  const result = await clearHostiles(api, { short: true, budgetMs: 1000, onState: mode => states.push(mode) });
  assert.equal(result.status, 'engagement_ended');
  assert(states.includes('taking_cover'));
  assert(writes.some(([route, args]) => route === 'control' && args.forward));
});

test('hungry no-food recovery takes cover from a skeleton without being blocked by a distant safe zombie', async () => {
  const player = { ...state, health: 3, food: 15, pos: [0.5, 0, 0.5] };
  const zombie = { id: 1, name: 'zombie', pos: [20.5, 0, 0.5] };
  const skeleton = { id: 2, name: 'skeleton', pos: [0.5, 0, 15.5] };
  const writes = [];
  const api = { async call(route, args) {
    if (route === 'status') return player;
    if (route === 'inventory') return { items: [{ name: 'stone_sword', count: 1 }] };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') {
      return { entities: [zombie, skeleton].map(mob => ({
        ...mob,
        dist: Math.hypot(mob.pos[0] - player.pos[0], mob.pos[2] - player.pos[2]),
      })) };
    }
    if (route === 'get_block') {
      const [x, y, z] = args.pos;
      if (y === -1 && z === 0 && (x === 0 || x === 1)) return stone;
      if (x === 1 && z === 2 && y >= 0 && y <= 2) return stone;
      return air;
    }
    writes.push([route, args]);
    if (route === 'stop') return { stopped: true };
    if (route === 'control' && args.forward) player.pos = [1.5, 0, 0.5];
    return {};
  } };
  const result = await clearHostiles(api, { budgetMs: 2500, shelter: false });
  assert.equal(result.status, 'low_health_safe');
  assert(writes.some(([route, args]) => route === 'control' && args.forward));
});

test('recorded retreat crosses a single repaired gap after stopping the original action', async () => {
  for (const [branch, threat, health, food] of [
    ['creeper_retreat', target(1, 2, 'creeper'), 20, 20],
    ['recovering', target(1, 2.5), 3, 15],
  ]) {
    const initial = { ...state, dimension: 'overworld', health, food, held: null };
    const reports = [];
    let built = false;
    const simulation = scenario({
      initial, items: [{ name: 'cobblestone', count: 1 }],
      observe: () => initial.pos[0] <= -1.5 ? [] : [{ ...threat, dist: threat.pos[0] - initial.pos[0] }],
      block: ([x, y, z]) => z !== 0 || y === -1 && (x === 0 || x === -2 || x === -1 && built) ? stone : air,
      action(route, args) {
        if (route === 'place') {
          assert.deepEqual(args.pos, [-1, -1, 0]);
          built = true;
        }
        if (route === 'control' && args.forward) initial.pos = [initial.pos[0] - 1, 0, 0.5];
      },
    });
    await clearHostiles(simulation.api, { short: branch !== 'recovering', budgetMs: 2500, forceRecovery: health === 3,
      retreatPositions: () => [[-1.5, 0, 0.5], [0.5, 0, 0.5]], onEvidence: (event, data) => reports.push([event, data]) });
    assert.equal(simulation.writes[0][0], 'stop');
    assert.deepEqual(simulation.writes[1].slice(0, 1), ['place']);
    assert.deepEqual(initial.pos, [-1.5, 0, 0.5]);
    assert.ok(reports.some(([event, data]) => event === 'retreat_result' && data.branch === branch && data.reached));
  }
});

test('an unarmed melee threat inside 4.5m moves locally without the recorded-route search', async () => {
  const threat = { id: 7, name: 'zombie', pos: [3.5, 0, 2], dist: Math.hypot(3, 1.5) };
  let player = { ...state, held: null };
  const reports = [];
  const controls = [];
  const simulation = scenario({
    initial: player, items: [],
    observe: () => [{ ...threat, dist: Math.hypot(threat.pos[0] - player.pos[0], threat.pos[2] - player.pos[2]) }],
    block: ([x, y, z]) => {
      if (x === -1 && y === 0 && z === 1) return { name: 'water' };
      if (y === -1 && ((x === 0 && z === 0) || (x === -1 && z === 0) || (x === 0 && z === -1))) return stone;
      return air;
    },
    action(route, args) {
      if (route === 'control' && args.forward) {
        controls.push(args);
        player.pos = [player.pos[0] - Math.round(Math.sin(args.yaw)), 0,
          player.pos[2] - Math.round(Math.cos(args.yaw))];
      }
    },
  });
  await clearHostiles(simulation.api, { budgetMs: 400, retreatPositions: () => [[-3.5, 0, 0.5]],
    onEvidence: (event, data) => reports.push([event, data]) });
  assert.equal(reports.some(([event]) => event === 'retreat_attempt'), false,
    'a zombie inside melee reach must not wait on the recorded route');
  const first = controls[0];
  assert.ok(first, 'expected an immediate local escape');
  assert.equal(first.sprint, true);
  assert.ok(first.ms >= 220, `expected a full sprint pulse, got ${first.ms}ms`);
  assert.ok(Math.abs(first.yaw) < 0.05, `expected the dry landing, got yaw ${first.yaw}`);
});

test('a waterborne player exits combat immediately instead of spinning on !on_ground', async () => {
  const wet = { ...state, on_ground: false, in_water: true, submerged: false, pos: [0.5, 0, 0.5] };
  const simulation = scenario({ initial: wet, observe: () => [target(1, 2.5)] });
  const started = performance.now();
  const result = await clearHostiles(simulation.api, { short: true, budgetMs: 5000 });
  const elapsed = performance.now() - started;
  assert.equal(result.status, 'in_water');
  assert.ok(elapsed < 300, `expected an immediate water exit, took ${elapsed}ms`);
  assert.equal(simulation.writes.some(([route]) => route === 'control'), false);
});


test('a retreat repair interrupted after placement dispatches no old pursuit controls', async () => {
  let placed = false;
  const cancel = new AbortController();
  const simulation = scenario({
    initial: { ...state, dimension: 'overworld', held: null },
    items: [{ name: 'cobblestone', count: 1 }],
    observe: () => [target(1, 2, 'creeper')],
    block: ([x, y, z]) => z !== 0 || y === -1 && (x === 0 || x === -2 || x === -1 && placed) ? stone : air,
    action(route) {
      if (route === 'place') {
        placed = true;
        cancel.abort();
      }
    },
  });
  const result = await clearHostiles(simulation.api, { short: true, signal: cancel.signal, budgetMs: 1200,
    retreatPositions: () => [[-1.5, 0, 0.5]] });
  assert.equal(result.status, 'cancelled');
  assert.equal(placed, true);
  assert.ok(simulation.writes.every(([route]) => ['stop', 'place'].includes(route)));
});

test('arrowCover exposes 1-block ledges (including lower shooters) and requires 2-block cover', async () => {
  const blocks = new Map([['1,0,0', { name: 'sand' }]]);
  const terrain = createTacticalTerrain(async (_, { pos }) => blocks.get(pos.join(',')) ?? air);
  assert.equal(await terrain.arrowCover([0.5, 0, 0.5], [4.5, 0, 0.5]), 'clear');
  assert.equal(await terrain.arrowCover([0.5, 0, 0.5], [4.5, -1, 0.5]), 'clear');
  blocks.set('1,1,0', { name: 'sand' });
  terrain.invalidate([1, 1, 0]);
  assert.equal(await terrain.arrowCover([0.5, 0, 0.5], [4.5, 0, 0.5]), 'blocked');
  assert.equal(await terrain.arrowCover([0.5, 0, 0.5], [4.5, -1, 0.5]), 'blocked');
});

test('short engagement switches from zombie to nearby skeleton and refuses to eat apple behind a 1-block ledge', async () => {
  const zombie = { id: 1, name: 'zombie', pos: [2.5, 0, 0.5], dist: 2 };
  const skeleton = { id: 2, name: 'skeleton', pos: [0.5, 0, 5.5], dist: 5 };
  let scans = 0;
  const switchMoves = [];
  const switchApi = { async call(route, args) {
    if (route === 'status') return { ...state };
    if (route === 'inventory') return { items: [{ name: 'stone_sword', count: 1 }] };
    if (route === 'events') return { events: [] };
    if (route === 'get_block') return args.pos[1] < 0 ? stone : air;
    if (route === 'get_entities') return { entities: scans++ === 0 ? [zombie] : [zombie, skeleton] };
    if (route === 'stop') return { stopped: true };
    if (route === 'control') switchMoves.push(args);
    return {};
  } };
  await clearHostiles(switchApi, { short: true, budgetMs: 320 });
  assert.ok(switchMoves.some(args => args.forward && Math.abs(args.yaw - Math.PI) < 0.25));

  const ledgeWrites = [];
  const ledgeResult = await clearHostiles({ async call(route, args) {
    if (route === 'status') return { ...state, health: 4, food: 10, pos: [0.5, 0, 0.5] };
    if (route === 'inventory') return { items: [{ name: 'stone_sword', count: 1 }, { name: 'apple', count: 1 }] };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') return { entities: [{ id: 3, name: 'skeleton', pos: [5.5, -1, 0.5], dist: 5 }] };
    if (route === 'get_block') {
      const [x, y, z] = args.pos;
      if (z !== 0 || x < 0) return y <= 1 ? stone : air;
      if (x === 0) return y < 0 ? stone : air;
      if (x === 1 || x === 3) return y === 0 ? { name: 'sand' } : y === 2 ? stone : air;
      return y < 0 ? stone : air;
    }
    ledgeWrites.push([route, args]);
    if (route === 'stop') return { stopped: true };
    return {};
  } }, { budgetMs: 3200, shelter: false });
  assert.equal(ledgeResult.status, 'escape_blocked');
  assert.equal(ledgeWrites.some(([route, args]) => route === 'use_item' && args.item === 'apple'), false);
});

test('detectCombatThreat reacts to recentHurt within 24m and low-health escape retreats monotonically from lone skeleton', async () => {
  const { detectCombatThreat } = await import('../../src/competition/task-engine/tactical-combat.js');
  const farSkeleton = { id: 9, name: 'skeleton', pos: [20.5, 0, 0.5], dist: 20 };
  const clearCall = async route => route === 'get_block' ? air : {};
  assert.equal(await detectCombatThreat(clearCall, state, [farSkeleton], null), null);
  assert.equal((await detectCombatThreat(clearCall, state, [farSkeleton], null, { recentHurt: true }))?.id, 9);

  const fleeState = { ...state, health: 4, food: 10, pos: [0.5, 0, 0.5] };
  const visitedX = [fleeState.pos[0]];
  const res = await clearHostiles({ async call(route, args) {
    if (route === 'status') return { ...fleeState };
    if (route === 'inventory') return { items: [{ name: 'stone_sword', count: 1 }] };
    if (route === 'events') return { events: [] };
    if (route === 'get_block') return args.pos[1] < 0 ? stone : air;
    if (route === 'get_entities') {
      const dist = Math.abs(12.5 - fleeState.pos[0]);
      return { entities: [{ id: 10, name: 'skeleton', pos: [12.5, 0, 0.5], dist }] };
    }
    if (route === 'stop') return { stopped: true };
    if (route === 'control' && args.forward) {
      fleeState.pos = [fleeState.pos[0] - Math.round(Math.sin(args.yaw)), 0, fleeState.pos[2] - Math.round(Math.cos(args.yaw))];
      visitedX.push(fleeState.pos[0]);
    }
    return {};
  } }, { forceRecovery: true, shelter: false, budgetMs: 800 });
  assert.ok(visitedX.length >= 3 && visitedX.at(-1) < visitedX[0], `expected monotonic retreat, got X=${JSON.stringify(visitedX)}, res=${res.status}`);
});

test('creeper within 2.8m triggers creeper_retreat before swing and continues via local_escape past 3m', async () => {
  const pos = [0.5, 0, 0.5];
  const creepPos = [2.9, 0, 0.5]; // dist = 2.4m (< 2.8m)
  const states = [];
  const swings = [];
  const trail = [pos[0]];
  await clearHostiles({ async call(route, args) {
    if (route === 'status') return { ...state, pos: [...pos] };
    if (route === 'inventory') return { items: [{ name: 'stone_sword', count: 1 }] };
    if (route === 'events') return { events: [] };
    if (route === 'get_block') return args.pos[1] < 0 ? stone : air;
    if (route === 'get_entities') {
      const dist = Math.hypot(creepPos[0] - pos[0], creepPos[2] - pos[2]);
      return { entities: [{ id: 21, name: 'creeper', pos: creepPos, dist }] };
    }
    if (route === 'stop') return { stopped: true };
    if (route === 'control') {
      if (args.hit) swings.push(args);
      if (args.forward) {
        pos[0] -= Math.round(Math.sin(args.yaw));
        pos[2] -= Math.round(Math.cos(args.yaw));
        trail.push(pos[0]);
      }
    }
    return {};
  } }, { short: true, budgetMs: 800, onState: mode => states.push(mode) });
  assert.equal(states[0], 'creeper_retreat');
  assert.equal(swings.length, 0);
  assert.ok(Math.min(...trail) <= -3.5, `expected creeper retreat via local_escape beyond 3m, trail=${JSON.stringify(trail)}`);
});

function shelterSimulation({ waterNorth = false, placeFails = false } = {}) {
  const blocks = new Map();
  const writes = [];
  const evidence = [];
  const initial = { ...state, pos: [0.5, 0, 0.5], health: 9, food: 17, held: { name: 'wooden_sword' } };
  const items = [{ name: 'wooden_sword', count: 1 }, { name: 'wooden_pickaxe', count: 1 },
    { name: 'cobblestone', count: 64 }];
  const key = point => point.join(',');
  const blockAt = point => {
    const [x, y, z] = point;
    if (blocks.has(key(point))) return blocks.get(key(point));
    if (y < 0) return 'stone';
    if (x === 0 && z === 0) return 'air';
    if (waterNorth && x === 0 && z === 1) return 'water';
    return 'stone';
  };
  const api = { async call(route, args) {
    if (route === 'status') return { ...initial };
    if (route === 'inventory') return { items };
    if (route === 'get_entities') return { entities: [{ id: 7, name: 'zombie', pos: [0.5, 0, 10.5], dist: 10 }] };
    if (route === 'events') return { events: [], last_seq: 0 };
    if (route === 'get_block') return { name: blockAt(args.pos), diggable: blockAt(args.pos) === 'stone' };
    writes.push([route, args]);
    if (route === 'stop') return { stopped: true };
    if (route === 'dig') { blocks.set(key(args.pos), 'air'); return {}; }
    if (route === 'place') {
      if (placeFails) throw Object.assign(new Error('place_failed'), { code: 'place_failed' });
      blocks.set(key(args.pos ?? [args.x, args.y, args.z]), args.item);
      return {};
    }
    if (route === 'control') {
      if (args.forward) {
        initial.pos = [initial.pos[0] - Math.round(Math.sin(args.yaw)), initial.pos[1],
          initial.pos[2] - Math.round(Math.cos(args.yaw))];
      }
      return {};
    }
    return {};
  } };
  return { api, initial, writes, evidence };
}

test('a starving cornered agent digs a 1x2 shelter, seals it, and reports a sealed escape', async () => {
  const simulation = shelterSimulation();
  const result = await clearHostiles(simulation.api, { forceRecovery: true, budgetMs: 4000,
    blockedMs: 1000, onEvidence: (event, data) => simulation.evidence.push([event, data]) });
  assert.equal(result.status, 'low_health_sealed_escape');
  const digs = simulation.writes.filter(([route]) => route === 'dig').map(([, args]) => args.pos);
  assert.equal(digs.length, 2);
  const places = simulation.writes.filter(([route]) => route === 'place')
    .map(([, args]) => args.pos ?? [args.x, args.y, args.z]);
  assert.deepEqual(places, [[0, 0, 0], [0, 1, 0]]);
  assert.ok(simulation.evidence.some(([event, data]) => event === 'shelter_dug_in'
    && digs.some(pos => data.inside?.join() === pos.join())));
});

test('a wall beside water is rejected instead of digging a flooded pocket', async () => {
  const simulation = shelterSimulation({ waterNorth: true });
  const result = await clearHostiles(simulation.api, { forceRecovery: true, budgetMs: 2000,
    blockedMs: 200 });
  assert.equal(result.status, 'escape_blocked');
  assert.equal(simulation.writes.some(([route]) => route === 'dig'), false);
});

test('a failed dig-in seal reports seal_place_failed instead of breaking the recovery', async () => {
  const simulation = shelterSimulation({ placeFails: true });
  const result = await clearHostiles(simulation.api, { forceRecovery: true, budgetMs: 4000,
    blockedMs: 1000 });
  assert.equal(result.status, 'seal_place_failed');
  assert.equal(result.code, 'place_failed');
  // The two pocket cells were cut before the seal failed; the failure must not be an exception.
  assert.equal(simulation.writes.filter(([route]) => route === 'dig').length, 2);
});

// An existing one-exit alcove: the seal plan walls the doorway instead of digging a pocket.
function alcoveSimulation() {
  const blocks = new Map();
  const writes = [];
  const initial = { ...state, pos: [0.5, 0, 0.5], health: 9, food: 17, held: { name: 'wooden_sword' } };
  const items = [{ name: 'wooden_sword', count: 1 }, { name: 'wooden_pickaxe', count: 1 },
    { name: 'cobblestone', count: 64 }];
  const key = point => point.join(',');
  const blockAt = ([x, y, z]) => {
    if (blocks.has(key([x, y, z]))) return blocks.get(key([x, y, z]));
    if (x === 0 && z === 0 && (y === 0 || y === 1)) return 'air';
    if (x === 1 && z === 0 && (y === 0 || y === 1)) return 'air';
    return 'stone';
  };
  const api = { async call(route, args) {
    if (route === 'status') return { ...initial };
    if (route === 'inventory') return { items };
    if (route === 'get_entities') return { entities: [{ id: 7, name: 'zombie', pos: [0.5, 0, 10.5], dist: 10 }] };
    if (route === 'events') return { events: [], last_seq: 0 };
    if (route === 'get_block') return { name: blockAt(args.pos), diggable: blockAt(args.pos) === 'stone' };
    writes.push([route, args]);
    if (route === 'stop') return { stopped: true };
    if (route === 'place') throw Object.assign(new Error('place_failed'), { code: 'place_failed' });
    if (route === 'control') return {};
    return {};
  } };
  return { api, initial, writes };
}

test('a failed alcove seal reports seal_place_failed from the existing-alcove path', async () => {
  const simulation = alcoveSimulation();
  const result = await clearHostiles(simulation.api, { forceRecovery: true, budgetMs: 4000,
    blockedMs: 300 });
  assert.equal(result.status, 'seal_place_failed');
  assert.equal(result.code, 'place_failed');
  assert.ok(result.pos, 'the failed cell must be reported');
});

test('cornered engagement preloads the weapon before the recovery precheck and kills the hostile', async () => {
  let swings = 0;
  const simulation = scenario({ initial: { ...state, health: 9, food: 10, held: { name: 'wooden_sword' } },
    items: [{ name: 'wooden_sword', count: 1 }],
    observe: () => swings ? [] : [target(1, 2.5, 'skeleton')],
    action(route, args) {
      if (args.hit) swings++;
      return {};
    } });
  const result = await clearHostiles(simulation.api, { short: true, corneredFight: true, budgetMs: 3000 });
  assert.equal(result.status, 'engagement_ended');
  assert.ok(swings >= 1, 'a cornered armed agent must swing instead of entering recovery');
});

test('a visible but unreachable hostile ends with approach_blocked before the fight deadline', async () => {
  const simulation = scenario({ initial: { ...state, health: 9, food: 10 },
    items: [{ name: 'wooden_sword', count: 1 }],
    observe: () => [target(1, 4.5, 'skeleton')] });
  const startedAt = Date.now();
  const result = await clearHostiles(simulation.api, { short: true, corneredFight: true, budgetMs: 6000 });
  assert.equal(result.status, 'approach_blocked');
  assert.ok(Date.now() - startedAt < 6000);
});

test('a skeleton that re-exposes its line after one safe sample keeps the low-health agent in recovery', async () => {
  const low = { ...state, health: 5, food: 10, pos: [0.5, 0, 0.5] };
  let scans = 0;
  const result = await clearHostiles({ async call(route, args = {}) {
    if (route === 'status') return { ...low };
    if (route === 'inventory') return { items: [{ name: 'stone_sword', count: 1 }] };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') {
      scans++;
      return { entities: [{ id: 2, name: 'skeleton', pos: [12.5, 0, 0.5], dist: 12 }] };
    }
    if (route === 'get_block') {
      const [x, y] = args.pos;
      // The first scan sees a wall on the sight line; from the second scan it is gone and the
      // skeleton has a clear line again.
      if (scans <= 1 && x >= 5 && x <= 7 && y >= 0 && y <= 2) return stone;
      return y < 0 ? stone : air;
    }
    if (route === 'stop') return { stopped: true };
    if (route === 'control' && args.forward) {
      low.pos = [low.pos[0] - Math.round(Math.sin(args.yaw)), 0, low.pos[2] - Math.round(Math.cos(args.yaw))];
    }
    return {};
  } }, { forceRecovery: true, shelter: false, budgetMs: 900 });
  assert.notEqual(result.status, 'low_health_safe',
    `a re-exposed line must revoke the release: ${JSON.stringify(result)} (scans=${scans})`);
  assert.ok(scans >= 2, `expected a second observation frame, got ${scans}`);
});

test('a flying arrow inside six blocks keeps a starving recovery from releasing', async () => {
  const low = { ...state, health: 5, food: 10, pos: [0.5, 0, 0.5] };
  let scans = 0;
  const result = await clearHostiles({ async call(route, args = {}) {
    if (route === 'status') return { ...low };
    if (route === 'inventory') return { items: [{ name: 'stone_sword', count: 1 }] };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') {
      scans++;
      return { entities: [
        { id: 2, name: 'skeleton', pos: [12.5, 0, 0.5], dist: 12 },
        { id: 3, name: 'arrow', pos: [3.5, 1.2, 0.5], dist: 3 },
      ] };
    }
    if (route === 'get_block') return args.pos[1] < 0 ? stone : air;
    if (route === 'stop') return { stopped: true };
    if (route === 'control' && args.forward) {
      low.pos = [low.pos[0] - Math.round(Math.sin(args.yaw)), 0, low.pos[2] - Math.round(Math.cos(args.yaw))];
    }
    return {};
  } }, { forceRecovery: true, shelter: false, budgetMs: 700 });
  assert.notEqual(result.status, 'low_health_safe',
    `a nearby arrow must hold the release: ${JSON.stringify(result)} (scans=${scans})`);
});

// A dry east-west bank at z=0 over water at z>=1; the inland row at z<0 has no water beside it.
const bankBlock = ([x, y, z]) => {
  if (y === -1) return stone;
  if (y === 0 || y === 1) return z >= 1 ? { name: 'water' } : air;
  return air;
};
const bankCell = pos => [Math.floor(pos[0]), Math.round(pos[1]), Math.floor(pos[2])];
const bankDry = pos => bankCell(pos)[2] < 1;

test('a high-health shore fight approaches and kites on dry ground', async () => {
  const player = { ...state, health: 16, food: 20, held: { name: 'stone_sword' }, pos: [0.5, 0, 0.5] };
  const zombie = { id: 1, name: 'zombie', pos: [4.5, 0, 0.5] };
  const hits = [];
  const trails = [];
  const seen = { hit: false, kite: null };
  const cancel = new AbortController();
  const api = { async call(route, args) {
    if (route === 'status') return { ...player };
    if (route === 'inventory') return { items: [{ name: 'stone_sword', count: 1 }] };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') return { entities: [{ ...zombie,
      dist: Math.hypot(zombie.pos[0] - player.pos[0], zombie.pos[2] - player.pos[2]) }] };
    if (route === 'get_block') return bankBlock(args.pos);
    if (route === 'stop') return { stopped: true };
    if (route === 'control') {
      if (args.hit) {
        seen.hit = true;
        hits.push(performance.now());
        return {};
      }
      if (args.forward) {
        const dx = -Math.round(Math.sin(args.yaw));
        const dz = -Math.round(Math.cos(args.yaw));
        const next = [player.pos[0] + dx, 0, player.pos[2] + dz];
        trails.push([...next]);
        player.pos = next;
        if (seen.hit && !seen.kite) {
          seen.kite = { yaw: args.yaw, pos: [...next] };
          cancel.abort();
        }
      }
      return {};
    }
    return {};
  } };
  const result = await clearHostiles(api, { budgetMs: 3000, signal: cancel.signal });
  assert.ok(hits.length >= 1, `expected a swing on the shore: ${JSON.stringify(result)}`);
  assert.ok(seen.kite, 'expected a cooldown move after the first swing');
  assert.ok(bankDry(seen.kite.pos), `the cooldown move entered the water: ${JSON.stringify(seen.kite)}`);
  assert.ok(trails.every(bankDry), `all movement must stay dry: ${JSON.stringify(trails)}`);
  assert.equal(result.status, 'cancelled');
});

test('a starving shore retreat prefers an inland recorded stand over a waterside one', async () => {
  const player = { ...state, health: 9.2, food: 16, held: { name: 'stone_sword' }, pos: [0.5, 0, 0.5] };
  const zombie = { id: 5, name: 'zombie', pos: [5.5, 0, 0.5] };
  const trails = [];
  const cancel = new AbortController();
  const api = { async call(route, args) {
    if (route === 'status') return { ...player };
    if (route === 'inventory') return { items: [{ name: 'stone_sword', count: 1 }] };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') return { entities: [{ ...zombie,
      dist: Math.hypot(zombie.pos[0] - player.pos[0], zombie.pos[2] - player.pos[2]) }] };
    if (route === 'get_block') return bankBlock(args.pos);
    if (route === 'stop') return { stopped: true };
    if (route === 'control') {
      if (args.forward) {
        const dx = -Math.round(Math.sin(args.yaw));
        const dz = -Math.round(Math.cos(args.yaw));
        const next = [player.pos[0] + dx, 0, player.pos[2] + dz];
        trails.push([...next]);
        player.pos = next;
        // The zombie follows only up to 1.8 m so the dry alternative stays reachable.
        zombie.pos = [Math.max(2.3, zombie.pos[0] - 0.4), 0, zombie.pos[2]];
        if (next[2] <= -2.5) cancel.abort();
      }
      return {};
    }
    if (route === 'move_to') throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    return {};
  } };
  const result = await clearHostiles(api, { budgetMs: 2500, signal: cancel.signal, forceRecovery: true,
    shelter: false, retreatPositions: () => [[0.5, 0, -3.0], [-2.5, 0, 0.5]] });
  assert.ok(trails.length >= 1, `expected a dry retreat step: ${JSON.stringify(result)}`);
  assert.ok(trails.every(bankDry), `the retreat picked a waterside route: ${JSON.stringify(trails)}`);
  assert.ok(player.pos[2] <= -2.5, `expected the inland stand at z=-3, got ${JSON.stringify(player.pos)}`);
  assert.ok(player.pos[0] > -2, `the waterside west stand must be dropped, got ${JSON.stringify(player.pos)}`);
});

test('a cornered starving body swings when no dry retreat exists and re-evaluates after each cooldown', async () => {
  const player = { ...state, health: 9.2, food: 16, held: { name: 'stone_sword' }, pos: [0.5, 0, 0.5] };
  const zombie = { id: 7, name: 'zombie', pos: [1.8, 0, 0.5] };
  const swings = [];
  const actions = [];
  const cancel = new AbortController();
  const api = { async call(route, args) {
    if (route === 'status') return { ...player };
    if (route === 'inventory') return { items: [{ name: 'stone_sword', count: 1 }] };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') return { entities: [{ ...zombie,
      dist: Math.hypot(zombie.pos[0] - player.pos[0], zombie.pos[2] - player.pos[2]) }] };
    if (route === 'get_block') {
      const [x, y, z] = args.pos;
      if (y < 0) return stone;
      // Only the own cell and the first +x cell are open: the far corridor is solid, so no
      // walkable cell can increase the distance from the zombie.
      if ((y === 0 || y === 1) && z === 0 && x >= 0 && x <= 1) return air;
      return stone;
    }
    if (route === 'stop') return { stopped: true };
    if (route === 'control') {
      actions.push(args);
      if (args.hit) {
        swings.push(performance.now());
        if (swings.length >= 2) cancel.abort();
      }
      return {};
    }
    return {};
  } };
  const result = await clearHostiles(api, { budgetMs: 3000, signal: cancel.signal, shelter: false });
  assert.ok(swings.length >= 2, `expected a second swing after the cooldown: ${JSON.stringify(result)}`);
  assert.ok(swings[1] - swings[0] >= 600,
    `the weapon cooldown was bypassed: ${swings[1] - swings[0]}ms`);
  assert.equal(actions.some(args => args.forward), false,
    `a boxed-in body must not walk into the wall instead of swinging: ${JSON.stringify(actions)}`);
  assert.equal(result.status, 'cancelled');
});

test('an unarmed shoreline retreat steps inland instead of turning into the water', async () => {
  const player = { ...state, health: 20, food: 20, held: null, pos: [0.5, 0, 0.5] };
  const zombie = { id: 3, name: 'zombie', pos: [4.5, 0, 0.5] };
  const trails = [];
  const cancel = new AbortController();
  const api = { async call(route, args = {}) {
    if (route === 'status') return { ...player };
    if (route === 'inventory') return { items: [] };
    if (route === 'events') return { events: [] };
    if (route === 'get_entities') return { entities: [{ ...zombie,
      dist: Math.hypot(zombie.pos[0] - player.pos[0], zombie.pos[2] - player.pos[2]) }] };
    if (route === 'get_block') return bankBlock(args.pos);
    if (route === 'stop') return { stopped: true };
    if (route === 'control') {
      if (args.forward) {
        const dx = -Math.round(Math.sin(args.yaw));
        const dz = -Math.round(Math.cos(args.yaw));
        player.pos = [player.pos[0] + dx, 0, player.pos[2] + dz];
        trails.push([...player.pos]);
        if (trails.length >= 2) cancel.abort();
      }
      return {};
    }
    if (route === 'move_to') throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    return {};
  } };
  const result = await clearHostiles(api, { budgetMs: 2500, signal: cancel.signal });
  assert.ok(trails.length >= 1, `expected an unarmed retreat step: ${JSON.stringify(result)}`);
  assert.ok(trails.every(bankDry), `the unarmed retreat entered the water: ${JSON.stringify(trails)}`);
  assert.equal(result.status, 'cancelled');
});
