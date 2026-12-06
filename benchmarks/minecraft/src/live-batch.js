import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { CONTINUE_AFTER_FAILURE, runBatch, serialized } from './batch.js';
import { getTask } from './tasks.js';
import { runTrial, summarize } from './runner.js';
import { captureCode, writeReport } from './storage.js';
import { validateTaskEngineConfig, validateTaskEngineTask } from './task-engine-agent.js';

export function prepareRunConfig(source, rows, { actionInterface, timeoutMs, preserveModelCallCap = false } = {}) {
  const config = structuredClone(source);
  if (!preserveModelCallCap) config.maxModelCalls = Number.MAX_SAFE_INTEGER;
  if (config.taskEngineLimits) {
    config.taskEngineLimits.maxReplansPerProblem = Number.MAX_SAFE_INTEGER;
    config.taskEngineLimits.maxReplansPerTask = Number.MAX_SAFE_INTEGER;
  }
  if (actionInterface !== undefined) config.actionInterface = actionInterface;
  if (config.actionInterface !== undefined && (!['raw', 'skills', 'mixed'].includes(config.actionInterface)
    || rows.some(row => row.agent !== 'api-model'))) throw new Error('invalid_action_interface');
  if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)) throw new Error('invalid_budget');
  for (const row of rows) {
    getTask(row.taskId);
    if (!['cairn', 'api-model', 'script', 'task-engine'].includes(row.agent)
      || !['default', 'mirror'].includes(row.instance)) throw new Error('unknown_agent_or_instance');
    if (row.agent === 'task-engine') { validateTaskEngineTask(row.taskId); validateTaskEngineConfig(config, row.taskId); }
  }
  return config;
}

