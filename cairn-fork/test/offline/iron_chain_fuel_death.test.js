import assert from 'node:assert/strict';
import test from 'node:test';

const loadWork = () => import('../../src/competition/task-engine/plan-work.js');
const loadLedger = () => import('../../src/competition/task-engine/plan-ledger.js');

test('iron_ingot work offers furnace bootstrap when fuel is absent', async () => {
  const { inspectWork } = await loadWork();
  const { createPlanLedger } = await loadLedger();
  const ledger = createPlanLedger({ finalGoal: 'iron_ingot:3' });
  const world = { status: { dimension: 'overworld', pos: [0.5, 64, 0.5] },
    inventory: { raw_iron: 3, cobblestone: 64 } };
  const work = inspectWork({ kind: 'item', item: 'iron_ingot', quantity: 3, key: 'iron_ingot:3' }, world, ledger);
  const keys = [...(work.needs ?? []), ...(work.alternatives ?? []).flat()];
  assert.ok(keys.includes('furnace:1'), `expected furnace bootstrap, got ${JSON.stringify(keys)}`);
  assert.ok(keys.some(k => k === 'coal:1' || k.startsWith('charcoal:')), `fuel still offered: ${JSON.stringify(keys)}`);
});

test('iron_ingot work still offers furnace when raw input is missing', async () => {
  const { inspectWork } = await loadWork();
  const { createPlanLedger } = await loadLedger();
  const ledger = createPlanLedger({ finalGoal: 'iron_ingot:3' });
  const world = { status: { dimension: 'overworld', pos: [0.5, 64, 0.5] },
    inventory: { cobblestone: 64, coal: 8 } };
  const work = inspectWork({ kind: 'item', item: 'iron_ingot', quantity: 3, key: 'iron_ingot:3' }, world, ledger);
  const keys = [...(work.needs ?? []), ...(work.alternatives ?? []).flat()];
  assert.ok(keys.includes('furnace:1'), `expected furnace bootstrap, got ${JSON.stringify(keys)}`);
});

const loadController = () => import('../../src/competition/task-engine/async-controller.js');

test('a death event triggers the death handoff even when status stays alive', async () => {
  const { runAsyncAchievementController } = await loadController();
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20 };
  let deathSent = false;
  const events = [];
  const client = { async call(route) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: [{ name: 'stone_pickaxe', count: 1 }] };
    if (route === 'events') {
      if (!deathSent) { deathSent = true; return { events: [{ type: 'death', seq: 1 }], last_seq: 1 }; }
      return { events: [], last_seq: 1 };
    }
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return { name: 'air' };
    if (['posture', 'stop', 'chat'].includes(route)) return {};
    throw new Error(`Unexpected ${route}`);
  } };
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {}, initialMethod: 'surface_gather' },
    scope: { worldId: 'death-event', sessionId: 'player' },
    signal: AbortSignal.timeout(1500),
    budget: { deadlineAt: Date.now() + 1500 },
    jev: {},
    trace: (event, data) => events.push([event, data]),
  });
  assert.ok(events.some(([e, d]) => e === 'threat_detected' && d.reason === 'death'),
    `expected death handoff from death event, got ${events.map(([e]) => e).join(',')}`);
});

test('a death seen as both alive=false and a death event hands off once', async () => {
  const { runAsyncAchievementController } = await loadController();
  const status = { alive: false, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 0, food: 20 };
  let deathSent = false;
  let statusCalls = 0;
  const events = [];
  const client = { async call(route) {
    if (route === 'status') {
      statusCalls++;
      if (statusCalls > 4) status.alive = true;
      return { ...status };
    }
    if (route === 'inventory') return { items: [{ name: 'stone_pickaxe', count: 1 }] };
    if (route === 'events') {
      if (!deathSent) { deathSent = true; return { events: [{ type: 'death', seq: 1 }], last_seq: 1 }; }
      return { events: [], last_seq: 1 };
    }
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return { name: 'air' };
    if (['posture', 'stop', 'chat'].includes(route)) return {};
    throw new Error(`Unexpected ${route}`);
  } };
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {}, initialMethod: 'surface_gather' },
    scope: { worldId: 'death-dedup', sessionId: 'player' },
    signal: AbortSignal.timeout(2500),
    budget: { deadlineAt: Date.now() + 2500 },
    jev: {},
    trace: (event, data) => events.push([event, data]),
  });
  const handoffs = events.filter(([e, d]) => e === 'threat_detected' && d.reason === 'death');
  assert.equal(handoffs.length, 1, `expected one death handoff, got ${handoffs.length}`);
});

