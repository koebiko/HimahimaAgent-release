import assert from 'node:assert/strict';
import test from 'node:test';
import { navigateApiSegment } from '../../src/competition/task-engine/api-navigation.js';

const stoneKit = { stone_pickaxe: 1, stone_sword: 1, stone_shovel: 1, stone_axe: 1 };
const key = pos => pos.map(Math.floor).join(',');

// The fe5ae061 furnace stall: the player stood 2.89 m from the furnace block center with clear
// sight, but 3.30 m from the integer corner the old arrival check measured, beside a bee_nest.
test('a furnace across the bee_nest corner is used in place without walking', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const furnace = [-64, 74, -224];
  const inventory = { ...stoneKit, raw_iron: 1, coal: 1 };
  const routes = [];
  const writes = [];
  let loaded = false;
  let taken = false;
  const client = { async call(route, body) {
    routes.push([route, body]);
    if (route === 'status') return { alive: true, ready: true, busy: null, on_ground: true, in_water: false,
      in_vehicle: false, dimension: 'overworld', pos: [-64.0, 74, -220.7], health: 20, food: 20, time_of_day: 6000 };
    if (route === 'inventory') return { items: Object.entries(inventory).filter(([, count]) => count > 0)
      .map(([name, count]) => ({ name, count })) };
    if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
    if (route === 'find_blocks') return { blocks: body.types?.includes('furnace') ? [{ name: 'furnace', pos: furnace }] : [] };
    if (route === 'get_block') {
      const [x, y, z] = body.pos;
      if (x === -65 && y === 74 && z === -222) return { name: 'bee_nest', diggable: true };
      if (x === -64 && y === 74 && z === -224) return { name: 'furnace', diggable: true };
      return { name: y <= 73 ? 'stone' : 'air', diggable: y <= 73 };
    }
    if (route === 'posture' || route === 'stop' || route === 'chat' || route === 'control') return {};
    if (route === 'window/view') {
      assert.deepEqual(body.pos, furnace);
      return { window: 'furnace', sections: { input: [], output: taken ? [] : loaded ? [{ name: 'iron_ingot', count: 1 }] : [], fuel: [] } };
    }
    if (route === 'window/act') {
      assert.deepEqual(body.pos, furnace);
      for (const op of body.ops ?? []) {
        if (op.op === 'put' && op.to === 'fuel') {
          inventory[op.item] -= op.count;
        } else if (op.op === 'put' && op.to === 'input') {
          writes.push('load');
          loaded = true;
          inventory[op.item] -= op.count;
        } else if (op.op === 'take') {
          writes.push('take');
          taken = true;
          inventory.iron_ingot = (inventory.iron_ingot ?? 0) + 1;
        }
      }
      return {};
    }
    throw Error(`Unexpected request ${route}`);
  } };
  const result = await runAsyncAchievementController({ client,
    task: { target: { item: 'iron_ingot', quantity: 1 }, goal: {} },
    scope: { worldId: 'furnace-corner', sessionId: 'player' },
    budget: { deadlineAt: Date.now() + 20000 }, countMessages: async () => 50,
    model: { async complete() {
      return { op: 'push_subgoal', final_goal: 'iron_ingot:1', active_goal: 'oak_log:1', method: 'surface_gather', hint: '' };
    } } });
  assert.equal(result.ok, true, `${result.reason}: ${writes.join(', ')}`);
  assert.deepEqual(writes, ['load', 'take']);
  const movements = routes.filter(([route]) => route === 'control' || route === 'move_to');
  assert.deepEqual(movements, [], 'the furnace is already in reach: no walking may be dispatched');
  assert.ok(routes.some(([route]) => route === 'window/view'), 'the furnace window must be opened in place');
});

