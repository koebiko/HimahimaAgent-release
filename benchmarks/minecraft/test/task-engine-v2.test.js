import test from 'node:test';
import assert from 'node:assert/strict';
import { validateTaskEngineConfig, adaptBenchmarkTaskGoal, TASK_ENGINE_CONTROLLER_VERSION } from '../src/task-engine-agent.js';
import { createTaskEngineModelSession } from '../src/task-engine-model.js';
import { createMainlineTask } from '../../../cairn-fork/src/competition/task-engine/mainline-operations.js';
import { evaluate } from '../src/evaluator.js';
import { fixtureSpec } from '../src/fixtures.js';
import { getTask } from '../src/tasks.js';

test('the iron expedition is available as a separate mainline stage', () => {
  const expedition = createMainlineTask('iron_expedition');
  assert.equal(expedition.finalGoal, 'kit:iron_expedition');
  assert.equal(expedition.mainline, true);
  assert.equal(createMainlineTask('iron_pickaxe').finalGoal, 'iron_pickaxe:1');
  assert.equal(createMainlineTask().finalGoal, 'dimension:the_end');
});

const goal = { id: 'obtain-iron-pickaxe', output: { item: 'iron_pickaxe', count: 1 },
  requirements: { craftedThisRun: true } };
const config = { taskEngineVersion: 'v2', maxModelCalls: 0, taskEngineGoals: { '07_iron_pickaxe': goal },
  taskEngineLimits: {}, taskEngineRunBudget: { maxAttempts: 48 } };

test('the benchmark starts the full natural-world expedition and judges the observed return', () => {
  const task = getTask('iron_expedition');
  const validated = validateTaskEngineConfig({ ...config, localSkillController: 'tinyjev' }, task);
  assert.deepEqual(validated.taskEngineGoal, createMainlineTask('iron_expedition'));
  assert.deepEqual(fixtureSpec(task).commands, []);
  const state = { ready: true, alive: true, health: 20, dimension: 'minecraft:overworld', position: [2.5, 64, 3.5],
    status: { dimension: 'overworld', on_ground: true }, counts: { iron_pickaxe: 1, iron_sword: 1 },
    inventory: { armor: { head: { name: 'iron_helmet' }, chest: { name: 'iron_chestplate' },
      legs: { name: 'iron_leggings' }, feet: { name: 'iron_boots' } } } };
  assert.equal(evaluate(task, state).outcome, 'unverified');
  state.expeditionEntrance = { dimension: 'overworld', pos: [2, 64, 3] };
  assert.equal(evaluate(task, { ...state, position: [2.5, 63, 3.5] }).outcome, 'unverified');
  assert.equal(evaluate(task, { ...state, inventory: { armor: {} } }).outcome, 'unverified');
  assert.equal(evaluate(task, state).outcome, 'success');
});

test('benchmark adapter is the only place where 07/13 IDs map to generic specs', () => {
  const task = adaptBenchmarkTaskGoal('07_iron_pickaxe', goal);
  assert.equal(task.version, 'v2');
  assert.equal(task.external, true);
  assert.equal(task.goal.id, 'minecraft:story/iron_tools');
  assert.equal(task.legacyGoal.id, 'obtain-iron-pickaxe');
  assert.equal(task.target.item, 'minecraft:iron_pickaxe');
  assert.equal(task.goal.completion.kind, 'all');
  assert.throws(() => adaptBenchmarkTaskGoal('99_unknown', goal), /task_engine_unsupported_task/);
  assert.equal(TASK_ENGINE_CONTROLLER_VERSION, 'task-engine-agent-v2');
  const workshop = adaptBenchmarkTaskGoal('13_workshop', { id: 'workshop-boots',
    output: { item: 'iron_boots', count: 1 }, requirements: { craftedThisRun: true,
      smeltedThisRun: { item: 'iron_ingot', count: 4, furnaceType: 'blast_furnace' } } });
  const smeltCondition = workshop.goal.completion.conditions[2];
  assert.equal(smeltCondition.eventType, 'smelt_output_taken');
  assert.deepEqual(smeltCondition.sourceConstraint, workshop.sourceConstraints[0]);
  assert.equal(workshop.goal.eligibility, 'unknown');
  assert.equal(workshop.goal.score, null);
});

test('formal task-engine entry requires an explicit v2 config and keeps private config fields out of the adapter', () => {
  const privateConfig = { ...config, apiKey: 'do-not-copy', endpointPassword: 'keep-local' };
  const validated = validateTaskEngineConfig(privateConfig, '07_iron_pickaxe');
  assert.equal(validated.taskEngineVersion, 'v2');
  assert.equal(Object.hasOwn(validated, 'apiKey'), false);
  assert.throws(() => validateTaskEngineConfig({ ...config, taskEngineVersion: undefined }, '07_iron_pickaxe'),
    /task_engine_version_required/);
  assert.throws(() => validateTaskEngineConfig({ ...config, taskEngineRunBudget: {} }, '07_iron_pickaxe'),
    /task_engine_run_budget_required/);
});

test('v2 preserves explicit call budget and removes per-problem replanning caps', () => {
  const validated = validateTaskEngineConfig({ ...config, maxModelCalls: 3,
    taskEngineLimits: { maxReplansPerProblem: 3, maxReplansPerTask: 3 },
  }, '07_iron_pickaxe');

  assert.equal(validated.maxModelCalls, 3);
  assert.equal(validated.taskEngineLimits.maxReplansPerProblem, Number.MAX_SAFE_INTEGER);
  assert.equal(validated.taskEngineLimits.maxReplansPerTask, Number.MAX_SAFE_INTEGER);
  assert.equal(validateTaskEngineConfig({ ...config, taskEngineVersion: 'v1', maxModelCalls: 3,
    taskEngineGoals: { '07_iron_pickaxe': goal }, taskEngineRunBudget: undefined,
  }, '07_iron_pickaxe').maxModelCalls, 3);
});

test('v1 remains available only through an explicit version selector', () => {
  const validated = validateTaskEngineConfig({ ...config, taskEngineVersion: 'v1', maxModelCalls: 0,
    taskEngineGoals: { '07_iron_pickaxe': goal }, taskEngineRunBudget: undefined }, '07_iron_pickaxe');
  assert.equal(validated.taskEngineVersion, 'v1');
  assert.equal(validated.taskEngineGoal.id, 'obtain-iron-pickaxe');
});

test('model transport forwards M5 messages unchanged and does not wrap choose_route', async () => {
  const calls = [];
  const session = await createTaskEngineModelSession({ maxModelCalls: 1, deadlineAt: 5000, now: () => 1000,
    loadDependencies: async () => ({ config: { apiKey: 'offline', baseUrl: 'http://127.0.0.1:9', model: 'offline', reasoningEffort: 'low' },
      OpenAI: class { constructor() { this.chat = { completions: { create: async request => {
        calls.push(request.messages); return { choices: [{ message: { content: '{"action":"blocked"}' } }] };
      } } }; } },
      completeWithMetrics: async (messages, options) => {
        calls.push(messages); return { content: '{"action":"blocked"}', responseMetrics: {} };
      } }) });
  const messages = [{ role: 'system', content: 'M5 system contract' }, { role: 'user', content: 'M5 context' }];
  await session.complete({ messages, timeoutMs: 1000, signal: new AbortController().signal });
  assert.deepEqual(calls[0], messages);
});
