import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { CompetitionClient } from '../../../cairn-fork/src/competition/adapter.js';
import { startProcess, stopWorkerWithFinalSnapshot } from './processes.js';
import { startGateway } from './gateway.js';
import { createJournal, reconcileWorkerFile, publicConfig } from './journal.js';
import { dimensionId } from './scene-admin.js';
import {
  validateTaskEngineConfig,
  validateTaskEngineTask,
  taskEngineWorkerExitFailure,
  taskEngineDeadlineAt,
} from './task-engine-agent.js';
import { benchmarkSlot } from './server-config.js';
import { countDeaths } from './death-count.js';
import { compressJournal } from './storage.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPOSITORY = path.resolve(ROOT, '../..');
const CAIRN = path.join(REPOSITORY, 'cairn-fork');
const DEFAULT_ENV_FILE = path.join(CAIRN, '.env');
const fail = code => Object.assign(new Error(code), { code });
const counts = items => (items || []).reduce((result, item) => {
  result[item.name] = (result[item.name] || 0) + item.count;
  return result;
}, {});

const TOKEN_REFRESH_LEAD_MS = 120_000;
const ADVANCEMENT_POLL_MS = 30_000;
const CONNECT_NUDGE_AFTER_MS = 15_000;
const CONNECT_NUDGE_INTERVAL_MS = 30_000;
const TRANSIENT_OBSERVE_CODES = new Set([
  'not_connected',
  'not_spawned',
  'wrong_server',
  'not_ready',
  'backend_unavailable',
  'death_loop_cooldown',
  'request_timeout',
  'request_failed',
  'http_502',
  'http_503',
  'http_504',
]);

