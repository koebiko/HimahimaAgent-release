import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createJournal, instrumentProvider, publicConfig } from './src/journal.js';
import { createModelQueueClient } from './src/model-queue.js';

const MAX_INPUT_BYTES = 131072;
const MAX_CONTROL_FRAME_BYTES = 8192;
let controller, stopRequest = null, inputSettled = false;
let modelTokenizer;
let inputBuffer = '', discardingControlFrame = false;
let resolveInput, rejectInput;
const inputReady = new Promise((resolve, reject) => { resolveInput = resolve; rejectInput = reject; });
const acceptInputLine = line => {
  if (!inputSettled) {
    let value;
    try { value = JSON.parse(line); } catch (error) { inputSettled = true; rejectInput(error); return; }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      inputSettled = true; rejectInput(new Error('worker_input_invalid')); return;
    }
    inputSettled = true;
    resolveInput(value);
    return;
  }
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (!message || typeof message !== 'object' || Array.isArray(message)
    || (!['stop', 'final_snapshot'].includes(message.type) && message.command !== 'stop') || stopRequest) return;
  stopRequest = {
    requestId: typeof message.requestId === 'string' ? message.requestId.slice(0, 128) : null,
    receivedAt: Date.now(),
    outcome: typeof message.outcome === 'string' ? message.outcome.slice(0, 40) : null,
    reason: typeof message.reason === 'string' ? message.reason.slice(0, 200) : 'stop_requested',
  };
  controller?.abort('stop_request');
};
const acceptInputBytes = chunk => {
  inputBuffer += chunk;
  let newline;
  while ((newline = inputBuffer.indexOf('\n')) !== -1) {
    const line = inputBuffer.slice(0, newline).replace(/\r$/, '');
    inputBuffer = inputBuffer.slice(newline + 1);
    if (discardingControlFrame) { discardingControlFrame = false; continue; }
    const limit = inputSettled ? MAX_CONTROL_FRAME_BYTES : MAX_INPUT_BYTES;
    if (Buffer.byteLength(line) > limit) {
      if (!inputSettled) {
        inputSettled = true;
        rejectInput(new Error('worker_input_too_large'));
      }
      continue;
    }
    if (line.trim()) acceptInputLine(line);
  }
  const limit = inputSettled ? MAX_CONTROL_FRAME_BYTES : MAX_INPUT_BYTES;
  if (Buffer.byteLength(inputBuffer) > limit) {
    inputBuffer = '';
    if (!inputSettled) {
      inputSettled = true;
      rejectInput(new Error('worker_input_too_large'));
    } else discardingControlFrame = true;
  }
};
process.stdin.setEncoding('utf8');
process.stdin.on('data', acceptInputBytes);
process.stdin.on('end', () => {
  if (!inputBuffer.trim()) {
    if (!inputSettled) { inputSettled = true; rejectInput(new Error('worker_input_missing')); }
    return;
  }
  const line = inputBuffer.replace(/\r$/, '');
  inputBuffer = '';
  if (discardingControlFrame) return;
  const limit = inputSettled ? MAX_CONTROL_FRAME_BYTES : MAX_INPUT_BYTES;
  if (Buffer.byteLength(line) > limit) {
    if (!inputSettled) { inputSettled = true; rejectInput(new Error('worker_input_too_large')); }
    return;
  }
  acceptInputLine(line);
});
process.stdin.on('error', error => {
  if (!inputSettled) { inputSettled = true; rejectInput(error); }
});
const input = await inputReady;
const { CompetitionClient, executePlan } = await import('../../cairn-fork/src/competition/adapter.js');
const client = new CompetitionClient({ baseUrl: input.baseUrl,
  serialObservations: input.mode === 'task-engine' && !input.tinyJevEndpoint });
controller = new AbortController();
if (stopRequest) controller.abort('stop_request');
const deadlineAt = Number.isFinite(input.deadlineAt) ? input.deadlineAt
  : input.mode === 'task-engine' && Number.isFinite(input.taskEngineDeadlineAt)
    ? input.taskEngineDeadlineAt : Date.now() + input.budgetMs;
// The controller pauses the task budget while the gateway session is down and mutates the
// budget object, so re-arm the hard stop from it instead of firing once at the nominal deadline.
let timer = setTimeout(() => controller.abort(), Math.max(0, deadlineAt - Date.now()));
const taskBudget = { runDeadlineAt: deadlineAt, deadlineAt, maxAttempts: input.taskEngineRunBudget?.maxAttempts,
  maxModelCalls: input.maxModelCalls, attemptsUsed: 0, modelCallsUsed: 0 };
