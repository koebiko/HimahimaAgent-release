import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createJournal, reconcileWorker, reconcileWorkerFile } from '../src/journal.js';
import { stopWorkerWithFinalSnapshot } from '../src/processes.js';
import { startGateway } from '../src/gateway.js';
import { captureInitialWorld, restoreInitialWorld } from '../src/initial-world.js';
import { manifest, compareManifests } from '../src/world.js';
import { executeRuntimeSkill } from '../../../cairn-fork/src/competition/adapter.js';

test('parent closes interrupted actions without inventing a returned result', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-recording-'));
  const file = path.join(directory, 'worker.jsonl');
  const record = createJournal(file, { runId: 'run', streamId: 'worker', originWallMs: Date.now() });
  record('model_request', { callId: 1, modelCallId: 'model-1', body: { messages: [] } });
  record('model_response', { callId: 1, modelCallId: 'model-1', response: {} });
  record('action_start', { actionId: 'a1', decisionId: 'd1', route: 'attack' });
  const closed = reconcileWorker(await fs.readFile(file, 'utf8'), { outcome: 'success' });
  assert.equal(closed.pending.length, 1);
  assert.equal(closed.pending[0].actionId, 'a1');
  assert.equal(closed.pending[0].status, 'interrupted_by_evaluator');
  assert.equal(closed.pending[0].result, undefined);
  const events = (await fs.readFile(file, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(events[0].runId, 'run');
  assert.equal(new Set(events.map(x => x.eventId)).size, events.length);
});

test('streaming reconciliation matches the in-memory reconciler and tolerates missing files', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-reconcile-'));
  const file = path.join(directory, 'model-io.jsonl');
  const record = createJournal(file, { runId: 'run', streamId: 'worker', originWallMs: Date.now() });
  record('model_request', { modelCallId: 'm1', body: {} });
  record('model_response', { modelCallId: 'm1' });
  record('action_start', { actionId: 'a1', decisionId: 'd1', route: 'attack' });
  record('client_request', { clientRequestId: 'c1' });
  record('decision_start', { decisionId: 'd2' });
  record('decision_end', { decisionId: 'd2' });
  await fs.appendFile(file, '{"type":"broken"\n');
  record('worker_end', { reason: 'deadline' });
  const raw = await fs.readFile(file, 'utf8');
  const streamed = await reconcileWorkerFile(file, { outcome: 'success' });
  assert.deepEqual(streamed, reconcileWorker(raw, { outcome: 'success' }));
  assert.equal(streamed.workerEnded, true);
  assert.equal(streamed.parseErrors, 1);
  assert.deepEqual(streamed.pending.map(entry => entry.startedType).sort(), ['action_start', 'client_request']);
  const empty = { workerEnded: false, parseErrors: 0, pending: [] };
  assert.deepEqual(await reconcileWorkerFile(path.join(directory, 'missing.jsonl'), { outcome: 'success' }), empty);
  assert.deepEqual(await reconcileWorkerFile(null, { outcome: 'success' }), empty);
});

test('final snapshot keeps the caller reconciliation instead of re-reading the journal', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-stop-'));
  const journalFile = path.join(directory, 'model-io.jsonl');
  await fs.writeFile(journalFile, `${JSON.stringify({ type: 'action_start', actionId: 'stale', eventId: 'e1' })}\n`);
  const reportPath = path.join(directory, 'agent-report.json');
  await fs.writeFile(reportPath, JSON.stringify({ journalFile, requests: [] }));
  const unresolvedOperations = [{ actionId: 'a1', startedType: 'action_start',
    status: 'interrupted_by_evaluator', reason: 'success' }];
  const worker = {
    async requestFinalSnapshot(request) {
      return { type: 'final_snapshot_ack', requestId: request.requestId, ok: true,
        snapshot: { finished: true, outcome: 'success', journalFile } };
    },
    async stop() { return true; },
  };
  const stopped = await stopWorkerWithFinalSnapshot({ worker, reportPath, outcome: 'success', reason: 'deadline',
    unresolvedOperations });
  assert.equal(stopped.acknowledged, true);
  assert.deepEqual(stopped.report.unresolvedOperations, unresolvedOperations);
  const written = JSON.parse(await fs.readFile(reportPath, 'utf8'));
  assert.deepEqual(written.unresolvedOperations, unresolvedOperations);
});

