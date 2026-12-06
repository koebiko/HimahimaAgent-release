import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  DEFAULT_TASK_ENGINE_LIMITS,
  goalFingerprint,
  validateTaskEngineLimits,
  validateTaskGoal,
} from '../../src/competition/task-engine/contracts.js';
import {
  aggregateInventory,
  createTaskFacts,
  createVerifiedProgressEvidence,
  readTaskFacts,
  recordTaskProgress,
  setTaskReservations,
} from '../../src/competition/task-engine/facts.js';
import {
  ITEM_CATALOG,
  RECIPES,
  RECIPE_DATA_METADATA,
} from '../../src/competition/task-engine/catalog.js';
import { resolveTask, lockedFurnaceKey } from '../../src/competition/task-engine/resolver.js';
import { runTaskEngine } from '../../src/competition/task-engine/engine.js';
import { executeLeaf } from '../../src/competition/task-engine/executor.js';
import { createReplanState, tryReplan } from '../../src/competition/task-engine/replan.js';
import { createTaskEngineModelSession, validateModelBilling } from '../../../benchmarks/minecraft/src/task-engine-model.js';
import { completeWithMetrics } from '../../src/advisor/deepseek.js';

const DIMENSION = 'minecraft:overworld';
const ironGoal = {
  id: 'obtain-iron-pickaxe',
  output: { item: 'iron_pickaxe', count: 1 },
  requirements: { craftedThisRun: true },
};
const workshopGoal = {
  id: 'workshop-boots',
  output: { item: 'iron_boots', count: 1 },
  requirements: {
    craftedThisRun: true,
    smeltedThisRun: { item: 'iron_ingot', count: 4, furnaceType: 'blast_furnace' },
  },
};
const toolGoal = { id: 'obtain-stone_pickaxe', output: { item: 'stone_pickaxe', count: 1 }, requirements: {} };

function facts(inventory = {}, extra = {}) {
  return {
    ...createTaskFacts({ now: () => 1 }),
    status: { ready: true, alive: true, health: 20, food: 20, busy: false, on_ground: true },
    inventory,
    position: { x: 0, y: 64, z: 0, dimension: DIMENSION },
    ...extra,
  };
}

test('counts, reservations, and structured contracts stay bounded', () => {
  const inventory = aggregateInventory({ items: [
    { name: 'oak_log', count: 2, slot: 0 },
    { name: 'minecraft:oak_log', count: 3, slot: 9 },
    { name: 'coal', count: 1, slot: 10 },
  ] });
  assert.deepEqual(inventory, { oak_log: 5, coal: 1 });

  const plan = resolveTask({ goal: toolGoal, facts: facts({ cobblestone: 2, oak_planks: 3, stick: 2 }, {
    facilities: [{ type: 'crafting_table', pos: [3, 64, 0], dimension: DIMENSION,
      sourceEventId: 'table-1', observedAt: 1 }],
    knownSources: [
      { item: 'stone', block: 'stone', pos: [7, 64, 0], dimension: DIMENSION, sourceEventId: 'stone-1' },
      { item: 'oak_log', block: 'oak_log', pos: [8, 64, 0], dimension: DIMENSION, sourceEventId: 'oak-1' },
    ],
  }) });
  assert.equal(plan.status, 'ready');
  assert.equal(plan.leaf.item, 'oak_log');
  assert.ok(plan.reservations.cobblestone >= 2 && plan.reservations.stick >= 2);
  const taskFacts = facts(inventory);
  setTaskReservations(taskFacts, plan.reservations);
  assert.equal(taskFacts.reservations.cobblestone, plan.reservations.cobblestone);
  assert.throws(() => recordTaskProgress(taskFacts, {
    item: 'stone_pickaxe', count: 1, kind: 'craft', eventId: 'caller-claim',
  }), /progress_evidence_required/);
  assert.deepEqual(taskFacts.producedThisRun, {});

  assert.equal(validateTaskGoal(ironGoal).output.item, 'iron_pickaxe');
  assert.equal(Object.isFrozen(validateTaskGoal(workshopGoal).requirements.smeltedThisRun), true);
  assert.throws(() => validateTaskGoal({ ...ironGoal, route: 'arbitrary-api' }));
  assert.throws(() => validateTaskGoal({ ...ironGoal, output: { item: 'iron_pickaxe', count: 0 } }));
  assert.deepEqual(validateTaskEngineLimits(), DEFAULT_TASK_ENGINE_LIMITS);
  assert.throws(() => validateTaskEngineLimits({ maxLocalAttemptsPerProblem: 3 }));
  assert.deepEqual(validateTaskEngineLimits({ maxReplansPerProblem: 3, maxReplansPerTask: 3 }), {
    ...DEFAULT_TASK_ENGINE_LIMITS, maxReplansPerProblem: 3, maxReplansPerTask: 3,
  });
  assert.equal(goalFingerprint(ironGoal), goalFingerprint({
    requirements: { craftedThisRun: true },
    output: { count: 1, item: 'iron_pickaxe' },
    id: 'obtain-iron-pickaxe',
  }));

  const recipe = RECIPES.iron_pickaxe.find(entry => entry.status === 'ready');
  assert.equal(recipe.source.provider, 'minecraft-data');
  assert.equal(RECIPE_DATA_METADATA.requestedGameVersion, '1.21.11');
  assert.ok(ITEM_CATALOG.includes('iron_pickaxe'));
});

