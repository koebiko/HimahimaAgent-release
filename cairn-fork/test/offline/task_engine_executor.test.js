import test from 'node:test';
import assert from 'node:assert/strict';
import { createBoundedClient, executeLeaf } from '../../src/competition/task-engine/executor.js';
import { createTaskFacts, readTaskFacts } from '../../src/competition/task-engine/facts.js';
import { CompetitionClient } from '../../src/competition/adapter.js';

const dimension = 'minecraft:overworld';
const facility = { type: 'blast_furnace', pos: [3, 64, 2], dimension,
  sourceEventId: 'fixture-furnace', observedAt: 1 };
const emptyWindow = () => ({ window: 'blast_furnace', sections: { input: [], fuel: [], output: [] }, info: { burning: false } });
function fixture(counts = {}) {
  const calls = [];
  const state = { counts: { ...counts }, block: 'blast_furnace', window: emptyWindow(), status: {
    ready: true, alive: true, busy: false, health: 20, food: 20, on_ground: true,
    pos: [0, 64, 0], dimension,
  } };
  const client = {
    marker: 'client', calls,
    async call(route, body, options) {
      assert.equal(this, client);
      calls.push({ route, body, options });
      if (route === 'status') return { ...state.status };
      if (route === 'inventory') return { items: Object.entries(state.counts).filter(([, n]) => n > 0).map(([name, count]) => ({ name, count })) };
      if (route === 'find_blocks') return { blocks: (body?.types || []).map(name => ({ name, pos: [3, 64, 2] })) };
      if (route === 'get_block') return { name: state.block };
      if (route === 'window/view') return state.window;
      if (route === 'stop') return {};
      throw Object.assign(new Error(route), { code: 'unexpected_route' });
    },
    async snapshot() { return { marker: this.marker, status: await this.call('status') }; },
  };
  return { state, client, calls };
}
async function initial(client) {
  const facts = await readTaskFacts(client);
  facts.facilities.push(facility);
  facts.events.push({ id: 'prior-event', kind: 'fixture' });
  facts.craftedThisRun.stick = 4;
  return facts;
}
const receipt = (call, state) => ({ ok: true, steps: [{ call, ok: true, state }] });
const deadline = () => Date.now() + 10000;

test('bounded client keeps call context, caps timeout, and propagates cancellation into nested snapshots', async () => {
  const { client, calls } = fixture();
  let clock = 100;
  const bounded = createBoundedClient(client, { deadlineAt: 100000, now: () => clock });
  await bounded.call('status', undefined, { timeoutMs: 90000 });
  assert.equal(calls.at(-1).options.timeoutMs, 30000);
  clock = 99950;
  await bounded.snapshot();
  assert.ok(calls.at(-1).options.timeoutMs <= 50);
  assert.equal(calls.at(-1).options.signal.aborted, false);
  const controller = new AbortController();
  let nestedSignal;
  let started;
  const start = new Promise(resolve => { started = resolve; });
  const hanging = createBoundedClient({
    async call(route, body, opts) { nestedSignal = opts.signal; started(); return new Promise(() => {}); },
    async snapshot() { return this.call('status'); },
  }, { signal: controller.signal, deadlineAt: deadline() });
  const pending = hanging.snapshot();
  await start;
  controller.abort();
  await assert.rejects(pending, { code: 'operation_aborted' });
  assert.equal(nestedSignal.aborted, true);
  const count = calls.length;
  clock = 100000;
  await assert.rejects(bounded.call('status'), { code: 'task_deadline_exceeded' });
  assert.equal(calls.length, count);
});

test('hard timeout rejects an uncooperative API and aborts its signal', async () => {
  let passed;
  const bounded = createBoundedClient({ call(route, body, opts) { passed = opts; return new Promise(() => {}); } }, { deadlineAt: Date.now() + 25 });
  await assert.rejects(bounded.call('status'), { code: 'task_deadline_exceeded' });
  assert.equal(passed.signal.aborted, true);
});

test('discover executes public observations and preserves progress ledger', async () => {
  const { client } = fixture();
  const facts = await initial(client);
  const result = await executeLeaf({ client, facts, deadlineAt: deadline(), leaf: { kind: 'discover', key: 'find', types: ['crafting_table'] } });
  assert.equal(result.ok, true);
  assert.ok(result.facts.facilities.some(f => f.type === 'crafting_table'));
  assert.deepEqual(result.facts.events, facts.events);
  assert.deepEqual(result.facts.craftedThisRun, facts.craftedThisRun);
});

