import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createGroupState, executeExperimentGroup, readGroupState } from '../src/experiment-group.js';
import { jsonDigest } from '../src/experiment-spec.js';

const tmpFile = async () => path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'resume-')), 'state.json');
const config = { taskEngineVersion: 'v2', maxModelCalls: 10 };
const row = { id: 'seed-01', taskId: '07_iron_pickaxe', agent: 'task-engine', config, configSha256: jsonDigest(config) };
const group = { name: 'g', execution: { concurrency: 1, onFailure: 'continue', observerMode: false } };

async function writeManifest(dir, commit) {
  const file = path.join(dir, 'manifest.json');
  await fs.writeFile(file, JSON.stringify({ schema: 1, kind: 'checkpoint-pair', commit, consumedMs: 5000,
    worldHash: 'h', worldArchive: 'a', levelName: 'world', agentCheckpoint: { schema: 1 } }));
  return file;
}

function fakeRun(captured) {
  return async (rows, opts) => {
    for (const r of rows) {
      captured.push(r);
      await opts.beforeRun(r, 0);
      await opts.afterRun({ outcome: 'success', safeToContinue: true,
        diagnostics: { checkpoints: { latest: 'ckpt-new' } } }, r, { report: 'r' });
    }
    return { status: 'completed' };
  };
}

test('resume converts an interrupted job with a checkpoint into a restore pending job', async () => {
  const file = await tmpFile();
  const dir = path.dirname(file);
  await createGroupState(file, { group, rows: [row] }, { commit: 'commit-A' });
  const manifestPath = await writeManifest(dir, 'commit-A');
  const state = await readGroupState(file);
  state.jobs[0].status = 'running'; state.jobs[0].checkpoint = manifestPath;
  await fs.writeFile(file, JSON.stringify(state));
  const captured = [];
  await executeExperimentGroup(file, { runLiveBatch: fakeRun(captured), settleQueueResources: async () => ({ ready: true }) });
  assert.equal(captured.length, 1);
  assert.equal(captured[0].restore.manifestPath, manifestPath);
  assert.equal(captured[0].restore.consumedMs, 5000);
  const after = await readGroupState(file);
  assert.equal(after.jobs[0].status, 'completed');
  assert.equal(after.jobs[0].checkpoint, 'ckpt-new');
  await fs.rm(dir, { recursive: true, force: true });
});

test('resume still requires review for an interrupted job without a checkpoint', async () => {
  const file = await tmpFile();
  await createGroupState(file, { group, rows: [row] }, { commit: 'commit-A' });
  const state = await readGroupState(file);
  state.jobs[0].status = 'running';
  await fs.writeFile(file, JSON.stringify(state));
  await assert.rejects(executeExperimentGroup(file, { runLiveBatch: fakeRun([]), settleQueueResources: async () => ({ ready: true }) }),
    /interrupted_job_requires_review/);
  await fs.rm(path.dirname(file), { recursive: true, force: true });
});

test('resume refuses a checkpoint from a different commit', async () => {
  const file = await tmpFile();
  const dir = path.dirname(file);
  await createGroupState(file, { group, rows: [row] }, { commit: 'commit-A' });
  const manifestPath = await writeManifest(dir, 'commit-B');
  const state = await readGroupState(file);
  state.jobs[0].status = 'running'; state.jobs[0].checkpoint = manifestPath;
  await fs.writeFile(file, JSON.stringify(state));
  await assert.rejects(executeExperimentGroup(file, { runLiveBatch: fakeRun([]), settleQueueResources: async () => ({ ready: true }) }),
    /checkpoint_commit_mismatch/);
  await fs.rm(dir, { recursive: true, force: true });
});

test('onCheckpoint records the latest checkpoint into state during the run', async () => {
  const file = await tmpFile();
  await createGroupState(file, { group, rows: [row] }, { commit: 'commit-A' });
  const seen = [];
  await executeExperimentGroup(file, {
    runLiveBatch: async (rows, opts) => {
      for (const r of rows) {
        await opts.beforeRun(r, 0);
        await opts.onCheckpoint(r, 'ckpt-1');
        seen.push((await readGroupState(file)).jobs[0].checkpoint);
        await opts.onCheckpoint(r, 'ckpt-2');
        await opts.afterRun({ outcome: 'success', safeToContinue: true, diagnostics: { checkpoints: { latest: 'ckpt-2' } } }, r, { report: 'r' });
      }
      return { status: 'completed' };
    },
    settleQueueResources: async () => ({ ready: true }),
  });
  assert.deepEqual(seen, ['ckpt-1']);
  assert.equal((await readGroupState(file)).jobs[0].checkpoint, 'ckpt-2');
  await fs.rm(path.dirname(file), { recursive: true, force: true });
});