test('initial world archive restores exact bytes and skill tracing persists failure and memory', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-world-recording-'));
  const world = path.join(directory, 'world');
  await fs.mkdir(path.join(world, 'region'), { recursive: true });
  await fs.writeFile(path.join(world, 'level.dat'), Buffer.from([0, 255, 4, 9]));
  await fs.writeFile(path.join(world, 'session.lock'), 'runtime-lock-is-not-game-state');
  await fs.writeFile(path.join(world, 'region/r.0.0.mca'), 'region-data');
  const captureTimes = { freezeCompletedAt: 'freeze-done', saveOffCompletedAt: 'save-off-done', flushCompletedAt: 'flush-done' };
  const captured = await captureInitialWorld(world, directory, captureTimes);
  for (const [key, value] of Object.entries(captureTimes)) assert.equal(captured[key], value);
  const reused = await captureInitialWorld(world, directory, captureTimes);
  assert.equal(reused.reused, true);
  assert.equal(await restoreInitialWorld(captured.file, path.join(directory, 'restored'), captured.worldHash), captured.worldHash);
  const archivedManifest = await manifest(path.join(directory, 'restored'), { exclude: ['session.lock'] });
  assert.deepEqual(archivedManifest.map(({ path: filePath, size, sha256 }) => ({ path: filePath, size, sha256 })),
    captured.beforeManifest.map(({ path: filePath, size, sha256 }) => ({ path: filePath, size, sha256 })));
  await assert.rejects(fs.access(path.join(directory, 'restored/session.lock')), { code: 'ENOENT' });
  const entries = [];
  const trace = (type, data) => entries.push({ type, ...data });
  const state = { ownedWorkstations: new Map([['furnace', [1, 2, 3]]]) };
  const result = await executeRuntimeSkill({ logout: async () => { throw Object.assign(new Error('offline'), { code: 'disconnect_failed' }); } },
    { skill: 'logout', params: { reason: 'test' } }, { state, trace });
  assert.equal(result.ok, false);
  assert.equal(entries[0].type, 'skill_start');
  assert.equal(entries[1].type, 'skill_error');
  assert.equal(entries[0].skillId, entries[1].skillId);
  assert.equal(entries[1].error.code, 'disconnect_failed');
  assert(entries[1].memoryAfter.ownedWorkstations instanceof Map);
});

test('world manifests report file additions, content edits, and mtime-only changes', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-manifest-'));
  const world = path.join(directory, 'world');
  await fs.mkdir(world);
  await fs.writeFile(path.join(world, 'same.txt'), 'same');
  await fs.writeFile(path.join(world, 'edit.txt'), 'before');
  const before = await manifest(world);
  await new Promise(resolve => setTimeout(resolve, 20));
  await fs.utimes(path.join(world, 'same.txt'), new Date(), new Date(Date.now() + 1000));
  await fs.writeFile(path.join(world, 'edit.txt'), 'after');
  await fs.writeFile(path.join(world, 'added.txt'), 'new');
  const changes = compareManifests(before, await manifest(world));
  assert.deepEqual(changes.added.map(file => file.path), ['added.txt']);
  assert.deepEqual(changes.contentChanged.map(file => file.path), ['edit.txt']);
  assert.deepEqual(changes.mtimeChanged.map(file => file.path), ['same.txt']);
});

test('unstable world capture leaves a traceable temporary archive and file diff', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-world-unstable-'));
  const world = path.join(directory, 'world');
  await fs.mkdir(world);
  await fs.writeFile(path.join(world, 'level.dat'), 'first');
  let attempts = 0;
  await assert.rejects(captureInitialWorld(world, directory, { retries: 0, beforeVerify: async () => {
    attempts++;
    await fs.writeFile(path.join(world, 'level.dat'), 'changed');
  } }), error => {
    assert.equal(error.code, 'initial_world_changed');
    assert.equal(error.archiveStatus, 'temporary');
    assert.equal(error.changes.contentChanged[0].path, 'level.dat');
    return true;
  });
  const archives = await fs.readdir(path.join(directory, 'initial-worlds'));
  assert.equal(attempts, 1);
  assert.equal(archives.filter(name => name.endsWith('.tmp')).length, 1);
});

