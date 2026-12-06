import test from 'node:test';
import assert from 'node:assert/strict';
import { createRecoveryPolicy } from '../../src/competition/task-engine/recovery-policy.js';

test('observation retries are bounded, preserve diagnostics, and obey cancellation', async () => {
  const waits = [];
  const policy = createRecoveryPolicy({ sleep: async ms => waits.push(ms) });
  let attempts = 0;
  const value = await policy.observe(async () => ++attempts >= 4 ? { ready: true } : { ready: false }, entry => entry.ready);
  assert.equal(value.ready, true);
  assert.deepEqual(waits, [250, 500, 1000]);
  await assert.rejects(policy.observe(async () => ({ ready: false }), entry => entry.ready), /observation_unavailable/);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(policy.observe(async () => assert.fail('must not run'), () => true, { signal: controller.signal }), /operation_aborted/);
});

test('reconcile and local retry counters survive a restart and do not reset on observations', () => {
  let clock = 0;
  let policy = createRecoveryPolicy({ now: () => clock });
  assert.equal(policy.beginReconcile('operation').allowed, true);
  policy = createRecoveryPolicy({ now: () => clock, snapshot: policy.snapshot() });
  assert.equal(policy.beginReconcile('operation').allowed, true);
  assert.equal(policy.beginReconcile('operation').allowed, true);
  assert.equal(policy.beginReconcile('operation').allowed, false);
  assert.equal(policy.validationFailure('validation'), true);
  assert.equal(policy.validationFailure('validation'), false);
  assert.equal(policy.localRetry('same-source-tool'), true);
  assert.equal(policy.localRetry('same-source-tool'), false);
  assert.equal(policy.localRetry('same-source-new-tool'), true);
  assert.equal(policy.beginReconcile('other').allowed, true);
  clock = 10001;
  assert.equal(policy.beginReconcile('other').allowed, false);
});
