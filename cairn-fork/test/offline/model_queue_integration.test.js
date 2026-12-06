import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CompetitionClient } from '../../src/competition/adapter.js';
import { runAchievementController } from '../../src/competition/task-engine/controller.js';

const scope = { worldId: 'world:controller-decisions', sessionId: 'session:controller-decisions',
  runId: 'run:controller-decisions' };
const versions = { code: 'offline-controller-decisions', catalog: 'fixture', config: 'fixture',
  prompt: 'fixture', model: 'fixture-model' };
const item = (name, quantity) => ({ kind: 'item', item: name, quantity, scope: 'current' });
const event = (name, quantity) => ({ kind: 'event', eventType: 'crafted', subject: name,
  quantity, scope: 'run', sourceConstraint: null });

function task(id, output, quantity, options = {}) {
  return {
    goal: {
      schemaVersion: '1.0.0',
      id,
      title: id,
      score: 1,
      contentStatus: 'implemented',
      eligibility: 'eligible',
      eligibilityEvidenceIds: ['rule:offline'],
      requiredCapabilities: [],
      routes: [],
      sources: [{ document: 'offline controller decision fixture', revision: '1',
        license: null, adaptation: 'Synthetic integration fixture; no live score claim.' }],
      completion: { kind: 'all', conditions: [item(output, quantity), event(output, quantity)] },
    },
    target: { item: output, quantity, mode: 'total' },
    requirements: { craftedThisRun: true },
    sourceConstraints: [],
    ...(options.macroGroup === undefined ? {} : { macroGroup: options.macroGroup }),
    ...(options.routes === undefined ? {} : { routes: options.routes }),
  };
}

function fixture(t, { counts = { oak_log: 2 }, maxModelCalls = 2, status = {} } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'controller-decisions-'));
  t.after(() => {
    const absolute = path.resolve(directory);
    assert.equal(path.dirname(absolute), path.resolve(os.tmpdir()));
    assert.ok(path.basename(absolute).startsWith('controller-decisions-'));
    fs.rmSync(absolute, { recursive: true, force: true });
  });
  const state = { counts: { ...counts }, calls: [] };
  const client = new CompetitionClient({ baseUrl: 'http://127.0.0.1:9', serialObservations: true });
  client.call = async (route, body) => {
    state.calls.push({ route, body: structuredClone(body ?? null) });
    if (route === 'status') {
      return { ready: true, alive: true, busy: null, health: 20, food: 20,
        in_lava: false, on_fire: false, in_water: false, oxygen: 20,
        on_ground: true, pos: [0, 64, 0], dimension: 'overworld', ...status };
    }
    if (route === 'inventory') {
      return { items: Object.entries(state.counts).filter(([, count]) => count > 0)
        .map(([name, count]) => ({ name, count })) };
    }
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'advancements') return { ready: false };
    if (route === 'craft') {
      const count = body.count ?? 1;
      if (body.item === 'oak_planks' && (state.counts.oak_log ?? 0) >= count) {
        state.counts.oak_log -= count;
        state.counts.oak_planks = (state.counts.oak_planks ?? 0) + 4 * count;
        return { gained: 4 * count };
      }
      if (body.item === 'stick' && (state.counts.oak_planks ?? 0) >= 2 * count) {
        state.counts.oak_planks -= 2 * count;
        state.counts.stick = (state.counts.stick ?? 0) + 4 * count;
        return { gained: 4 * count };
      }
      throw Object.assign(new Error('missing_fixture_recipe_input'), { code: 'missing_fixture_recipe_input' });
    }
    if (route === 'stop') return {};
    throw new Error(`unexpected public route: ${route}`);
  };
  const at = Date.now();
  const budget = { runDeadlineAt: at + 60000, deadlineAt: at + 60000,
    maxAttempts: 20, maxModelCalls, attemptsUsed: 0, modelCallsUsed: 0 };
  return { directory, client, state, counts: state.counts, calls: state.calls, budget };
}

function responseFor(request, candidateId, sequence) {
  const binding = request.bindings.find(b => b.candidateId === candidateId);
  return JSON.stringify({decision:'set_goal',target:binding?.target ?? {type:'stage_route',option:candidateId},reasonCode:'route_alternative'});
}