test('a transient API request_timeout during refresh recovers instead of killing the run', async () => {
  const { runAsyncAchievementController } = await loadController();
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20 };
  let blip = 0;
  const events = [];
  const client = { async call(route) {
    if (['status', 'inventory', 'events'].includes(route) && blip < 3) {
      blip++;
      throw Object.assign(new Error('request_timeout'), { code: 'request_timeout' });
    }
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: [{ name: 'stone_pickaxe', count: 1 }] };
    if (route === 'events') return { events: [], last_seq: 0 };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return { name: 'air' };
    if (['posture', 'stop', 'chat'].includes(route)) return {};
    throw new Error(`Unexpected ${route}`);
  } };
  const result = await runAsyncAchievementController({
    client,
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {}, initialMethod: 'surface_gather' },
    scope: { worldId: 'refresh-blip', sessionId: 'player' },
    signal: AbortSignal.timeout(2000),
    budget: { deadlineAt: Date.now() + 2000 },
    jev: {},
    trace: (event, data) => events.push([event, data]),
  });
  assert.notEqual(result.reason, 'request_timeout', `transient timeout must not be fatal: ${JSON.stringify(result)}`);
  assert.notEqual(result.status, 'infra_error');
  assert.ok(events.some(([e, d]) => e === 'threat_detected' && d.reason === 'disconnected'),
    `expected a disconnected handoff, got ${events.map(([e]) => e).join(',')}`);
});

// random-2 (40 m night run): five raw iron, a furnace and plenty of planks, but SMELTING_RULES
// only accepts coal/charcoal as fuel: eight minutes of coal hunting ended in a timeout. Spare
// planks burn 1.5 items each, and two of the four planks must stay for the pickaxe sticks.
test('iron without coal smelts on spare planks while keeping two planks for the sticks', async () => {
  const { inspectWork } = await loadWork();
  const ledger = { facilities: new Map([['overworld:1,64,0', { id: 'overworld:1,64,0', dimension: 'overworld',
    type: 'furnace', pos: [1, 64, 0], state: 'idle' }]]), landmarks: new Map() };
  const world = {
    status: { dimension: 'overworld', pos: [0.5, 64, 0.5] },
    inventory: { raw_iron: 3, furnace: 1, oak_planks: 4 },
    at: 0,
  };
  const work = inspectWork({ kind: 'item', item: 'iron_ingot', quantity: 3, key: 'iron_ingot:3' }, world, ledger);
  assert.equal(work.station?.op, 'load_furnace', JSON.stringify(work));
  assert.equal(work.station?.fuel, 'oak_planks');
  assert.equal(work.station?.fuelCount, 2, 'two planks burn the three ingots at 1.5 items each');
  assert.equal(work.station?.quantity, 3);
  assert.equal(work.station?.input, 'raw_iron');
  assert.equal(work.station?.output, 'iron_ingot');

  // Without a placed furnace the same fuel is used when the new furnace is loaded.
  const carry = { ...world, inventory: { raw_iron: 3, furnace: 1, oak_planks: 4 } };
  const empty = { facilities: new Map(), landmarks: new Map() };
  const place = inspectWork({ kind: 'item', item: 'iron_ingot', quantity: 3, key: 'iron_ingot:3' }, carry, empty);
  assert.equal(place.station?.op, 'place', JSON.stringify(place));
  assert.equal(place.held?.oak_planks, 2, 'the reserved stick planks must not be burned');
});

test('iron still prefers coal over planks when both are present', async () => {
  const { inspectWork } = await loadWork();
  const ledger = { facilities: new Map([['overworld:1,64,0', { id: 'overworld:1,64,0', dimension: 'overworld',
    type: 'furnace', pos: [1, 64, 0], state: 'idle' }]]), landmarks: new Map() };
  const world = {
    status: { dimension: 'overworld', pos: [0.5, 64, 0.5] },
    inventory: { raw_iron: 3, coal: 2, oak_planks: 8 },
    at: 0,
  };
  const work = inspectWork({ kind: 'item', item: 'iron_ingot', quantity: 3, key: 'iron_ingot:3' }, world, ledger);
  assert.equal(work.station?.fuel, 'coal');
});
