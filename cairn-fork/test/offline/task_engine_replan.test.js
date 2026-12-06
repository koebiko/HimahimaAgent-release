import test from 'node:test';
import assert from 'node:assert/strict';
import { createReplanState, tryReplan } from '../../src/competition/task-engine/replan.js';
import { createTaskFacts } from '../../src/competition/task-engine/facts.js';

const DIMENSION = 'minecraft:overworld';
const GOAL = {
  id: 'obtain-iron-pickaxe',
  output: { item: 'iron_pickaxe', count: 1 },
  requirements: { craftedThisRun: true },
};
const FIND_EVENT = 'observation-find-iron-1';
const NODE_EVENT = 'task-event-node-blocked-1';
const BLOCKED = {
  reason: 'unresolved_route',
  node: { kind: 'discover', types: ['iron_ore', 'deepslate_iron_ore'] },
  evidence: { eventIds: [NODE_EVENT, FIND_EVENT] },
  failedCandidates: [],
};

function fixture({ support = 'stone', head = 'air', failPosition, changePositionAfterChoice,
  moveAfterChoice = false, staleSupport } = {}) {
  const facts = createTaskFacts();
  facts.status = { ready: true, alive: true, health: 20 };
  facts.inventory = {};
  facts.position = { x: 0.5, y: 64, z: 0.5, dimension: DIMENSION };
  facts.observations.push(
    { eventId: 'status-before', query: 'status', outcome: 'known' },
    { eventId: 'inventory-before', query: 'inventory', outcome: 'known' },
    { eventId: FIND_EVENT, query: 'find_blocks', queryKey: 'find_blocks:deepslate_iron_ore,iron_ore:16:64',
      outcome: 'known', origin: { dimension: DIMENSION, pos: [0, 64, 0] } },
  );
  const calls = new Map();
  let postChoice = false;
  const client = {
    async call(route, body) {
      if (route === 'status') return { ready: true, alive: true, health: 20,
        pos: moveAfterChoice && postChoice ? [4.5, 64, 0.5] : [0.5, 64, 0.5], dimension: DIMENSION };
      if (route === 'inventory') return { items: [] };
      if (route === 'get_block') {
        const key = body.pos.join(',');
        const count = (calls.get(key) ?? 0) + 1;
        calls.set(key, count);
        if (failPosition && key === failPosition.join(',')) throw Object.assign(new Error('unknown'), { code: 'request_failed' });
        if (staleSupport && key === staleSupport.join(',') && count > 1) return { name: 'air' };
        if (body.pos[1] <= 63) return { name: support };
        if (body.pos[1] === 65) return { name: head };
        return { name: 'air' };
      }
      throw new Error(`unexpected public route ${route}`);
    },
  };
  const requestReplan = async (payload, options) => {
    postChoice = true;
    return JSON.stringify({ decision: 'choose_route', routeId: 'frontier_1' });
  };
  return { facts, client, calls, requestReplan, markChoice: () => { postChoice = true; } };
}

function invoke(env, overrides = {}) {
  return tryReplan({ client: env.client, goal: GOAL, facts: env.facts, blocked: BLOCKED,
    requestReplan: env.requestReplan, deadlineAt: Date.now() + 10000, state: createReplanState(),
    ...overrides });
}

test('selects only a fresh public safe frontier and emits a navigate leaf', async () => {
  const env = fixture();
  env.facts.knownSources.push(
    { item: 'oak_log', block: 'oak_log', pos: [21, 100, 4], dimension: DIMENSION, sourceEventId: 'hidden-tree-1' },
    { item: 'oak_log', block: 'oak_log', pos: [4, 100, 21], dimension: DIMENSION, sourceEventId: 'hidden-tree-2' },
  );
  let payload;
  let requestOptions;
  const state = createReplanState();
  const result = await invoke(env, { state, requestReplan: async (value, options) => {
    payload = value;
    requestOptions = options;
    return JSON.stringify({ decision: 'choose_route', routeId: 'frontier_1' });
  }, limits: { modelRequestTimeoutMs: 1700 } });

  assert.equal(result.ok, true);
  assert.deepEqual(result.leaf, { kind: 'navigate', key: `replan:${result.fingerprint.slice(0, 16)}:frontier_1`,
    pos: [0.5, 64, -0.5], dimension: DIMENSION, range: 0 });
  assert.equal(result.modelCalls, 1);
  assert.equal(requestOptions.timeoutMs, 1700);
  assert.ok(requestOptions.signal instanceof AbortSignal);
  assert.ok(payload.routes.some(route => route.id === 'frontier_1'));
  assert.equal(payload.evidence[0].eventId, FIND_EVENT);
  assert.match(payload.evidence[0].queryKey, /deepslate_iron_ore,iron_ore/);
  assert.deepEqual(Object.keys(payload).sort(), [
    'blocked', 'evidence', 'facts', 'failedCandidates', 'goal', 'node', 'remainingMs', 'routes',
  ]);
  assert.deepEqual(Object.keys(payload.facts).sort(), ['facilities', 'inventory', 'position']);
  const serialized = JSON.stringify(payload);
  assert.ok(!serialized.includes('[21,100,4]') && !serialized.includes('[4,100,21]'),
    'hidden resource positions must not reach the model payload');
  assert.ok(!serialized.includes('hidden-tree'));
  assert.equal(env.facts.knownSources.length, 2, 'the injected sources must remain in facts so the leak check is meaningful');
  const collected = await invoke(fixture(), { blocked: { ...BLOCKED,
    node: { kind: 'collect', item: 'raw_iron', source: { block: 'iron_ore' } } } });
  assert.equal(collected.ok, true, collected.reason);
});

