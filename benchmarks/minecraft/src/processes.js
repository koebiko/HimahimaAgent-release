import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { registerResourceLockChildSync, unregisterResourceLockChildSync } from '../../../cairn-fork/scripts/resource-lock.js';
import { reconcileWorkerFile } from './journal.js';

async function readJsonReport(reportPath) {
  try { return JSON.parse(await fs.readFile(reportPath, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function writeJsonAtomically(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(value), { encoding: 'utf8', mode: 0o600 });
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

function snapshotFromAcknowledgement(acknowledgement, requestId) {
  if (!acknowledgement || acknowledgement.requestId !== requestId) return null;
  const snapshot = acknowledgement.snapshot ?? acknowledgement.finalSnapshot ?? acknowledgement.report;
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return null;
  if (acknowledgement.type && !['final_snapshot', 'final_snapshot_ack', 'snapshot'].includes(acknowledgement.type)) return null;
  if (acknowledgement.accepted === false || acknowledgement.ok === false) return null;
  if (acknowledgement.type && acknowledgement.accepted !== true && acknowledgement.ok !== true) return null;
  return snapshot;
}

async function boundedProtocolRequest(worker, request, timeoutMs) {
  const requestMethod = worker?.requestFinalSnapshot || worker?.requestSnapshot || worker?.requestStop || worker?.request;
  if (typeof requestMethod !== 'function') return null;
  let timer;
  try {
    const acknowledgement = await Promise.race([
      Promise.resolve().then(() => requestMethod.call(worker, request, { timeoutMs })),
      new Promise(resolve => { timer = setTimeout(() => resolve(null), timeoutMs); }),
    ]);
    const acknowledged = snapshotFromAcknowledgement(acknowledgement, request.requestId);
    if (acknowledged) return acknowledged;
    if (acknowledgement?.requestId === request.requestId && acknowledgement.snapshotWritten === true) {
      const report = await readJsonReport(worker.reportPath);
      if (report?.stopRequestId === request.requestId
        || report?.stopAcknowledgment?.requestId === request.requestId) return report;
    }
    return null;
  } catch { return null; }
  finally { clearTimeout(timer); }
}

function mergeSnapshotReport(previous, snapshot, { outcome, reason, unresolvedOperations } = {}) {
  const merged = { ...(previous || {}), ...snapshot };
  // Preserve every persisted model call while allowing the final snapshot to
  // supply newer metrics for a call already present in the report.
  const requests = new Map();
  for (const request of [...(previous?.requests || []), ...(snapshot.requests || [])]) {
    const key = request.callId === undefined ? JSON.stringify(request) : `call:${request.callId}`;
    const prior = requests.get(key);
    requests.set(key, prior ? { ...prior, ...request, metrics: request.metrics ?? prior.metrics } : request);
  }
  if (requests.size || previous?.requests || snapshot.requests) merged.requests = [...requests.values()];
  const unresolved = [
    ...(Array.isArray(previous?.unresolvedOperations) ? previous.unresolvedOperations : []),
    ...(Array.isArray(snapshot.unresolvedOperations) ? snapshot.unresolvedOperations : []),
    ...(Array.isArray(unresolvedOperations) ? unresolvedOperations : []),
  ];
  if (unresolved.length) merged.unresolvedOperations = [...new Map(unresolved.map(entry => [
    entry?.id ?? entry?.operationId ?? entry?.startedEventId ?? JSON.stringify(entry), entry,
  ])).values()];
  // Evaluator metadata stays separate from the controller's result/status fields.
  merged.evaluatorOutcome = outcome;
  if (reason !== undefined) merged.stopReason = reason;
  return merged;
}

export function unresolvedWorkerOperations(runtime) {
  const operations = Array.isArray(runtime?.operations) ? runtime.operations : [];
  const resolved = new Set((Array.isArray(runtime?.reconciliations) ? runtime.reconciliations : [])
    .map(entry => entry?.operationId).filter(value => typeof value === 'string'));
  for (const receipt of Array.isArray(runtime?.receipts) ? runtime.receipts : []) {
    if (receipt?.status !== 'unknown' && receipt?.recovery !== 'reconcile_required') {
      if (typeof receipt?.operationId === 'string') resolved.add(receipt.operationId);
    }
  }
  return operations.filter(operation => typeof operation?.id === 'string' && !resolved.has(operation.id));
}

export async function stopWorkerWithFinalSnapshot({ worker, reportPath, outcome, reason, timeoutMs = 5000,
  unresolvedOperations } = {}) {
  if (!worker || !reportPath || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new Error('invalid_worker_snapshot_request');
  }
  timeoutMs = Math.min(30_000, Math.floor(timeoutMs));
  const requestId = `worker-final-snapshot-${randomUUID()}`;
  const request = { type: 'final_snapshot', id: requestId, requestId, outcome, reason };
  if (worker && typeof worker === 'object') worker.reportPath = reportPath;
  let snapshot = await boundedProtocolRequest(worker, request, timeoutMs);
  let acknowledged = snapshot !== null;
  let alreadyExited = false;

  // A completed process has a stable report to preserve even though it can no
  // longer receive a request. Live workers require a correlated acknowledgement.
  if (!acknowledged && worker.exited) {
    const completed = await readJsonReport(reportPath);
    if (completed?.finished === true) {
      snapshot = completed;
      acknowledged = true;
      alreadyExited = true;
    }
  }

  if (acknowledged) {
    const previous = await readJsonReport(reportPath);
    let unresolved = unresolvedOperations;
    const journalFile = snapshot.journalFile || previous?.journalFile;
    if (unresolved === undefined && journalFile) {
      unresolved = (await reconcileWorkerFile(journalFile, { outcome, reason })).pending;
    }
    const finalReport = mergeSnapshotReport(previous, snapshot, { outcome, reason, unresolvedOperations: unresolved });
    await writeJsonAtomically(reportPath, finalReport);
    if (!alreadyExited) {
      const exited = await worker.stop?.({ timeoutMs, force: false, waitOnly: true });
      if (exited === false) return { acknowledged: false, alreadyExited: false, requestId, report: finalReport };
    }
    return { acknowledged: true, alreadyExited, requestId, report: finalReport };
  }

  // Do not touch the report on timeout: its last atomic worker write remains
  // the evidence of model calls, metrics, and any partial controller result.
  if (typeof worker.forceStop === 'function') await worker.forceStop({ timeoutMs, requestId });
  else await worker.stop?.({ timeoutMs, force: true });
  return { acknowledged: false, alreadyExited: false, requestId };
}

export function startProcess(command, args, { cwd, env, input, lease, repositoryRoot, role }) {
  const spawnStart = performance.now();
  const protocolWorker = role === 'benchmark-agent';
  const child = spawn(command, args, { cwd, env, windowsHide: true,
    stdio: ['pipe', protocolWorker ? 'pipe' : 'ignore', 'ignore'] });
  // A worker can close stdin or exit between the writable check and the write;
  // swallow the stream 'error' event so EPIPE rejects the request instead of crashing the harness.
  child.stdin.on('error', () => {});
  const timings = { spawnMs: performance.now() - spawnStart, registrationMs: 0, shutdownWaitMs: 0, deregistrationMs: 0 };
  let error, exited = false;
  let snapshotAcknowledged = false;
  const processExited = new Promise(resolve => child.once('exit', resolve));
  child.once('error', value => { error = value; exited = true; });
  child.once('exit', () => { exited = true; });
  const snapshotRequests = new Map();
  if (protocolWorker) {
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      output += chunk;
      let newline;
      while ((newline = output.indexOf('\n')) !== -1) {
        const line = output.slice(0, newline).trim();
        output = output.slice(newline + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        const pending = snapshotRequests.get(message?.requestId);
        if (!pending) continue;
        snapshotRequests.delete(message.requestId);
        clearTimeout(pending.timer);
        if (snapshotFromAcknowledgement(message, message.requestId)) snapshotAcknowledged = true;
        pending.resolve(message);
      }
    });
    child.once('exit', () => {
      for (const [requestId, pending] of snapshotRequests) {
        clearTimeout(pending.timer);
        pending.reject(Object.assign(new Error('worker_exited_before_snapshot'), { requestId }));
      }
      snapshotRequests.clear();
    });
  }
  let registration;
  if (child.pid && lease) {
    const registrationStart = performance.now();
    try { registration = registerResourceLockChildSync(repositoryRoot, lease.metadata.owner, child.pid, { role }); }
    catch (failure) { child.kill(); throw failure; }
    finally { timings.registrationMs = performance.now() - registrationStart; }
  }
  if (input && protocolWorker) child.stdin.write(JSON.stringify(input) + '\n');
  else if (input) child.stdin.end(JSON.stringify(input));
  const handle = { child, timings,
    get exited() { return exited; },
    get error() { return error; },
    requestFinalSnapshot(request, { timeoutMs = 5000 } = {}) {
      if (!protocolWorker || exited || !child.stdin.writable || !request?.requestId) {
        return Promise.reject(new Error('worker_snapshot_unavailable'));
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          snapshotRequests.delete(request.requestId);
          resolve(null);
        }, timeoutMs);
        snapshotRequests.set(request.requestId, { resolve, reject, timer });
        try {
          child.stdin.write(JSON.stringify(request) + '\n', failure => {
            if (!failure) return;
            const pending = snapshotRequests.get(request.requestId);
            if (!pending) return;
            snapshotRequests.delete(request.requestId);
            clearTimeout(pending.timer);
            reject(failure);
          });
        } catch (failure) {
          snapshotRequests.delete(request.requestId);
          clearTimeout(timer);
          reject(failure);
        }
      });
    },
    requestStop(request, options = {}) {
      return handle.requestFinalSnapshot(request, options);
    },
    async forceStop({ timeoutMs = 5000 } = {}) {
      return handle.stop({ timeoutMs, force: true });
    },
    async stop({ gracefulCommand, timeoutMs = 5000, force, waitOnly = false } = {}) {
      const shouldForce = force ?? !snapshotAcknowledged;
      const stopStart = performance.now();
      if (!exited && gracefulCommand && child.stdin.writable) child.stdin.write(gracefulCommand + '\n');
      else if (!exited && !waitOnly && !snapshotAcknowledged) child.kill();
      const until = Date.now() + timeoutMs;
      while (!exited && Date.now() < until) await delay(50);
      if (!exited && shouldForce) child.kill('SIGKILL');
      else if (!exited && snapshotAcknowledged) child.kill('SIGTERM');
      const killUntil = Date.now() + 3000;
      while (shouldForce && !exited && Date.now() < killUntil) await delay(50);
      if (!exited && !shouldForce) {
        let timer;
        await Promise.race([processExited, new Promise(resolve => {
          timer = setTimeout(resolve, Math.max(0, killUntil - Date.now()));
        })]);
        clearTimeout(timer);
      }
      if (!exited) {
        if (!shouldForce) return false;
        throw new Error('child_did_not_stop');
      }
      timings.shutdownWaitMs += performance.now() - stopStart;
      if (registration) {
        const deregistrationStart = performance.now();
        unregisterResourceLockChildSync(repositoryRoot, lease.metadata.owner, registration.record.child);
        timings.deregistrationMs += performance.now() - deregistrationStart;
        registration = null;
      }
      return true;
    },
  };
  return handle;
}
