import assert from 'node:assert/strict';
import test from 'node:test';
import { snapshotWithRetry } from '../src/live.js';

const transient = details => Object.assign(new Error('request_failed'),
  { code: 'request_failed', details });

test('snapshot retries two transient failures and reports each attempt', async () => {
  let calls = 0;
  const retries = [];
  const state = await snapshotWithRetry(async () => {
    calls++;
    if (calls < 3) throw transient({ cause: 'ECONNRESET' });
    return { ready: true, alive: true };
  }, { record: (event, data) => retries.push({ event, ...data }), wait: async () => {} });
  assert.equal(calls, 3);
  assert.deepEqual(retries.map(({ event, attempt }) => [event, attempt]),
    [['observe_snapshot_retry', 1], ['observe_snapshot_retry', 2]]);
  assert.equal(retries[0].code, 'request_failed');
  assert.deepEqual(retries[0].details, { cause: 'ECONNRESET' });
});

test('snapshot never retries after the service has exited', async () => {
  let calls = 0;
  await assert.rejects(snapshotWithRetry(async () => { calls++; return {}; },
    { serviceExited: () => true }), { code: 'service_exited' });
  assert.equal(calls, 0, 'no request may reach a dead service');
});

test('a service exit during the backoff stops the retry before the next request', async () => {
  let exited = false;
  let calls = 0;
  await assert.rejects(snapshotWithRetry(async () => {
    calls++;
    throw transient();
  }, {
    serviceExited: () => exited,
    wait: async () => { exited = true; },
  }), { code: 'service_exited' });
  assert.equal(calls, 1);
});

test('aborting during the backoff stops waiting and sends no further request', async () => {
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(snapshotWithRetry(async () => {
    calls++;
    throw transient();
  }, {
    signal: controller.signal,
    wait: async (ms, value, { signal }) => {
      controller.abort();
      signal.throwIfAborted();
    },
  }), { code: 'operation_aborted' });
  assert.equal(calls, 1);
});

test('three consecutive transient failures surface for infra classification', async () => {
  let calls = 0;
  await assert.rejects(snapshotWithRetry(async () => {
    calls++;
    throw transient({ cause: 'ECONNRESET' });
  }, { wait: async () => {} }), { code: 'request_failed' });
  assert.equal(calls, 3);
});

test('a non-transient snapshot error is thrown without retries', async () => {
  let calls = 0;
  await assert.rejects(snapshotWithRetry(async () => {
    calls++;
    throw Object.assign(new Error('bad'), { code: 'invalid_snapshot' });
  }, { wait: async () => {} }), { code: 'invalid_snapshot' });
  assert.equal(calls, 1);
});