test('facility choice and smelt provenance require observed facts and inventory delta', async t => {
  let inventory = { iron_ore: 4, coal: 1 };
  let sequence = 0;
  let now = 100;
  const client = {
    async call(route, body) {
      if (route === 'status') return {
        ready: true, alive: true, health: 20, food: 20, busy: false, on_ground: true,
        pos: [0, 64, 0], dimension: 'overworld',
      };
      if (route === 'inventory') return { items: Object.entries(inventory)
        .filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })) };
      if (route === 'find_blocks') return { blocks: body.types.flatMap(type => {
        if (type === 'blast_furnace') return [{ name: type, pos: [3, 64, 2] }];
        if (type === 'crafting_table') return [{ name: type, pos: [5, 64, 2] }];
        return [];
      }) };
      if (route === 'get_block') throw Object.assign(new Error('query unavailable'), { code: 'request_timeout' });
      throw new Error('unexpected route ' + route);
    },
  };
  const observe = options => readTaskFacts(client, {
    ...options,
    now: () => ++now,
    eventIdFactory: () => 'observation-' + (++sequence),
  });
  const before = await observe({ findBlocks: [{ types: ['blast_furnace', 'crafting_table'], radius: 16 }] });
  assert.equal(before.position?.dimension, DIMENSION);
  const nodeStates = new Map();
  const selected = resolveTask({ goal: workshopGoal, facts: before, nodeStates });
  const furnace = before.facilities.find(entry => entry.type === 'blast_furnace');
  assert.equal(selected.leaf.kind, 'smelt');
  assert.equal(selected.leaf.facility.sourceEventId, furnace.sourceEventId);
  assert.deepEqual(nodeStates.get(lockedFurnaceKey(workshopGoal)).pos, furnace.pos);

  inventory = { iron_ingot: 4 };
  const after = await observe({ previousFacts: before });
  const beforeInventory = after.inventoryObservations[0];
  const afterInventory = after.inventoryObservations.at(-1);
  const actionResult = { ok: true, steps: [{
    call: { skill: 'smelt', params: { output: 'iron_ingot', count: 4, furnace: furnace.pos } },
    ok: true,
    state: { output: 'iron_ingot', outputTaken: 4, lockedFurnacePos: furnace.pos },
  }] };
  const evidenceInput = {
    item: 'iron_ingot', count: 4, kind: 'smelt', eventId: 'withdrawal-1', actionResult,
    beforeInventoryEventId: beforeInventory.eventId,
    afterInventoryEventId: afterInventory.eventId,
    furnaceType: 'blast_furnace',
    facilitySourceEventId: furnace.sourceEventId,
  };
  assert.throws(() => createVerifiedProgressEvidence(after, {
    ...evidenceInput, facilitySourceEventId: 'invented-furnace',
  }), /progress_facility_unverified/);
  const evidence = createVerifiedProgressEvidence(after, evidenceInput);
  assert.equal(recordTaskProgress(after, evidence), true);
  assert.equal(recordTaskProgress(after, evidence), false);
  assert.deepEqual(after.events[0].source, {
    furnaceType: 'blast_furnace',
    facilitySourceEventId: furnace.sourceEventId,
    pos: furnace.pos,
    dimension: DIMENSION,
    withdrawalEventId: 'withdrawal-1',
  });
  after.inventory = {};
  assert.equal(after.events[0].count, 4);

  const unknown = await observe({
    getBlocks: [{ pos: [7, 64, 0], dimension: DIMENSION }],
  });
  assert.equal(unknown.blockObservations.length, 0);
  assert.equal(unknown.unknownQueries.at(-1).reason, 'request_timeout');

  await t.test('wire dimension aliases normalize for position and get_block query keys', async () => {
    let seq = 0;
    const aliasClient = {
      async call(route) {
        if (route === 'status') return { ready: true, alive: true, health: 20, food: 20,
          pos: [0, 64, 0], dimension: 'overworld' };
        if (route === 'inventory') return { items: [] };
        if (route === 'get_block') return { name: 'stone' };
        throw new Error('unexpected route ' + route);
      },
    };
    const read = options => readTaskFacts(aliasClient, { ...options,
      now: () => ++seq, eventIdFactory: () => 'alias-' + (++seq) });
    const same = await read({ getBlocks: [
      { pos: [1, 64, 1], dimension: 'overworld' },
      { pos: [2, 64, 2] },
    ] });
    assert.equal(same.position.dimension, DIMENSION);
    assert.equal(same.blockObservations.length, 2);
    assert.deepEqual(same.blockObservations.map(entry => entry.dimension), [DIMENSION, DIMENSION]);
    assert.equal(same.unknownQueries.length, 0);
    assert.deepEqual(same.observations.filter(entry => entry.query === 'get_block').map(entry => entry.queryKey),
      ['get_block:1,64,1:minecraft:overworld', 'get_block:2,64,2:minecraft:overworld']);
    const other = await read({ getBlocks: [{ pos: [3, 64, 3], dimension: 'the_nether' }] });
    assert.equal(other.blockObservations.length, 0);
    assert.equal(other.unknownQueries.at(-1).queryKey, 'get_block:3,64,3:minecraft:the_nether');
    assert.equal(other.unknownQueries.at(-1).reason, 'dimension_not_current');
  });
});

