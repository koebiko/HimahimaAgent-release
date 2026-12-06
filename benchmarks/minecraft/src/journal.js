import fs from 'node:fs';
import readline from 'node:readline';
import { serializeError } from './error-record.js';

export function createJournal(file, { originWallMs = Date.now(), streamId = 'worker', ...context } = {}) {
  let sequence = 0;
  return (type, data = {}) => {
    const now = Date.now();
    const normalized = data.error instanceof Error ? { ...data, error: serializeError(data.error) } : data;
    const event = { ...normalized, ...context, schemaVersion: 3, streamId, sequence: ++sequence,
      eventId: `${context.runId || 'local'}:${streamId}:${sequence}`, at: new Date(now).toISOString(),
      atMs: now - originWallMs, type };
    if (file) fs.appendFileSync(file, JSON.stringify(event, (_key, value) => {
      if (value instanceof Map) return { $type: 'Map', entries: [...value] };
      if (value instanceof Set) return { $type: 'Set', values: [...value] };
      if (typeof value === 'bigint') return { $type: 'BigInt', value: String(value) };
      return value;
    }) + '\n', { encoding: 'utf8', mode: 0o600 });
    return event.sequence;
  };
}

export function instrumentProvider(provider, record, context = () => ({})) {
  const create = provider.chat.completions.create.bind(provider.chat.completions);
  let calls = 0;
  return { chat: { completions: { async create(body, options) {
    const callId = ++calls;
    const correlation = { ...context(), callId };
    correlation.modelCallId ||= `model-${callId}`;
    // Exact outgoing JSON body, recorded before dispatch. SDK authentication
    // headers and request options (including AbortSignal) never enter the log.
    record('model_request', { ...correlation, body: JSON.parse(JSON.stringify(body)) });
    const started = performance.now();
    try {
      const response = await create(body, options);
      record('model_response', { ...correlation, elapsedMs: performance.now() - started, response });
      return response;
    } catch (error) {
      record('model_error', { ...correlation, elapsedMs: performance.now() - started,
        error: serializeError(error) });
      throw error;
    }
  } } } };
}

const RECONCILED_FIELDS = ['actionId', 'decisionId', 'modelCallId', 'skillId', 'clientRequestId', 'planId', 'route'];

export function createWorkerReconciler({ outcome, reason } = {}) {
  const pending = new Map();
  let parseErrors = 0, workerEnded = false;
  const identifiers = { model_request: 'modelCallId', action_start: 'actionId', skill_start: 'skillId',
    decision_start: 'decisionId', plan_start: 'planId', client_request: 'clientRequestId' };
  const ends = { model_response: 'modelCallId', model_error: 'modelCallId', action_end: 'actionId',
    skill_end: 'skillId', skill_error: 'skillId', decision_end: 'decisionId', plan_end: 'planId',
    client_response: 'clientRequestId', client_error: 'clientRequestId' };
  return {
    feed(line) {
      if (line === '') return;
      let event;
      try { event = JSON.parse(line); } catch { parseErrors++; return; }
      if (event.type === 'worker_end') workerEnded = true;
      const key = identifiers[event.type] || ends[event.type];
      if (!key || !event[key]) return;
      const identity = `${key}:${event[key]}`;
      if (identifiers[event.type]) pending.set(identity, { ...event, startedEventId: event.eventId });
      else pending.delete(identity);
    },
    finish() {
      return { workerEnded, parseErrors, pending: [...pending.values()].map(event => ({
        startedEventId: event.startedEventId, startedType: event.type,
        ...Object.fromEntries(RECONCILED_FIELDS.map(field => [field, event[field]])),
        status: outcome === 'success' ? 'interrupted_by_evaluator' : 'interrupted_by_runner', reason: reason || outcome,
      })) };
    },
  };
}

export function reconcileWorker(raw, opts = {}) {
  const reconciler = createWorkerReconciler(opts);
  for (const line of raw.split('\n').filter(Boolean)) reconciler.feed(line);
  return reconciler.finish();
}

// Big model-io.jsonl files can exceed V8's maximum string length, so the harness reconciles them
// line by line instead of fs.readFile. ENOENT is an empty run, never a cleanup failure.
export async function reconcileWorkerFile(filePath, opts = {}) {
  const empty = () => ({ workerEnded: false, parseErrors: 0, pending: [] });
  if (!filePath) return empty();
  const reconciler = createWorkerReconciler(opts);
  try {
    const input = fs.createReadStream(filePath, { encoding: 'utf8' });
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    for await (const line of lines) reconciler.feed(line);
  } catch (error) {
    if (error.code === 'ENOENT') return empty();
    throw error;
  }
  return reconciler.finish();
}

export function publicConfig(value) {
  if (Array.isArray(value)) return value.map(publicConfig);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) =>
    !/api.?key|private.?key|password|secret|authorization|token$|cookie|credential|^username$|^email$/i.test(key))
    .map(([key, entry]) => [key, /url|endpoint/i.test(key) && typeof entry === 'string' ? cleanUrl(entry) : publicConfig(entry)]));
}

function cleanUrl(value) {
  try { const url = new URL(value); return url.origin + url.pathname; } catch { return '[invalid_url]'; }
}
