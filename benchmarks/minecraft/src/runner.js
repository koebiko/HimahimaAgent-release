import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { validateInitial, evaluate } from './evaluator.js';
import { serializeError } from './error-record.js';

async function bounded(work, timeoutMs, code) {
  let timer;
  try {
    return await Promise.race([Promise.resolve().then(work), new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(code), { code })), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}

export async function runTrial(task, driver, options = {}) {
  const budgetMs = options.timeoutMs ?? task.budgetMs;
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) throw new Error('invalid_budget');
  const report = { schemaVersion: 1, runId: options.runId || randomUUID(), taskId: task.id,
    mode: options.mode || 'test', instance: options.instance || 'default', agent: options.agent || 'unspecified',
    budgetMs, startedAt: new Date().toISOString(), outcome: 'unverified', safeToContinue: true, observations: [], deaths: 0 };
  const totalOrigin = performance.now();
  const controller = new AbortController();
  const cancel = () => controller.abort('interrupted');
  options.signal?.addEventListener('abort', cancel, { once: true });
  if (options.signal?.aborted) cancel();
  let timer, origin, running = false;
  // A disconnected gateway session pauses the task budget: the nominal budgetMs is the connected
  // time the agent may use, and every poll that observes `ready === false` is added back.
  let pausedMs = 0;
  const liveBudget = () => budgetMs + pausedMs;
  const recordedEvidence = new Map();
  try {
    if (task.planned) { report.outcome = 'unsupported'; report.reason = 'fixture_not_implemented'; return report; }
    report.initial = await bounded(() => driver.prepare({ task, runId: report.runId, signal: controller.signal, restore: options.restore }), options.setupTimeoutMs ?? 300000, 'setup_timeout');
    report.setup = options.restore ? { ok: true, restored: true } : validateInitial(task, report.initial, { external: Boolean(driver.external) });
    if (options.restore) {
      // A restored trial is never a from-scratch result: keep the provenance in the report so
      // success-rate statistics can exclude it.
      report.restored = true;
      report.restoredFrom = { consumedMs: options.restore.consumedMs ?? 0,
        commit: options.restore.manifest?.commit ?? null, sequence: options.restore.manifest?.sequence ?? null,
        allowCodeChange: options.restore.allowCodeChange === true };
    }
    // The episode continues across the checkpoint: crafts recorded before it are carried into
    // this trial's evidence with their original run id and an explicit restore source, so a
    // run-scoped stage (craftedThisRun) stays provable without laundering the provenance.
    const carriedFrom = options.restore?.manifest?.runId
      ? { runId: options.restore.manifest.runId, commit: options.restore.manifest.commit ?? null,
        sequence: options.restore.manifest.sequence ?? null, consumedMs: options.restore.consumedMs ?? 0 }
      : null;
    const carriedEvidence = carriedFrom
      ? Object.entries(options.restore.manifest.agentCheckpoint?.history?.crafted ?? {})
        .filter(([, count]) => Number(count) > 0)
        .map(([item, count]) => ({ kind: 'crafted', item, count: Number(count), atMs: 0,
          runId: carriedFrom.runId, source: 'checkpoint_restore' }))
      : [];
    if (carriedEvidence.length) report.carriedEvidence = carriedEvidence.length;
    driver.record?.('setup_verdict', { setup: report.setup });
    report.setupMs = performance.now() - totalOrigin;
    if (!report.setup.ok) { report.outcome = 'invalid_setup'; return report; }
    origin = performance.now() - (options.restore?.consumedMs ?? 0);
    const elapsed = () => performance.now() - origin;
    timer = setTimeout(() => controller.abort('deadline'), Math.max(0, liveBudget() - (options.restore?.consumedMs ?? 0)));
    running = true;
    await bounded(() => driver.start({ task, runId: report.runId, signal: controller.signal, budgetMs, elapsed }), budgetMs, 'deadline');
    let lastAlive = true, exitObserved = false, lastCheckpointMs = 0;
    while (!controller.signal.aborted && elapsed() <= liveBudget()) {
      const before = elapsed();
      const state = await bounded(() => driver.observe({ signal: controller.signal }), Math.max(1, liveBudget() - before), 'deadline');
      const after = elapsed();
      const notReady = state?.ready === false;
      if (notReady && after > before) {
        pausedMs += after - before;
        report.pausedMs = pausedMs;
        driver.record?.('budget_paused', { pausedMs, atMs: after });
        clearTimeout(timer);
        timer = setTimeout(() => controller.abort('deadline'), Math.max(0, liveBudget() - elapsed()));
      }
      if (after > liveBudget() || controller.signal.aborted) break;
      if (driver.checkpoint && options.checkpointIntervalMs && after - lastCheckpointMs >= options.checkpointIntervalMs) {
        lastCheckpointMs = after;
        let pair = null;
        try { pair = await driver.checkpoint({ signal: controller.signal }); }
        catch (error) {
          report.checkpointFailed = (report.checkpointFailed ?? 0) + 1;
          report.checkpointError = { code: error.code || error.name, message: String(error.message).slice(0, 200) };
          driver.record?.('checkpoint_error', report.checkpointError);
        }
        if (pair?.skipped) report.checkpointSkipped = (report.checkpointSkipped ?? 0) + 1;
        else if (pair?.failed) {
          report.checkpointFailed = (report.checkpointFailed ?? 0) + 1;
          report.checkpointError = { code: pair.code, message: pair.message };
        } else if (pair?.file) options.onCheckpoint?.(pair.file);
      }
      if (typeof state.deaths === 'number') report.deaths = state.deaths;
      else if (lastAlive && state.alive === false) report.deaths++;
      lastAlive = state.alive !== false;
      const evidence = [...carriedEvidence,
        ...(state.evidence || []).map(event => ({ runId: report.runId, atMs: after, ...event }))];
      const observed = { ...state, evidence };
      const result = evaluate(task, observed, { runId: report.runId, deadlineMs: liveBudget(),
        restoredFrom: carriedFrom });
      report.observations.push({ elapsedMs: after, state: observed, result });
      const evidenceRefs = evidence.map(event => {
        const key = JSON.stringify(event);
        if (!recordedEvidence.has(key)) {
          const id = `evidence-${recordedEvidence.size + 1}`;
          recordedEvidence.set(key, id);
          driver.record?.('evaluator_evidence', { evidenceId: id, event });
        }
        return recordedEvidence.get(key);
      });
      const { evidence: _evidence, ...recordedState } = observed;
      driver.record?.('evaluator_observation', { observationId: `observation-${report.observations.length}`,
        previousObservationId: report.observations.length > 1 ? `observation-${report.observations.length - 1}` : 'initial',
        taskMs: after, state: { ...recordedState, evidenceRefs }, verdict: result,
        reward: { definition: 'benchmark_success_binary_v1', value: result.outcome === 'success' ? 1 : 0 } });
      report.lastVerdict = result;
      if (result.outcome === 'success') { report.outcome = 'success'; report.completedAtMs = after; break; }
      if (state.agentExited && exitObserved) { report.outcome = result.outcome === 'unverified' ? 'unverified' : 'agent_error'; report.reason = 'agent_exited_before_verified_goal'; break; }
      exitObserved = state.agentExited === true;
      const waitMs = Math.min(options.pollMs ?? 500, Math.max(1, liveBudget() - elapsed()));
      if (notReady) {
        // The poll interval spent waiting on a dead session is paused time as well.
        pausedMs += waitMs;
        report.pausedMs = pausedMs;
        clearTimeout(timer);
        timer = setTimeout(() => controller.abort('deadline'), Math.max(0, liveBudget() - elapsed()));
      }
      await delay(waitMs, undefined, { signal: controller.signal }).catch(() => {});
    }
    if (!['success', 'agent_error'].includes(report.outcome) && !report.reason) {
      report.outcome = report.lastVerdict?.outcome === 'unverified' ? 'unverified' : 'timeout';
    }
  } catch (error) {
    const errorRecord = serializeError(error);
    driver.record?.('driver_error', { error: errorRecord, phase: running ? 'task' : 'prepare' });
    report.error = errorRecord;
    report.outcome = controller.signal.aborted || error.code === 'deadline' ? 'timeout'
      : error.code === 'unsupported' ? 'unsupported' : running ? 'infra_error' : 'invalid_setup';
    report.reason = /^[a-z0-9_:.-]{1,120}$/i.test(error.code || '') ? error.code : 'driver_failed';
    if (error.details !== undefined) report.reasonDetail = errorRecord.details;
    if (error.code === 'setup_timeout') report.safeToContinue = false;
  } finally {
    const cleanupOrigin = performance.now();
    report.taskElapsedMs = origin === undefined ? 0 : cleanupOrigin - origin;
    options.signal?.removeEventListener('abort', cancel);
    clearTimeout(timer);
    controller.abort('closed');
    try { await bounded(() => driver.stop({ outcome: report.outcome, reason: report.reason }), options.cleanupTimeoutMs ?? 45000, 'stop_timeout'); }
    catch { report.outcome = 'infra_error'; report.safeToContinue = false; report.cleanupError = 'stop_failed'; }
    try { await bounded(() => driver.close(), options.cleanupTimeoutMs ?? 45000, 'close_timeout'); }
    catch { report.outcome = 'infra_error'; report.safeToContinue = false; report.cleanupError = 'close_failed'; }
    report.cleanupMs = performance.now() - cleanupOrigin;
    report.elapsedMs = performance.now() - totalOrigin;
    report.finishedAt = new Date().toISOString();
    const excluded = ['invalid_setup', 'infra_error', 'unsupported', 'unverified'].includes(report.outcome);
    report.termination = { outcome: report.outcome, reason: report.reason,
      terminated: !excluded && ['success', 'agent_error'].includes(report.outcome),
      truncated: report.outcome === 'timeout' || options.signal?.aborted === true,
      interrupted: options.signal?.aborted === true,
      validForTraining: !excluded && options.signal?.aborted !== true && options.agent !== 'script',
      reward: { definition: 'benchmark_success_binary_v1', value: excluded || options.signal?.aborted ? null : report.outcome === 'success' ? 1 : 0 },
      attribution: 'unreviewed', cleanupError: report.cleanupError,
      finalObservationId: report.observations.length ? `observation-${report.observations.length}` : 'initial',
    };
    try { await bounded(() => driver.finalize?.(report.termination), options.cleanupTimeoutMs ?? 45000, 'finalize_timeout'); }
    catch { report.safeToContinue = false; report.recordingError = 'finalization_failed'; report.termination.validForTraining = false; }
  }
  return report;
}

export function buildMatrix({ tasks, instances, agents, repeats = 1 }) {
  if (![tasks, instances, agents].every(values => Array.isArray(values) && values.length && new Set(values).size === values.length)
    || !Number.isSafeInteger(repeats) || repeats < 1) throw new Error('invalid_matrix');
  const runs = [];
  for (const taskId of tasks) for (const instance of instances) for (let repeat = 0; repeat < repeats; repeat++) {
    const order = repeat % 2 ? [...agents].reverse() : agents;
    for (const agent of order) runs.push({ taskId, instance, agent, repeat });
  }
  return runs;
}

export function summarize(reports) {
  const summary = {};
  for (const report of reports) {
    const row = summary[report.taskId] ||= { successes: 0, validRuns: 0, excludedRuns: 0, outcomes: {} };
    row.outcomes[report.outcome] = (row.outcomes[report.outcome] || 0) + 1;
    if (['invalid_setup', 'infra_error', 'unsupported', 'unverified'].includes(report.outcome)) row.excludedRuns++;
    else row.validRuns++;
    if (report.outcome === 'success') row.successes++;
  }
  return summary;
}