test('navigationArrival measures a solid target from its block center', async () => {
  const { navigationArrival } = await import('../../src/competition/task-engine/api-navigation.js');
  const blocks = new Map([['-64,74,-224', 'furnace']]);
  const read = async (route, args) => route === 'get_block'
    ? { name: blocks.get(key(args.pos)) ?? 'air', diggable: false }
    : Promise.reject(Error(`Unexpected read ${route}`));
  const state = { alive: true, ready: true, busy: null, on_ground: true, in_water: false, in_vehicle: false,
    dimension: 'overworld', pos: [-64.0, 74, -220.7] };
  // 3.30 m from the integer corner [-64,74,-224] but only 2.89 m from the block center.
  assert.equal(await navigationArrival(read, [-64, 74, -224], 3.2, state), true);
});

// An empty A* route means the current cell already satisfies canInteractFrom, but the player's
// off-center stand can still exceed the arrival range to the block center. Re-center in the cell
// instead of pulsing at the far block corner (the corner walk stalled on the bee_nest).
test('an empty solid-target route re-centers the player before pulsing at the block corner', async () => {
  const blocks = new Map([
    ['-65,74,-222', 'bee_nest'],
    ['-64,74,-222', 'furnace'],
    ['-64,73,-222', 'stone'], ['-63,73,-222', 'stone'], ['-64,73,-221', 'stone'],
  ]);
  const status = { alive: true, ready: true, busy: null, on_ground: true, in_water: false, in_vehicle: false,
    dimension: 'overworld', pos: [-64.99, 74, -220.99] };
  const read = async (route, args) => {
    if (route === 'status') return { ...status };
    if (route === 'get_block') return { name: blocks.get(key(args.pos)) ?? 'air', diggable: false };
    if (route === 'inventory') return { items: [] };
    throw Error(`Unexpected read ${route}`);
  };
  const controls = [];
  const act = async (route, body) => {
    assert.equal(route, 'control');
    controls.push(body);
    const step = 0.45;
    status.pos = [status.pos[0] - Math.sin(body.yaw) * step, status.pos[1],
      status.pos[2] - Math.cos(body.yaw) * step];
  };
  const outcome = await navigateApiSegment({ read, act, destination: [-64, 74, -222],
    startState: { ...status }, signal: new AbortController().signal,
    remaining: () => 5000, range: 1.55 });
  assert.equal(outcome.status, 'arrived');
  assert.ok(controls.length >= 1, 'expected a re-centering control');
  assert.ok(Math.abs(controls[0].yaw - (-2.356194490192345)) < 1e-6,
    `first control must face the cell center [-64.5,74,-220.5], got yaw ${controls[0].yaw}`);
  assert.ok(Math.abs(controls[0].yaw - Math.atan2(-0.99, 1.01)) > 0.2,
    `first control must not face the block corner, got yaw ${controls[0].yaw}`);
});

