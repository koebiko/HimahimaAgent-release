import assert from 'node:assert/strict';
import test from 'node:test';
import { adaptBenchmarkTaskGoal, validateTaskEngineConfig, validateTaskEngineTask } from '../src/task-engine-agent.js';

const limits = Object.freeze({ maxDependencyDepth: 16, maxLocalAttemptsPerProblem: 2,
  maxReplansPerProblem: 4, maxReplansPerTask: 4, modelRequestTimeoutMs: 30000 });
const baseConfig = () => ({ taskEngineVersion: 'v2', localSkillController: 'tinyjev', maxModelCalls: 10,
  modelBilling: 'local', jevActionPolicy: 'active', taskEngineLimits: { ...limits },
  taskEngineRunBudget: { maxAttempts: 3 } });

test('08_diamond adapts to a mined diamond contract without a crafted condition', () => {
  const task = adaptBenchmarkTaskGoal('08_diamond',
    { id: 'obtain-diamond', output: { item: 'diamond', count: 1 }, requirements: {} });
  assert.deepEqual(task.target, { item: 'minecraft:diamond', quantity: 1, mode: 'total' });
  assert.equal(task.goal.id, 'minecraft:story/mine_diamond');
  const kinds = task.goal.completion.conditions.map(condition => condition.kind);
  assert.deepEqual(kinds, ['item']);
  assert.equal(task.goal.completion.conditions[0].item, 'minecraft:diamond');
  assert.equal(task.requirements.craftedThisRun, undefined);
});

test('07_iron_pickaxe keeps its crafted condition', () => {
  const task = adaptBenchmarkTaskGoal('07_iron_pickaxe',
    { id: 'obtain-iron-pickaxe', output: { item: 'iron_pickaxe', count: 1 },
      requirements: { craftedThisRun: true } });
  assert.deepEqual(task.goal.completion.conditions.map(condition => condition.eventType ?? condition.kind),
    ['item', 'crafted']);
});

test('underground_diamond adapts to the staged mainline task', () => {
  const task = adaptBenchmarkTaskGoal('underground_diamond');
  assert.equal(task.version, 'v2');
  assert.equal(task.mainline, true);
  assert.equal(task.finalGoal, 'kit:underground_diamond');
  assert.deepEqual(task.stages, ['kit:diamond_boots_rush']);
  assert.equal(task.goal.id, 'minecraft:story/shiny_gear');
});

test('the task-engine config accepts 08_diamond goals and the underground mainline', () => {
  assert.equal(validateTaskEngineTask('underground_diamond'), 'underground_diamond');
  const config = { ...baseConfig(), taskEngineGoals: {
    '08_diamond': { id: 'obtain-diamond', output: { item: 'diamond', count: 1 }, requirements: {} },
  } };
  const diamond = validateTaskEngineConfig(config, '08_diamond');
  assert.equal(diamond.taskEngineGoal.target.item, 'minecraft:diamond');
  const underground = validateTaskEngineConfig(baseConfig(), 'underground_diamond');
  assert.equal(underground.taskEngineGoal.finalGoal, 'kit:underground_diamond');
  assert.throws(() => validateTaskEngineConfig(baseConfig(), '08_diamond'),
    { code: 'task_engine_goal_missing:08_diamond' });
});

test('diamond_pickaxe adapts to the unstaged mainline task', () => {
  const task = adaptBenchmarkTaskGoal('diamond_pickaxe');
  assert.equal(task.version, 'v2');
  assert.equal(task.mainline, true);
  assert.equal(task.finalGoal, 'diamond_pickaxe:1');
  assert.deepEqual(task.stages, []);
  assert.equal(task.goal.id, 'minecraft:story/mine_diamond');
  assert.equal(validateTaskEngineTask('diamond_pickaxe'), 'diamond_pickaxe');
  const configured = validateTaskEngineConfig(baseConfig(), 'diamond_pickaxe');
  assert.equal(configured.taskEngineGoal.finalGoal, 'diamond_pickaxe:1');
});