async function runOfflineGoal(goal, initialInventory) {
  const inventory = { ...initialInventory };
  const stations = new Map();
  if (goal.id === 'workshop-boots') {
    stations.set('blast_furnace', [3, 64, 2]);
    stations.set('crafting_table', [5, 64, 2]);
  }
  const sources = {
    oak_log: [8, 64, 0],
    stone: [9, 64, 0],
    coal_ore: [10, 64, 0],
    iron_ore: [11, 64, 0],
  };
  const actions = [];
  const client = {
    async call(route, body) {
      if (route === 'status') return {
        ready: true, alive: true, health: 20, food: 20, busy: false, on_ground: true,
        pos: [0, 64, 0], dimension: DIMENSION,
      };
      if (route === 'inventory') return { items: Object.entries(inventory)
        .filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })) };
      if (route === 'find_blocks') return { blocks: body.types.flatMap(name => {
        if (sources[name]) return [{ name, pos: sources[name] }];
        if (stations.has(name)) return [{ name, pos: stations.get(name) }];
        return [];
      }) };
      if (route === 'get_block') {
        const entry = [...Object.entries(sources), ...stations.entries()]
          .find(([, pos]) => pos.every((value, index) => value === body.pos[index]));
        return { name: entry?.[0] ?? 'air' };
      }
      if (route === 'window/view') {
        const station = [...stations].find(([, pos]) => pos.every((value, index) => value === body.target.pos[index]));
        return { window: station?.[0] ?? 'furnace',
          sections: { input: [], fuel: [], output: [] }, info: { burning: false } };
      }
      if (route === 'stop') return {};
      throw new Error('unexpected route ' + route);
    },
  };
  const result = await runTaskEngine({
    client,
    goal,
    deadlineAt: Date.now() + 30000,
    requestReplan: () => { throw new Error('model forbidden on a normal chain'); },
    execute: options => executeLeaf({ ...options,
      executeRuntimeSkillFn: async (_, call) => {
        const item = call.params.workstation;
        const pos = item === 'furnace' ? [3, 64, 0] : [4, 64, 0];
        inventory[item]--;
        stations.set(item, pos);
        actions.push('deploy:' + item);
        return { ok: true, state: { position: { x: pos[0], y: pos[1], z: pos[2] }, placed: 1 } };
      },
      executePlanFn: async (_, plan) => {
        const call = plan[0];
        const params = call.params;
        let state;
        if (call.skill === 'collect') {
          actions.push('collect:' + params.block);
          inventory[params.block] = (inventory[params.block] ?? 0) + params.count;
          state = { item: params.block, gained: { [params.block]: params.count } };
        } else if (call.skill === 'craft') {
          actions.push('craft:' + params.item);
          // Catalog expansion (Odyssey batch-1/2) gives some products several
          // ready recipes (e.g. oak_planks from oak_log or stripped_oak_log).
          // The HTTP craft route takes only the item name, so the server picks
          // the recipe the current inventory can satisfy; the mock must do the
          // same instead of taking the first ready entry.
          const recipe = RECIPES[params.item].find(entry => entry.status === 'ready'
            && Object.entries(entry.inputs).every(([item, count]) =>
              (inventory[item] ?? 0) >= count * params.count));
          assert.ok(recipe, params.item + ' has no craftable ready recipe');
          for (const [item, count] of Object.entries(recipe.inputs)) {
            assert.ok((inventory[item] ?? 0) >= count * params.count, params.item + ' lacks ' + item);
            inventory[item] -= count * params.count;
          }
          const gained = recipe.outputCount * params.count;
          inventory[params.item] = (inventory[params.item] ?? 0) + gained;
          state = { crafted: params.item, gained };
        } else if (call.skill === 'smelt') {
          actions.push('smelt:' + params.output);
          inventory[params.input] -= params.count;
          inventory.coal -= Math.ceil(params.count / 8);
          inventory[params.output] = (inventory[params.output] ?? 0) + params.count;
          state = { output: params.output, input: params.input, inputLoaded: params.count,
            outputTaken: params.count, fuelName: 'coal', fuelLoaded: Math.ceil(params.count / 8),
            lockedFurnacePos: params.furnace };
        } else throw new Error('unexpected skill ' + call.skill);
        return { ok: true, steps: [{ call, ok: true, state }] };
      },
    }),
  });
  return { result, actions };
}

