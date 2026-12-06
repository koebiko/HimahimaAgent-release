import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalJson, requestId } from '../lib/spec.mjs';

test('canonical JSON ignores object key order and request id is stable for commit and spec', () => {
  assert.equal(canonicalJson({ b: 2, a: { y: 1, x: 0 } }), canonicalJson({ a: { x: 0, y: 1 }, b: 2 }));
  assert.equal(requestId('a'.repeat(40), { b: 2, a: 1 }), requestId('a'.repeat(40), { a: 1, b: 2 }));
  assert.notEqual(requestId('a'.repeat(40), { a: 1 }), requestId('b'.repeat(40), { a: 1 }));
});

test('rerun request id is unique', () => {
  const one = requestId('a'.repeat(40), { a: 1 }, true);
  const two = requestId('a'.repeat(40), { a: 1 }, true);
  assert.notEqual(one, two);
});

test('request id changes when the group selects decider-4b', async () => {
  const { compileExperimentSpec } = await import('../../benchmarks/minecraft/src/experiment-spec.js');
  const base = { schema: 1, name: 'decider', defaults: {
    task: '07_iron_pickaxe', agent: 'task-engine', profile: 'local', timeoutMs: 600000, localSkillController: 'tinyjev',
  }, experiments: [{ id: 'one', seed: '1001' }] };
  const without = compileExperimentSpec(base);
  const withModel = compileExperimentSpec({ ...base, defaults: { ...base.defaults, jevModel: 'decider-4b' } });
  assert.notEqual(requestId('a'.repeat(40), withModel), requestId('a'.repeat(40), without));
});