const rearm = setInterval(() => {
  const next = Math.min(taskBudget.deadlineAt, taskBudget.runDeadlineAt ?? Infinity);
  if (!Number.isFinite(next)) return;
  clearTimeout(timer);
  timer = setTimeout(() => controller.abort(), Math.max(0, next - Date.now()));
}, 1000);
rearm.unref?.();
const record = createJournal(input.journalFile, { runId: input.runId, serverId: input.serverId,
  originWallMs: input.originWallMs, streamId: 'worker' });
const contexts = new AsyncLocalStorage();
let latestModelCallId, clientRequests = 0;
const context = () => ({ ...client.traceContextState, ...contexts.getStore() });
const narrator = { observe() {}, close() {} };
const trace = (type, data = {}) => { record(type, { ...context(), ...data }); narrator.observe(type, data); };
const modelQueue = input.modelQueue ? createModelQueueClient({ ...input.modelQueue,
  runId: input.runId, signal: controller.signal, deadlineAt,
  record: ({ type, ...data }) => trace(type, data) }) : undefined;
client.withTraceContext = (fields, work) => contexts.run({ ...context(), ...fields }, work);
const call = client.call.bind(client);
client.call = async (route, body, options) => {
  if (controller.signal.aborted) throw Object.assign(new Error('operation_aborted'), { code: 'operation_aborted' });
  const fields = { ...context(), clientRequestId: `client-${++clientRequests}` };
  return contexts.run(fields, async () => {
    trace('client_request', { route, body, timeoutMs: options?.timeoutMs ?? client.timeoutMs });
    try { const result = await call(route, body, options); trace('client_response', { route, result }); return result; }
    catch (error) { trace('client_error', { route, error: { name: error.name, code: error.code, details: error.details } }); throw error; }
  });
};
client.traceHeaders = () => ({ 'x-benchmark-trace': JSON.stringify(context()) });
// Agent /chat narration is disabled so benchmarks never emit chat messages.
const report = { mode: input.mode, runId: input.runId, serverId: input.serverId,
  requests: [], status: 'running', journalFile: input.journalFile,
  ...(input.mode === 'task-engine' ? {
    taskEngineVersion: input.taskEngineVersion,
    controllerVersion: input.taskEngineVersion === 'v2' ? 'achievement-controller-v2' : 'task-engine-agent-v1',
    jevActionPolicy: input.jevActionPolicy ?? 'legacy',
    codeProvenance: input.codeProvenance ?? null, goal: input.taskEngineGoal ?? null,
    limits: input.taskEngineLimits ?? null, budgetMs: input.budgetMs,
    maxModelCalls: input.maxModelCalls,
  } : {}) };