test('zero-model regular chains complete the workshop and empty-pack iron pickaxe goals', async t => {
  await t.test('stocked workshop smelts at the observed blast furnace without collecting', async () => {
    const { result, actions } = await runOfflineGoal(workshopGoal, { iron_ore: 4, coal: 1 });
    assert.equal(result.status, 'success', result.reason);
    assert.deepEqual(actions, ['smelt:iron_ingot', 'craft:iron_boots']);
    assert.equal(result.progress.smeltedCount, 4);
    assert.equal(result.finalFacts.craftedThisRun.iron_boots, 1);
    assert.equal(result.modelCalls, 0);
  });

  await t.test('empty inventory progresses through tool upgrades, facilities, smelting, and crafting', async () => {
    const { result, actions } = await runOfflineGoal(ironGoal, {});
    assert.equal(result.status, 'success', result.reason);
    assert.ok(actions.indexOf('craft:wooden_pickaxe') < actions.indexOf('collect:cobblestone'));
    assert.ok(actions.indexOf('craft:stone_pickaxe') < actions.indexOf('collect:raw_iron'));
    assert.ok(actions.includes('deploy:crafting_table') && actions.includes('deploy:furnace'));
    assert.ok(actions.includes('smelt:iron_ingot') && actions.includes('craft:iron_pickaxe'));
    assert.equal(result.finalFacts.craftedThisRun.iron_pickaxe, 1);
    assert.equal(result.modelCalls, 0);
  });
});