// rows carry their own immutable config, allowing persistent queues to mix variants.
export async function runLiveBatch(rows, { concurrency = 1, observerMode = false, timeoutMs,
  signal, beforeRun = async () => {}, onStarted, afterRun = async () => {}, onCheckpoint = async () => {},
  canContinueAfterFailure } = {}) {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 3) throw new Error('invalid_concurrency');
  const { applyLowImpactNodeScheduling, acquireOrJoinResourceLockSync } = await import('../../../cairn-fork/scripts/resource-lock.js');
  const { assertNoUncontrolledLocalMinecraftServerSync } = await import('../../../cairn-fork/scripts/local-minecraft-server-policy.js');
  const { createLiveDriver, ROOT } = await import('./live.js');
  const { benchmarkSlot } = await import('./server-config.js');
  const { startModelQueue } = await import('./model-queue.js');
  applyLowImpactNodeScheduling();
  const slots = Array.from({ length: concurrency }, (_, index) => benchmarkSlot(index));
  const allExternal = rows.length > 0 && rows.every(row => Boolean(row.config?.externalApi));
  // Admission runs once, before any controlled servers exist. Per-run port checks
  // then inspect only that run's assigned slot.
  if (!allExternal) {
    assertNoUncontrolledLocalMinecraftServerSync({ ports: [25565, 25575,
      ...slots.flatMap(slot => [slot.minecraftPort, slot.rconPort])] });
  }
  const lease = acquireOrJoinResourceLockSync({ repositoryRoot: path.resolve(ROOT, '../../cairn-fork'),
    purpose: 'achievement-benchmark', details: { serialized: concurrency === 1, concurrency,
      modelConcurrency: 1, uvThreadpoolSize: 2, v8PoolSize: 1 } });
  const shutdown = new AbortController(), interrupt = () => shutdown.abort('interrupted');
  signal?.addEventListener('abort', interrupt, { once: true });
  if (signal?.aborted) interrupt();
  process.once('SIGINT', interrupt); process.once('SIGTERM', interrupt);
  const directory = path.join(ROOT, 'reports', randomUUID()), reports = [];
  const snapshot = serialized(), hooks = serialized();
  let modelQueue;
  try {
    modelQueue = await startModelQueue();
    await fs.mkdir(directory, { recursive: true });
    const outcome = await runBatch(rows, { concurrency, signal: shutdown.signal,
      async execute(row, slotIndex, runSignal) {
        const trialTimeoutMs = row.timeoutMs ?? timeoutMs;
        await hooks(() => beforeRun(row, slots[slotIndex]));
        const provenanceStart = performance.now();
        const code = await snapshot(() => captureCode(path.resolve(ROOT, '../..'), path.join(ROOT, 'artifacts')));
        const captureBeforeMs = performance.now() - provenanceStart;
        const createDriver = row.config?.externalApi
          ? (await import('./external-live.js')).createExternalLiveDriver
          : createLiveDriver;
        const driver = createDriver(row.config, { ...row, slot: slots[slotIndex], lease,
          codeProvenance: code, observerMode, timeoutMs: trialTimeoutMs,
          onStarted: onStarted && (server => hooks(() => onStarted(row, server))),
          modelQueue: { url: modelQueue.url, token: modelQueue.token } });
        const restore = row.restore?.manifestPath
          ? { consumedMs: row.restore.consumedMs, allowCodeChange: row.restore.allowCodeChange === true,
            allowGoalChange: row.restore.allowGoalChange === true,
            manifest: JSON.parse(await fs.readFile(row.restore.manifestPath, 'utf8')) }
          : row.restore;
        const result = await runTrial(getTask(row.taskId), driver, { ...row, mode: 'live', timeoutMs: trialTimeoutMs, signal: runSignal,
          checkpointIntervalMs: row.config?.externalApi ? 0 : (row.checkpointIntervalMs ?? row.config?.checkpointIntervalMs ?? 300000),
          restore, onCheckpoint: file => hooks(() => onCheckpoint(row, file)) });
        if (modelQueue.diagnostics.poisoned) shutdown.abort('model_queue_poisoned');
        else if (!result.safeToContinue) {
          if (canContinueAfterFailure && await canContinueAfterFailure(result, row)) {
            result[CONTINUE_AFTER_FAILURE] = true;
          } else shutdown.abort('unsafe_cleanup_or_model_queue');
        }
        result.repeat = row.repeat;
        if (row.id !== undefined) result.experimentId = row.id;
        result.slot = slots[slotIndex];
        result.purpose = row.agent === 'script' ? 'infrastructure_check' : 'model_evaluation';
        result.apiReceipts = driver.receipts;
        result.diagnostics = driver.diagnostics;
        const after = performance.now();
        const codeAfter = await snapshot(() => captureCode(path.resolve(ROOT, '../..'), path.join(ROOT, 'artifacts')));
        result.provenanceMs = { before: captureBeforeMs, after: performance.now() - after };
        result.provenance = { code, codeUnchangedDuringRun: code.sha256 === codeAfter.sha256,
          ...(code.sha256 === codeAfter.sha256 ? {} : { codeAfter }), task: getTask(row.taskId),
          execution: { ...(row.config.java ? { java: row.config.java } : {}),
            ...(row.config.externalApi ? { externalApi: true, requireGamemode: row.config.externalApi.requireGamemode ?? 'survival' } : {}),
            maxModelCalls: row.config.maxModelCalls,
            ...(row.agent === 'task-engine' ? { modelBilling: row.config.modelBilling || 'provider',
              jevActionPolicy: row.config.jevActionPolicy ?? 'legacy',
              taskEngineGoal: ['iron_expedition', 'underground_diamond', 'diamond_pickaxe', 'survival_mainline'].includes(row.taskId)
                ? validateTaskEngineConfig(row.config, row.taskId).taskEngineGoal
                : row.config.taskEngineGoals[row.taskId], taskEngineLimits: row.config.taskEngineLimits }
              : { actionInterface: row.config.actionInterface || 'raw' }) },
          scope: 'Executable source and package locks; external runtime and template identities are recorded separately.' };
        return result;
      },
      async onResult(result, row) {
        const reportFile = path.join(directory, `${result.runId}.json.gz`);
        await writeReport(reportFile, result);
        reports.push(result);
        const byAgent = Object.fromEntries([...new Set(reports.map(report => report.agent))]
          .map(agent => [agent, summarize(reports.filter(report => report.agent === agent))]));
        const summary = { mode: 'live', concurrency, runs: reports.length,
          byTask: summarize(reports), byAgent, modelQueue: modelQueue.diagnostics };
        await fs.writeFile(path.join(directory, 'summary.json.tmp'), JSON.stringify(summary, null, 2));
        await fs.rename(path.join(directory, 'summary.json.tmp'), path.join(directory, 'summary.json'));
        const event = { taskId: result.taskId, outcome: result.outcome, report: reportFile, slot: result.slot,
          ...(row.id !== undefined ? { experimentId: row.id } : {}) };
        console.log(JSON.stringify(event));
        await hooks(() => afterRun(result, row, event));
      },
    });
    return { ...outcome, reports, directory };
  } finally {
    process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt);
    signal?.removeEventListener('abort', interrupt);
    try { await modelQueue?.close(); } finally { lease.releaseSync(); }
  }
}