const saveReport = () => {
  if (input.reportFile) {
    fs.writeFileSync(input.reportFile + '.tmp', JSON.stringify(report));
    fs.renameSync(input.reportFile + '.tmp', input.reportFile);
  }
};
record('worker_start', { mode: input.mode, goal: input.goal, budgetMs: input.budgetMs, maxModelCalls: input.maxModelCalls });
saveReport();
let resetPlanner;
try {
  if (input.mode === 'script') {
    const state = {};
    for (const action of input.actions) {
      if (controller.signal.aborted) throw new Error('deadline');
      if (action.skill) {
        const result = await executePlan(client, [action], { state, timeoutMs: input.budgetMs, signal: controller.signal });
        if (!result.ok) throw new Error('script_skill_failed');
      } else {
        await client.call(action.route, action.body, { signal: controller.signal });
      }
    }
    report.ok = true;
  } else if (input.mode === 'task-engine') {
    const { runTaskEngineAgent, runTaskEngineV2Agent, TASK_ENGINE_CONTROLLER_VERSION } = await import('./src/task-engine-agent.js');
    const { createTaskEngineModelSession } = await import('./src/task-engine-model.js');
    const { validateTaskGoal, validateTaskEngineLimits } = await import('../../cairn-fork/src/competition/task-engine/contracts.js');
    if (!['v1', 'v2'].includes(input.taskEngineVersion)) throw new Error('task_engine_version_required');
    const taskEngineGoal = input.taskEngineVersion === 'v1'
      ? validateTaskGoal(input.taskEngineGoal) : input.taskEngineGoal;
    const taskEngineLimits = validateTaskEngineLimits(input.taskEngineLimits);
    report.controllerVersion = input.tinyJevEndpoint ? 'task-engine-async-4b-jev'
      : input.taskEngineVersion === 'v2' ? TASK_ENGINE_CONTROLLER_VERSION : 'task-engine-agent-v1';
    report.jevActionPolicy = input.jevActionPolicy ?? 'legacy';
    report.codeProvenance = input.codeProvenance;
    report.versionLabel = `${report.controllerVersion}@${input.codeProvenance?.commit?.slice(0, 12) ?? 'unknown'}${
      input.codeProvenance?.dirty !== false ? `-dirty.${input.codeProvenance?.codeSha256?.slice(0, 12) ?? 'unknown'}` : ''}`;
    report.goal = taskEngineGoal;
    report.limits = taskEngineLimits;
    report.nodeTracePath = input.journalFile;
    report.modelCalls = 0;
    const { createModelTokenizer, conservativeByteContextPolicy } = await import('./src/model-tokenizer.js');
    modelTokenizer = input.taskEngineVersion === 'v2' && input.maxModelCalls > 0
      ? await createModelTokenizer() : await createModelTokenizer({ directory: null });
    report.tokenCounting = { mode: modelTokenizer.mode, tokenizerId: modelTokenizer.tokenizerId };
    const contextPolicy = modelTokenizer.mode === 'utf8-byte-upper-bound'
      ? conservativeByteContextPolicy(input.taskEngineContextPolicy) : input.taskEngineContextPolicy;
    const { createTinyJevSession } = await import('./src/tinyjev-session.js');
    const jev = input.tinyJevEndpoint && createTinyJevSession(input.tinyJevEndpoint, { deadlineAt, record });
    const jevGateway = jev?.health ? await jev.health({ signal: controller.signal, timeoutMs: 1000 }).catch(() => null) : null;
    if (jevGateway) {
      report.jevGateway = jevGateway;
      trace('jev_gateway_health', jevGateway);
    }
    const session = await createTaskEngineModelSession({ maxModelCalls: input.maxModelCalls,
      protocol: input.taskEngineVersion,
      modelBilling: input.modelBilling ?? 'provider', deadlineAt, signal: controller.signal, modelQueue,
      maxTokens: input.maxTokens ?? 256, record,
      onCall(fields) {
        report.modelCalls = fields.modelCalls;
        latestModelCallId = fields.modelCallId;
        if (fields.metrics) report.requests.push({ callId: fields.modelCalls, elapsedMs: fields.elapsedMs, metrics: fields.metrics });
        saveReport();
      },
    });
    report.modelBilling = session.modelBilling;
    report.model = session.model;
    report.reasoningEffort = session.reasoningEffort;
    report.providerEndpoint = session.providerEndpoint;
    report.requestPolicy = session.policy;
    saveReport();
    trace('controller_config', { controllerVersion: report.controllerVersion, jevActionPolicy: report.jevActionPolicy,
      goal: taskEngineGoal, limits: taskEngineLimits, modelBilling: session.modelBilling, policy: session.policy });
    let result;
    if (input.taskEngineVersion === 'v2') {
      const maxAttempts = input.taskEngineRunBudget?.maxAttempts;
      if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw new Error('task_engine_run_budget_required');
      const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
      const { metadata } = await import('../../cairn-fork/src/competition/achievement-catalog/index.js');
      const { DECISION_PROMPT_VERSION } = await import('../../cairn-fork/src/competition/task-engine/decision/index.js');
      report.runtimeDirectory = input.taskEngineDirectory ?? path.join(path.dirname(input.reportFile), 'task-engine-state');
      if (input.checkpointRestore) {
        report.restored = true;
        report.restoredFrom = input.checkpointRestore;
      }
      const resourceRoutes = input.resourceRoutes ?? (taskEngineGoal.goal?.completion?.kind === 'item'
        ? [{ id: `route:resource:${taskEngineGoal.target.item}`, kind: 'explore_resource',
          target: { item: taskEngineGoal.target.item, quantity: taskEngineGoal.target.quantity },
          region: { dimension: 'minecraft:overworld', min: [-64, -64, -64], max: [64, 192, 64] },
          maxSearches: 12, searchRadius: 16, searchLimit: 64,
          completion: taskEngineGoal.goal.completion,
          exitConditions: ['target_satisfied', 'region_exhausted', 'budget_exhausted', 'unsafe'] }]
        : []);
      result = await runTaskEngineV2Agent({ client, task: taskEngineGoal, directory: report.runtimeDirectory,
        scope: { worldId: input.serverId, sessionId: input.serverId, runId: input.runId },
        versions: { code: report.versionLabel, catalog: metadata.catalogVersion,
          config: digest({ goal: taskEngineGoal, limits: taskEngineLimits, maxAttempts,
            budgetAccounting:'production-attempts/v2', maxModelCalls: input.maxModelCalls }),
          prompt: DECISION_PROMPT_VERSION, model: session.model ?? null },
        budget: { ...taskBudget, maxAttempts },
        limits: taskEngineLimits, signal: controller.signal, trace, model: session, resourceRoutes, jev,
        jevActionPolicy: report.jevActionPolicy,
        countMessages: modelTokenizer.countMessages, truncateHint: modelTokenizer.truncate,
        tokenizerId: modelTokenizer.tokenizerId, contextPolicy,
        checkpointRestore: input.checkpointRestore ?? null });
    } else {
      result = await runTaskEngineAgent({ client, goal: taskEngineGoal,
        limits: taskEngineLimits, signal: controller.signal, deadlineAt, trace,
        requestReplan: session.requestReplan });
    }
    report.ok = result.ok;
    report.reason = result.reason;
    report.taskEngineStatus = result.status;
    report.result = { ...result, modelBudgetConsumed: result.modelCalls, modelCalls: session.modelCalls };
    report.modelCalls = session.modelCalls;
    report.exceptionFingerprints = result.exceptionFingerprints ?? [];
    report.limits = result.limits ?? taskEngineLimits;
  } else if (['cairn', 'api-model'].includes(input.mode)) {
    if (!Number.isSafeInteger(input.maxModelCalls) || input.maxModelCalls < 1) throw new Error('model_call_cap_required');
    const maxTokens = Number.isSafeInteger(input.maxTokens) && input.maxTokens >= 256 && input.maxTokens <= 32768 ? input.maxTokens : 4096;
    const { default: config } = await import('../../cairn-fork/src/config.js');
    const { default: OpenAI } = await import('../../cairn-fork/node_modules/openai/index.mjs');
    const { completeWithMetrics } = await import('../../cairn-fork/src/advisor/deepseek.js');
    const { setLlmCall } = await import('../../cairn-fork/src/advisor/planner.js');
    const { CompetitionAgent } = await import('../../cairn-fork/src/competition/agent.js');
    if (!config.deepseek.apiKey) throw new Error('model_configuration_missing');
    report.model = config.deepseek.model;
    report.reasoningEffort = config.deepseek.reasoningEffort;
    report.m7 = input.m7 || {};
    report.actionInterface = input.actionInterface || 'raw';
    trace('effective_config', { config: publicConfig(config), adapter: { mode: input.mode,
      maxModelCalls: input.maxModelCalls, budgetMs: input.budgetMs, contextHistoryLimit: input.mode === 'api-model' ? 12 : null,
      requestTimeoutMs: 30000, maxTokens, maxRetries: 0, actionInterface: report.actionInterface },
      memory: { initial: {}, persistence: 'fresh_process_per_episode' } });
    const upstream = new OpenAI({ apiKey: config.deepseek.apiKey, baseURL: config.deepseek.baseUrl, maxRetries: 0, timeout: 30000 });
    const provider = instrumentProvider(modelQueue ? modelQueue.wrapProvider(upstream,
      { baseUrl: config.deepseek.baseUrl, apiKey: config.deepseek.apiKey }) : upstream, record,
      () => ({ ...context(), modelCallId: latestModelCallId }));
    const endpoint = new URL(config.deepseek.baseUrl);
    report.providerEndpoint = { origin: endpoint.origin, path: endpoint.pathname };
    report.requestPolicy = { maxRetries: 0, timeoutMs: 30000, maxModelCalls: input.maxModelCalls, budgetMs: input.budgetMs };
    let calls = 0;
    const modelCall = async (messages, metadata = {}) => {
      if (controller.signal.aborted) throw Object.assign(new Error('operation_aborted'), { code: 'operation_aborted' });
      if (calls >= input.maxModelCalls) throw new Error('model_call_limit');
      report.modelCalls = ++calls;
      latestModelCallId = `model-${calls}`;
      client.traceContextState = { ...client.traceContextState, ...metadata, modelCallId: latestModelCallId };
      saveReport();
      const started = performance.now();
      const result = await completeWithMetrics(messages, { client: provider, timeoutMs: 30000, maxTokens, responseFormatJson: false, signal: controller.signal });
      report.requests.push({ callId: calls, elapsedMs: performance.now() - started, metrics: result.responseMetrics });
      saveReport();
      return result.content;
    };
    let result;
    if (input.mode === 'api-model') {
      const { runApiAgent } = await import('./src/api-agent.js');
      report.steps = [];
      result = await runApiAgent({ client, complete: modelCall, goal: input.goal, signal: controller.signal,
        maxModelCalls: input.maxModelCalls, budgetMs: Math.max(0, deadlineAt - Date.now()),
        acquireModel: modelQueue?.acquire, trace, m7: input.m7, actionInterface: report.actionInterface,
        correlation: () => ({ modelCallId: latestModelCallId }),
        beforeAction(entry) { trace('action_start', entry); },
        record(entry) { trace('action_end', entry); report.steps.push({ kind: entry.kind, route: entry.route, skill: entry.skill, error: entry.error }); saveReport(); } });
    } else {
      setLlmCall(modelCall);
      resetPlanner = () => setLlmCall(null);
      const agent = new CompetitionAgent(client, { maxReplans: input.maxModelCalls - 1, timeoutMs: input.budgetMs,
        signal: controller.signal, trace, m7: input.m7 });
      result = await agent.pursue(input.goal);
    }
    report.ok = result.ok;
    report.reason = result.reason;
    report.result = result;
    report.modelCalls = calls;
  } else throw new Error('unknown_agent');
} catch (error) {
  report.ok = false;
  report.reason = stopRequest ? stopRequest.reason : controller.signal.aborted ? 'deadline' : input.mode === 'task-engine'
    && /^[a-z0-9_]{1,80}$/.test(error.code ?? error.message ?? '') ? (error.code ?? error.message) : 'agent_failed';
  if (input.mode === 'task-engine') report.taskEngineStatus = report.result?.status
    ?? (stopRequest ? 'stopped' : controller.signal.aborted ? 'deadline' : 'infra_error');
  report.error = { name: error.name, code: /^[a-z0-9_]{1,80}$/i.test(String(error.code || '')) ? error.code : undefined, status: Number.isInteger(error.status) ? error.status : undefined };
} finally {
  clearTimeout(timer);
  narrator.close();
  try { await modelTokenizer?.close(); }
  catch (error) { record('tokenizer_helper_close_error', { reason: error.code ?? 'close_failed' }); }
  resetPlanner?.();
  report.finished = true;
  if (stopRequest) {
    report.status = stopRequest.outcome === 'success' ? 'stopped_by_evaluator' : 'stopped_by_runner';
    report.stopReason = stopRequest.reason;
    report.evaluatorOutcome = stopRequest.outcome;
    report.stopRequestId = stopRequest.requestId;
    const runtime = report.result?.runtime;
    const { unresolvedWorkerOperations } = await import('./src/processes.js');
    report.stopSnapshot = {
      controllerResult: report.result ?? null,
      metrics: report.result?.metrics ?? report.requests,
      unresolvedOperations: unresolvedWorkerOperations(runtime),
      versionLabel: report.versionLabel ?? report.result?.versions?.code ?? null,
    };
    report.unresolvedOperations = report.stopSnapshot.unresolvedOperations;
  } else report.status = 'finished';
  record('worker_end', { ok: report.ok, reason: report.reason, stopRequested: Boolean(stopRequest) });
  if (stopRequest) {
    const acknowledgment = { type: 'final_snapshot_ack', accepted: true,
      requestId: stopRequest.requestId, status: report.status, finished: report.finished, snapshot: report };
    report.stopAcknowledgment = { type: acknowledgment.type, accepted: true,
      requestId: stopRequest.requestId, status: report.status, finished: report.finished };
    saveReport();
    process.stdout.write(`${JSON.stringify(acknowledgment)}\n`);
  } else saveReport();
  process.stdin.pause();
  process.stdin.removeListener('data', acceptInputBytes);
}
process.exitCode = report.ok ? 0 : 1;
