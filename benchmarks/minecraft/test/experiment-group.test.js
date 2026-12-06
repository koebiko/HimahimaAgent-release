import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createGroupState, executeExperimentGroup, groupSummary, readGroupState } from '../src/experiment-group.js';
import { createHash } from 'node:crypto';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'experiment-state-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const config = { maxModelCalls: 2 };
  const resolved = { group: { schema: 1, name: 'group', execution: { concurrency: 1, onFailure: 'continue' } },
    rows: ['a', 'b', 'c'].map(id => ({ id, taskId: '07_iron_pickaxe', agent: 'task-engine', instance: 'default',
      repeat: 0, timeoutMs: 100, config, configSha256: digest(config) })) };
  const stateFile = path.join(directory, 'state.json');
  return { stateFile, resolved, state: await createGroupState(stateFile, resolved, { commit: 'a'.repeat(40) }) };
}
const ready = async () => ({ ready: true });
const fakeBatch = (outcomes, seen) => async (rows, options) => {
  for (const row of rows) {
    if (options.signal.aborted) break;
    await options.beforeRun(row, { index: 0 }); seen.push(row.id);
    const report = { outcome: outcomes[row.id] || 'success', safeToContinue: outcomes[row.id] !== 'unsafe', runId: row.id };
    await options.afterRun(report, row, { report: `/reports/${row.id}.json.gz` });
  }
  return { reports: [] };
};

test('persists each verdict, continues task failures and never overwrites an existing group', async t => {
  const { stateFile, resolved } = await fixture(t), seen = [];
  await executeExperimentGroup(stateFile, { runLiveBatch: fakeBatch({ a: 'timeout' }, seen), settleQueueResources: ready });
  const saved = await readGroupState(stateFile);
  assert.deepEqual(seen, ['a', 'b', 'c']);
  assert.equal(saved.status, 'failed');
  assert.equal(groupSummary(saved).completed, 3);
  assert.equal(groupSummary(saved).succeeded, 2);
  await assert.rejects(createGroupState(stateFile, resolved, {}), /group_already_exists/);
});

test('stop policy leaves pending experiments and resume does not replay completed failures', async t => {
  const { stateFile, state } = await fixture(t), seen = [];
  state.group.execution.onFailure = 'stop';
  state.specSha256 = digest(state.group);
  await fs.writeFile(stateFile, JSON.stringify(state));
  await executeExperimentGroup(stateFile, { runLiveBatch: fakeBatch({ a: 'timeout' }, seen), settleQueueResources: ready });
  assert.deepEqual(seen, ['a']);
  assert.equal((await readGroupState(stateFile)).jobs[1].status, 'pending');
  await executeExperimentGroup(stateFile, { runLiveBatch: fakeBatch({}, seen), settleQueueResources: ready });
  assert.deepEqual(seen, ['a', 'b', 'c']);
  assert.equal((await readGroupState(stateFile)).status, 'failed');
});

// f13fe302: the killed server left cleanupError=stop_failed, so the first trial
// reported safeToContinue=false. The group blocked although close() released
// every process within 1.5 s and the resource check was clean.
test('a finalized unsafe trial with released resources does not block the group', async t => {
  const { stateFile } = await fixture(t), seen = [];
  await executeExperimentGroup(stateFile, { runLiveBatch: fakeBatch({ a: 'unsafe' }, seen), settleQueueResources: ready });
  const saved = await readGroupState(stateFile);
  assert.deepEqual(seen, ['a', 'b', 'c'], 'a cleaned unsafe trial must not stop later experiments');
  assert.equal(saved.jobs[0].status, 'completed');
  assert.equal(saved.jobs[0].safeToContinue, false);
  assert.deepEqual(saved.jobs[0].resourceCheck, { ready: true });
  assert.equal(saved.status, 'failed');
});

test('an unsafe trial with leaked resources blocks the group until a clean resume', async t => {
  const { stateFile } = await fixture(t), seen = [];
  let checks = 0;
  await executeExperimentGroup(stateFile, { runLiveBatch: fakeBatch({ a: 'unsafe' }, seen),
    settleQueueResources: async () => ({ ready: ++checks === 2 ? false : true, reason: checks === 2 ? 'port_occupied' : undefined }) });
  let saved = await readGroupState(stateFile);
  assert.deepEqual(seen, ['a'], 'a leaked world must stop the group');
  assert.equal(saved.jobs[0].status, 'blocked');
  assert.deepEqual(saved.jobs[0].resourceCheck, { ready: false, reason: 'port_occupied' });
  assert.equal(saved.status, 'blocked');
  await assert.rejects(executeExperimentGroup(stateFile, { runLiveBatch: fakeBatch({}, seen),
    settleQueueResources: async () => ({ ready: false, reason: 'port_occupied' }) }), /queue_resources_not_released/);
  assert.deepEqual(seen, ['a']);
  await executeExperimentGroup(stateFile, { runLiveBatch: fakeBatch({}, seen), settleQueueResources: ready });
  saved = await readGroupState(stateFile);
  assert.deepEqual(seen, ['a', 'b', 'c']);
  assert.equal(saved.jobs[0].status, 'completed');
  assert.equal(saved.status, 'failed');
});