function decisionModel(choose) {
  const requests = [];
  return {
    requests,
    async complete(request) {
      requests.push(structuredClone(request.context));
      return choose(request, requests.length);
    },
  };
}

const craftItems = calls => calls.filter(entry => entry.route === 'craft')
  .map(entry => entry.body?.item);

const routes = [1, 2].map(count => ({ id: `route:${count}`, summary: `Craft ${count} batches.`,
  leaves: [{ kind: 'craft', item: 'oak_planks', count, outputCount: count * 4,
    inputs: { oak_log: count }, key: `route:${count}:leaf` }] }));

test('v2 waits for permit, refreshes changed inventory, and releases before actions', async t => {
  const f = fixture(t);
  let acquired = 0, released = 0, held = false, observationsAtPermit;
  const signal = new AbortController().signal;
  const model = decisionModel(request => {
    assert.equal(held, true);
    assert.ok(f.calls.filter(call => call.route === 'inventory').length > observationsAtPermit);
    assert.ok(request.context.resources.some(item => item.subject === 'minecraft:oak_log' && item.availableQuantity === 3), JSON.stringify(request.context));
    return responseFor(request, 'route:1');
  });
  model.acquire = async options => {
    acquired++;
    assert.equal(options.signal, signal);
    assert.equal(options.deadlineAt, f.budget.deadlineAt);
    observationsAtPermit = f.calls.filter(call => call.route === 'inventory').length;
    f.counts.oak_log = 3;
    held = true;
    return async () => { held = false; released++; };
  };
  const call = f.client.call;
  f.client.call = async (route, body) => {
    if (route === 'craft') assert.equal(held, false);
    return call(route, body);
  };
  const traces = [];
  const result = await runAchievementController({ ...f, scope, versions, signal,
    trace: (type, data) => traces.push({ type, ...data }),
    task: task('queue:fresh', 'minecraft:oak_planks', 4, { routes }), model });
  assert.equal(result.status, 'success', JSON.stringify(traces.filter(e => e.type === 'task_decision'),
    (key, value) => value instanceof Error ? { message: value.message, stack: value.stack } : value));
  assert.equal(acquired, 1);
  assert.equal(released, 1);
});

test('v2 unique deterministic candidate does not acquire a model permit', async t => {
  const f = fixture(t);
  const model = { async acquire() { assert.fail('deterministic candidate must not queue'); },
    async complete() { assert.fail('deterministic candidate must not call model'); } };
  const result = await runAchievementController({ ...f, scope, versions,
    task: task('queue:unique', 'minecraft:oak_planks', 4, { routes: routes.slice(0, 1) }), model });
  assert.equal(result.status, 'success', result.reason);
  assert.equal(result.modelCalls, 0);
});

test('v2 waiting cancellation consumes no model budget or actions', async t => {
  const f = fixture(t);
  const controller = new AbortController();
  let waited = false;
  const model = { async acquire({ signal }) {
    waited = true;
    const pending = new Promise((_, reject) => signal.addEventListener('abort', () =>
      reject(Object.assign(new Error('operation_aborted'), { code: 'operation_aborted' })), { once: true }));
    controller.abort();
    return pending;
  }, async complete() { assert.fail('cancelled waiter cannot dispatch'); } };
  const result = await runAchievementController({ ...f, scope, versions, signal: controller.signal,
    task: task('queue:cancel', 'minecraft:oak_planks', 4, { routes }), model });
  assert.equal(waited, true);
  assert.equal(result.modelCalls, 0);
  assert.deepEqual(craftItems(f.calls), []);
});

test('v2 releases a granted permit when model fails or cancellation races with grant', async t => {
  for (const cancel of [false, true]) {
    const f = fixture(t);
    const controller = new AbortController();
    let releases = 0, dispatched = 0;
    const model = { async acquire() {
      if (cancel) controller.abort();
      return async () => { releases++; };
    }, async complete() { dispatched++; throw new Error('offline'); } };
    const result = await runAchievementController({ ...f, scope, versions, signal: controller.signal,
      task: task('queue:error', 'minecraft:oak_planks', 4, { routes }), model });
    assert.equal(result.ok, false);
    assert.equal(releases, 1);
    assert.equal(dispatched, cancel ? 0 : 1);
  }
});