test('craft passes recipe executions and registers only observed new output with opaque evidence', async () => {
  const { client, state } = fixture({ oak_log: 2, oak_planks: 12 });
  const facts = await initial(client);
  const result = await executeLeaf({ client, facts, deadlineAt: deadline(), leaf: {
    kind: 'craft', key: 'planks', item: 'oak_planks', count: 2, outputCount: 8, inputs: { oak_log: 2 },
  }, executePlanFn: async (bounded, plan, options) => {
    assert.equal(plan.length, 1);
    assert.deepEqual(plan[0], { skill: 'craft', params: { item: 'oak_planks', count: 2 } });
    assert.equal(options.reactive, true);
    assert.equal(options.apiTimeoutMs, 30000);
    assert.ok(options.timeoutMs <= 10000);
    state.counts.oak_log = 0;
    state.counts.oak_planks += 8;
    return receipt(plan[0], { crafted: 'oak_planks', gained: 8 });
  } });
  assert.equal(result.ok, true);
  assert.equal(result.facts.craftedThisRun.oak_planks, 8);
  assert.equal(result.facts.craftedThisRun.stick, 4);
  assert.equal(result.facts.events[0].id, 'prior-event');
  assert.equal(result.facts.events.at(-1).evidence.actionSkill, 'craft');
  assert.equal(facts.craftedThisRun.oak_planks, undefined);
});

test('collect passes incremental deficit and verifies inventory gain', async () => {
  const { client, state } = fixture({ oak_log: 7 });
  const result = await executeLeaf({ client, facts: await initial(client), deadlineAt: deadline(),
    leaf: { kind: 'collect', key: 'logs', item: 'oak_log', count: 2, outputCount: 2 },
    executePlanFn: async (_, plan) => {
      assert.equal(plan[0].params.count, 2);
      state.counts.oak_log += 2;
      return receipt(plan[0], { item: 'oak_log', gained: { oak_log: 2 } });
    } });
  assert.equal(result.ok, true);
  assert.equal(result.facts.producedThisRun.oak_log, 2);
});

test('preexisting output and a success claim cannot substitute for fresh crafting evidence', async () => {
  const { client } = fixture({ iron_pickaxe: 1 });
  const result = await executeLeaf({ client, facts: await initial(client), deadlineAt: deadline(),
    leaf: { kind: 'craft', key: 'pickaxe', item: 'iron_pickaxe', count: 1, outputCount: 1 },
    executePlanFn: async (_, plan) => receipt(plan[0], { crafted: 'iron_pickaxe', gained: 1 }) });
  assert.equal(result.ok, false);
  assert.equal(result.facts.craftedThisRun.iron_pickaxe, undefined);
});

test('deploy uses runtime skill and reads back actual placement before registering facility', async () => {
  const { client, state, calls } = fixture({ crafting_table: 1 });
  state.block = 'crafting_table';
  const facts = await initial(client);
  const result = await executeLeaf({ client, facts, deadlineAt: deadline(), leaf: { kind: 'deploy', key: 'table', item: 'crafting_table' },
    executeRuntimeSkillFn: async (_, call, options) => {
      assert.equal(call.skill, 'place_workstation');
      assert.equal(options.reactive, true);
      state.counts.crafting_table = 0;
      return { ok: true, state: { position: { x: 8, y: 64, z: 9 }, placed: 1 } };
    } });
  assert.equal(result.ok, true);
  assert.ok(calls.some(c => c.route === 'get_block' && c.body.pos.join() === '8,64,9'));
  assert.ok(result.facts.facilities.some(f => f.type === 'crafting_table' && f.pos.join() === '8,64,9'));
});

test('deploy refuses an unobserved placement even with success receipt', async () => {
  const { client, state } = fixture({ crafting_table: 1 });
  state.block = 'air';
  const result = await executeLeaf({ client, facts: await initial(client), deadlineAt: deadline(),
    leaf: { kind: 'deploy', key: 'table', item: 'crafting_table' },
    executeRuntimeSkillFn: async () => ({ ok: true, state: { position: [8, 64, 9], placed: 1 } }) });
  assert.equal(result.ok, false);
  assert.equal(result.facts.facilities.some(f => f.type === 'crafting_table'), false);
});

