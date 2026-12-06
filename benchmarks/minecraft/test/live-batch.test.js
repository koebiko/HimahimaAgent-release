import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareRunConfig } from '../src/live-batch.js';

const baseConfig = () => ({ taskEngineVersion: 'v2', localSkillController: 'tinyjev', maxModelCalls: 10,
  modelBilling: 'local', jevActionPolicy: 'active',
  taskEngineLimits: { maxDependencyDepth: 16, maxLocalAttemptsPerProblem: 2 },
  taskEngineRunBudget: { maxAttempts: 3 } });

test('the live batch admits the underground_diamond mainline without a legacy goal map', () => {
  const rows = [{ taskId: 'underground_diamond', agent: 'task-engine', instance: 'default' }];
  const config = prepareRunConfig(baseConfig(), rows, { preserveModelCallCap: true });
  assert.equal(config.taskEngineVersion, 'v2');
});

test('the live batch validates the 08_diamond goal map', () => {
  const rows = [{ taskId: '08_diamond', agent: 'task-engine', instance: 'default' }];
  assert.throws(() => prepareRunConfig(baseConfig(), rows, { preserveModelCallCap: true }),
    /task_engine_goal_missing:08_diamond/);
  const config = { ...baseConfig(), taskEngineGoals: {
    '08_diamond': { id: 'obtain-diamond', output: { item: 'diamond', count: 1 }, requirements: {} },
  } };
  assert.doesNotThrow(() => prepareRunConfig(config, rows, { preserveModelCallCap: true }));
});

test('the live batch admits the diamond_pickaxe mainline without a legacy goal map', () => {
  const rows = [{ taskId: 'diamond_pickaxe', agent: 'task-engine', instance: 'default' }];
  const config = prepareRunConfig(baseConfig(), rows, { preserveModelCallCap: true });
  assert.equal(config.taskEngineVersion, 'v2');
});
