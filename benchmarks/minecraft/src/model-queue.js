import http from 'node:http';
import https from 'node:https';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

const UPSTREAM_MS = 120_000;
const error = (message, status = 400) => Object.assign(new Error(message), { status });
const reply = (res, status, body) => {
  if (!res.destroyed && !res.writableEnded) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }
};
function loopback(value) {
  let url;
  try { url = new URL(value); } catch { throw error('HTTP loopback URL required'); }
  if (url.protocol !== 'http:' || url.username || url.password || url.search || url.hash
    || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw error('HTTP loopback URL required');
  }
  // Pin localhost to a literal loopback address; never trust DNS or redirects.
  if (url.hostname === 'localhost') url.hostname = '127.0.0.1';
  return url;
}
function upstreamTarget(value) {
  let url;
  try { url = new URL(value); } catch { throw error('invalid upstream URL'); }
  if (url.protocol === 'http:') return loopback(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw error('invalid upstream URL');
  return url;
}
async function readJson(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16 * 1024 * 1024) throw error('request too large', 413);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString()); }
  catch { throw error('invalid JSON'); }
}
function deadline(value, fallback = Date.now() + UPSTREAM_MS) {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value)) throw error('invalid deadlineAt');
  return Math.min(value, fallback);
}

/** One broker per benchmark coordinator; share only url/token with workers.
 * diagnostics is a live snapshot. close drains the active upstream request.
 */