test('deploy reads the position returned by the real HTTP place_workstation runtime', async () => {
  const client = new CompetitionClient({ serialObservations: true });
  const target = [3, 64, 2];
  const readbacks = [];
  let placed = false;
  client.call = async function(route, body) {
    assert.equal(this, client);
    if (route === 'status') return { ready: true, alive: true, busy: false, health: 20, food: 20,
      on_ground: true, pos: [0, 64, 0], dimension };
    if (route === 'inventory') return { items: placed ? [] : [{ name: 'crafting_table', count: 1 }] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') {
      const pos = body.pos ?? [body.x, body.y, body.z];
      readbacks.push(pos);
      return { name: placed && equalPosition(pos, target) ? 'crafting_table' : pos[1] === 63 ? 'stone' : 'air' };
    }
    if (route === 'move_to') return {};
    if (route === 'place') {
      assert.deepEqual([body.x, body.y, body.z], target);
      placed = true;
      return { placed: 'crafting_table' };
    }
    if (route === 'stop') return {};
    assert.fail(route);
  };
  const result = await executeLeaf({ client, facts: createTaskFacts(), deadlineAt: deadline(),
    leaf: { kind: 'deploy', key: 'real-table', item: 'crafting_table', pos: target } });
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(result.actionResult.state.position, { x: 3, y: 64, z: 2 });
  assert.equal(result.actionResult.state.placedAt, undefined);
  assert.ok(readbacks.some(pos => equalPosition(pos, target)));
  assert.ok(result.facts.facilities.some(f => f.type === 'crafting_table' && equalPosition(f.pos, target)));
});

test('standalone real runtime cancellation and deadline issue a separate bounded stop to the original client', async () => {
  for (const mode of ['cancelled', 'deadline']) {
    for (const wrapped of [false, true]) {
      const original = new CompetitionClient({ serialObservations: true });
      const controller = new AbortController();
      const stops = [];
      let clock = 100, actions = 0, actionSignal;
      original.call = async function(route, body, options) {
        assert.equal(this, original);
        if (route === 'status') return { ready: true, alive: true, busy: false, health: 20, food: 20,
          on_ground: true, pos: [0, 64, 0], dimension };
        if (route === 'inventory') return { items: [{ name: 'oak_log', count: 1 }] };
        if (route === 'get_entities') return { entities: [] };
        if (route === 'find_blocks') return { blocks: [] };
        if (route === 'craft') {
          actions++;
          actionSignal = options.signal;
          if (mode === 'cancelled') controller.abort();
          else clock = 10000;
          throw Object.assign(new Error(mode), { code: 'operation_aborted' });
        }
        if (route === 'stop') {
          assert.equal(options.signal.aborted, false);
          assert.notEqual(options.signal, controller.signal);
          assert.notEqual(options.signal, actionSignal);
          assert.ok(options.timeoutMs > 0 && options.timeoutMs <= 1000);
          stops.push(options);
          return {};
        }
        assert.fail(route);
      };
      const client = wrapped ? createBoundedClient(original, {
        signal: controller.signal, deadlineAt: 10000, now: () => clock,
      }) : original;
      const result = await executeLeaf({ client, facts: createTaskFacts(), signal: controller.signal,
        now: () => clock, deadlineAt: 10000,
        leaf: { kind: 'craft', key: 'cancelled-craft', item: 'oak_planks', count: 1, outputCount: 4 } });
      assert.equal(actions, 1);
      assert.equal(result.status, mode === 'cancelled' ? 'blocked' : 'deadline');
      assert.equal(stops.length, 1, `${mode}, wrapped=${wrapped}`);
      assert.equal(result.facts.craftedThisRun.oak_planks, undefined);
    }
  }
});

const smeltLeaf = { kind: 'smelt', key: 'iron', item: 'iron_ingot', input: 'raw_iron', count: 2,
  outputCount: 2, inputs: { raw_iron: 2, coal: 1 }, facility };

test('smelt locks the observed furnace, checks it empty, and records withdrawal provenance', async () => {
  const { client, state } = fixture({ raw_iron: 2, coal: 1 });
  const result = await executeLeaf({ client, facts: await initial(client), deadlineAt: deadline(), leaf: smeltLeaf,
    executePlanFn: async (_, plan, options) => {
      assert.equal(plan[0].params.input, 'raw_iron');
      assert.equal(plan[0].params.count, 2);
      assert.deepEqual(plan[0].params.furnace, { x: 3, y: 64, z: 2 });
      assert.equal(options.reactive, true);
      state.counts = { iron_ingot: 2 };
      return receipt(plan[0], { output: 'iron_ingot', outputTaken: 2, lockedFurnacePos: { x: 3, y: 64, z: 2 } });
    } });
  assert.equal(result.ok, true);
  const event = result.facts.events.find(e => e.kind === 'smelt');
  assert.equal(event.count, 2);
  assert.equal(event.source.facilitySourceEventId, facility.sourceEventId);
  assert.equal(event.source.furnaceType, 'blast_furnace');
});