test('a long public-evidence array still lets the latest relevant query trigger one revision', async () => {
  const env = fixture();
  const observations = [];
  for (let i = 0; i < 40; i++) {
    observations.push({ eventId: `filler-find-${i}`, query: 'find_blocks',
      queryKey: 'find_blocks:deepslate_iron_ore,iron_ore:16:64', outcome: 'known',
      origin: { dimension: DIMENSION, pos: [0, 64, 0] } });
  }
  const latest = { eventId: 'latest-find', query: 'find_blocks',
    queryKey: 'find_blocks:deepslate_iron_ore,iron_ore:16:64', outcome: 'known',
    origin: { dimension: DIMENSION, pos: [0, 64, 0] } };
  observations.push(latest);
  env.facts.observations.push(...observations);
  let calls = 0;
  const result = await invoke(env, { blocked: { ...BLOCKED, evidence: observations },
    requestReplan: async () => { calls++; return JSON.stringify({ decision: 'choose_route', routeId: 'frontier_1' }); } });
  assert.equal(calls, 1, 'the latest relevant find_blocks beyond 32 entries must still reach the model');
  assert.equal(result.ok, true, result.reason);
});

test('does not ask the model when relevant public evidence or a block query is unknown', async t => {
  await t.test('requires the known find_blocks event to be present in blocked evidence', async () => {
    const env = fixture();
    const result = await invoke(env, { blocked: { ...BLOCKED, evidence: { eventIds: [NODE_EVENT] } },
      requestReplan: async () => { assert.fail('model must not be called'); } });
    assert.equal(result.reason, 'public_evidence_required');
    assert.equal(result.modelCalls, 0);
  });
  await t.test('rejects a referenced find_blocks observation from an old origin', async () => {
    const env = fixture();
    env.facts.observations.find(observation => observation.eventId === FIND_EVENT).origin = {
      dimension: DIMENSION, pos: [32, 64, 32],
    };
    const result = await invoke(env, { requestReplan: async () => { assert.fail('model must not be called'); } });
    assert.equal(result.reason, 'public_evidence_required');
    assert.equal(result.modelCalls, 0);
  });
  await t.test('unknown get_block remains unknown even when previous facts had a solid block', async () => {
    const failed = [0, 63, -1];
    const env = fixture({ failPosition: failed });
    env.facts.blockObservations.push({ name: 'stone', pos: failed, dimension: DIMENSION,
      sourceEventId: 'old-solid-observation' });
    const result = await invoke(env, { requestReplan: async () => { assert.fail('model must not be called'); } });
    assert.equal(result.reason, 'unknown_facts');
    assert.equal(result.modelCalls, 0);
  });
});

test('filters failed route coordinates and strictly rejects extra output fields', async t => {
  await t.test('does not expose a failed candidate as an available route', async () => {
    const env = fixture();
    const failedKey = JSON.stringify(['oak_log', null, DIMENSION, [0, 64, -1]]);
    let routes;
    const result = await invoke(env, { blocked: { ...BLOCKED, failedCandidates: [failedKey] },
      requestReplan: async payload => {
        routes = payload.routes;
        return JSON.stringify({ decision: 'choose_route', routeId: 'frontier_1' });
      } });
    assert.equal(routes.some(route => route.id === 'frontier_1'), false);
    assert.equal(result.reason, 'invalid_model_output');
    assert.equal(result.modelCalls, 1);
  });
  await t.test('rejects extra fields and charges the single request', async () => {
    const env = fixture();
    const state = createReplanState();
    const response = JSON.stringify({ decision: 'choose_route', routeId: 'frontier_1', pos: [900, 80, 900] });
    const result = await invoke(env, { state, requestReplan: async () => response });
    assert.equal(result.reason, 'invalid_model_output');
    assert.equal(result.modelCalls, 1);
    const repeated = await invoke(env, { state, requestReplan: async () => { assert.fail('second model call'); } });
    assert.equal(repeated.modelCalls, 1);
    const duplicate = await invoke(fixture(), { requestReplan: async () =>
      '{"decision":"choose_route","routeId":"frontier_2","routeId":"frontier_1"}' });
    assert.equal(duplicate.reason, 'invalid_model_output');
  });
});

test('rechecks the chosen frontier after the model and rejects changed or unsafe geometry', async t => {
  await t.test('rejects support that changed after route selection', async () => {
    const env = fixture({ staleSupport: [0, 63, -1] });
    const result = await invoke(env);
    assert.equal(result.reason, 'candidate_stale');
    assert.equal(result.modelCalls, 1);
  });
  await t.test('rejects a frontier when the player moved during the model request', async () => {
    const env = fixture({ moveAfterChoice: true });
    const result = await invoke(env);
    assert.equal(result.reason, 'candidate_stale');
  });
  await t.test('accepts a full collision cube with block states and rejects powder snow headspace', async () => {
    const grass = fixture({ support: 'grass_block' });
    const accepted = await invoke(grass);
    assert.equal(accepted.ok, true);
    const powderSnow = fixture({ head: 'powder_snow' });
    const rejected = await invoke(powderSnow, { requestReplan: async () => { assert.fail('no safe route'); } });
    assert.equal(rejected.reason, 'no_supported_route');
    assert.equal(rejected.modelCalls, 0);
  });
});

test('model failures consume the shared replan budget', async () => {
  const env = fixture();
  const state = createReplanState();
  const result = await invoke(env, { state, requestReplan: async () => { throw new Error('offline'); } });
  assert.equal(result.reason, 'model_error');
  assert.equal(result.modelCalls, 1);
  const next = await invoke(env, { state, requestReplan: async () => { assert.fail('budget was consumed'); } });
  assert.equal(next.modelCalls, 1);
});
