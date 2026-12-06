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
  const state = { counts: { ...counts }, calls: [],
    status: { ready: true, alive: true, busy: null, health: 20, food: 20,
      in_lava: false, on_fire: false, in_water: false, oxygen: 20,
      on_ground: true, pos: [0, 64, 0], dimension: 'overworld', ...status } };
  const client = new CompetitionClient({ baseUrl: 'http://127.0.0.1:9', serialObservations: true });
  client.call = async (route, body) => {
    state.calls.push({ route, body: structuredClone(body ?? null) });
    if (route === 'status') return { ...state.status };
    // Survival recovery surfaces with bounded `move` controls; without a
    // handler the mock threw "unexpected public route: move" and the task
    // ended as infra_error even though the state was recoverable.
    if (route === 'move') {
      state.status = { ...state.status, submerged: false, in_water: false,
        oxygen: 20, on_ground: true };
      return { moved: body?.ms ?? 0 };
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
      const view = JSON.parse(request.messages[1].content);
      assert.ok(Array.isArray(view.options) && view.options.length > 0);
      assert.match(request.messages[0].content, /输出格式示例/);
      for (const key of ['contextId','factIds','evidenceIds','responseSchema','diagnostics']) {
        assert.ok(!JSON.stringify(request.messages).includes(key), key);
      }
      requests.push(structuredClone(request.context));
      return choose(request, requests.length);
    },
  };
}

const craftItems = calls => calls.filter(entry => entry.route === 'craft')
  .map(entry => entry.body?.item);

test('stage decision selects one of two explicit routes and executes its actual leaves', async t => {
  const f = fixture(t);
  const routes = [
    { id: 'route:quick', summary: 'Craft one recipe batch from the observed oak log.',
      leaves: [{ kind: 'craft', item: 'oak_planks', count: 1, outputCount: 4,
        inputs: { oak_log: 1 }, key: 'route:quick:leaf' }] },
    { id: 'route:double', summary: 'Craft two recipe batches from the observed oak logs.',
      leaves: [{ kind: 'craft', item: 'oak_planks', count: 2, outputCount: 8,
        inputs: { oak_log: 2 }, key: 'route:double:leaf' }] },
  ];
  const model = decisionModel((request, sequence) =>
    responseFor(request, 'route:quick', sequence));
  const trace = [];
  const result = await runAchievementController({
    ...f, scope, versions,
    task: task('stage:planks', 'minecraft:oak_planks', 4, { routes }),
    model,
    trace: async (type, fields) => trace.push({ type, fields }),
  });
  assert.equal(result.status, 'success', JSON.stringify({ reason: result.reason,
    modelRequests: model.requests.map(context => ({ kind: context.kind,
      candidates: context.candidates.map(candidate => candidate.id) })),
    calls: f.calls }));
  const decisions = model.requests.filter(context => context.kind === 'stage_plan');
  assert.equal(decisions.length, 1);
  assert.deepEqual(decisions[0].candidates.map(candidate => candidate.id),
    routes.map(route => route.id));
  assert.deepEqual(craftItems(f.calls), ['oak_planks']);
  assert.equal(result.runtime.receipts.length, 1);
  assert.equal(result.modelCalls, 1);
  assert.equal(result.runtime.run.budget.attemptsUsed, 1);
  assert.ok(trace.some(entry => entry.type === 'task_decision'
    && entry.fields.kind === 'stage_plan' && entry.fields.status === 'applied'));
  const selected = result.runtime.moduleStates['controller:state']?.value?.selectedRoutes ?? [];
  assert.ok(selected.some(([, routeId]) => routeId === 'route:quick'));
});

