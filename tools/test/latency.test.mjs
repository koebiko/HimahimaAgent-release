import test from 'node:test';
import assert from 'node:assert/strict';
import { compileSpec } from '../lib/spec.mjs';

const valid = { schema: 1, kind: 'model-latency', name: 'latency', modelRoot: '~/mc-models',
  source: 'cairn-fork/test/fixtures/task-engine/model-context-replay.json',
  inputTokens: [512, 1024], outputTokens: [32, 128], warmups: 1, repeats: 1,
  timeoutSeconds: 1800,
  models: [{ id: 'qwen', directory: 'Qwen3-1.7B', type: 'causal' },
    { id: 'tiny', directory: 'TinyJev-AnkitAI-0.6B', type: 'tinyjev' }] };

test('latency specs compile independently of game tasks and preserve decision model types', async () => {
  assert.deepEqual(await compileSpec(valid, process.cwd()), valid);
});
test('latency specs reject path escapes, unsupported lengths and excessive runtime', async () => {
  for (const patch of [{ source: '../private' }, { inputTokens: [0] }, { outputTokens: [999999] },
    { timeoutSeconds: 999999 }, { models: [{ id: 'x', directory: '../escape', type: 'causal' }] }]) {
    await assert.rejects(compileSpec({ ...valid, ...patch }, process.cwd()));
  }
});

test('accelerated comparisons require safe saved input artifacts and causal models', async () => {
  const spec = { ...valid, models: [valid.models[0]], acceleratedKernels: true, inputArtifacts: 'reports/prior.json' };
  assert.deepEqual(await compileSpec(spec, process.cwd()), spec);
  for (const patch of [{ inputArtifacts: '../private' }, { inputArtifacts: undefined }, { models: valid.models }, { acceleratedKernels: 'yes' }]) {
    await assert.rejects(compileSpec({ ...spec, ...patch }, process.cwd()));
  }
});
