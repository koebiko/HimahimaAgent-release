import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { jsonDigest } from './experiment-spec.js';

const timestamp = () => new Date().toISOString();
function processAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}
async function acquireCoordinator(file) {
  const lockFile = file + '.lock';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await fs.open(lockFile, 'wx', 0o600);
      try { await handle.writeFile(JSON.stringify({ pid: process.pid, token: randomUUID(), createdAt: timestamp() })); }
      catch (error) { await handle.close(); await fs.unlink(lockFile); throw error; }
      return handle;
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
    let contents, owner;
    try { contents = await fs.readFile(lockFile, 'utf8'); owner = JSON.parse(contents); }
    catch { throw new Error('group_busy'); }
    if (!Number.isSafeInteger(owner.pid) || owner.pid < 1 || !owner.token || processAlive(owner.pid)) throw new Error('group_busy');
    // Only one reclaimer may unlink the dead owner's lock; never remove a new owner's file.
    let reclaim;
    try { reclaim = await fs.open(lockFile + '.reclaim', 'wx', 0o600); }
    catch { throw new Error('group_busy'); }
    try {
      if (await fs.readFile(lockFile, 'utf8') !== contents || processAlive(owner.pid)) throw new Error('group_busy');
      await fs.unlink(lockFile);
    } finally { await reclaim.close(); await fs.unlink(lockFile + '.reclaim'); }
  }
  throw new Error('group_busy');
}
async function atomicWrite(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
    await fs.rename(temporary, file);
  } finally { await fs.rm(temporary, { force: true }); }
}

