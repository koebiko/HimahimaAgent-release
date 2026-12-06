import test from 'node:test';
import assert from 'node:assert/strict';
import { fixtureSpec } from '../src/fixtures.js';
import { applyNaturalSeedVariant } from '../src/scenarios/progression.js';
import { validateCairnScenarioVariant } from '../src/live.js';
import { getTask } from '../src/tasks.js';

const taskId = '07_iron_pickaxe';

test('natural_seed removes the fixed arena and keeps only environment and empty-pack checks', () => {
  const base = fixtureSpec(getTask(taskId));
  const spec = applyNaturalSeedVariant(base, { taskId });

  assert.equal(spec.naturalWorld, true);
  assert.deepEqual(spec.commands, []);
  assert.deepEqual(spec.activateCommands, []);
  assert.deepEqual(spec.blocks, []);
  assert.ok(spec.checks.every(check => check.kind === 'dimension' || check.kind === 'inventory_absent'));
  assert.deepEqual(spec.origin, base.origin);
  assert.deepEqual(spec.signals, base.signals);
  assert.throws(() => applyNaturalSeedVariant(base, { taskId: '13_workshop' }),
    { code: 'natural_seed_variant_unsupported' });
});

test('cairn accepts only 07 natural_seed', () => {
  assert.equal(validateCairnScenarioVariant('cairn', taskId, undefined), undefined);
  assert.equal(validateCairnScenarioVariant('cairn', taskId, 'natural_seed'), 'natural_seed');
  assert.throws(() => validateCairnScenarioVariant('cairn', taskId, 'unknown'),
    { code: 'cairn_scenario_variant_unsupported' });
  assert.throws(() => validateCairnScenarioVariant('cairn', '13_workshop', 'natural_seed'),
    { code: 'cairn_scenario_variant_unsupported' });
  assert.throws(() => validateCairnScenarioVariant('api-model', taskId, 'natural_seed'),
    { code: 'cairn_scenario_variant_unsupported' });
  assert.throws(() => validateCairnScenarioVariant('task-engine', taskId, 'natural_seed'),
    { code: 'cairn_scenario_variant_unsupported' });
});