// A healthy agent next to a distant creeper kept the retreat_stand option and abandoned the
// furnace it had just placed (0.60 selection probability, 83 s stuck at the bee_nest corner).
function retreatFixture(hostileDist) {
  const status = { alive: true, ready: true, busy: null, on_ground: true, in_water: false, in_vehicle: false,
    dimension: 'overworld', pos: [0.5, 64, 0.5], health: 20, food: 20, time_of_day: 6000 };
  const inventory = { ...stoneKit, cooked_beef: 8 };
  const logs = new Set(['6,64,0', '10,64,0', '10,64,4', '6,64,8', '14,64,0']);
  const removed = new Set();
  const events = [];
  const abort = new AbortController();
  const blockAt = pos => removed.has(key(pos)) ? 'air' : logs.has(key(pos)) ? 'oak_log'
    : pos[1] <= 63 ? 'stone' : 'air';
  const clear = pos => !/stone$/.test(blockAt(pos)) && !/oak_log$/.test(blockAt(pos));
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(inventory).filter(([, count]) => count > 0)
      .map(([name, count]) => ({ name, count })) };
    if (route === 'events') return { events: [], last_seq: 1 };
    if (route === 'get_entities') return { entities: [{ id: 7, name: 'creeper', type: 'hostile', health: 20,
      pos: [0.5 + hostileDist, 64, 0.5], dist: hostileDist }] };
    if (route === 'find_blocks') {
      if (!body.types?.some(type => type === 'oak_log')) return { blocks: [] };
      return { blocks: [...logs].filter(pos => !removed.has(pos))
        .map(pos => ({ name: 'oak_log', pos: pos.split(',').map(Number), dist: 3 })) };
    }
    if (route === 'get_block') return { name: blockAt(body.pos), diggable: blockAt(body.pos) === 'oak_log' };
    if (route === 'dig') {
      const point = (body.pos ?? [body.x, body.y, body.z]).map(Math.floor);
      removed.add(key(point));
      if (body.collect) inventory.oak_log = (inventory.oak_log ?? 0) + 1;
      return {};
    }
    if (route === 'move_to') {
      const target = [Math.floor(body.x), Math.round(body.y), Math.floor(body.z)];
      if (clear(target) && clear([target[0], target[1] + 1, target[2]])) {
        status.pos = [target[0] + 0.5, target[1], target[2] + 0.5];
        return {};
      }
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    if (route === 'control') {
      const [x, y, z] = status.pos.map(Math.floor);
      const xx = x - Math.round(Math.sin(body.yaw));
      const zz = z - Math.round(Math.cos(body.yaw));
      if (clear([xx, y, zz]) && clear([xx, y + 1, zz]) && !clear([xx, y - 1, zz])) {
        status.pos = [xx + 0.5, y, zz + 0.5];
      }
      return {};
    }
    if (route === 'posture' || route === 'stop' || route === 'chat') return {};
    throw Error(`Unexpected request ${route}`);
  } };
  const trace = (event, data) => {
    events.push({ event, data });
  };
  return { client, status, inventory, events, abort, trace };
}

async function runRetreatScenario(hostileDist) {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const fixture = retreatFixture(hostileDist);
  const taskDecides = [];
  const jev = {
    async decide(body) {
      const criteria = body.questions?.action?.criteria ?? {};
      const labels = Object.values(criteria);
      if (labels.some(label => label.startsWith('Gather oak_log'))) {
        taskDecides.push(labels);
        if (taskDecides.length >= 3) fixture.abort.abort();
      }
      return { choice: 'a0' };
    },
    async countTokens({ requests }) { return { results: requests.map(() => ({ input_tokens: 1 })) }; },
  };
  await runAsyncAchievementController({
    client: fixture.client,
    task: { target: { item: 'oak_log', quantity: 8 }, goal: {}, initialMethod: 'surface_gather' },
    scope: { worldId: `retreat-${hostileDist}`, sessionId: 'player' },
    signal: fixture.abort.signal,
    budget: { deadlineAt: Date.now() + 15000 },
    jevActionPolicy: 'active',
    jev,
    trace: fixture.trace,
  });
  return taskDecides;
}

test('a distant creeper does not offer retreat_stand while a nearby one still does', async () => {
  const distant = await runRetreatScenario(34);
  assert.ok(distant.length >= 3, `expected three task decisions, got ${distant.length}`);
  for (const labels of distant) {
    assert.equal(labels.some(label => label.startsWith('Retreat')), false,
      `34m creeper must not offer retreat_stand: ${labels.join(' | ')}`);
  }
  const nearby = await runRetreatScenario(10);
  assert.ok(nearby.length >= 3, `expected three task decisions, got ${nearby.length}`);
  assert.equal(nearby.at(-1).some(label => label.startsWith('Retreat')), true,
    `a 10m creeper must still offer retreat_stand: ${nearby.at(-1).join(' | ')}`);
});