export async function createGroupState(file, resolved, { commit = null, environmentSha256 = null } = {}) {
  await fs.mkdir(path.dirname(path.resolve(file)), { recursive: true });
  const state = { schema: 1, name: resolved.group.name, commit, environmentSha256,
    createdAt: timestamp(), status: 'pending', group: resolved.group, specSha256: jsonDigest(resolved.group),
    jobs: resolved.rows.map(row => {
      const saved = JSON.parse(JSON.stringify(row));
      return { id: row.id, row: saved, rowSha256: jsonDigest(saved), status: 'pending' };
    }) };
  // wx prevents a second coordinator from replacing an existing group's history.
  try { await fs.writeFile(file, JSON.stringify(state, null, 2), { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code === 'EEXIST') throw new Error('group_already_exists'); throw error; }
  return state;
}

export async function readGroupState(file) {
  const state = JSON.parse(await fs.readFile(file, 'utf8'));
  if (state.schema !== 1 || !Array.isArray(state.jobs) || !state.group) throw new Error('invalid_group_state');
  return state;
}

export function groupSummary(state) {
  const count = predicate => state.jobs.filter(predicate).length;
  return { name: state.name, commit: state.commit, status: state.status, total: state.jobs.length,
    completed: count(job => job.status === 'completed'), pending: count(job => job.status === 'pending'),
    succeeded: count(job => job.outcome === 'success'), failed: count(job => job.outcome && job.outcome !== 'success'),
    ...(state.error ? { error: state.error } : {}),
    jobs: state.jobs.map(({ id, status, outcome, result }) => ({ id, status, outcome, report: result?.report })) };
}

/** Dependencies may be injected to test queue persistence without starting a world/model. */
export async function executeExperimentGroup(file, dependencies = {}) {
  const lock = await acquireCoordinator(file);
  try {
    const state = await readGroupState(file);
    const interrupted = state.jobs.filter(job => job.status === 'running');
    if (interrupted.some(job => !job.checkpoint)) throw new Error('interrupted_job_requires_review');
    for (const job of interrupted) {
      const manifest = JSON.parse(await fs.readFile(job.checkpoint, 'utf8'));
      if (manifest.commit && state.commit && manifest.commit !== state.commit) throw new Error('checkpoint_commit_mismatch');
      job.status = 'pending';
      job.restore = { consumedMs: manifest.consumedMs, manifestPath: job.checkpoint };
    }
    if (jsonDigest(state.group) !== state.specSha256) throw new Error('group_spec_changed');
    for (const job of state.jobs) {
      if (jsonDigest(job.row.config) !== job.row.configSha256) throw new Error('group_config_changed');
      if (job.id !== job.row.id || jsonDigest(job.row) !== job.rowSha256) throw new Error('group_execution_changed');
    }
    if (dependencies.verifyIdentity) await dependencies.verifyIdentity(state);
    const settle = dependencies.settleQueueResources ?? (await import('./queue-health.js')).settleQueueResources;
    const run = dependencies.runLiveBatch ?? (await import('./live-batch.js')).runLiveBatch;
    const externalOnly = state.jobs.length > 0 && state.jobs.every(job => Boolean(job.row?.config?.externalApi));
    if (state.status !== 'blocked' && !state.jobs.some(job => job.status === 'pending' || job.status === 'blocked')) return groupSummary(state);
    state.resourceCheck = await settle({ externalOnly, timeoutMs: 0 });
    if (!state.resourceCheck.ready) {
      state.status = 'blocked'; state.error = 'queue_resources_not_released'; await atomicWrite(file, state);
      throw new Error('queue_resources_not_released');
    }
    // A blocked verdict is already a recorded failed trial; resume advances, never retries it.
    for (const job of state.jobs) if (job.status === 'blocked') job.status = 'completed';
    const retryInfra = state.group.execution.retryInfra ?? 0;
    const stop = new AbortController();
    state.status = 'running'; delete state.error; state.startedAt ??= timestamp();
    await atomicWrite(file, state);
    try {
      // An infra_error is an environment failure, not a result: with retryInfra the job goes back
      // to pending and the batch runs another round. Timeouts and unverified verdicts never retry.
      for (let round = 0; round <= retryInfra; round++) {
        const pending = state.jobs.filter(job => job.status === 'pending');
        if (!pending.length) break;
        await run(pending.map(job => job.restore ? { ...job.row, restore: job.restore } : job.row), { concurrency: state.group.execution.concurrency,
        observerMode: state.group.execution.observerMode,
        signal: stop.signal,
        // The batch aborts on safeToContinue=false before afterRun can verify the
        // scene. Verify the real resource state first; only a genuinely leaked
        // world (f13fe302 killed the server but released everything) stops the group.
        async canContinueAfterFailure(report) {
          if (report.safeToContinue !== false || state.group.execution.onFailure !== 'continue') return false;
          report.resourceCheck = await settle({ externalOnly, timeoutMs: 30000 });
          return report.resourceCheck.ready === true;
        },
        async beforeRun(row, slot) {
          if (dependencies.verifyIdentity) await dependencies.verifyIdentity(state);
          const job = state.jobs.find(entry => entry.id === row.id);
          job.status = 'running'; job.slot = slot; job.startedAt = timestamp();
          await atomicWrite(file, state);
        },
        async onStarted(row, server) {
          const job = state.jobs.find(entry => entry.id === row.id);
          job.server = server;
          await atomicWrite(file, state);
        },
        async onCheckpoint(row, checkpointPath) {
          const job = state.jobs.find(entry => entry.id === row.id);
          if (job) { job.checkpoint = checkpointPath; await atomicWrite(file, state); }
        },
        async afterRun(report, row, event) {
          const job = state.jobs.find(entry => entry.id === row.id);
          job.outcome = report.outcome; job.safeToContinue = report.safeToContinue === true;
          job.checkpoint = report.diagnostics?.checkpoints?.latest ?? job.checkpoint;
          job.result = event; job.finishedAt = timestamp();
          if (job.safeToContinue) {
            job.status = 'completed';
          } else {
            const check = report.resourceCheck ?? await settle({ externalOnly, timeoutMs: 30000 });
            report.resourceCheck = check;
            job.resourceCheck = check;
            job.status = check.ready === true ? 'completed' : 'blocked';
            if (job.status === 'blocked') stop.abort('unsafe_cleanup');
          }
          if (job.status === 'completed' && report.outcome === 'infra_error'
            && (job.infraRetries ?? 0) < retryInfra) {
            job.infraRetries = (job.infraRetries ?? 0) + 1;
            job.infraOutcomes = [...(job.infraOutcomes ?? []), { outcome: report.outcome, reason: report.reason ?? null }];
            job.status = 'pending';
            delete job.outcome;
          }
          if (job.status === 'completed' && report.outcome !== 'success'
            && state.group.execution.onFailure === 'stop') stop.abort('experiment_failed');
          await atomicWrite(file, state);
        },
      });
        if (!state.jobs.some(job => job.status === 'pending')) break;
      }
      state.resourceCheck = await settle({ externalOnly });
      const unfinished = state.jobs.some(job => job.status !== 'completed');
      state.status = !state.resourceCheck.ready || state.jobs.some(job => ['blocked', 'running'].includes(job.status)) ? 'blocked'
        : unfinished ? 'stopped' : state.jobs.some(job => job.outcome !== 'success') ? 'failed' : 'completed';
      if (!unfinished) state.finishedAt = timestamp();
      await atomicWrite(file, state);
      return groupSummary(state);
    } catch (error) {
      state.status = 'blocked'; state.error = error.code || error.message;
      await atomicWrite(file, state);
      throw error;
    }
  } finally { await lock.close(); await fs.unlink(file + '.lock'); }
}