test('macro decision switches to the selected goal in the same explicit macroGroup', async t => {
  const f = fixture(t);
  const first = task('macro:planks', 'minecraft:oak_planks', 4, { macroGroup: 'wood-choice' });
  const second = task('macro:sticks', 'minecraft:stick', 4, { macroGroup: 'wood-choice' });
  assert.ok(!Object.hasOwn(first.goal, 'macroGroup'));
  assert.ok(!Object.hasOwn(second.goal, 'macroGroup'));
  const model = decisionModel((request, sequence) =>
    responseFor(request, second.goal.id, sequence));
  const result = await runAchievementController({
    ...f, scope, versions,
    tasks: [first, second],
    model,
  });
  assert.equal(result.status, 'success', JSON.stringify({ reason: result.reason,
    modelRequests: model.requests.map(context => ({ kind: context.kind,
      candidates: context.candidates.map(candidate => candidate.id) })),
    calls: f.calls }));
  const decisions = model.requests.filter(context => context.kind === 'goal_reselect');
  assert.equal(decisions.length, 1);
  assert.deepEqual(decisions[0].candidates.map(candidate => candidate.id),
    [first.goal.id, second.goal.id]);
  assert.equal(result.runtime.run.achievementId, second.goal.id);
  assert.equal(result.runtime.archivedStages.length, 1);
  assert.equal(result.runtime.run.budget.runDeadlineAt, f.budget.runDeadlineAt);
  assert.equal(result.modelCalls, 1);
  assert.deepEqual(craftItems(f.calls), ['oak_planks', 'stick']);
  assert.ok(result.runtime.ledger.facts.some(fact => fact.kind === 'event'
    && fact.eventType === 'crafted' && fact.subject === 'minecraft:oak_planks'));
  assert.ok(result.runtime.ledger.facts.some(fact => fact.kind === 'event'
    && fact.eventType === 'crafted' && fact.subject === 'minecraft:stick'));
});

test('an invented stage candidate is rejected before any execution', async t => {
  const f = fixture(t);
  const routes = [
    { id: 'route:first', summary: 'First explicit route.',
      leaves: [{ kind: 'craft', item: 'oak_planks', count: 1, outputCount: 4,
        inputs: { oak_log: 1 }, key: 'route:first:leaf' }] },
    { id: 'route:second', summary: 'Second explicit route.',
      leaves: [{ kind: 'craft', item: 'oak_planks', count: 1, outputCount: 4,
        inputs: { oak_log: 1 }, key: 'route:second:leaf' }] },
  ];
  const model = decisionModel((request, sequence) =>
    responseFor(request, 'route:invented', sequence));
  const result = await runAchievementController({
    ...f, scope, versions,
    task: task('stage:invalid', 'minecraft:oak_planks', 4, { routes }),
    model,
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'invalid_candidate');
  assert.equal(model.requests.length, 1);
  assert.deepEqual(craftItems(f.calls), []);
  assert.deepEqual(result.runtime.receipts, []);
  assert.equal(result.modelCalls, 1);
});

test('a relevant inventory change while the model is in flight invalidates the stage decision', async t => {
  const f = fixture(t, { counts: { oak_log: 1 } });
  const routes = [
    { id: 'route:one-log', summary: 'Craft from one observed oak log.',
      leaves: [{ kind: 'craft', item: 'oak_planks', count: 1, outputCount: 4,
        inputs: { oak_log: 1 }, key: 'route:one:leaf' }] },
    { id: 'route:two-logs', summary: 'Craft from two observed oak logs.',
      leaves: [{ kind: 'craft', item: 'oak_planks', count: 2, outputCount: 8,
        inputs: { oak_log: 2 }, key: 'route:two:leaf' }] },
  ];
  const model = decisionModel((request, sequence) => {
    f.counts.oak_log = 2;
    return responseFor(request, 'route:one-log', sequence);
  });
  const result = await runAchievementController({
    ...f, scope, versions,
    task: task('stage:stale', 'minecraft:oak_planks', 4, { routes }),
    model,
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'blocked');
  assert.match(result.reason, /^stale_decision/);
  assert.equal(model.requests.length, 1);
  assert.deepEqual(craftItems(f.calls), []);
  assert.deepEqual(result.runtime.receipts, []);
  assert.equal(result.modelCalls, 1);
});

for (const [name, status] of Object.entries({ airborne: { on_ground: false },
  swimming: { on_ground: false, in_water: true, oxygen: 2 },
  injured: { health: 6 }, burning: { on_fire: true } })) {
  test(`motion or survival state ${name} does not terminate the task`, async t => {
    const f = fixture(t, { status });
    const result = await runAchievementController({ ...f, scope, versions,
      task: task('state:planks', 'minecraft:oak_planks', 4, { routes: [{ id: 'route:craft',
        leaves: [{ kind: 'craft', item: 'oak_planks', count: 1, outputCount: 4,
          inputs: { oak_log: 1 }, key: 'state:craft' }] }] }) });
    assert.equal(result.status, 'success', result.reason);
    assert.deepEqual(craftItems(f.calls), ['oak_planks']);
  });
}
test('confirmed death ends the task before any action', async t => {
  const f = fixture(t, { status: { alive: false, health: 0 } });
  const result = await runAchievementController({ ...f, scope, versions,
    task: task('state:dead', 'minecraft:oak_planks', 4) });
  assert.equal(result.reason, 'dead');
  assert.deepEqual(craftItems(f.calls), []);
});
