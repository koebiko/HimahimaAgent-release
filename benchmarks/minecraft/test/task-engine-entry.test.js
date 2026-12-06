import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runTaskEngineAgent, TASK_ENGINE_CONTROLLER_VERSION, validateTaskEngineConfig,
  validateTaskEngineTask } from '../src/task-engine-agent.js';
import { taskEngineDeadlineAt, taskEngineWorkerExitFailure } from '../src/live.js';
import { runTrial } from '../src/runner.js';
import { getTask } from '../src/tasks.js';

const ironGoal = { id: 'obtain-iron-pickaxe', output: { item: 'iron_pickaxe', count: 1 },
  requirements: { craftedThisRun: true } };
const workshopGoal = { id: 'workshop-boots', output: { item: 'iron_boots', count: 1 },
  requirements: { craftedThisRun: true,
    smeltedThisRun: { item: 'iron_ingot', count: 4, furnaceType: 'blast_furnace' } } };
const config = { taskEngineVersion: 'v1', maxModelCalls: 0, taskEngineGoals: {
  '07_iron_pickaxe': ironGoal, '13_workshop': workshopGoal,
}, taskEngineLimits: {} };

test('task-engine config requires the matching public goal and only supports the two scoped tasks', () => {
  assert.equal(validateTaskEngineTask('07_iron_pickaxe'), '07_iron_pickaxe');
  assert.throws(() => validateTaskEngineTask('01_skeleton'), { code: 'task_engine_unsupported_task' });
  const validated = validateTaskEngineConfig(config, '07_iron_pickaxe');
  assert.equal(validated.taskEngineGoal.id, 'obtain-iron-pickaxe');
  assert.equal(validated.modelBilling, 'provider');
  assert.equal(validated.taskEngineLimits.maxDependencyDepth, 16);
  assert.throws(() => validateTaskEngineConfig({ ...config, taskEngineGoals: {
    ...config.taskEngineGoals, '07_iron_pickaxe': workshopGoal,
  } }, '07_iron_pickaxe'), { code: 'task_engine_goal_mismatch' });
  assert.equal(validateTaskEngineConfig({ ...config, maxModelCalls: 600 }, '07_iron_pickaxe').maxModelCalls, 600);
  assert.throws(() => validateTaskEngineConfig({ ...config, maxModelCalls: -1 }, '07_iron_pickaxe'),
    { code: 'task_engine_model_call_cap_required' });
});

test('agent wrapper delegates to the engine and returns normalized limits without a model request', async () => {
  const controller = new AbortController();
  controller.abort();
  const traces = [];
  const result = await runTaskEngineAgent({ client: { call: async () => ({}) }, goal: ironGoal,
    limits: { maxReplansPerTask: 0 }, signal: controller.signal, deadlineAt: Date.now() + 10000,
    trace: (type, event) => traces.push({ type, event }) });
  assert.equal(result.controllerVersion, 'task-engine-agent-v1');
  assert.equal(TASK_ENGINE_CONTROLLER_VERSION, 'task-engine-agent-v2');
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'cancelled');
  assert.equal(result.modelCalls, 0);
  assert.equal(result.limits.maxDependencyDepth, 16);
  assert.equal(result.limits.maxReplansPerTask, 0);
  assert.deepEqual(traces.map(event => event.type), ['task_start', 'task_end']);
});

test('CLI plans task-engine only for 07 and 13', () => {
  const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
  const cwd = fileURLToPath(new URL('..', import.meta.url));
  const accepted = spawnSync(process.execPath, ['--v8-pool-size=1', cli, '--plan', '--agents', 'task-engine',
    '--tasks', '13_workshop,07_iron_pickaxe'], { cwd, encoding: 'utf8' });
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.deepEqual(JSON.parse(accepted.stdout).runs.map(run => run.taskId), ['13_workshop', '07_iron_pickaxe']);
  const rejected = spawnSync(process.execPath, ['--v8-pool-size=1', cli, '--plan', '--agents', 'task-engine',
    '--tasks', '01_skeleton'], { cwd, encoding: 'utf8' });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /task_engine_unsupported_task/);
});

test('task-engine model and startup failures surface as infrastructure errors in the live driver path', async () => {
  assert.equal(taskEngineWorkerExitFailure({ reason: 'model_error', taskEngineStatus: 'blocked' }).code, 'model_error');
  assert.equal(taskEngineWorkerExitFailure({ reason: 'local_model_requires_loopback', taskEngineStatus: 'infra_error' }).code,
    'local_model_requires_loopback');
  assert.equal(taskEngineWorkerExitFailure({ reason: 'unresolved_route', taskEngineStatus: 'blocked' }), null);

  const error = taskEngineWorkerExitFailure({ reason: 'model_error', taskEngineStatus: 'blocked' });
  const initial = { ready: true, alive: true, health: 20, food: 20, counts: {}, evidence: [] };
  const report = await runTrial(getTask('07_iron_pickaxe'), {
    async prepare() { return initial; }, async start() {}, async observe() { throw error; },
    async stop() {}, async close() {},
  }, { timeoutMs: 100 });
  assert.equal(report.outcome, 'infra_error');
  assert.equal(report.reason, 'model_error');
});

test('task-engine worker deadline subtracts setup work already charged by the runner', () => {
  assert.equal(taskEngineDeadlineAt({ budgetMs: 1000, elapsedMs: 250, now: 5000 }), 5750);
  assert.equal(taskEngineDeadlineAt({ budgetMs: 1000, elapsedMs: 250.8, now: 5000 }), 5749);
  assert.equal(taskEngineDeadlineAt({ budgetMs: 1000, elapsedMs: 1500, now: 5000 }), 5000);
});