test('busy or unparseable furnace state blocks without submitting materials', async () => {
  for (const view of [
    { ...emptyWindow(), sections: { input: [{ name: 'raw_iron', count: 1 }], fuel: [], output: [] } },
    { ...emptyWindow(), info: {} },
    {},
  ]) {
    const { client, state } = fixture({ raw_iron: 2, coal: 1 });
    state.window = view;
    const result = await executeLeaf({ client, facts: await initial(client), deadlineAt: deadline(), leaf: smeltLeaf,
      executePlanFn: async () => { assert.fail('must not submit'); } });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'blocked');
  }
});

test('an uncertain smelt is reconciled and persisted to prevent resubmission after refresh', async () => {
  const { client, state, calls } = fixture({ raw_iron: 2, coal: 1 });
  let executions = 0;
  const options = { client, deadlineAt: deadline(), leaf: smeltLeaf, executePlanFn: async () => {
    executions++;
    state.counts.raw_iron = 0;
    return { ok: false, reason: 'request_timeout', steps: [] };
  } };
  const failed = await executeLeaf({ ...options, facts: await initial(client) });
  assert.equal(failed.ok, false);
  assert.equal(failed.status, 'blocked');
  assert.ok(calls.filter(c => c.route === 'window/view').length >= 2);
  state.counts.raw_iron = 2;
  const refreshed = await readTaskFacts(client, { previousFacts: failed.facts });
  const retried = await executeLeaf({ ...options, facts: refreshed, leaf: { ...smeltLeaf, key: 'another-node' } });
  assert.equal(retried.ok, false);
  assert.equal(executions, 1);
});

test('mixed input batches wait only for their own verified furnace to cool', async () => {
  const { client, state, calls } = fixture({ raw_iron: 2, iron_ore: 2, coal: 2 });
  let clock = 100, sleeps = 0;
  const options = { client, deadlineAt: 10000, now: () => clock, sleepFn: async (ms, signal) => {
    assert.ok(ms > 0 && ms <= 500);
    assert.equal(signal.aborted, false);
    clock += ms;
    sleeps++;
    state.window = emptyWindow();
  }, executePlanFn: async (_, plan) => {
    const input = plan[0].params.input;
    state.counts[input] -= 2;
    state.counts.coal--;
    state.counts.iron_ingot = (state.counts.iron_ingot ?? 0) + 2;
    state.window = { ...emptyWindow(), info: { burning: true, fuel_left: 0.6 } };
    return receipt(plan[0], { input, output: 'iron_ingot', outputTaken: 2, inputLoaded: 2,
      fuelName: 'coal', fuelLoaded: 1, lockedFurnacePos: facility.pos });
  } };
  const first = await executeLeaf({ ...options, facts: await initial(client), leaf: smeltLeaf });
  assert.equal(first.ok, true);
  const second = await executeLeaf({ ...options, facts: first.facts, leaf: {
    ...smeltLeaf, key: 'ore-batch', input: 'iron_ore', inputs: { iron_ore: 2, coal: 1 },
  } });
  assert.equal(second.ok, true);
  assert.equal(sleeps, 1);
  assert.equal(second.facts.producedThisRun.iron_ingot, 4);
  assert.equal(calls.some(c => c.route === 'window/act'), false, 'cooling never withdraws or reloads');
});

