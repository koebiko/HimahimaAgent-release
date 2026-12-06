import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { registerHooks } from 'node:module';

let sequence = 0;
async function batchHarness(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'experiment-batch-'));
  const key = `__experimentBatchContracts${++sequence}`;
  const record = { directory, driver: [], runner: [], reports: [], events: [] };
  globalThis[key] = record;
  t.after(async () => { delete globalThis[key]; await fs.rm(directory, { recursive: true, force: true }); });
  const mocks = {
    '../../../cairn-fork/scripts/resource-lock.js': `export const applyLowImpactNodeScheduling = () => {};
      export const acquireOrJoinResourceLockSync = () => ({ releaseSync() {} });`,
    '../../../cairn-fork/scripts/local-minecraft-server-policy.js': `export const assertNoUncontrolledLocalMinecraftServerSync = () => {};`,
    './live.js': `export const ROOT = h.directory;
      export const createLiveDriver = (config, options) => { h.driver.push({config, options}); return { receipts: [], diagnostics: {} }; };`,
    './model-queue.js': `export const startModelQueue = async () => ({url: 'unused', token: 'unused', diagnostics: {}, close: async () => {}});`,
    './storage.js': `export const captureCode = async () => ({sha256: 'code'});
      export const writeReport = async (file, report) => { h.reports.push(structuredClone(report)); };`,
    './runner.js': `export const summarize = rows => ({total: rows.length});
      export const runTrial = async (task, driver, options) => { h.runner.push(options);
        const outcome = h.outcomes?.[options.id];
        return {taskId: task.id, runId: options.id, agent: options.agent, outcome: outcome?.outcome ?? 'success',
          safeToContinue: outcome?.safeToContinue ?? true}; };`,
  };
  const url = new URL('../src/live-batch.js', import.meta.url);
  let source = await fs.readFile(url, 'utf8');
  for (const [specifier, body] of Object.entries(mocks)) {
    const mockUrl = `data:text/javascript,${encodeURIComponent(`const h = globalThis[${JSON.stringify(key)}];\n${body}`)}`;
    source = source.replaceAll(`'${specifier}'`, JSON.stringify(mockUrl));
  }
  const testUrl = `${url.href}?experiment-contract-${sequence}`;
  const hooks = registerHooks({ load(target, context, next) {
    return target === testUrl ? { format: 'module', source, shortCircuit: true } : next(target, context);
  } });
  try { record.runLiveBatch = (await import(testUrl)).runLiveBatch; }
  finally { hooks.deregister(); }
  return record;
}

const rowsFor = () => [100, 250, undefined].map((timeoutMs, index) => ({ id: `experiment-${index}`, taskId: '13_workshop',
  agent: 'script', instance: 'default', repeat: index, timeoutMs, config: { maxModelCalls: index } }));

test('live batch passes each experiment budget and identity through driver, runner and saved report', async t => {
  const record = await batchHarness(t);
  const rows = rowsFor();
  const result = await record.runLiveBatch(rows, { timeoutMs: 300,
    afterRun: async (report, row, event) => record.events.push(event) });
  assert.equal(result.reports.length, 3);
  assert.deepEqual(record.driver.map(entry => entry.options.timeoutMs), [100, 250, 300]);
  assert.deepEqual(record.runner.map(entry => entry.timeoutMs), [100, 250, 300]);
  assert.deepEqual(record.driver.map(entry => entry.config.maxModelCalls), [0, 1, 2]);
  assert.deepEqual(record.reports.map(report => report.experimentId), rows.map(row => row.id));
  assert.deepEqual(record.events.map(event => event.experimentId), rows.map(row => row.id));
});

// f13fe302: cleanupError=stop_failed set safeToContinue=false although the scene
// was clean. The batch must let the group's resource check decide, and still stop
// when nothing verified the scene.
test('a verified-clean failure continues the batch while an unverified one aborts it', async t => {
  const record = await batchHarness(t);
  record.outcomes = { 'experiment-0': { outcome: 'infra_error', safeToContinue: false } };
  const verified = [];
  const continued = await record.runLiveBatch(rowsFor(), { timeoutMs: 300,
    canContinueAfterFailure: async report => { verified.push(report.runId); return true; } });
  assert.deepEqual(verified, ['experiment-0']);
  assert.equal(continued.reports.length, 3, 'the group verified the scene and may continue');
  assert.equal(continued.reports[0].safeToContinue, false, 'the report verdict itself is unchanged');

  const unverifiedRecord = await batchHarness(t);
  unverifiedRecord.outcomes = { 'experiment-0': { outcome: 'infra_error', safeToContinue: false } };
  const aborted = await unverifiedRecord.runLiveBatch(rowsFor(), { timeoutMs: 300,
    canContinueAfterFailure: async () => false });
  assert.equal(aborted.reports.length, 1, 'a failed resource check must stop the batch');
});