// ef071d64: after loading raw iron the 0.6B decider chose explore twice inside the 10 s
// smelt wait, walked 27 m away, then picked wait:facility 3,212 times while the due
// check_furnace sat in the same menu and was never chosen. The fix keeps explore off the
// wait menu and lets the due check run as the single candidate.
test('a loaded furnace keeps explore off the wait menu and the due check collects the ingot', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const furnace = [-1, 64, 0];
  const inventory = { ...stoneKit, raw_iron: 3, coal: 1 };
  let loaded = false;
  let taken = false;
  let nowMs = 100000;
  const menus = [];
  const violations = [];
  const dueChecks = [];
  const writes = [];
  const moves = [];
  const abort = new AbortController();
  const wallStart = Date.now();
  const client = { async call(route, body) {
    if (route === 'status') return { alive: true, ready: true, busy: null, on_ground: true, in_water: false,
      in_vehicle: false, dimension: 'minecraft:overworld', pos: [0.5, 64, 0.5], health: 20, food: 20, time_of_day: 6000 };
    if (route === 'inventory') return { items: Object.entries(inventory).filter(([, count]) => count > 0)
      .map(([name, count]) => ({ name, count })) };
    if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
    if (route === 'find_blocks') return { blocks: body.types?.includes('furnace') ? [{ name: 'furnace', pos: furnace }] : [] };
    if (route === 'get_block') return { name: body.pos[1] <= 63 ? 'stone' : 'air', diggable: false };
    if (route === 'window/view') {
      assert.deepEqual(body.pos, furnace);
      return { window: 'furnace', sections: { input: [], output: taken ? [] : loaded ? [{ name: 'iron_ingot', count: 3 }] : [], fuel: [] } };
    }
    if (route === 'window/act') {
      assert.deepEqual(body.pos, furnace);
      for (const op of body.ops ?? []) {
        if (op.op === 'put' && op.to === 'fuel') inventory[op.item] -= op.count;
        else if (op.op === 'put' && op.to === 'input') { inventory[op.item] -= op.count; loaded = true; writes.push('load'); }
        else if (op.op === 'take') { taken = true; writes.push('take'); inventory.iron_ingot = (inventory.iron_ingot ?? 0) + 3; }
      }
      return {};
    }
    if (route === 'move_to' || route === 'control') {
      moves.push({ route, loaded, body });
      // The pre-furnace explore candidate fails fast so the scan can register the furnace;
      // walking away after loading is the ef071d64 regression.
      if (loaded) abort.abort();
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    if (route === 'posture' || route === 'stop' || route === 'chat') return {};
    throw Error(`Unexpected request ${route}`);
  } };
  const jev = {
    async decide(body) {
      const criteria = Object.entries(body.questions?.action?.criteria ?? {});
      const labels = criteria.map(([, label]) => label);
      menus.push({ loaded, labels });
      // The ef071d64 menus: wait could shadow the due check, and explore could pull the agent away.
      const waiting = labels.some(label => label.startsWith('Wait briefly'));
      if (waiting && (labels.some(label => label.startsWith('Explore'))
        || labels.some(label => label.startsWith('Check furnace')))) {
        violations.push(labels);
        abort.abort();
      }
      const pick = pattern => criteria.find(([, label]) => pattern.test(label));
      const choice = pick(/^Explore/) ?? pick(/^Wait briefly/) ?? pick(/^Check furnace/) ?? pick(/^load_furnace/);
      return { choice: choice?.[0] ?? 'a0' };
    },
    async countTokens({ requests }) { return { results: requests.map(() => ({ input_tokens: 10 })) }; },
  };
  const waitStatuses = [];
  const result = await runAsyncAchievementController({
    client,
    task: { target: { item: 'iron_ingot', quantity: 3 }, goal: {} },
    scope: { worldId: 'furnace-wait', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: nowMs + 20000 },
    jevActionPolicy: 'active',
    jev,
    now: () => nowMs,
    trace(event, data) {
      // Watchdog: a regressed menu would spin forever on the frozen test clock.
      if (Date.now() - wallStart > 20000 && !abort.signal.aborted) abort.abort();
      if (event === 'action_dispatched' && data?.route === 'window/view' && loaded
        && data.body?.pos?.join(',') === furnace.join(',')) dueChecks.push('direct');
      if (event !== 'jev_decision' || data?.module !== 'task') return;
      if (String(data.candidateId ?? '').includes('check_furnace')) dueChecks.push(data.status);
      if (data.candidateKind === 'wait_facility') {
        waitStatuses.push(data.status);
        // The 10 s smelt window is deterministic: jump the controllable clock past checkAt
        // after two idle waits instead of sleeping ten real seconds.
        if (data.status === 'single_candidate' && waitStatuses.length === 2) nowMs += 11000;
      }
      if (loaded && data.candidateKind === 'explore_direction' && data.status === 'selected') abort.abort();
    },
  });
  assert.deepEqual(violations, [],
    `wait:facility must never share a menu with explore or the due check: ${JSON.stringify(violations)}`);
  assert.equal(result.ok, true, `${result.reason}: ${writes.join(', ')}`);
  assert.deepEqual(writes, ['load', 'take'], 'the furnace is loaded once and its output collected');
  assert.equal(moves.some(move => move.loaded), false,
    `the agent must stay put while the furnace smelts: ${JSON.stringify(moves)}`);
  assert.equal(menus.filter(menu => menu.loaded).some(menu => menu.labels.some(label => label.startsWith('Explore'))),
    false, `explore must not be offered once the furnace is lit: ${JSON.stringify(menus)}`);
  assert.ok(waitStatuses.length >= 1 && waitStatuses.every(status => status === 'single_candidate'),
    `wait:facility must stand alone until checkAt passes: ${JSON.stringify(waitStatuses)}`);
  assert.ok(dueChecks.length >= 1 && dueChecks.every(status => ['single_candidate', 'selected', 'direct'].includes(status)),
    `the due check must be chosen directly: ${JSON.stringify(dueChecks)}`);
});