export async function startModelQueue({ upstreamTimeoutMs = UPSTREAM_MS } = {}) {
  if (!Number.isSafeInteger(upstreamTimeoutMs) || upstreamTimeoutMs <= 0) throw error('invalid upstream timeout');
  const token = randomBytes(32).toString('hex');
  const auth = Buffer.from(`Bearer ${token}`);
  const queue = [];
  let active = null, poisoned = null, closed = false, closing;
  let outgoing = null;
  let drain = Promise.resolve();
  const diagnostics = {
    get queued() { return queue.length; },
    get active() { return active !== null; },
    get inFlight() { return Boolean(active?.busy); },
    get poisoned() { return poisoned !== null; },
    get poisonReason() { return poisoned; },
    get closed() { return closed; },
    completed: 0, totalQueueWaitMs: 0, maxQueueWaitMs: 0, totalUpstreamMs: 0, peakQueued: 0,
  };
  function remove(waiter) {
    const index = queue.indexOf(waiter);
    if (index !== -1) queue.splice(index, 1);
    clearTimeout(waiter.timer);
  }
  function free(lease) {
    if (active !== lease || lease.busy) return;
    clearTimeout(lease.timer);
    active = null;
    pump();
  }
  function pump() {
    if (active || closed || poisoned) return;
    while (queue.length) {
      const waiter = queue[0]; remove(waiter);
      if (waiter.res.destroyed) continue;
      if (waiter.deadlineAt <= Date.now()) {
        reply(waiter.res, 408, { error: 'deadline exceeded' }); continue;
      }
      const lease = { id: waiter.id, deadlineAt: waiter.deadlineAt, busy: false, released: false };
      active = lease;
      lease.timer = setTimeout(() => free(lease), lease.deadlineAt - Date.now());
      const queueWaitMs = Date.now() - waiter.start;
      diagnostics.totalQueueWaitMs += queueWaitMs;
      diagnostics.maxQueueWaitMs = Math.max(diagnostics.maxQueueWaitMs, queueWaitMs);
      reply(waiter.res, 200, { leaseId: lease.id, queueWaitMs });
      break;
    }
  }
  function poison(reason) {
    poisoned ??= reason;
    for (const waiter of [...queue]) {
      remove(waiter); reply(waiter.res, 503, { error: `queue poisoned: ${poisoned}` });
    }
  }
  function release(id) {
    const waiter = queue.find(w => w.id === id);
    if (waiter) { remove(waiter); reply(waiter.res, 409, { error: 'acquire aborted' }); }
    if (active?.id === id) {
      active.released = true;
      free(active); // busy leases stay held until the upstream body ends.
    }
  }
  async function complete(data, res) {
    const lease = active;
    if (!lease || lease.id !== data.leaseId || lease.released || lease.deadlineAt <= Date.now()) {
      throw error('invalid or expired lease', 409);
    }
    if (lease.busy) throw error('lease already has an active completion', 409);
    const target = upstreamTarget(data.baseUrl);
    if (!data.body || typeof data.body !== 'object' || Array.isArray(data.body)) throw error('body required');
    if (data.body.stream) throw error('streaming is unsupported');
    target.pathname = target.pathname.replace(/\/$/, '') + '/chat/completions';
    const payload = JSON.stringify(data.body);
    if (data.apiKey !== undefined) http.validateHeaderValue('authorization', `Bearer ${data.apiKey}`);
    lease.busy = true;
    clearTimeout(lease.timer);
    const start = Date.now();
    // No downstream abort signal is ever attached to this request.
    const pending = new Promise(resolve => {
      let settled = false;
      const finish = (failure, result) => {
        if (settled) return;
        settled = true; clearTimeout(timer); outgoing = null;
        if (failure) {
          poison(`upstream transport outcome unknown: ${failure.message}`);
          reply(res, 503, { error: `queue poisoned: ${poisoned}` });
        } else {
          diagnostics.completed++;
          diagnostics.totalUpstreamMs += Date.now() - start;
          reply(res, 200, { ...result, upstreamMs: Date.now() - start });
        }
        lease.busy = false;
        if (lease.released || res.destroyed || lease.deadlineAt <= Date.now() || closed || poisoned) free(lease);
        else lease.timer = setTimeout(() => free(lease), lease.deadlineAt - Date.now());
        resolve();
      };
      const req = (target.protocol === 'https:' ? https : http).request(target, {
        method: 'POST', agent: false,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload),
          ...(data.apiKey ? { authorization: `Bearer ${data.apiKey}` } : {}) },
      }, upstream => {
        const chunks = [];
        upstream.on('data', chunk => chunks.push(chunk));
        upstream.on('error', e => finish(e));
        upstream.on('end', () => finish(null, { status: upstream.statusCode, body: Buffer.concat(chunks).toString() }));
      });
      outgoing = req;
      const timer = setTimeout(() => {
        const failure = new Error('upstream drain timeout');
        finish(failure); req.destroy(failure);
      }, upstreamTimeoutMs);
      req.on('error', e => finish(e));
      req.end(payload);
    });
    drain = pending;
    await pending;
  }
  const server = http.createServer(async (req, res) => {
    try {
      const supplied = Buffer.from(req.headers.authorization ?? '');
      if (supplied.length !== auth.length || !timingSafeEqual(supplied, auth)) {
        reply(res, 401, { error: 'unauthorized' }); req.resume(); return;
      }
      if (req.method !== 'POST') throw error('POST required', 405);
      const data = await readJson(req);
      if (!data || typeof data !== 'object') throw error('object required');
      // Release remains safe after closure or poisoning.
      if (req.url === '/release') { release(data.leaseId); reply(res, 200, { ok: true }); return; }
      if (closed) throw error('queue closed', 503);
      if (poisoned) throw error(`queue poisoned: ${poisoned}`, 503);
      if (req.url === '/acquire') {
        const id = data.leaseId;
        if (typeof id !== 'string' || id.length < 16 || id.length > 128) throw error('leaseId required');
        if (active?.id === id || queue.some(w => w.id === id)) throw error('duplicate acquire', 409);
        const expires = deadline(data.deadlineAt);
        if (expires <= Date.now()) throw error('deadline exceeded', 408);
        const waiter = { id, res, deadlineAt: expires, start: Date.now() };
        waiter.timer = setTimeout(() => {
          remove(waiter); reply(res, 408, { error: 'deadline exceeded' });
        }, expires - Date.now());
        res.on('close', () => {
          remove(waiter);
          if (!res.writableFinished) release(id);
        });
        queue.push(waiter); diagnostics.peakQueued = Math.max(diagnostics.peakQueued, queue.length); pump(); return;
      }
      if (req.url === '/completion') { await complete(data, res); return; }
      throw error('unknown route', 404);
    } catch (e) { reply(res, e.status ?? 500, { error: e.message }); }
  });
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`, token, diagnostics,
    close() {
      if (closing) return closing;
      closed = true;
      for (const waiter of [...queue]) { remove(waiter); reply(waiter.res, 503, { error: 'queue closed' }); }
      if (active && !active.busy) free(active);
      closing = drain.then(() => new Promise(resolve => {
        const timer = setTimeout(() => {
          if (outgoing) { poison('closed during upstream execution'); outgoing.destroy(new Error('queue closed')); }
          server.closeAllConnections(); resolve();
        }, 1000);
        server.close(() => { clearTimeout(timer); resolve(); });
        server.closeIdleConnections();
      }));
      return closing;
    },
  };
}

function scope(signals, deadlineAt) {
  const controller = new AbortController();
  const abort = () => controller.abort(error('operation aborted'));
  for (const signal of signals.filter(Boolean)) {
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  }
  let timer;
  if (deadlineAt !== undefined) {
    if (!Number.isFinite(deadlineAt)) throw error('invalid deadlineAt');
    const expire = () => controller.abort(error('deadline exceeded'));
    if (deadlineAt <= Date.now()) expire();
    else timer = setTimeout(expire, Math.min(deadlineAt - Date.now(), 2 ** 31 - 1));
  }
  return { signal: controller.signal, dispose() {
    clearTimeout(timer);
    for (const signal of signals.filter(Boolean)) signal.removeEventListener('abort', abort);
  } };
}

/** A client holds at most one lease. All completions must use wrapProvider.
 * create(body, {signal, deadlineAt}) supports non-streaming OpenAI JSON only.
 * record receives {type, runId, queueWaitMs} or {type, runId, upstreamMs}.
 */
export function createModelQueueClient({ url, token, runId, signal, deadlineAt, record = () => {} }) {
  const endpoint = loopback(url).href.replace(/\/$/, '');
  let held = null, acquiring = false;
  const emit = event => { try { record({ ...event, runId }); } catch { /* telemetry cannot strand a lease */ } };
  async function post(path, body, requestSignal) {
    requestSignal?.throwIfAborted();
    const response = await fetch(endpoint + path, {
      method: 'POST', redirect: 'error', signal: requestSignal,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) throw error(result.error ?? 'broker request failed', response.status);
    return result;
  }
  const releaseId = id => post('/release', { leaseId: id }, AbortSignal.timeout(2000));
  function bounds(options = {}) {
    for (const value of [deadlineAt, options.deadlineAt]) {
      if (value !== undefined && !Number.isFinite(value)) throw error('invalid deadlineAt');
    }
    const expires = Math.min(deadlineAt ?? Infinity, options.deadlineAt ?? Infinity);
    return { expires: Number.isFinite(expires) ? expires : undefined,
      signals: [signal, options.signal] };
  }
  async function acquire(options = {}) {
    if (held || acquiring) throw error('client already holds or is acquiring a lease', 409);
    const { expires, signals } = bounds(options);
    acquiring = true;
    const id = randomUUID();
    const budget = scope(signals, deadline(expires));
    const queuedAt = Date.now();
    emit({ type: 'model_queue_wait' });
    try {
      const result = await post('/acquire', { leaseId: id, runId, deadlineAt: expires }, budget.signal);
      budget.signal.throwIfAborted();
      let released;
      const release = () => {
        if (!released) {
          if (held?.id === id) held = null;
          released = releaseId(id);
        }
        return released;
      };
      held = { id, release };
      emit({ type: 'model_queue_acquired', queueWaitMs: result.queueWaitMs });
      return release;
    } catch (e) {
      // The response may have been lost after granting. The client-generated id
      // lets cleanup cancel either a waiter or that exact lease.
      await releaseId(id).catch(() => {});
      emit({ type: 'model_queue_cancelled', queueWaitMs: Date.now() - queuedAt });
      throw e;
    } finally { acquiring = false; budget.dispose(); }
  }
  return { acquire, wrapProvider(provider, { baseUrl, apiKey }) {
    return { ...provider, chat: { ...provider?.chat, completions: { ...provider?.chat?.completions,
      async create(body, options = {}) {
        const { expires, signals } = bounds(options);
        const budget = scope(signals, expires);
        let release;
        try {
          budget.signal.throwIfAborted();
          if (!held) release = await acquire({ signal: budget.signal, deadlineAt: expires });
          const leaseId = held.id;
          const requestDeadline = Math.min(expires ?? Infinity,
            Number.isFinite(options.timeout) ? Date.now() + options.timeout : Infinity);
          const completionScope = scope([budget.signal], Number.isFinite(requestDeadline) ? requestDeadline : undefined);
          let result;
          try { result = await post('/completion', { leaseId, baseUrl, apiKey, body, runId }, completionScope.signal); }
          finally { completionScope.dispose(); }
          emit({ type: 'model_queue_completion', upstreamMs: result.upstreamMs });
          let parsed;
          try { parsed = JSON.parse(result.body); } catch { throw error('upstream returned invalid JSON', result.status); }
          if (result.status < 200 || result.status >= 300) {
            throw Object.assign(error(parsed.error?.message ?? `upstream HTTP ${result.status}`, result.status), { error: parsed.error });
          }
          return parsed;
        } finally { budget.dispose(); if (release) await release(); }
      },
    } } };
  } };
}