test('cooldown rejects foreign fuel and aborts with the original budget', async () => {
  const { client, state } = fixture({ raw_iron: 2, coal: 2 });
  const first = await executeLeaf({ client, facts: await initial(client), deadlineAt: deadline(), leaf: smeltLeaf,
    executePlanFn: async (_, plan) => {
      state.counts.iron_ingot = 2;
      state.counts.raw_iron = 0;
      state.counts.coal = 1;
      return receipt(plan[0], { output: 'iron_ingot', outputTaken: 2, inputLoaded: 2,
        fuelName: 'coal', fuelLoaded: 1, lockedFurnacePos: facility.pos });
    } });
  assert.equal(first.ok, true);
  state.counts.raw_iron = 2;
  state.window = { ...emptyWindow(), sections: { input: [], output: [], fuel: [{ name: 'oak_planks', count: 1 }] }, info: { burning: true, fuel_left: 0.5 } };
  const foreign = await executeLeaf({ client, facts: first.facts, deadlineAt: deadline(), leaf: smeltLeaf,
    sleepFn: async () => assert.fail('must not wait for foreign fuel'),
    executePlanFn: async () => assert.fail('must not submit') });
  assert.equal(foreign.ok, false);
  state.window = { ...emptyWindow(), info: { burning: true, fuel_left: 0.5 } };
  const controller = new AbortController();
  const cancelled = await executeLeaf({ client, facts: first.facts, deadlineAt: deadline(), leaf: smeltLeaf,
    signal: controller.signal, sleepFn: async () => { controller.abort(); },
    executePlanFn: async () => assert.fail('must not submit') });
  assert.equal(cancelled.reason, 'operation_aborted');
  let clock = 100;
  const timedOut = await executeLeaf({ client, facts: first.facts, deadlineAt: 150, now: () => clock,
    leaf: smeltLeaf, sleepFn: async ms => { clock += ms; },
    executePlanFn: async () => assert.fail('must not submit') });
  assert.equal(timedOut.status, 'deadline');
});

test('default executor uses the real executePlan and inherits fresh observations', async () => {
  const client = new CompetitionClient({ serialObservations: true });
  let planks = 0;
  client.call = async function(route) {
    if (route === 'status') return { ready: true, alive: true, busy: false, health: 20, food: 20, on_ground: true, pos: [0, 64, 0], dimension };
    if (route === 'inventory') return { items: [{ name: 'oak_log', count: 2 }, ...(planks ? [{ name: 'oak_planks', count: planks }] : [])] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'craft') { planks += 4; return { gained: 4 }; }
    if (route === 'stop') return {};
    assert.fail(route);
  };
  const result = await executeLeaf({ client, facts: createTaskFacts(), deadlineAt: deadline(),
    leaf: { kind: 'craft', key: 'real', item: 'oak_planks', count: 2, outputCount: 8 } });
  assert.equal(result.ok, true);
  assert.equal(result.facts.craftedThisRun.oak_planks, 8);
});

test('real collect mines only the selected source while proving the product item', async () => {
  const client = new CompetitionClient({ serialObservations: true });
  const selected = { item: 'stone', block: 'stone', pos: [5, 64, 2], dimension, sourceEventId: 'chosen-source' };
  const excludedPos = [1, 64, 2];
  let cobblestone = 0, mined = false;
  const digs = [];
  client.call = async function(route, body) {
    assert.equal(this, client);
    if (route === 'status') return { ready: true, alive: true, busy: false, health: 20, food: 20,
      on_ground: true, pos: [0, 64, 0], dimension };
    if (route === 'inventory') return { items: [{ name: 'wooden_pickaxe', count: 1 },
      ...(cobblestone ? [{ name: 'cobblestone', count: cobblestone }] : [])] };
    if (route === 'find_blocks') return { blocks: [{ name: 'stone', pos: excludedPos },
      ...(!mined ? [{ name: 'stone', pos: selected.pos }] : [])] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'get_block') return { name: mined && equalPosition(body.pos, selected.pos) ? 'air' : 'stone' };
    if (route === 'dig') {
      digs.push(body.pos);
      assert.deepEqual(body.pos, selected.pos);
      mined = true;
      cobblestone++;
      return { gained: { cobblestone: 1 } };
    }
    if (route === 'stop') return {};
    assert.fail(route);
  };
  const facts = await readTaskFacts(client);
  facts.knownSources.push(selected);
  const result = await executeLeaf({ client, facts, deadlineAt: deadline(),
    leaf: { kind: 'collect', key: 'selected-stone', item: 'cobblestone', source: selected, count: 1, outputCount: 1 } });
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(digs, [selected.pos]);
  assert.equal(result.actionResult.steps[0].call.params.block, 'cobblestone');
  assert.equal(result.facts.producedThisRun.cobblestone, 1);
  assert.equal(result.facts.events.at(-1).evidence.actionSkill, 'collect');
});

function equalPosition(a, b) { return a.every((n, i) => n === b[i]); }
