import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtureSpec } from '../src/fixtures.js';
import { applyTaskEngineScenarioVariant, applyNaturalSeedVariant } from '../src/scenarios/progression.js';
import { validateTaskEngineScenarioVariant } from '../src/live.js';
import { getTask } from '../src/tasks.js';

const taskId = '07_iron_pickaxe';
const variantName = 'blocked_local_sources';

test('blocked local sources keeps the checked log sealed and puts two trees just beyond the initial scan', () => {
  for (const instance of ['default', 'mirror']) {
    const base = fixtureSpec(getTask(taskId), instance);
    const originalLogs = base.blocks.filter(block => block.name === 'oak_log');
    const spec = applyTaskEngineScenarioVariant(base, { taskId, variant: variantName, instance });
    const offset = instance === 'mirror' ? 16 : 0;
    const logAt = (x, z) => spec.blocks.some(block => block.name === 'oak_log'
      && block.pos.join(',') === `${x + offset},100,${z}`);
    const distance = (pos, origin) => Math.hypot(pos[0] - origin[0], pos[1] - origin[1], pos[2] - origin[2]);

    assert.equal(originalLogs.length, 12);
    assert.equal(base.blocks.filter(block => block.name === 'oak_log').length, 12);
    assert.equal(spec.blocks.filter(block => block.name === 'oak_log').length, 7);
    assert.ok(logAt(10, 8));
    assert.ok(logAt(21, 4));
    assert.ok(logAt(4, 21));
    assert.ok(spec.checks.some(check => check.kind === 'block' && check.phase === 'initial'
      && check.pos.join(',') === `${6 + offset},100,8` && check.name === 'bedrock'));
    const clearTrees = spec.commands.indexOf(`fill ${9 + offset} 100 7 ${29 + offset} 103 9 minecraft:air`);
    const shell = spec.commands.indexOf(`fill ${6 + offset} 97 4 ${14 + offset} 105 12 minecraft:bedrock`);
    const cavity = spec.commands.indexOf(`fill ${9 + offset} 100 7 ${11 + offset} 102 9 minecraft:air`);
    const restoreCheckedLog = spec.commands.lastIndexOf(`setblock ${10 + offset} 100 8 minecraft:oak_log`);
    assert.ok(clearTrees < shell && shell < cavity && cavity < restoreCheckedLog,
      'the checked log must be explicitly restored after carving the sealed cavity');
    assert.equal(spec.blocks.filter(block => block.name === 'oak_log'
      && block.pos.join(',') === `${10 + offset},100,8`).length, 1);

    const origin = spec.origin;
    assert.ok(distance([10 + offset, 100, 8], origin) < 16);
    const cell = pos => pos.map(Math.floor);
    const originCell = cell(origin);
    for (const [x, z, step] of [[21, 4, [1, 0]], [4, 21, [0, 1]]]) {
      const tree = [x + offset, 100, z];
      assert.ok(distance(tree, origin) > 16);
      assert.ok(distance(tree, originCell) > 16, 'real find_blocks floors the player position');
      const stepCell = cell([origin[0] + step[0], origin[1], origin[2] + step[1]]);
      assert.ok(distance(tree, stepCell) <= 16, 'the tree must enter the floored scan radius after one safe step');
      assert.ok(!(stepCell[0] >= 6 + offset && stepCell[0] <= 14 + offset
        && stepCell[2] >= 4 && stepCell[2] <= 12), 'the safe step must stay outside the bedrock shell');
    }
    const overlaps = (a, b) => a.min.every((value, index) => value <= b.max[index] && b.min[index] <= a.max[index]);
    const shellBox = { min: [6 + offset, 97, 4], max: [14 + offset, 105, 12] };
    const clearBox = { min: [9 + offset, 100, 7], max: [29 + offset, 103, 9] };
    for (const [x, z] of [[21, 4], [4, 21]]) {
      const trunk = { min: [x + offset, 100, z], max: [x + offset, 102, z] };
      const canopy = { min: [x + offset - 1, 103, z - 1], max: [x + offset + 1, 103, z + 1] };
      for (const box of [trunk, canopy]) {
        assert.ok(!overlaps(box, shellBox) && !overlaps(box, clearBox),
          'new tree trunk and canopy must stay outside the shell and the tree-clearing band');
      }
    }
    assert.deepEqual(spec.respawn, base.respawn);
    assert.ok(spec.checks.some(check => check.kind === 'block' && check.phase === 'initial'
      && check.pos.join(',') === `${10 + offset},100,8` && check.name === 'oak_log'));
  }
});

test('live accepts only the explicit task-engine 07 variant before setup', () => {
  assert.equal(validateTaskEngineScenarioVariant('task-engine', taskId, undefined), undefined);
  assert.equal(validateTaskEngineScenarioVariant('task-engine', taskId, variantName), variantName);
  assert.equal(validateTaskEngineScenarioVariant('task-engine', taskId, 'natural_seed'), 'natural_seed');
  assert.equal(validateTaskEngineScenarioVariant('task-engine', 'underground_diamond', 'natural_seed'), 'natural_seed');
  assert.equal(validateTaskEngineScenarioVariant('task-engine', 'diamond_pickaxe', 'natural_seed'), 'natural_seed');
  assert.throws(() => validateTaskEngineScenarioVariant('task-engine', taskId, 'unknown'),
    { code: 'task_engine_scenario_variant_unsupported' });
  assert.throws(() => validateTaskEngineScenarioVariant('task-engine', '13_workshop', variantName),
    { code: 'task_engine_scenario_variant_unsupported' });
  assert.throws(() => validateTaskEngineScenarioVariant('api-model', taskId, variantName),
    { code: 'task_engine_scenario_variant_unsupported' });
  assert.throws(() => validateTaskEngineScenarioVariant('api-model', taskId, 'natural_seed'),
    { code: 'task_engine_scenario_variant_unsupported' });
});

test('natural_seed is a task-engine 07 variant without the fixed resource arena', () => {
  const base = fixtureSpec(getTask(taskId));
  const spec = applyNaturalSeedVariant(base, { taskId });
  assert.equal(spec.naturalWorld, true);
  assert.deepEqual(spec.commands, []);
  assert.deepEqual(spec.blocks, []);
  assert.ok(spec.checks.every(check => check.kind === 'dimension' || check.kind === 'inventory_absent'));
  assert.deepEqual(spec.signals, base.signals);
});

