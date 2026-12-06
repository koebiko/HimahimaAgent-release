import { instrumentProvider } from './journal.js';
import { classifyAdvisorUsage } from '../../../cairn-fork/src/advisor/cost_guard.js';

const failure = code => Object.assign(new Error(code), { code });

export function validateModelBilling(mode = 'provider', endpoint) {
  if (!['provider', 'local'].includes(mode)) throw failure('invalid_model_billing');
  if (mode === 'local') {
    let url;
    try { url = new URL(endpoint); } catch { throw failure('invalid_local_model_endpoint'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
      || !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname.toLowerCase())) {
      throw failure('local_model_requires_loopback');
    }
  }
  return mode;
}

export function createLocalCostGuard() {
  let callCount = 0;
  const snapshot = () => ({ callCount, sessionCostUsd: 0, maxUsd: 0, ratio: 0, status: 'normal',
    preferLastValidatedPlan: false, refuseNewCalls: false, shouldLogoutAfterCurrentSkill: false });
  return {
    beforeCall: () => ({ ok: true, ...snapshot() }),
    recordCall(metrics = {}) {
      callCount++;
      return { ok: true, ...snapshot(), callCostUsd: 0,
        usageStatus: classifyAdvisorUsage(metrics).usageStatus };
    }, snapshot,
  };
}

async function loadDefaultDependencies() {
  const [{ default: config }, { default: OpenAI }, { completeWithMetrics }] = await Promise.all([
    import('../../../cairn-fork/src/config.js'),
    import('../../../cairn-fork/node_modules/openai/index.mjs'),
    import('../../../cairn-fork/src/advisor/deepseek.js'),
  ]);
  return { config: config.deepseek, OpenAI, completeWithMetrics };
}

export async function createTaskEngineModelSession({ maxModelCalls, modelBilling = 'provider', protocol = 'v2',
  deadlineAt, signal, modelQueue, maxTokens = 256, record = () => {}, onCall = () => {}, now = Date.now,
  loadDependencies = loadDefaultDependencies } = {}) {
  if (!Number.isSafeInteger(maxModelCalls) || maxModelCalls < 0) {
    throw failure('task_engine_model_call_cap_required');
  }
  if (!['provider', 'local'].includes(modelBilling) || !['v1', 'v2'].includes(protocol)) {
    throw failure('invalid_model_session');
  }
  let calls = 0;
  const session = { get modelCalls() { return calls; }, modelBilling, protocol,
    ...(modelQueue ? { acquire: modelQueue.acquire } : {}),
    policy: { maxRetries: 0, timeoutMs: 30000, maxModelCalls, deadlineAt } };
  if (maxModelCalls === 0) return session;
  let config = null, provider = null, completeWithMetrics = null, costGuard, OpenAI;
  if (maxModelCalls > 0) {
    ({ config, OpenAI, completeWithMetrics } = await loadDependencies());
    validateModelBilling(modelBilling, config.baseUrl);
    if (!config.apiKey && modelBilling !== 'local') throw failure('model_configuration_missing');
    const endpoint = new URL(config.baseUrl);
    const apiKey = config.apiKey || 'local-task-engine';
    const upstream = new OpenAI({ apiKey,
      baseURL: config.baseUrl, maxRetries: 0, timeout: 30000 });
    provider = instrumentProvider(modelQueue ? modelQueue.wrapProvider(upstream, { baseUrl: config.baseUrl, apiKey }) : upstream, record,
    () => ({ modelCallId: `model-${calls}` }));
    costGuard = modelBilling === 'local' ? createLocalCostGuard() : undefined;
    session.model = config.model;
    session.reasoningEffort = config.reasoningEffort;
    session.providerEndpoint = { origin: endpoint.origin, path: endpoint.pathname };
  }

  const send = async ({ messages, timeoutMs, signal: callSignal, maxTokens: requestMaxTokens }) => {
    if (calls >= maxModelCalls) throw failure('model_call_limit');
    if (!Array.isArray(messages) || !messages.length) throw failure('model_messages_required');
    if (signal?.aborted || callSignal?.aborted) throw failure('operation_aborted');
    const requestedTimeout = Number.isFinite(timeoutMs) ? timeoutMs : 30000;
    const boundedTimeout = Math.floor(Math.min(30000, requestedTimeout,
      Number.isSafeInteger(deadlineAt) ? deadlineAt - now() : Infinity));
    if (boundedTimeout <= 0) throw failure('task_deadline_exceeded');
    const callId = `model-${calls + 1}`;
    calls++;
    const started = now();
    await onCall({ modelCalls: calls, modelCallId: callId });
    const controller = new AbortController();
    const signals = [controller.signal, ...[signal, callSignal].filter(Boolean)];
    const requestSignal = signals.length > 1 ? AbortSignal.any(signals) : controller.signal;
    let timer, abortListener;
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => completeWithMetrics(messages, { client: provider,
          timeoutMs: boundedTimeout,
          maxTokens: Math.min(Number.isSafeInteger(maxTokens) && maxTokens >= 1 ? maxTokens : 256,
            Number.isSafeInteger(requestMaxTokens) && requestMaxTokens >= 1 ? requestMaxTokens : 256, 256),
          model: config.model, reasoningEffort: config.reasoningEffort, responseFormatJson: true,
          signal: requestSignal, ...(costGuard ? { costGuard } : {}) })),
        new Promise((_, reject) => {
          abortListener = () => reject(failure('operation_aborted'));
          requestSignal.addEventListener('abort', abortListener, { once: true });
          timer = setTimeout(() => { reject(failure('model_timeout')); controller.abort(); }, boundedTimeout);
          if (requestSignal.aborted) abortListener();
        }),
      ]);
      const elapsedMs = now() - started;
      record('task_engine_model_metrics', { modelCallId: callId, protocol, modelBilling, elapsedMs,
        metrics: result.responseMetrics });
      await onCall({ modelCalls: calls, modelCallId: callId, elapsedMs, metrics: result.responseMetrics });
      return result.content;
    } catch (error) {
      record('task_engine_model_error', { modelCallId: callId,
        reason: error.code ?? 'model_error', elapsedMs: now() - started });
      throw failure(error.code === 'operation_aborted' ? 'operation_aborted' : 'model_error');
    } finally {
      clearTimeout(timer);
      if (abortListener) requestSignal.removeEventListener('abort', abortListener);
    }
  };

  if (protocol === 'v2') {
    // M5 owns message construction and validation. Preserve its message array
    // byte-for-byte at this transport boundary; never wrap choose_route here.
    session.complete = send;
  } else {
    session.requestReplan = async (payload, options = {}) => {
      // Legacy planning already built its payload; serialize transport here.
      // Unlike v2, observations in that payload can predate the queue wait.
      const release = await modelQueue?.acquire({ signal: signal && options.signal
        ? AbortSignal.any([signal, options.signal]) : options.signal ?? signal, deadlineAt });
      try {
      const messages = [
        { role: 'system', content: 'Choose only a supplied safe route ID or abandon this phase. Return exactly {"decision":"choose_route","routeId":"..."} or {"decision":"blocked","reason":"no_supported_route"}. No coordinates, calls, code or extra fields.' },
        { role: 'user', content: JSON.stringify(payload) },
      ];
      return await send({ messages, timeoutMs: options.timeoutMs, signal: options.signal });
      } finally { await release?.(); }
    };
  }
  return session;
}