test('cancellation and shared budgets stop work without an unbounded retry', async t => {
  const controller = new AbortController();
  let executed = 0;
  let stopped = 0;
  const base = {
    client: { async call(route) { if (route === 'stop') stopped++; return {}; } },
    goal: ironGoal,
    deadlineAt: Date.now() + 5000,
    readFacts: async () => facts(),
    resolve: () => ({ status: 'ready', leaf: { key: 'craft', kind: 'craft', item: 'iron_pickaxe', count: 1 } }),
  };

  await t.test('cancellation after leaf journal prevents its execution', async () => {
    const result = await runTaskEngine({ ...base, signal: controller.signal,
      trace: async type => { if (type === 'leaf_start') controller.abort(); },
      execute: async () => { executed++; },
    });
    assert.equal(result.reason, 'cancelled');
    assert.equal(executed, 0);
  });
  await t.test('deadline is terminal before another leaf can start', async () => {
    const result = await runTaskEngine({ ...base, deadlineAt: 5, now: () => 5,
      execute: async () => { executed++; },
    });
    assert.equal(result.status, 'deadline');
    assert.equal(executed, 0);
  });
  await t.test('two unchanged failures exhaust each candidate before returning blocked', async () => {
    const candidates = [
      { pos: [1, 64, 0], dimension: DIMENSION },
      { pos: [2, 64, 0], dimension: DIMENSION },
    ];
    const attempts = [];
    const result = await runTaskEngine({ ...base, signal: undefined,
      resolve: ({ excludedCandidates }) => {
        const source = candidates.find(candidate => !excludedCandidates.has(JSON.stringify([
          'oak_log', null, candidate.dimension, candidate.pos,
        ])));
        return source ? { status: 'ready', leaf: {
          key: 'collect-oak', kind: 'collect', item: 'oak_log', source,
        } } : { status: 'blocked', reason: 'unresolved_route' };
      },
      execute: async ({ leaf }) => {
        attempts.push(leaf.source.pos[0]);
        return { ok: false, status: 'blocked', reason: 'unreachable', facts: facts() };
      },
    });
    assert.deepEqual(attempts, [1, 1, 2, 2]);
    assert.equal(result.reason, 'unresolved_route');
  });
});

function replanFixture(withPublicEvidence = true) {
  const current = facts();
  current.status = { ready: true, alive: true, health: 20, food: 20, busy: false, on_ground: true };
  current.position = { x: 0.5, y: 64, z: 0.5, dimension: DIMENSION };
  current.observations = [
    { eventId: 'status-1', query: 'status', outcome: 'known' },
    { eventId: 'inventory-1', query: 'inventory', outcome: 'known' },
  ];
  if (withPublicEvidence) current.observations.push({
    eventId: 'public-find-1',
    query: 'find_blocks',
    queryKey: 'find_blocks:oak_log:16:64',
    outcome: 'known',
    origin: { dimension: DIMENSION, pos: [0, 64, 0] },
  });
  const client = {
    async call(route, body) {
      if (route === 'status') return { ...current.status, pos: [0.5, 64, 0.5], dimension: DIMENSION };
      if (route === 'inventory') return { items: [] };
      if (route === 'get_block') return { name: body.pos[1] < 64 ? 'stone' : 'air' };
      throw new Error('unexpected route ' + route);
    },
  };
  return { current, client };
}

test('exception replan is deduplicated and may choose only a fresh public safe route', async t => {
  const blocked = {
    reason: 'unresolved_route',
    node: { kind: 'discover', types: ['oak_log'] },
    evidence: { eventIds: ['public-find-1'] },
    failedCandidates: [],
  };
  const invoke = (env, options = {}) => tryReplan({
    client: env.client,
    goal: ironGoal,
    facts: env.current,
    blocked,
    deadlineAt: Date.now() + 10000,
    state: options.state ?? createReplanState(),
    requestReplan: options.requestReplan,
  });

  await t.test('no fresh public evidence means no model permission', async () => {
    const env = replanFixture(false);
    let calls = 0;
    const result = await invoke(env, { requestReplan: async () => { calls++; return '{}'; } });
    assert.equal(result.reason, 'public_evidence_required');
    assert.equal(result.modelCalls, 0);
    assert.equal(calls, 0);
  });

  await t.test('one response selects only an offered route and repeated exception is deduplicated', async () => {
    const env = replanFixture();
    const state = createReplanState();
    let calls = 0;
    let offered;
    const requestReplan = async payload => {
      calls++;
      offered = payload.routes.map(({ id, pos }) => ({ id, pos }));
      return JSON.stringify({ decision: 'choose_route', routeId: payload.routes[0].id });
    };
    const result = await invoke(env, { state, requestReplan });
    assert.equal(result.ok, true, result.reason);
    assert.equal(result.leaf.kind, 'navigate');
    assert.deepEqual(result.leaf.pos, offered[0].pos);
    const repeated = await invoke(env, {
      state, requestReplan: async () => { calls++; return '{}'; },
    });
    assert.ok(['already_asked', 'replan_budget_exhausted'].includes(repeated.reason));
    assert.equal(calls, 1);
    assert.equal(state.modelCalls, 1);
  });

  await t.test('arbitrary coordinates or output fields are rejected', async () => {
    const env = replanFixture();
    const result = await invoke(env, { requestReplan: async () =>
      '{"decision":"choose_route","routeId":"frontier_1","pos":[900,80,900]}' });
    assert.equal(result.reason, 'invalid_model_output');
    assert.equal(result.modelCalls, 1);
  });
});

