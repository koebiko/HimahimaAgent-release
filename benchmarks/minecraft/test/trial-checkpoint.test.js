import test from 'node:test';
import assert from 'node:assert/strict';
import { getTask } from '../src/tasks.js';
import { runTrial } from '../src/runner.js';

const initial = { ready: true, alive: true, health: 20, food: 20, counts: {}, evidence: [] };
const observation = (counts = {}, evidence = []) => ({ ...initial, counts, evidence });

function fakeDriver({ start = initial, samples = [], hang = false, checkpointResult = null, checkpointError = null } = {}) {
  const calls = [];
  let index = 0;
  return {
    calls,
    async prepare() { calls.push('prepare'); return start; },
    async start() { calls.push('start'); },
    async observe({ signal }) {
      calls.push('observe');
      if (hang) return new Promise(resolve => signal.addEventListener('abort', () => resolve(initial), { once: true }));
      return samples[Math.min(index++, samples.length - 1)] || initial;
    },
    async checkpoint() { calls.push('checkpoint'); if (checkpointError) throw checkpointError; return checkpointResult; },
    async stop() { calls.push('stop'); },
    async close() { calls.push('close'); },
  };
}

test('runTrial invokes driver.checkpoint on the configured interval', async () => {
  const driver = fakeDriver();
  const result = await runTrial(getTask('07_iron_pickaxe'), driver, { timeoutMs: 80, pollMs: 1, checkpointIntervalMs: 10 });
  assert.equal(result.outcome, 'timeout');
  assert.ok(driver.calls.filter(c => c === 'checkpoint').length >= 2,
    `expected periodic checkpoints, got ${driver.calls.join(',')}`);
});


// f13fe302: `await driver.checkpoint().catch(() => null)` hid a real checkpoint
// failure for 45 minutes. Skips and failures must be counted on the report while
// the trial keeps running.
test('runTrial counts skipped and failed checkpoints without interrupting the trial', async () => {
  const skipped = fakeDriver({ checkpointResult: { skipped: true, reason: 'agent_not_quiescent' } });
  const skipReport = await runTrial(getTask('07_iron_pickaxe'), skipped, { timeoutMs: 40, pollMs: 1, checkpointIntervalMs: 5 });
  assert.equal(skipReport.outcome, 'timeout');
  assert.ok(skipReport.checkpointSkipped >= 1, `expected skipped count, got ${skipReport.checkpointSkipped}`);
  assert.equal(skipReport.safeToContinue, true);

  const failed = fakeDriver({ checkpointResult: { failed: true, code: 'checkpoint_corrupt', message: 'bad json' } });
  const failedReport = await runTrial(getTask('07_iron_pickaxe'), failed, { timeoutMs: 40, pollMs: 1, checkpointIntervalMs: 5 });
  assert.ok(failedReport.checkpointFailed >= 1);
  assert.equal(failedReport.checkpointError.code, 'checkpoint_corrupt');
  assert.equal(failedReport.safeToContinue, true);

  const error = Object.assign(new Error('checkpoint_io'), { code: 'checkpoint_io' });
  let records = 0;
  const thrown = fakeDriver({ checkpointError: error });
  thrown.record = type => { if (type === 'checkpoint_error') records++; };
  const thrownReport = await runTrial(getTask('07_iron_pickaxe'), thrown, { timeoutMs: 40, pollMs: 1, checkpointIntervalMs: 5 });
  assert.ok(thrownReport.checkpointFailed >= 1);
  assert.equal(thrownReport.checkpointError.code, 'checkpoint_io');
  assert.ok(records >= 1, 'the driver journal must receive the checkpoint error');
});

test('runTrial without checkpointIntervalMs never checkpoints', async () => {
  const driver = fakeDriver();
  await runTrial(getTask('07_iron_pickaxe'), driver, { timeoutMs: 30, pollMs: 1 });
  assert.equal(driver.calls.includes('checkpoint'), false);
});

test('restore skips initial validation and seeds the remaining budget', async () => {
  // A pre-given target would normally invalidate setup; restore must bypass that.
  const driver = fakeDriver({ start: observation({ iron_pickaxe: 1 }), hang: true });
  const began = Date.now();
  const result = await runTrial(getTask('07_iron_pickaxe'), driver,
    { timeoutMs: 100, pollMs: 1, restore: { consumedMs: 80 } });
  const realElapsed = Date.now() - began;
  assert.equal(result.setup.restored, true);
  assert.equal(result.outcome, 'timeout');
  assert.ok(driver.calls.includes('start'), 'restore must start the agent, not reject setup');
  assert.ok(realElapsed < 70, `remaining budget should be ~20ms, took ${realElapsed}ms`);
});