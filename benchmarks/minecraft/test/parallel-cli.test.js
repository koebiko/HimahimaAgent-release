import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { prepareRunConfig } from '../src/live-batch.js';

test('CLI plans three games with one model request at a time and rejects invalid concurrency', () => {
  const cli = fileURLToPath(new URL('../cli.js', import.meta.url));
  const plan = spawnSync(process.execPath, [cli, '--plan', '--tasks', '13_workshop', '--repeats', '4', '--concurrency', '3'], { encoding: 'utf8' });
  assert.equal(plan.status, 0, plan.stderr);
  const result = JSON.parse(plan.stdout);
  assert.equal(result.concurrency, 3); assert.equal(result.modelConcurrency, 1); assert.equal(result.runs.length, 4);
  const invalid = spawnSync(process.execPath, [cli, '--plan', '--concurrency', '4'], { encoding: 'utf8' });
  assert.equal(invalid.status, 1); assert.match(invalid.stderr, /invalid_concurrency/);
});

test('mixed queue configs are cloned and validated without changing saved identity', () => {
  const source = { maxModelCalls: 1, actionInterface: 'mixed' };
  const row = { taskId: '13_workshop', agent: 'api-model', instance: 'default' };
  const config = prepareRunConfig(source, [row]);
  assert.equal(config.maxModelCalls, Number.MAX_SAFE_INTEGER);
  assert.equal(source.maxModelCalls, 1);
  assert.throws(() => prepareRunConfig(source, [{ ...row, agent: 'script' }]), /invalid_action_interface/);
  assert.throws(() => prepareRunConfig(source, [row], { timeoutMs: 0 }), /invalid_budget/);
});
