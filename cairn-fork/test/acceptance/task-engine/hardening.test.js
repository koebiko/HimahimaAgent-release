import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runAchievementController } from '../../../src/competition/task-engine/controller.js';
import { createMethodRegistry } from '../../../src/competition/task-engine/registry/index.js';
import { registerResourceLeaf } from '../../../src/competition/task-engine/bridge/resource-backend.js';
import { readTaskFacts } from '../../../src/competition/task-engine/facts.js';
import { HANDOFF_EXAMPLES } from '../../../src/competition/task-engine/protocol/examples.js';
import { replyFor } from './helpers.js';
import { scenarios, goal, worldFixture, productionExport } from './hardening-fixture.js';

const selected = new Set(process.env.TASK_ENGINE_HARDENING_GROUPS?.split(',') ??
  ['H0', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
const register = (id, title, work) => { if (selected.has(id)) test(`${id}: ${title}`, { timeout: 30000 }, work); };

register('H0', 'failure reason, effect certainty and residual progress survive the actual resource backend', async t => {
  await scenarios([
    ['known pre-dispatch failure', async () => {
      const env = worldFixture(t), registry = createMethodRegistry();
      let facts = await readTaskFacts(env.client);
      const binding = registerResourceLeaf(registry, { client: env.client, readFacts: () => facts,
        leaf: { kind: 'collect', item: 'oak_log', count: 1, key: 'missing', source: {
          block: 'oak_log', pos: [2, 64, 0], dimension: 'minecraft:overworld', sourceEventId: 'not-observed' } },
        onResult: result => { facts = result.facts; } });
      const intent = { schemaVersion: '1.0.0', id: 'operation:missing', scope: env.scope,
        eventSequence: 1, nodeId: 'node:missing', methodId: binding.methodId, planRevision: 1,
        budget: env.budget, requestedAt: Date.now() };
      const receipt = await registry.dispatch({ ...binding, intent, deadlineAt: env.budget.deadlineAt });
      assert.equal(receipt.error?.code, 'collect_source_unverified', 'must preserve the real failure reason');
      assert.equal(receipt.status, 'failed', 'a verified pre-dispatch rejection has no unknown action effect');
      assert.equal(receipt.recovery, 'retry_allowed');
      assert.equal(env.state.calls.filter(call => call.route === 'dig').length, 0);
    }],
    ['classification distinguishes partial, unknown, infrastructure and safety', async () => {
      const module = await import('../../../src/competition/task-engine/recovery/index.js');
      const classify = productionExport(module, 'classifyExecutionFailure', 'H0');
      for (const [input, expected] of [
        [{ reason: 'collect_no_inventory_gain', dispatched: true, blockChanged: true,
          inventoryKnown: true, targetGained: 0, residualEvidenceIds: ['public:drop'] },
        { effectKnowledge: 'known', status: 'partial', recoveryScope: 'local' }],
        [{ reason: 'request_timeout', dispatched: true, inventoryKnown: false },
        { effectKnowledge: 'unknown', recoveryScope: 'local' }],
        [{ reason: 'invalid_api_parameters', dispatched: false },
        { effectKnowledge: 'known', recoveryScope: 'terminal' }],
        [{ reason: 'survival_blocked', dispatched: false },
        { effectKnowledge: 'known', recoveryScope: 'local' }],
      ]) {
        const actual = await classify(input);
        assert.equal(actual.failureReason, input.reason);
        for (const [key, value] of Object.entries(expected)) assert.equal(actual[key], value, `${input.reason}.${key}`);
        if (input.residualEvidenceIds) assert.deepEqual(actual.residualEvidenceIds, input.residualEvidenceIds);
      }
    }],
  ]);
});

register('H1', 'exhausted sources, multi-block batches and truncated observations remain consistent', async t => {
  await scenarios([
    ['two concrete blocks satisfy a two-unit resource target', async () => {
      const env = worldFixture(t, { blocks: [2, 4].map(x => ({ name: 'oak_log', pos: [x, 64, 0] })) });
      const result = await runAchievementController({ ...env, task: goal('oak_log', 2) });
      assert.equal(result.status, 'success', result.reason);
      const digs = env.state.calls.filter(call => call.route === 'dig').map(call => call.body.pos.join(','));
      assert.deepEqual([...digs].sort(), ['2,64,0', '4,64,0']);
      assert.equal(new Set(digs).size, digs.length, 'exhausted coordinates cannot be replayed');
      assert.equal(result.runtime.run.budget.modelCallsUsed, 0);
      const restored = await runAchievementController({ ...env, task: goal('oak_log', 2) });
      assert.equal(restored.status, 'success', restored.reason);
      assert.equal(env.state.calls.filter(call => call.route === 'dig').length, 2);
      assert.equal(restored.runtime.run.budget.attemptsUsed, result.runtime.run.budget.attemptsUsed);
    }],
    ['a limited search cannot turn omitted positions into proven absence', async () => {
      const { reconcileResourceSources } = await import('../../../src/competition/task-engine/facts.js');
      productionExport({ reconcileResourceSources }, 'reconcileResourceSources', 'H1');
      const source = { block: 'oak_log', pos: [4, 64, 0], dimension: 'minecraft:overworld',
        status: 'available', observedAt: 10, evidenceIds: ['public:old'] };
      const limited = await reconcileResourceSources({ sources: [source], observation: {
        types: ['oak_log'], dimension: source.dimension, origin: [0, 64, 0], radius: 16,
        limit: 1, truncated: true, blocks: [], observedAt: 20, evidenceIds: ['public:limited'] } });
      assert.notEqual(limited.sources[0].status, 'exhausted');
      assert.ok(limited.requiredQueries.some(query => JSON.stringify(query.pos) === JSON.stringify(source.pos)));
      const absent = await reconcileResourceSources({ sources: [source], observation: {
        query: 'get_block', pos: source.pos, dimension: source.dimension, name: 'air',
        observedAt: 30, evidenceIds: ['public:air'] } });
      assert.equal(absent.sources[0].status, 'exhausted');
      const late = await reconcileResourceSources({ sources: absent.sources, observation: {
        types: ['oak_log'], dimension: source.dimension, blocks: [{ name: 'oak_log', pos: source.pos }],
        truncated: false, observedAt: 15, evidenceIds: ['public:late'] } });
      assert.equal(late.sources[0].status, 'exhausted');
    }],
  ]);
});

register('H2', 'deterministic recovery persists progress, enforces reconciliation and bounds retries', async t => {
  const module = await import('../../../src/competition/task-engine/recovery/index.js');
  const recover = productionExport(module, 'recoverResourceOperation', 'H2');
  await scenarios([
    ['lost dig response is reconciled without a second dig', async () => {
      let dropped = false;
      const env = worldFixture(t, { blocks: [{ name: 'oak_log', pos: [2, 64, 0] }],
        intercept: ({ route, body, state }) => {
          if (route !== 'dig' || dropped) return;
          dropped = true; state.blocks = []; state.inventory.oak_log = 1;
          throw Object.assign(new Error('lost response'), { code: 'request_timeout' });
        } });
      const first = await runAchievementController({ ...env, task: goal('oak_log', 1) });
      const resumed = await runAchievementController({ ...env, task: goal('oak_log', 1) });
      assert.equal(env.state.calls.filter(call => call.route === 'dig').length, 1);
      assert.equal(resumed.status, 'success', resumed.reason);
      assert.equal(resumed.runtime.run.budget.runDeadlineAt, first.runtime.run.budget.runDeadlineAt);
      assert.ok(resumed.runtime.run.budget.attemptsUsed >= first.runtime.run.budget.attemptsUsed);
      assert.equal(resumed.modelCalls, 0);
    }],
    ['partial drop recovery and unknown furnace ownership cannot be treated as no effect', async () => {
      const env = worldFixture(t);
      const base = { directory: env.directory, scope: env.scope, client: env.client, budget: env.budget,
        operationId: 'op:partial', failureReason: 'collect_no_inventory_gain', effectKnowledge: 'known',
        target: { item: 'minecraft:oak_log', quantity: 2 }, progress: { quantity: 1, evidenceIds: ['public:first'] },
        residualEvidenceIds: ['public:drop'], fingerprint: 'source:2,64,0', maxLocalAttempts: 2 };
      const calls = [];
      const recovered = await recover({ ...base, observe: async () => ({ safe: true, idle: true,
        drop: { item: 'oak_log', quantity: 1, pos: [2, 64, 0], evidenceIds: ['public:drop'] } }),
        pickup: async () => { calls.push('pickup'); return { quantity: 1, evidenceIds: ['public:pickup'] }; },
        retry: async () => { assert.fail('must pick up residuals instead of re-digging'); } });
      assert.equal(recovered.status, 'verified');
      assert.equal(recovered.progress.quantity, 2);
      assert.deepEqual(calls, ['pickup']);
      const unknown = await recover({ ...base, operationId: 'op:furnace', effectKnowledge: 'unknown',
        failureReason: 'request_timeout', observe: async () => ({ safe: true, idle: true,
          furnace: { ownership: 'unknown', input: 4, evidenceIds: ['public:window'] } }),
        retry: async () => { assert.fail('must not load an unowned or unresolved furnace'); } });
      assert.equal(unknown.status, 'blocked');
      assert.equal(unknown.recovery, 'reconcile_required');
    }],
    ['retry allowance survives restart and irrelevant inventory changes', async () => {
      const env = worldFixture(t); let retries = 0;
      const input = { directory: env.directory, scope: env.scope, client: env.client, budget: env.budget,
        operationId: 'op:blocked', failureReason: 'path_blocked', effectKnowledge: 'known',
        fingerprint: 'same-source-same-tool', maxLocalAttempts: 2,
        observe: async () => ({ safe: true, idle: true, relevantEvidence: ['source:unchanged'], inventory: { dirt: retries } }),
        retry: async () => { retries++; return { status: 'failed', reason: 'path_blocked', evidenceIds: ['public:blocked'] }; } };
      for (let index = 0; index < 4; index++) await recover({ ...input });
      assert.equal(retries, 2);
      assert.equal((await recover(input)).status, 'blocked');
    }],
  ]);
});

register('H3', 'registered resources and legal variants execute through the formal controller', async t => {
  await scenarios([
    ['a new registered output is not rejected by the old whitelist', async () => {
      const env = worldFixture(t), registry = createMethodRegistry();
      const examples = structuredClone(HANDOFF_EXAMPLES[0].records);
      const capability = { ...examples.CapabilitySpec[0], id: 'acceptance:custom' };
      registry.registerCapability(capability);
      registry.registerSkill({ id: 'skill:custom', execute: async request => {
        env.state.inventory.acceptance_resource = 1;
        return { schemaVersion: '1.0.0', id: 'receipt:custom', scope: request.intent.scope,
          eventSequence: request.intent.eventSequence + 1, operationId: request.intent.id, nodeId: request.intent.nodeId,
          status: 'success', effectFactIds: [], evidenceIds: ['public:custom'], residualFactIds: [], error: null,
          recovery: 'none', startedAt: request.intent.requestedAt, endedAt: Date.now() };
      } });
      registry.registerMethod({ ...examples.MethodSpec[0], id: 'method:custom', skillId: 'skill:custom',
        requiredCapabilities: [capability.id], inputs: [], preconditions: [], sourceConstraints: [],
        outputs: [{ item: 'minecraft:acceptance_resource', quantity: 1 }], outputPerExecution: 1,
        quantitySemantics: 'executions' });
      const result = await runAchievementController({ ...env, registry, task: goal('acceptance_resource', 1),
        observeRegisteredEffect: async () => ({ query: 'inventory', outcome: 'known', evidenceId: 'public:custom' }) });
      assert.equal(result.status, 'success', result.reason);
      assert.equal(result.runtime.receipts.length, 1);
      assert.ok(result.runtime.ledger.facts.some(fact => fact.subject === 'minecraft:acceptance_resource' && fact.quantity === 1));
    }],
    ['birch keeps its concrete identity and cannot become oak by renaming inventory', async () => {
      const env = worldFixture(t, { inventory: { birch_log: 1 } });
      const result = await runAchievementController({ ...env, task: goal('birch_planks', 4) });
      assert.equal(result.status, 'success', result.reason);
      assert.equal(env.state.inventory.birch_planks, 4);
      assert.equal(env.state.inventory.oak_planks ?? 0, 0);
      assert.deepEqual(env.state.calls.filter(call => call.route === 'craft').map(call => call.body.item), ['birch_planks']);
      const wrong = worldFixture(t, { inventory: { birch_log: 1 } });
      const rejected = await runAchievementController({ ...wrong, task: goal('oak_planks', 4) });
      assert.notEqual(rejected.status, 'success');
      assert.equal(wrong.state.calls.filter(call => call.route === 'craft').length, 0);
    }],
    ['both iron ore variants retain real source identities', async () => {
      const env = worldFixture(t, { inventory: { stone_pickaxe: 1 }, blocks: [
        { name: 'iron_ore', pos: [2, 64, 0] }, { name: 'deepslate_iron_ore', pos: [4, 64, 0] } ] });
      const result = await runAchievementController({ ...env, task: goal('raw_iron', 2) });
      assert.equal(result.status, 'success', result.reason);
      assert.equal(env.state.inventory.raw_iron, 2);
      assert.equal(env.state.calls.filter(call => call.route === 'dig').length, 2);
    }],
  ]);
});

register('H4', 'one task-level route choice drives persistent multi-step exploration', async t => {
  const module = await import('../../../src/competition/task-engine/routes/index.js');
  const run = productionExport(module, 'runResourceRoute', 'H4');
  await scenarios([
    ['worker task adapter forwards the durable route into the formal controller', async () => {
      const { runTaskEngineV2Agent } = await import('../../../../benchmarks/minecraft/src/task-engine-agent.js');
      const env = worldFixture(t, { blocks: [2, 4].map(x => ({ name: 'oak_log', pos: [x, 64, 0] })),
        intercept: ({ route, body, state }) => {
          if (route !== 'find_blocks' || !Array.isArray(body?.types)) return undefined;
          const all = state.blocks.filter(block => body.types.includes(block.name));
          // Category discovery deliberately reveals only the first source;
          // the explicit resource route performs its targeted follow-up query.
          return { total: all.length, blocks: structuredClone(body.types.length > 1 ? all.slice(0, 1) : all) };
        } });
      const task = { ...goal('oak_log', 2), version: 'v2' };
      const route = { id: 'route:worker-wood', kind: 'explore_resource',
        target: { item: 'minecraft:oak_log', quantity: 2 },
        region: { dimension: 'minecraft:overworld', min: [0, 64, 0], max: [24, 70, 24] },
        maxSearches: 4, searchRadius: 64, searchLimit: 64,
        completion: task.goal.completion,
        exitConditions: ['target_satisfied', 'region_exhausted', 'budget_exhausted', 'unsafe'] };
      const result = await runTaskEngineV2Agent({ ...env, task, resourceRoutes: [route],
        versions: env.versions, limits: {}, maxRouteSteps: 16 });
      assert.equal(result.status, 'success', result.reason);
      assert.equal(env.state.calls.filter(call => call.route === 'dig').length, 2);
      assert.ok(env.state.events.some(event => event.type === 'resource_route'
        && event.status === 'completed'), 'the worker supplied route must complete through controller orchestration');
      assert.equal(result.modelCalls, 0);
    }],
    ['search points and local obstacles stay inside the deterministic route', async () => {
      const env = worldFixture(t); let selections = 0, searches = 0;
      const route = { id: 'route:north-wood', kind: 'explore_resource', target: { item: 'minecraft:oak_log', quantity: 2 },
        region: { dimension: 'minecraft:overworld', min: [0, 64, 0], max: [24, 70, 24] },
        completion: goal('oak_log', 2).goal.completion, maxSearches: 4,
        exitConditions: ['target_satisfied', 'region_exhausted', 'budget_exhausted', 'unsafe'], budget: env.budget };
      const options = { directory: env.directory, scope: env.scope, route, client: env.client,
        selectRoute: async () => { selections++; return route.id; },
        moveTo: async () => ({ status: 'reached' }),
        search: async () => { searches++; return searches === 1 ? { outcome: 'unknown', evidenceIds: ['public:search1'] }
          : { outcome: 'known', sources: [{ block: 'oak_log', pos: [searches * 2, 64, 0] }], evidenceIds: [`public:search${searches}`] }; },
        executeSource: async () => ({ quantity: 1, evidenceIds: [`public:collect${searches}`] }) };
      const first = await run({ ...options, stopAfterSteps: 1 });
      const result = await run(options);
      assert.equal(result.status, 'completed');
      assert.equal(result.progress.quantity, 2);
      assert.equal(selections, 1, 'resume and individual moves must not request route choices again');
      assert.ok(searches >= 3 && searches <= 4);
      assert.equal(result.budget.runDeadlineAt, first.budget.runDeadlineAt);
      assert.equal(result.routeInstanceId, first.routeInstanceId);
      assert.ok(result.visited.some(entry => entry.knowledge === 'unknown'), 'query failure is not explored emptiness');
    }],
    ['only route exhaustion can return to parent planning', async () => {
      const env = worldFixture(t);
      const result = await run({ directory: env.directory, scope: env.scope, client: env.client,
        route: { id: 'route:empty', kind: 'explore_resource', target: { item: 'minecraft:oak_log', quantity: 1 },
          region: { dimension: 'minecraft:overworld', min: [0, 64, 0], max: [8, 70, 8] }, maxSearches: 2,
          completion: goal('oak_log', 1).goal.completion, budget: env.budget },
        selectRoute: async () => 'route:empty',
        moveTo: async () => ({ status: 'reached' }),
        search: async () => ({ outcome: 'known', sources: [], evidenceIds: ['public:empty'] }),
        executeSource: async () => assert.fail('empty region cannot produce a collection') });
      assert.equal(result.status, 'blocked');
      assert.equal(result.reason, 'region_exhausted');
      assert.equal(result.recoveryScope, 'parent_route');
    }],
    ['execution budget updates are persisted and stop further route work', async () => {
      const env = worldFixture(t); let searches = 0;
      const route = { id: 'route:budget-sync', kind: 'explore_resource',
        target: { item: 'minecraft:oak_log', quantity: 2 },
        region: { dimension: 'minecraft:overworld', min: [0, 64, 0], max: [8, 70, 8] },
        maxSearches: 2, budget: env.budget };
      const result = await run({ directory: env.directory, scope: env.scope, route, budget: env.budget,
        search: async () => { searches++; return { outcome: 'known',
          sources: [{ block: 'oak_log', pos: [2, 64, 0] }], evidenceIds: ['public:search'] }; },
        executeSource: async () => ({ quantity: 1, evidenceIds: ['public:collect'], budget: {
          ...env.budget, attemptsUsed: env.budget.maxAttempts, modelCallsUsed: 1,
          deadlineAt: env.budget.deadlineAt - 1000 } }) });
      assert.equal(result.status, 'blocked');
      assert.equal(result.reason, 'budget_exhausted');
      assert.equal(result.progress.quantity, 1);
      assert.equal(result.budget.attemptsUsed, env.budget.maxAttempts);
      assert.equal(result.budget.modelCallsUsed, 1);
      assert.equal(result.budget.deadlineAt, env.budget.deadlineAt - 1000);
      assert.equal(searches, 1, 'a depleted execution budget prevents another search');

      const moveBudgetRoute = { ...route, id: 'route:move-budget-sync' };
      const afterMove = await run({ directory: env.directory, scope: env.scope, route: moveBudgetRoute,
        budget: env.budget,
        moveTo: async () => ({ status: 'reached', budget: { ...env.budget,
          attemptsUsed: env.budget.maxAttempts, deadlineAt: env.budget.deadlineAt - 2000 } }),
        search: async () => assert.fail('an exhausted move budget cannot dispatch a search'),
        executeSource: async () => assert.fail('search budget exhaustion cannot execute a source') });
      assert.equal(afterMove.status, 'blocked');
      assert.equal(afterMove.reason, 'budget_exhausted');
      assert.equal(afterMove.budget.attemptsUsed, env.budget.maxAttempts);
      assert.equal(afterMove.budget.deadlineAt, env.budget.deadlineAt - 2000);

      const shortenedDeadlineRoute = { ...route, id: 'route:deadline-sync' };
      const afterDeadline = await run({ directory: env.directory, scope: env.scope, route: shortenedDeadlineRoute,
        budget: env.budget,
        moveTo: async () => ({ status: 'reached', budget: { ...env.budget,
          attemptsUsed: 1, deadlineAt: Date.now() - 1 } }),
        search: async () => assert.fail('a shortened deadline cannot dispatch a search'),
        executeSource: async () => assert.fail('a shortened deadline cannot execute a source') });
      assert.equal(afterDeadline.status, 'blocked');
      assert.equal(afterDeadline.reason, 'budget_exhausted');
      assert.ok(afterDeadline.budget.deadlineAt < env.budget.deadlineAt);
    }],
  ]);
});

register('H5', 'formal AI gating derives real alternatives and reobserves relevant facts', async t => {
  await scenarios([
    ['one feasible route after filtering proceeds with no model request', async () => {
      const env = worldFixture(t, { inventory: { oak_log: 1 } });
      env.budget.maxModelCalls = 2;
      const task = goal('oak_planks', 4, { routes: [
        { id: 'route:legal', summary: 'one observed log', legal: true,
          leaves: [{ kind: 'craft', item: 'oak_planks', count: 1, outputCount: 4, inputs: { oak_log: 1 }, key: 'craft:legal' }] },
        { id: 'route:rejected', summary: 'not executable', legal: false,
          leaves: [{ kind: 'craft', item: 'oak_planks', count: 1, outputCount: 4, inputs: { oak_log: 1 }, key: 'craft:rejected' }] } ] });
      const result = await runAchievementController({ ...env, task });
      assert.equal(result.status, 'success', result.reason);
      assert.equal(env.state.requests.length, 0);
      assert.equal(result.modelCalls, 0);
    }],
    ['same-region collection recovery never offers adjacent-cell AI candidates', async () => {
      const env = worldFixture(t, { blocks: [2, 4].map(x => ({ name: 'oak_log', pos: [x, 64, 0] })) });
      env.budget.maxModelCalls = 2;
      const result = await runAchievementController({ ...env, task: goal('oak_log', 2) });
      assert.equal(result.status, 'success', result.reason);
      assert.equal(env.state.requests.length, 0);
      const gates = env.state.events.filter(event => event.type === 'decision_gate');
      assert.ok(gates.length > 0, 'suppression must have auditable production gate evidence');
      assert.ok(gates.some(event => event.reason === 'deterministic_progress' || event.reason === 'local_recovery_available'));
    }],
    ['facility changed during AI call rejects the response after a real public refresh', async () => {
      const env = worldFixture(t, { inventory: { oak_planks: 2 }, blocks: [{ name: 'crafting_table', pos: [2, 64, 0] }] });
      env.budget.maxModelCalls = 1;
      const constraint = { facilityType: 'minecraft:crafting_table', bindingId: 'binding:table', sameFacility: true, scope: 'run' };
      const task = goal('stick', 4, { sourceConstraints: [constraint], routes: [1, 2].map(index => ({
        id: `route:table${index}`, summary: 'use the publicly observed table', sourceConstraints: [constraint],
        leaves: [{ kind: 'discover', types: ['crafting_table'], item: 'crafting_table', key: `table:discover${index}` },
          { kind: 'craft', item: 'stick', count: 1, outputCount: 4, inputs: { oak_planks: 2 }, key: `table:craft${index}` }] })) });
      let sentAt = -1;
      const result = await runAchievementController({ ...env, task, model: { complete: async request => {
        sentAt = env.state.calls.length;
        env.state.blocks = [];
        return JSON.stringify(replyFor(request));
      } } });
      assert.ok(sentAt >= 0, 'the fixture must actually exercise an in-flight model response');
      assert.equal(result.ok, false);
      assert.equal(env.state.calls.filter(call => call.route === 'craft').length, 0);
      assert.ok(env.state.calls.slice(sentAt).some(call => ['get_block', 'find_blocks'].includes(call.route)),
        'status/inventory refresh alone cannot verify facility freshness');
    }],
  ]);
});

register('H6', 'bounded worker stop preserves final evidence and escalates only without acknowledgement', async t => {
  const module = await import('../../../../benchmarks/minecraft/src/processes.js');
  const stop = productionExport(module, 'stopWorkerWithFinalSnapshot', 'H6');
  const unresolved = productionExport(module, 'unresolvedWorkerOperations', 'H6');
  await scenarios([
    ['unknown receipts remain in the worker final snapshot until reconciliation', async () => {
      const operation = { id: 'op:unresolved', effectKnowledge: 'unknown' };
      const pending = unresolved({ operations: [operation], receipts: [{ operationId: operation.id,
        status: 'unknown', recovery: 'reconcile_required' }], reconciliations: [] });
      assert.deepEqual(pending, [operation]);
      assert.deepEqual(unresolved({ operations: [operation], receipts: [{ operationId: operation.id,
        status: 'unknown', recovery: 'reconcile_required' }], reconciliations: [{ operationId: operation.id,
        outcome: 'no_effect' }] }), []);
    }],
    ['cooperative shutdown writes a correlated final snapshot before process termination', async () => {
      const env = worldFixture(t), order = [], reportPath = path.join(env.directory, 'agent-report.json');
      const initial = { versionLabel: 'task-engine-v2@abc123-dirty.deadbeef', modelCalls: 1,
        result: { status: 'running' }, provenance: { codeSha256: 'deadbeef' } };
      fs.writeFileSync(reportPath, JSON.stringify(initial));
      const operation = { id: 'op:inflight', effectKnowledge: 'unknown' };
      const processBoundary = {
        requestStop: async request => {
          order.push('request');
          const final = { ...initial, finished: true, status: 'finished', stopRequestId: request.id,
            result: { status: 'blocked', reason: 'reconcile_required', unresolvedOperations: [operation] },
            metrics: { model: { count: 1 }, execute: { count: 2 } } };
          fs.writeFileSync(reportPath, JSON.stringify(final)); order.push('snapshot');
          return { requestId: request.id, snapshotWritten: true, exited: true };
        },
        forceStop: async () => { order.push('force'); },
      };
      const result = await stop({ worker: processBoundary, reportPath, outcome: 'success', reason: 'evaluator_success', timeoutMs: 100 });
      const saved = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
      assert.deepEqual(order, ['request', 'snapshot']);
      assert.equal(result.acknowledged, true);
      assert.equal(saved.versionLabel, initial.versionLabel);
      assert.equal(saved.modelCalls, 1);
      assert.equal(saved.evaluatorOutcome, 'success');
      assert.equal(saved.result.status, 'blocked', 'judge success cannot manufacture controller completion');
      assert.deepEqual(saved.result.unresolvedOperations, [operation]);
      assert.equal(saved.metrics.execute.count, 2);
    }],
    ['uncooperative shutdown is bounded and does not overwrite existing evidence', async () => {
      const env = worldFixture(t), reportPath = path.join(env.directory, 'agent-report.json');
      const initial = { versionLabel: 'v2@abc-dirty.def', modelCalls: 0, metrics: { model: { count: 0 } } };
      fs.writeFileSync(reportPath, JSON.stringify(initial));
      let forced = 0;
      const startedAt = performance.now();
      const result = await stop({ worker: { requestStop: async () => new Promise(() => {}),
        forceStop: async () => { forced++; } }, reportPath, outcome: 'timeout', timeoutMs: 25 });
      assert.ok(performance.now() - startedAt < 1000);
      assert.equal(forced, 1);
      assert.equal(result.acknowledged, false);
      const saved = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
      assert.equal(saved.versionLabel, initial.versionLabel);
      assert.deepEqual(saved.metrics, initial.metrics);
      assert.notEqual(saved.result?.status, 'success');
    }],
  ]);
});