test('refuses interrupted active trials, changed saved config and concurrent coordinators', async t => {
  const { stateFile, state } = await fixture(t);
  state.jobs[0].status = 'running'; await fs.writeFile(stateFile, JSON.stringify(state));
  await assert.rejects(executeExperimentGroup(stateFile, { settleQueueResources: ready }), /interrupted_job_requires_review/);
  state.jobs[0].status = 'pending'; state.jobs[0].row.config.maxModelCalls = 99;
  await fs.writeFile(stateFile, JSON.stringify(state));
  await assert.rejects(executeExperimentGroup(stateFile, { settleQueueResources: ready }), /group_config_changed/);
  await fs.writeFile(stateFile + '.lock', 'locked');
  await assert.rejects(executeExperimentGroup(stateFile, { settleQueueResources: ready }), /group_busy/);
});

test('resource cleanup failure after final verdict can be recovered without replaying a trial', async t => {
  const { stateFile } = await fixture(t), seen = [];
  let checks = 0;
  await executeExperimentGroup(stateFile, { runLiveBatch: fakeBatch({}, seen),
    settleQueueResources: async () => ({ ready: ++checks === 1 }) });
  assert.equal((await readGroupState(stateFile)).status, 'blocked');
  await executeExperimentGroup(stateFile, { runLiveBatch: fakeBatch({}, seen), settleQueueResources: ready });
  assert.deepEqual(seen, ['a', 'b', 'c']);
  assert.equal((await readGroupState(stateFile)).status, 'completed');
});

test('restored queue rejects changed task parameters even when config hash is unchanged', async t => {
  const { stateFile, state } = await fixture(t);
  state.jobs[0].row.timeoutMs = 999;
  await fs.writeFile(stateFile, JSON.stringify(state));
  await assert.rejects(executeExperimentGroup(stateFile, { settleQueueResources: ready }), /group_execution_changed/);
});

test('reclaims dead coordinator lock but never silently repeats an interrupted game', async t => {
  const { stateFile, state } = await fixture(t);
  state.jobs[0].status = 'running';
  await fs.writeFile(stateFile, JSON.stringify(state));
  await fs.writeFile(stateFile + '.lock', JSON.stringify({ pid: 2147483647, token: 'dead-owner' }));
  await assert.rejects(executeExperimentGroup(stateFile, { settleQueueResources: ready }), /interrupted_job_requires_review/);
  await assert.rejects(fs.access(stateFile + '.lock'), { code: 'ENOENT' });
  assert.equal((await readGroupState(stateFile)).jobs[0].status, 'running');
});
// An infra_error is an environment failure: with retryInfra the job runs again, while a timeout
// is a result and must never be replayed.
test('retryInfra replays only infrastructure failures and bounds the retries', async t => {
  const { stateFile, state } = await fixture(t), seen = [];
  state.group.execution.retryInfra = 1;
  state.specSha256 = digest(state.group);
  await fs.writeFile(stateFile, JSON.stringify(state));
  let round = 0;
  const batch = async (rows, options) => {
    round += 1;
    for (const row of rows) {
      await options.beforeRun(row, { index: 0 });
      seen.push(`${row.id}:${round}`);
      // `a` fails on infrastructure in the first round only; `b` always times out.
      const outcome = row.id === 'a' && round === 1 ? 'infra_error' : row.id === 'b' ? 'timeout' : 'success';
      await options.afterRun({ outcome, safeToContinue: true, runId: row.id }, row, { report: `/reports/${row.id}.json.gz` });
    }
    return { reports: [] };
  };
  await executeExperimentGroup(stateFile, { runLiveBatch: batch, settleQueueResources: ready });
  const saved = await readGroupState(stateFile);
  assert.deepEqual(seen, ['a:1', 'b:1', 'c:1', 'a:2']);
  assert.equal(saved.jobs[0].infraRetries, 1);
  assert.equal(saved.jobs[0].outcome, 'success');
  assert.equal(saved.jobs[1].outcome, 'timeout');
  assert.equal(saved.jobs[1].infraRetries, undefined);
  assert.equal(saved.status, 'failed');
});

test('an infrastructure failure exhausts its retries and stays a failure', async t => {
  const { stateFile, state } = await fixture(t), seen = [];
  state.group.execution.retryInfra = 1;
  state.specSha256 = digest(state.group);
  await fs.writeFile(stateFile, JSON.stringify(state));
  await executeExperimentGroup(stateFile, { runLiveBatch: fakeBatch({ a: 'infra_error' }, seen), settleQueueResources: ready });
  const saved = await readGroupState(stateFile);
  assert.deepEqual(seen, ['a', 'b', 'c', 'a']);
  assert.equal(saved.jobs[0].outcome, 'infra_error');
  assert.equal(saved.jobs[0].infraRetries, 1);
  assert.equal(saved.status, 'failed');
});