// Task 1.4: ordinary task mode must cache the furnace contents so the task context can show
// what is smelting, not just the expedition path.
test('a normal task run caches furnace stock and fuel after loading', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const fs = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const furnace = [-1, 64, 0];
  const inventory = { ...stoneKit, raw_iron: 3, coal: 1 };
  const abort = new AbortController();
  const client = { async call(route, body) {
    if (route === 'status') return { alive: true, ready: true, busy: null, on_ground: true, in_water: false,
      in_vehicle: false, dimension: 'minecraft:overworld', pos: [0.5, 64, 0.5], health: 20, food: 20, time_of_day: 6000 };
    if (route === 'inventory') return { items: Object.entries(inventory).filter(([, count]) => count > 0)
      .map(([name, count]) => ({ name, count })) };
    if (route === 'events' || route === 'get_entities') return { events: [], entities: [] };
    if (route === 'find_blocks') return { blocks: body.types?.includes('furnace') ? [{ name: 'furnace', pos: furnace }] : [] };
    if (route === 'get_block') return { name: body.pos[1] <= 63 ? 'stone' : 'air', diggable: false };
    if (route === 'window/view') return { window: 'furnace', sections: { input: [], output: [], fuel: [] } };
    if (route === 'window/act') {
      for (const op of body.ops ?? []) {
        if (op.op === 'put' && op.to === 'fuel') inventory[op.item] -= op.count;
        if (op.op === 'put' && op.to === 'input') {
          inventory[op.item] -= op.count;
          // Let station() finish writing stock/fuel, then stop at its next await.
          setTimeout(() => abort.abort(), 0);
        }
      }
      return {};
    }
    if (route === 'move_to' || route === 'control') {
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    if (route === 'posture' || route === 'stop' || route === 'chat') return {};
    throw Error(`Unexpected request ${route}`);
  } };
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'furnace-stock-'));
  try {
    await runAsyncAchievementController({
      client,
      task: { target: { item: 'iron_ingot', quantity: 3 }, goal: {} },
      scope: { worldId: 'furnace-stock', sessionId: 'player' },
      signal: abort.signal,
      budget: { deadlineAt: Date.now() + 8000 },
      directory,
    });
    const checkpoint = JSON.parse(await fs.readFile(path.join(directory, 'checkpoint.json'), 'utf8'));
    const facility = [...new Map(checkpoint.ledger.facilities).values()];
    const saved = facility.find(entry => entry.type === 'furnace');
    assert.ok(saved, 'the checkpoint must contain the furnace facility');
    assert.deepEqual(saved.stock, [{ name: 'raw_iron', count: 3 }]);
    assert.deepEqual(saved.fuelStock, { name: 'coal', count: 1 });
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

// f13fe302: at 13.3 health the 4B decider picked replan with three iron ingots already in the
// bag. The replan marked every gather candidate attempted, leaving retreat_stand alone in the
// menu; the unreachable retreat anchor was then retried 436 times in 95 s (292k get_block,
// 361k receipts) and killed the server. One failed retreat attempt must blacklist the anchor
// and restore the cleared candidate set instead of spinning on the single retreat.
test('an unreachable retreat stand is blacklisted after one attempt and the cleared menu is restored', async () => {
  const { runAsyncAchievementController } = await import('../../src/competition/task-engine/async-controller.js');
  const status = { alive: true, ready: true, busy: null, on_ground: true, in_water: false, in_vehicle: false,
    dimension: 'overworld', pos: [0.5, 64, 0.5], health: 13, food: 20, time_of_day: 6000 };
  const inventory = { ...stoneKit, cooked_beef: 8 };
  const logs = new Set(['6,64,0', '10,64,0', '10,64,4', '6,64,8', '14,64,0']);
  const removed = new Set();
  const menus = [];
  const retreatEvents = [];
  const abort = new AbortController();
  const blockAt = pos => removed.has(key(pos)) ? 'air' : logs.has(key(pos)) ? 'oak_log'
    : pos[1] <= 63 ? 'stone' : 'air';
  const clear = pos => !/stone$/.test(blockAt(pos)) && !/oak_log$/.test(blockAt(pos));
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: Object.entries(inventory).filter(([, count]) => count > 0)
      .map(([name, count]) => ({ name, count })) };
    if (route === 'events') return { events: [], last_seq: 1 };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') {
      if (!body.types?.some(type => type === 'oak_log')) return { blocks: [] };
      return { blocks: [...logs].filter(pos => !removed.has(pos))
        .map(pos => ({ name: 'oak_log', pos: pos.split(',').map(Number), dist: 3 })) };
    }
    if (route === 'get_block') return { name: blockAt(body.pos), diggable: blockAt(body.pos) === 'oak_log' };
    if (route === 'dig') {
      const point = (body.pos ?? [body.x, body.y, body.z]).map(Math.floor);
      removed.add(key(point));
      if (body.collect) inventory.oak_log = (inventory.oak_log ?? 0) + 1;
      return {};
    }
    if (route === 'move_to') {
      const target = [Math.floor(body.x), Math.round(body.y), Math.floor(body.z)];
      if (clear(target) && clear([target[0], target[1] + 1, target[2]])) {
        status.pos = [target[0] + 0.5, target[1], target[2] + 0.5];
        return {};
      }
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    // Retreat segments move with control pulses. The pulses never shift the player, so the
    // retreat attempt stalls out inside its bounded pulse loop instead of reaching the stand.
    if (route === 'control' || route === 'posture' || route === 'stop' || route === 'chat') return {};
    throw Error(`Unexpected request ${route}`);
  } };
  let decisions = 0;
  const jev = {
    async decide(body) {
      const criteria = Object.entries(body.questions?.action?.criteria ?? {});
      const labels = criteria.map(([, label]) => label);
      menus.push(labels);
      decisions++;
      const pick = pattern => criteria.find(([, label]) => pattern.test(label));
      if (decisions === 1) return { choice: pick(/^Gather/)?.[0] ?? 'a0' };
      if (decisions === 2) return { choice: pick(/^Current candidates cannot help/)?.[0] ?? 'a0' };
      if (pick(/^Retreat/)) return { choice: pick(/^Retreat/)[0] };
      if (pick(/^Gather/)) { abort.abort(); return { choice: pick(/^Gather/)[0] }; }
      abort.abort();
      return { choice: criteria[0]?.[0] ?? 'a0' };
    },
    async countTokens({ requests }) { return { results: requests.map(() => ({ input_tokens: 10 })) }; },
  };
  const wallStart = Date.now();
  const result = await runAsyncAchievementController({
    client,
    task: { target: { item: 'oak_log', quantity: 8 }, goal: {}, initialMethod: 'surface_gather' },
    scope: { worldId: 'retreat-blacklist', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: Date.now() + 15000 },
    jevActionPolicy: 'active',
    jev,
    trace(event, data) {
      if (Date.now() - wallStart > 20000 && !abort.signal.aborted) abort.abort();
      if (event === 'jev_decision' && data?.module === 'task'
        && (data.candidateKind === 'retreat_stand' || String(data.candidateId ?? '').startsWith('retreat:'))
        && ['selected', 'single_candidate'].includes(data.status)) {
        retreatEvents.push(data);
      }
    },
  });
  assert.equal(result.ok, false);
  assert.equal(retreatEvents.length, 1,
    `the unreachable retreat stand must be attempted once, not retried: ${JSON.stringify(retreatEvents)}`);
  assert.ok(!menus.at(-1).some(label => label.startsWith('Retreat')),
    `a failed retreat anchor must not be re-offered: ${menus.at(-1).join(' | ')}`);
  assert.ok(menus.at(-1).some(label => label.startsWith('Gather')),
    `clearing ledger.attempted must restore gather candidates: ${menus.at(-1).join(' | ')}`);
});