test('local billing stays isolated from provider billing and zero-call sessions', async t => {
  await t.test('zero-call sessions never load model dependencies', async () => {
    let loads = 0;
    const session = await createTaskEngineModelSession({
      maxModelCalls: 0,
      deadlineAt: Date.now() + 1000,
      loadDependencies: () => { loads++; throw new Error('must stay lazy'); },
    });
    assert.equal(loads, 0);
    assert.equal(session.requestReplan, undefined);
    assert.equal(session.modelCalls, 0);
  });

  await t.test('loopback-only local billing preserves usage while charging zero', async () => {
    assert.equal(validateModelBilling('local', 'http://127.0.0.1:8080/v1'), 'local');
    assert.throws(() => validateModelBilling('local', 'https://provider.example/v1'), {
      code: 'local_model_requires_loopback',
    });
    const records = [];
    let requestCount = 0;
    class FakeOpenAI {
      constructor(settings) {
        assert.equal(settings.maxRetries, 0);
        this.chat = { completions: { create: async () => {
          requestCount++;
          return {
            choices: [{ message: { content: '{"decision":"blocked","reason":"no_supported_route"}' },
              finish_reason: 'stop' }],
            usage: { prompt_tokens: 90, completion_tokens: 10, total_tokens: 100 },
          };
        } } };
      }
    }
    const session = await createTaskEngineModelSession({
      maxModelCalls: 1,
      protocol: 'v1',
      modelBilling: 'local',
      deadlineAt: Date.now() + 1000,
      record: (type, fields) => records.push({ type, ...fields }),
      loadDependencies: async () => ({
        config: { baseUrl: 'http://127.0.0.1:8080/v1', model: 'test-local' },
        OpenAI: FakeOpenAI,
        completeWithMetrics,
      }),
    });
    await session.requestReplan({ routes: [{ id: 'frontier_1' }] });
    const metrics = records.find(record => record.type === 'task_engine_model_metrics').metrics;
    assert.equal(metrics.totalTokens, 100);
    assert.equal(metrics.callCostUsd, 0);
    assert.equal(metrics.sessionCostUsd, 0);
    assert.ok(records.some(record => record.type === 'model_request'));
    assert.ok(records.some(record => record.type === 'model_response'));
    await assert.rejects(session.requestReplan({}), { code: 'model_call_limit' });
    assert.equal(requestCount, 1);
  });

  await t.test('provider sessions do not receive the local cost guard', async () => {
    let providerGuard = 'unset';
    const session = await createTaskEngineModelSession({
      maxModelCalls: 1,
      protocol: 'v1',
      deadlineAt: Date.now() + 1000,
      loadDependencies: async () => ({
        config: { apiKey: 'test-key', baseUrl: 'https://provider.example/v1', model: 'test-provider' },
        OpenAI: class { constructor() { this.chat = { completions: { create: async () => ({}) } }; } },
        completeWithMetrics: async (_, options) => {
          providerGuard = options.costGuard;
          return { content: '{}', responseMetrics: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
        },
      }),
    });
    await session.requestReplan({});
    assert.equal(providerGuard, undefined);
  });
});
