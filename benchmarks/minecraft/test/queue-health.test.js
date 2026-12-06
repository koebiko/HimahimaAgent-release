import test from 'node:test';
import assert from 'node:assert/strict';
import { settleQueueResources } from '../src/queue-health.js';

test('transient cleanup state settles and does not block the next task', async () => {
  let calls = 0;
  const result = await settleQueueResources({ inspect: async () => ({ ready: ++calls > 1 }), intervalMs: 1, timeoutMs: 100 });
  assert.equal(result.ready, true);
  assert.equal(calls, 2);
});
test('occupied resources remain a scheduling failure instead of permitting overlap', async () => {
  const result = await settleQueueResources({ inspect: async () => ({ ready: false, reason: 'port_occupied' }), timeoutMs: 0 });
  assert.equal(result.ready, false);
  assert.equal(result.reason, 'port_occupied');
});