test('retry keeps failed archive sidecars and mtime-only changes remain valid', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-world-retry-'));
  const world = path.join(directory, 'world');
  await fs.mkdir(world);
  await fs.writeFile(path.join(world, 'level.dat'), 'stable');
  let attempts = 0;
  const captured = await captureInitialWorld(world, directory, { retries: 1, beforeVerify: async () => {
    attempts++;
    if (attempts === 1) await fs.writeFile(path.join(world, 'level.dat'), 'changed');
  } });
  const files = await fs.readdir(path.join(directory, 'initial-worlds'));
  assert.equal(attempts, 2);
  assert.equal(files.filter(name => name.endsWith('.tmp')).length, 1);
  assert(files.includes(path.basename(captured.file)));

  const mtimeOnly = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-world-mtime-'));
  const mtimeWorld = path.join(mtimeOnly, 'world');
  await fs.mkdir(mtimeWorld);
  await fs.writeFile(path.join(mtimeWorld, 'same.dat'), 'same bytes');
  const mtimeCapture = await captureInitialWorld(mtimeWorld, mtimeOnly, { retries: 0, beforeVerify: async () => {
    const changedTime = new Date(Date.now() + 5000);
    await fs.utimes(path.join(mtimeWorld, 'same.dat'), changedTime, changedTime);
  } });
  assert.deepEqual(mtimeCapture.changes.contentChanged, []);
  assert.deepEqual(mtimeCapture.changes.mtimeChanged.map(file => file.path), ['same.dat']);
});

test('archive and before manifest use the same bytes when a file changes and changes back during capture', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-world-aba-'));
  const world = path.join(directory, 'world');
  await fs.mkdir(world);
  await fs.writeFile(path.join(world, 'a.dat'), 'a');
  await fs.writeFile(path.join(world, 'b.dat'), 'original');
  let mutated = false;
  await assert.rejects(captureInitialWorld(world, directory, { retries: 0, afterFileRead: async filePath => {
    if (filePath === 'a.dat' && !mutated) {
      mutated = true;
      await fs.writeFile(path.join(world, 'b.dat'), 'intermediate');
    } else if (filePath === 'b.dat') {
      await fs.writeFile(path.join(world, 'b.dat'), 'original');
    }
  } }), error => {
    assert.equal(error.code, 'initial_world_changed');
    assert.equal(error.changes.contentChanged[0].path, 'b.dat');
    return true;
  });
});

test('gateway records full server errors and correlates completed calls after fencing', async () => {
  const records = [];
  let release;
  const gate = await startGateway({ runId: 'run', budgetMs: 1000, elapsed: () => 5, observeEvents: false,
    record: (type, data) => records.push({ type, ...data }),
    call: async route => {
      if (route === 'dig') throw Object.assign(new Error('failed'), { code: 'dig_failed', details: { pos: [1, 2, 3] } });
      return new Promise(resolve => { release = () => resolve({ resultWasProduced: true }); });
    } });
  try {
    await fetch(gate.url + '/dig', { method: 'POST', headers: { 'content-type': 'application/json',
      'x-benchmark-trace': JSON.stringify({ actionId: 'a1', decisionId: 'd1' }) }, body: JSON.stringify({ pos: [1, 2, 3] }) });
    const failed = records.find(x => x.type === 'api_error');
    assert.deepEqual(failed.error.details, { pos: [1, 2, 3] });
    assert.equal(failed.actionId, 'a1');
    assert.deepEqual(records.find(x => x.type === 'api_request').body, { pos: [1, 2, 3] });
    const request = fetch(gate.url + '/attack', { method: 'POST', body: '{}' });
    while (!release) await new Promise(resolve => setTimeout(resolve, 1));
    gate.fence(); release(); await request;
    assert.equal(records.find(x => x.type === 'api_response').result.resultWasProduced, true);
  } finally { await gate.close(); }
});