// random-3 (40 m night run): furnaceWork kept targeting an empty furnace 30 m away in a cave the
// agent had already left, and 24 navigation failures ran out the clock. A distant (or repeatedly
// blocked) idle EMPTY furnace must be replaced in place; one holding inputs/outputs is kept.
test('furnaceWork replaces a distant or blocked empty furnace but keeps a stocked one', async () => {
  const { inspectWork } = await import('../../src/competition/task-engine/plan-work.js');
  const goal = { kind: 'item', item: 'iron_ingot', quantity: 1, key: 'iron_ingot:1' };
  const world = {
    status: { dimension: 'overworld', pos: [0.5, 64, 0.5] },
    inventory: { raw_iron: 1, coal: 8, cobblestone: 8 },
    at: 0,
  };
  const remote = { id: 'overworld:30,64,0', dimension: 'overworld', type: 'furnace', pos: [30, 64, 0],
    state: 'idle' };
  const facilities = (...stations) => ({ facilities: new Map(stations.map(station => [station.id, station])),
    landmarks: new Map() });

  const distant = inspectWork(goal, world, facilities(remote));
  assert.equal(distant.station, null,
    `a 30 m empty furnace must not be walked to when a new one can be placed: ${JSON.stringify(distant)}`);
  assert.ok(distant.needs.includes('furnace:1'), JSON.stringify(distant));

  const stocked = inspectWork(goal, world,
    facilities({ ...remote, stock: [{ name: 'raw_iron', count: 1 }] }));
  assert.equal(stocked.station?.op, 'load_furnace', JSON.stringify(stocked));
  assert.deepEqual(stocked.station?.pos, [30, 64, 0], 'a furnace holding ore must keep its tracking');

  const near = { ...remote, id: 'overworld:4,64,0', pos: [4, 64, 0] };
  const blocked = inspectWork({ ...goal }, world, {
    ...facilities(near),
    blockedAnchor: (dimension, type, pos) => type === 'furnace' && pos.join(',') === '4,64,0',
  });
  assert.equal(blocked.station, null, `a blocked empty furnace must be skipped: ${JSON.stringify(blocked)}`);

  const bare = inspectWork(goal, { ...world, inventory: { raw_iron: 1, coal: 8 } }, facilities(remote));
  assert.equal(bare.station?.op, 'load_furnace',
    `without a spare furnace or cobblestone the remote furnace is still the best option: ${JSON.stringify(bare)}`);
  assert.deepEqual(bare.station?.pos, [30, 64, 0]);
});