function unquoteEnvValue(raw) {
  const trimmed = raw.trim();
  if ((trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
    || (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Read only MC_AGENT_* settings from env or cairn-fork/.env without loading unrelated secrets. */
export function loadExternalApiCredentials({ env = process.env, envFile = DEFAULT_ENV_FILE, externalApi } = {}) {
  const fileValues = {};
  if (envFile) {
    let raw = '';
    try { raw = fsSync.readFileSync(envFile, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    for (const line of raw.split(/\r?\n/)) {
      const stripped = line.trim();
      if (!stripped || stripped.startsWith('#')) continue;
      const normalized = stripped.startsWith('export ') ? stripped.slice(7).trim() : stripped;
      const eq = normalized.indexOf('=');
      if (eq <= 0) continue;
      const key = normalized.slice(0, eq).trim();
      if (!['MC_AGENT_URL', 'MC_AGENT_USERNAME', 'MC_AGENT_PASSWORD'].includes(key)) continue;
      fileValues[key] = unquoteEnvValue(normalized.slice(eq + 1));
    }
  }
  const url = (env.MC_AGENT_URL || '').trim()
    || (typeof externalApi === 'object' && externalApi?.url ? externalApi.url : '')
    || (fileValues.MC_AGENT_URL || '').trim();
  const username = (env.MC_AGENT_USERNAME || '').trim() || (fileValues.MC_AGENT_USERNAME || '').trim();
  const password = env.MC_AGENT_PASSWORD ?? fileValues.MC_AGENT_PASSWORD;
  if (!url || !username || !password) throw fail('external_api_credentials_missing');
  const parsed = new URL(url);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw fail('invalid_api_url');
  }
  return { url: url.replace(/\/+$/, ''), username, password };
}

function parseExpiresAt(value) {
  if (typeof value !== 'string' || !value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function sanitizeBaseUrl(url) {
  const parsed = new URL(url);
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
}

async function writeReportAtomically(file, report) {
  const temporary = `${file}.${randomBytes(12).toString('hex')}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(report), { encoding: 'utf8', mode: 0o600 });
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

export function createExternalLiveDriver(config, {
  agent,
  lease,
  codeProvenance,
  slot = benchmarkSlot(0),
  repeat = 0,
  modelQueue = undefined,
  onStarted,
  env = process.env,
  envFile = DEFAULT_ENV_FILE,
  clientFactory = options => new CompetitionClient(options),
  now = Date.now,
} = {}) {
  let worker, client, gateway, working, runId, clock, taskEngineConfig;
  let workerSnapshotAcknowledged;
  let workerSummary;
  let deathCursor = 0, deathCount = 0;
  let startupReported = false;
  let botUsername = null;
  let cleanBaseUrl = null;
  let credentials = null;
  let expiresAtMs = null;
  let reloginPromise = null;
  let notReadySinceMs = null;
  let lastConnectNudgeMs = 0;
  let lastAdvancementPollMs = 0;
  let lastSnapshot = null;
  const seenAdvancementIds = new Set();
  const phasesMs = {};
  const artifacts = {};
  let recordingQuality;
  const serverId = randomBytes(12).toString('hex');
  let record = () => {}, originWallMs;
  let phaseOrigin = performance.now();
  const mark = name => { const current = performance.now(); phasesMs[name] = current - phaseOrigin; phaseOrigin = current; };

  const requireGamemode = typeof config.externalApi === 'object' && config.externalApi?.requireGamemode
    ? config.externalApi.requireGamemode : 'survival';
  // A competition map reset can keep the bot out for several minutes; the spec may widen the
  // readiness window instead of failing the trial after two minutes.
  const readyTimeoutMs = typeof config.externalApi === 'object'
    && Number.isSafeInteger(config.externalApi?.readyTimeoutMs)
    ? config.externalApi.readyTimeoutMs : 120000;

  const refreshAuth = async (signal, reason) => {
    if (reloginPromise) return reloginPromise;
    reloginPromise = (async () => {
      const loginInfo = await client.login(credentials.username, credentials.password);
      botUsername = loginInfo.botUsername ?? botUsername;
      expiresAtMs = parseExpiresAt(loginInfo.expiresAt);
      record('external_auth_login', { reason, botUsername, expiresAt: loginInfo.expiresAt ?? null });
      await client.waitReady({ timeoutMs: readyTimeoutMs, requireGamemode, signal });
    })().finally(() => {
      reloginPromise = null;
    });
    return reloginPromise;
  };

  const callUpstream = async (route, body, options = {}) => {
    if (reloginPromise) await reloginPromise;
    else if (expiresAtMs !== null && now() >= expiresAtMs - TOKEN_REFRESH_LEAD_MS) {
      await refreshAuth(options.signal, 'proactive_refresh');
    }
    const tokenBefore = client.token;
    try {
      return await client.call(route, body, options);
    } catch (error) {
      // `invalid_token` is what the API answers when the session was replaced or the server was
      // reset: it must re-login exactly like a 401, otherwise the trial dies as infra_error.
      const authError = ['unauthorized', 'http_401', 'invalid_token', 'missing_login_token']
        .includes(error?.code);
      if (!authError || options.signal?.aborted) throw error;
      if (client.token === tokenBefore) {
        await refreshAuth(options.signal, error.code);
      } else if (reloginPromise) {
        await reloginPromise;
      }
      return await client.call(route, body, options);
    }
  };

  const snapshot = async signal => {
    const status = await callUpstream('status', undefined, { signal });
    const inventory = await callUpstream('inventory', undefined, { signal });
    const next = {
      status,
      inventory,
      ready: status.ready === true && (!requireGamemode || String(status.gamemode || '').toLowerCase() === requireGamemode),
      alive: status.alive !== false && status.health > 0,
      health: status.health,
      food: status.food,
      counts: counts(inventory.items),
      position: status.pos,
      dimension: dimensionId(status.dimension),
      evidence: [...(gateway?.evidence || [])].sort((left, right) => left.atMs - right.atMs),
      agentExited: worker?.exited || false,
    };
    lastSnapshot = next;
    return next;
  };

  const observeSnapshot = async signal => {
    try {
      return await snapshot(signal);
    } catch (error) {
      if (signal?.aborted || error?.code === 'operation_aborted' || !TRANSIENT_OBSERVE_CODES.has(error?.code)) {
        throw error;
      }
      record('external_observe_transient_error', { code: error.code, taskMs: clock?.() ?? 0 });
      return {
        status: { ready: false, alive: lastSnapshot?.alive ?? true },
        inventory: lastSnapshot?.inventory ?? { items: [] },
        ready: false,
        alive: lastSnapshot?.alive ?? true,
        health: lastSnapshot?.health ?? 20,
        food: lastSnapshot?.food ?? 20,
        counts: lastSnapshot?.counts ?? {},
        position: lastSnapshot?.position ?? null,
        dimension: lastSnapshot?.dimension ?? 'minecraft:overworld',
        evidence: [...(gateway?.evidence || [])].sort((left, right) => left.atMs - right.atMs),
        agentExited: worker?.exited || false,
      };
    }
  };

  const recordAdvancements = async (signal, eventType = 'competition_advancements_update') => {
    const data = await callUpstream('advancements', { status: 'completed', include_recipes: false }, { signal }).catch(() => null);
    if (!data || !Array.isArray(data.advancements)) return null;
    const added = [];
    for (const entry of data.advancements) {
      if (!entry || typeof entry.id !== 'string' || seenAdvancementIds.has(entry.id)) continue;
      seenAdvancementIds.add(entry.id);
      added.push(entry.id);
    }
    if (added.length || eventType === 'competition_advancements_final') {
      record(eventType, {
        added,
        totalCompleted: seenAdvancementIds.size,
        ...(eventType === 'competition_advancements_final' ? { completedIds: [...seenAdvancementIds] } : {}),
        taskMs: clock?.() ?? 0,
      });
    }
    return data;
  };

  return {
    external: true,
    async prepare({ task, runId: id, signal }) {
      phaseOrigin = performance.now();
      originWallMs = now();
      if (agent !== 'task-engine') throw fail('external_api_requires_task_engine');
      validateTaskEngineTask(task);
      taskEngineConfig = validateTaskEngineConfig(config, task);
      credentials = loadExternalApiCredentials({ env, envFile, externalApi: config.externalApi });
      cleanBaseUrl = sanitizeBaseUrl(credentials.url);
      runId = id;
      working = path.join(ROOT, 'runtime', runId);
      await fs.mkdir(working, { recursive: true });
      artifacts.environmentJournal = path.join(working, 'environment.jsonl');
      record = createJournal(artifacts.environmentJournal, {
        runId: id, serverId, taskId: task.id, instance: 'default', slot, repeat, streamId: 'environment', originWallMs,
      });
      record('episode_prepare', {
        agent,
        task,
        config: publicConfig(config),
        externalApi: { url: cleanBaseUrl, requireGamemode },
        serverReuse: false,
        modelContextReset: 'fresh_worker',
        originWallMs,
      });

      client = clientFactory({ baseUrl: credentials.url, timeoutMs: 15000 });
      await refreshAuth(signal, 'initial_login');
      mark('externalLoginAndReady');

      const state = await snapshot(signal);
      await recordAdvancements(signal, 'competition_advancements_initial');
      lastAdvancementPollMs = now();
      record('initial_state', {
        state,
        externalApi: { url: cleanBaseUrl, botUsername, requireGamemode, initialAdvancements: seenAdvancementIds.size },
      });
      mark('sceneSetupAndValidation');
      return state;
    },

    async start({ task, signal, budgetMs, elapsed }) {
      clock = elapsed;
      record('episode_start', { taskMs: elapsed(), budgetMs, externalApi: true });
      gateway = await startGateway({
        runId,
        budgetMs,
        elapsed,
        observeEvents: true,
        record,
        call: (...args) => callUpstream(...args),
      });
      if (signal.aborted) throw fail('deadline');
      const deadlineAt = taskEngineDeadlineAt({ budgetMs, elapsedMs: elapsed(), now: now() });
      const tinyJevEndpoint = config.localSkillController === 'tinyjev' ? process.env.MC_TINYJEV_ENDPOINT : undefined;
      if (config.localSkillController === 'tinyjev' && !tinyJevEndpoint) throw fail('tinyjev_endpoint_missing');
      const input = {
        mode: agent,
        baseUrl: gateway.url,
        goal: task.goal,
        budgetMs,
        runId,
        serverId,
        originWallMs,
        slot,
        repeat,
        deadlineAt,
        ...(modelQueue && !tinyJevEndpoint ? { modelQueue: { url: modelQueue.url, token: modelQueue.token } } : {}),
        codeProvenance: codeProvenance ? {
          commit: codeProvenance.revisions?.['.'] ?? null,
          codeSha256: codeProvenance.sha256,
          dirty: codeProvenance.dirty,
        } : null,
        maxModelCalls: config.maxModelCalls,
        tinyJevEndpoint,
        maxTokens: config.maxTokens,
        m7: config.m7,
        chatNarration: false,
        taskEngineVersion: taskEngineConfig.taskEngineVersion,
        taskEngineRunBudget: taskEngineConfig.taskEngineRunBudget,
        taskEngineGoal: taskEngineConfig.taskEngineGoal,
        taskEngineLimits: taskEngineConfig.taskEngineLimits,
        modelBilling: taskEngineConfig.modelBilling,
        jevActionPolicy: taskEngineConfig.jevActionPolicy ?? 'legacy',
        taskEngineDeadlineAt: deadlineAt,
        reportFile: path.join(working, 'agent-report.json'),
        journalFile: path.join(working, 'model-io.jsonl'),
        taskEngineDirectory: path.join(working, 'task-engine-state'),
        checkpointIntervalMs: config.agentCheckpointIntervalMs ?? 15000,
      };
      worker = startProcess(process.execPath, ['--v8-pool-size=1', path.join(ROOT, 'worker.js')], {
        cwd: CAIRN,
        env: { ...process.env, ...lease?.environment, UV_THREADPOOL_SIZE: '2' },
        lease,
        repositoryRoot: CAIRN,
        role: 'benchmark-agent',
        input,
      });
    },

    async observe({ signal }) {
      if (agent === 'task-engine' && worker?.exited) {
        const reportPath = path.join(working, 'agent-report.json');
        try { workerSummary = JSON.parse(await fs.readFile(reportPath, 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') throw fail('task_engine_worker_report_invalid'); }
        const failure = taskEngineWorkerExitFailure(workerSummary);
        if (failure) throw failure;
      }
      await gateway?.collectEvents?.();
      const state = await observeSnapshot(signal);

      const currentMs = now();
      if (!state.ready) {
        notReadySinceMs ??= currentMs;
        if (currentMs - notReadySinceMs >= CONNECT_NUDGE_AFTER_MS && currentMs - lastConnectNudgeMs >= CONNECT_NUDGE_INTERVAL_MS) {
          lastConnectNudgeMs = currentMs;
          await callUpstream('connect', {}, { signal }).catch(() => null);
        }
      } else {
        notReadySinceMs = null;
      }

      if (currentMs - lastAdvancementPollMs >= ADVANCEMENT_POLL_MS) {
        lastAdvancementPollMs = currentMs;
        await recordAdvancements(signal, 'competition_advancements_update');
      }

      if (client) {
        const deathEvents = await callUpstream('events', { since: deathCursor, limit: 50 }, { signal }).catch(() => null);
        if (deathEvents) {
          deathCursor = deathEvents.last_seq ?? deathCursor;
          deathCount += countDeaths(deathEvents.events);
        }
      }
      state.deaths = deathCount;

      if (onStarted && !startupReported && state.ready && !worker?.exited) {
        const started = await fs.stat(path.join(working, 'agent-report.json')).then(() => true, error => {
          if (error.code === 'ENOENT') return false;
          throw error;
        });
        if (started) {
          await onStarted({
            externalApi: true,
            baseUrl: cleanBaseUrl,
            botUsername,
            gamemode: state.status?.gamemode ?? null,
            server: state.status?.server ?? null,
          });
          startupReported = true;
        }
      }
      return state;
    },

    async stop({ outcome, reason } = {}) {
      phaseOrigin = performance.now();
      gateway?.fence();
      if (working && worker) {
        const reconciliation = await reconcileWorkerFile(path.join(working, 'model-io.jsonl'), { outcome, reason });
        recordingQuality = reconciliation;
        for (const pending of reconciliation.pending) record('execution_interrupted', { ...pending, taskMs: clock?.() });
        record('worker_reconciled', reconciliation);
        const reportPath = path.join(working, 'agent-report.json');
        const stopped = await stopWorkerWithFinalSnapshot({ worker, reportPath, outcome, reason, timeoutMs: 5000,
          unresolvedOperations: reconciliation.pending });
        workerSnapshotAcknowledged = stopped.acknowledged;
        if (stopped.report) workerSummary = stopped.report;
      } else {
        await worker?.stop();
      }
      if (working && worker) {
        const file = path.join(working, 'agent-report.json');
        let summary;
        try { summary = JSON.parse(await fs.readFile(file, 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (summary) workerSummary = summary;
        record('worker_summary', { summary });
      }
      mark('workerStop');

      if (client?.token) {
        await recordAdvancements(undefined, 'competition_advancements_final');
        await callUpstream('stop', {}, { timeoutMs: 15000 }).catch(() => null);
        const status = await callUpstream('status', undefined, { timeoutMs: 5000 }).catch(() => null);
        const inventory = status ? await callUpstream('inventory', undefined, { timeoutMs: 5000 }).catch(() => null) : null;
        if (status) record('post_stop_state', { status, inventory, scope: 'cleanup_readback_not_scored' });
      }
      mark('actionDrain');
    },

    async close() {
      const failures = [];
      for (const cleanup of [() => worker?.stop(), () => gateway?.close()]) {
        try { await cleanup(); } catch { failures.push(true); }
      }
      if (client?.token) {
        try {
          await client.logout();
          record('external_auth_logout', { ok: true });
        } catch (error) {
          record('external_auth_logout', { ok: false, code: error?.code ?? 'logout_failed' });
        }
      }
      record('services_closed', { failures: failures.length });
      if (failures.length) throw fail('cleanup_failed');
      mark('serviceShutdown');
      if (working) {
        artifacts.modelJournal = await compressJournal(path.join(working, 'model-io.jsonl'));
        const file = path.join(working, 'agent-report.json');
        let summary;
        try { summary = JSON.parse(await fs.readFile(file, 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (summary) {
          summary.slot = slot;
          summary.repeat = repeat;
          if (artifacts.modelJournal) {
            summary.journalFile = artifacts.modelJournal;
            summary.nodeTracePath = artifacts.modelJournal;
          }
          workerSummary = summary;
          if (workerSnapshotAcknowledged !== false) await writeReportAtomically(file, summary);
        }
      }
      mark('journalCompression');
    },

    record(type, data) { record(type, data); },

    async finalize(termination) {
      record('episode_end', {
        ...termination,
        taskMs: clock?.(),
        externalApi: { url: cleanBaseUrl, botUsername, completedAdvancements: seenAdvancementIds.size },
      });
      if (working) artifacts.environmentJournal = await compressJournal(path.join(working, 'environment.jsonl'));
    },

    get receipts() { return gateway?.receipts || []; },
    get diagnostics() {
      return {
        slot,
        repeat,
        externalApi: { url: cleanBaseUrl, botUsername, requireGamemode, completedAdvancements: [...seenAdvancementIds] },
        phasesMs,
        artifacts,
        taskEngineWorker: workerSummary ? {
          controllerVersion: workerSummary.controllerVersion,
          status: workerSummary.taskEngineStatus,
          jevActionPolicy: workerSummary.jevActionPolicy ?? null,
          reason: workerSummary.reason,
          modelCalls: workerSummary.modelCalls,
          modelBilling: workerSummary.modelBilling,
          goal: workerSummary.goal,
          limits: workerSummary.limits,
          nodeTracePath: workerSummary.nodeTracePath,
          exceptionFingerprints: workerSummary.exceptionFingerprints,
        } : null,
        recording: {
          schemaVersion: 3,
          quality: recordingQuality,
          coverage: ['full_model_io', 'client_api_io', 'gateway_api_io', 'decisions', 'cairn_skills_and_recovery',
            'memory_changes', 'effective_config', 'evaluator_states', 'termination'],
        },
        processTimings: { worker: worker?.timings },
      };
    },
  };
}
