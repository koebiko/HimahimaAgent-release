import http from 'node:http';
import { once } from 'node:events';

const ROUTES = new Set(['status', 'inventory', 'find_blocks', 'get_block', 'get_section', 'get_entities', 'events', 'advancements',
  'move_to', 'dig', 'place', 'interact', 'use_item', 'attack', 'shoot', 'craft', 'window/view', 'window/act',
  // `connect` re-establishes a dropped bot session; without it the controller's reconnect was
  // answered with benchmark_route_denied (run 876acd21, two session_reconnect failures).
  'equip', 'posture', 'vehicle', 'dismount', 'drop', 'stop', 'control', 'look', 'chat', 'connect']);
const FURNACE_WINDOWS = new Set(['furnace', 'blast_furnace', 'smoker']);
const EVENT_POLL_ROUTES = new Set(['attack', 'shoot']);
// f13fe302: 292,800 get_block calls inflated environment.jsonl past 512 MB and
// starved the server. Fast successful reads are aggregated; slow, failed and
// action calls keep their full request/response pair. A burst above 2,000 per 5 s
// (normal exploration stays far below) also warns and backs off 15 ms.
const HIGH_FREQ_READ_ROUTES = new Set(['get_block', 'get_section']);
const HIGH_FREQ_SLOW_MS = 200;
const HIGH_FREQ_SUMMARY_EVERY = 1000;
const HIGH_FREQ_SUMMARY_WINDOW_MS = 10000;
const HIGH_FREQ_SURGE_LIMIT = 2000;
const HIGH_FREQ_SURGE_WINDOW_MS = 5000;
const HIGH_FREQ_SURGE_WARN_MS = 10000;
const HIGH_FREQ_SURGE_BACKOFF_MS = 15;
const RECEIPTS_LIMIT = 50000;

function windowType(result) {
  const window = result?.window;
  const raw = typeof window === 'string' ? window
    : typeof window?.window === 'string' ? window.window
      : typeof window?.type === 'string' ? window.type : null;
  return typeof raw === 'string' ? raw.replace(/^minecraft:/, '') : null;
}

function isMerchantWindow(result) {
  const type = windowType(result);
  if (type === 'merchant' || type === 'villager') return true;
  const target = result?.window?.target;
  return typeof target === 'string' && target.replace(/^minecraft:/, '') === 'villager';
}

function targetPos(body) {
  const pos = Array.isArray(body?.target?.pos) ? body.target.pos : body?.pos;
  if (!Array.isArray(pos) || pos.length !== 3) return null;
  const numbers = pos.map(Number);
  return numbers.every(Number.isFinite) ? numbers : null;
}

function matchesFurnace(body, furnace) {
  if (!Array.isArray(furnace)) return false;
  const pos = targetPos(body);
  return !!pos && JSON.stringify(pos) === JSON.stringify(furnace);
}

function countMap(value) {
  const result = {};
  if (value && typeof value === 'object' && typeof value.name === 'string') {
    const count = Number(value.count);
    if (Number.isFinite(count) && count > 0) result[value.name] = count;
  } else if (Array.isArray(value)) {
    for (const entry of value) {
      const count = Number(entry?.count);
      if (typeof entry?.name === 'string' && Number.isFinite(count) && count > 0) {
        result[entry.name] = (result[entry.name] || 0) + count;
      }
    }
  } else if (value && typeof value === 'object') {
    for (const [name, count] of Object.entries(value)) {
      const parsed = Number(count);
      if (Number.isFinite(parsed) && parsed > 0) result[name] = parsed;
    }
  }
  return result;
}

function walkTakes(done, option, output) {
  // The API may return select and take as sibling entries, so selected must carry forward.
  let current = option;
  for (const entry of done || []) {
    if (!entry || typeof entry !== 'object') continue;
    if (Number.isInteger(entry.selected)) current = entry.selected;
    else if (Number.isInteger(entry.option)) current = entry.option;
    if (entry.from === 'output' && entry.took && typeof entry.took === 'object') {
      output.push({ took: entry.took, option: current });
    }
    if (Array.isArray(entry.results)) walkTakes(entry.results, current, output);
  }
}

function normalizeGameEvent(event) {
  switch (event?.type) {
    case 'pickup': {
      const count = Number(event.count);
      if (typeof event.item !== 'string' || !Number.isFinite(count) || count <= 0) return [];
      return [{ kind: 'pickup', item: event.item, count, source: 'gateway_events' }];
    }
    case 'hurt':
      return [{ kind: 'hurt', damage: Number.isFinite(Number(event.damage)) ? Number(event.damage) : 0,
        damage_source: typeof event.source === 'string' ? event.source : null, source: 'gateway_events' }];
    case 'sleep':
      return [{ kind: 'slept', source: 'gateway_events' }];
    case 'death':
      return [{ kind: 'death', source: 'gateway_events' }];
    default:
      return [];
  }
}

// Only server responses reach this function. Request bodies are used for correlation
// (target position, requested advancement ids), never as the claimed outcome.
export function normalizeServerEffects({ route, body, result, runId, atMs, furnace, seenAdvancements }) {
  const events = [];
  const push = event => events.push({ runId, atMs, ...event });

  const craftedGain = Number(result?.gained);
  if (route === 'craft' && typeof result?.crafted === 'string'
    && Number.isFinite(craftedGain) && craftedGain > 0) {
    push({ kind: 'crafted', item: result.crafted, count: craftedGain, source: 'gateway_craft' });
  }

  if (route === 'dig' && typeof result?.dug === 'string') {
    const pos = targetPos(body);
    push({ kind: 'block_broken', block: result.dug, gained: countMap(result.gained),
      tool: typeof result.tool === 'string' ? result.tool : null, ...(pos ? { pos } : {}), source: 'gateway_dig' });
  }

  if (route === 'window/act' && result) {
    const type = windowType(result);
    const takes = [];
    walkTakes(result.done, undefined, takes);
    const options = Array.isArray(result.window?.options) ? result.window.options : null;
    for (const take of takes) {
      const took = countMap(take.took);
      if (!Object.keys(took).length) continue;
      if (isMerchantWindow(result)) {
        const option = options && Number.isInteger(take.option) ? options[take.option] : null;
        const paid = option ? countMap(option.give) : null;
        const received = option ? countMap(option.get) : null;
        const uses = Number(option?.uses);
        const maxUses = Number(option?.max_uses);
        for (const [item, count] of Object.entries(took)) {
          push({ kind: 'trade', item, count, took, ...(paid && Object.keys(paid).length ? { paid } : {}),
            ...(received && Object.keys(received).length ? { received } : {}),
            ...(Number.isInteger(take.option) ? { option: take.option } : {}), station: 'merchant',
            ...(Number.isFinite(uses) ? { uses } : {}), ...(Number.isFinite(maxUses) ? { maxUses } : {}),
            ...(result.window?.info && typeof result.window.info === 'object' ? { merchantInfo: result.window.info } : {}),
            ...(type ? { windowKind: type } : {}),
            target: typeof result.window?.target === 'string' ? result.window.target : null, source: 'gateway_window' });
        }
      } else if (FURNACE_WINDOWS.has(type)) {
        const target = matchesFurnace(body, furnace) ? 'workshop_furnace' : null;
        for (const [item, count] of Object.entries(took)) {
          push({ kind: 'furnace_output', item, count, ...(target ? { target } : {}), station: type, source: 'gateway_window' });
        }
      } else if (type === 'crafting') {
        for (const [item, count] of Object.entries(took)) {
          push({ kind: 'crafted', item, count, source: 'gateway_window' });
        }
      } else {
        for (const [item, count] of Object.entries(took)) {
          push({ kind: 'window_take', item, count, station: type, source: 'gateway_window' });
        }
      }
    }
  }

  if (route === 'advancements' && Array.isArray(result?.advancements)) {
    const requested = Array.isArray(body?.ids) ? new Set(body.ids.filter(id => typeof id === 'string')) : null;
    let emitted = 0;
    for (const advancement of result.advancements) {
      if (emitted >= 64) break;
      if (!advancement || typeof advancement.id !== 'string' || advancement.status !== 'completed') continue;
      if (!advancement.id.startsWith('benchmark:')) continue;
      if (requested && !requested.has(advancement.id)) continue;
      if (seenAdvancements) {
        if (seenAdvancements.has(advancement.id)) continue;
        seenAdvancements.add(advancement.id);
      }
      push({ kind: 'advancement', advancement: advancement.id, source: 'server_advancement' });
      emitted++;
    }
  }

  return events;
}

export async function startGateway({ call, runId, budgetMs, elapsed, furnace, observeEvents = true, record = () => {}, onReceipt = () => {} }) {
  const evidence = [], receipts = [];
  const controller = new AbortController();
  const startedWallMs = Date.now();
  let closed = false, sealed = false;
  let lastEventSeq = -1;
  const seenAdvancements = new Set();
  let requests = 0;
  const pending = new Map();
  const readStats = new Map();
  const surgeWindow = [];
  let lastSurgeAt = -Infinity, receiptDrops = 0;
  const flushReadSummary = route => {
    const stats = readStats.get(route);
    if (!stats?.count) return;
    record('api_read_summary', { route, count: stats.count,
      avgMs: Math.round(stats.totalMs / stats.count * 10) / 10, maxMs: stats.maxMs });
    readStats.set(route, { count: 0, totalMs: 0, maxMs: 0, sinceMs: elapsed() });
  };
  const noteRead = (route, durationMs) => {
    const stats = readStats.get(route) ?? { count: 0, totalMs: 0, maxMs: 0, sinceMs: elapsed() };
    stats.count++;
    stats.totalMs += durationMs;
    stats.maxMs = Math.max(stats.maxMs, durationMs);
    readStats.set(route, stats);
    if (stats.count >= HIGH_FREQ_SUMMARY_EVERY
      || elapsed() - stats.sinceMs >= HIGH_FREQ_SUMMARY_WINDOW_MS) flushReadSummary(route);
  };
  const pushReceipt = receipt => {
    if (receipts.length < RECEIPTS_LIMIT) receipts.push(receipt);
    else receiptDrops++;
  };
  // Observers need the original request body and server response; the public
  // receipts list stays metadata-only. A failing observer must never change
  // what the agent receives.
  const notifyReceipt = receipt => {
    try { onReceipt(receipt); } catch { /* observer errors are diagnostics only */ }
  };
  const invoke = async (route, body, options, correlation = {}, internal = false) => {
    const requestId = `${runId}:api:${++requests}`;
    const startedMs = elapsed();
    const highFreq = HIGH_FREQ_READ_ROUTES.has(route) && !internal;
    if (highFreq) {
      while (surgeWindow.length && startedMs - surgeWindow[0] >= HIGH_FREQ_SURGE_WINDOW_MS) surgeWindow.shift();
      surgeWindow.push(startedMs);
      if (surgeWindow.length > HIGH_FREQ_SURGE_LIMIT) {
        if (startedMs - lastSurgeAt >= HIGH_FREQ_SURGE_WARN_MS) {
          lastSurgeAt = startedMs;
          record('api_rate_surge', { route, count: surgeWindow.length, windowMs: HIGH_FREQ_SURGE_WINDOW_MS,
            backoffMs: HIGH_FREQ_SURGE_BACKOFF_MS });
        }
        await new Promise(resolve => setTimeout(resolve, HIGH_FREQ_SURGE_BACKOFF_MS));
      }
    }
    const fields = { ...correlation, requestId, route, body, internal, taskMs: startedMs };
    // A fast successful high-frequency read is fully described by the aggregate;
    // failures and slow reads keep the verbatim pair for evidence.
    if (!highFreq) record('api_request', fields);
    pending.set(requestId, fields);
    try {
      const result = route.split('?')[0] === 'chat' && !internal
        ? { sent: false, suppressed: true }
        : await call(route, body, options);
      const durationMs = elapsed() - startedMs;
      if (highFreq && durationMs < HIGH_FREQ_SLOW_MS) noteRead(route, durationMs);
      else {
        if (highFreq) record('api_request', fields);
        if (!sealed) record('api_response', { ...fields, taskMs: elapsed(), result, afterFence: closed });
      }
      return result;
    } catch (error) {
      if (highFreq) record('api_request', fields);
      if (!sealed) record('api_error', { ...fields, taskMs: elapsed(), afterFence: closed,
        error: { name: error.name, code: error.code, details: error.details } });
      throw error;
    } finally { pending.delete(requestId); }
  };

  const ingestServerEvents = (list, atMs) => {
    if (!Array.isArray(list)) return;
    for (const event of list) {
      if (!event || !Number.isFinite(event.seq)) continue;
      if (lastEventSeq >= 0 && event.seq <= lastEventSeq) continue;
      lastEventSeq = Math.max(lastEventSeq, event.seq);
      if (Number.isFinite(event.t) && event.t < startedWallMs) continue;
      for (const normalized of normalizeGameEvent(event)) evidence.push({ runId, atMs, ...normalized });
    }
  };

  const pollEvents = async ({ force = false } = {}) => {
    if ((!observeEvents && !force) || closed || elapsed() >= budgetMs) return;
    for (let page = 0; page < 3; page++) {
      const startedMs = elapsed();
      try {
        const result = await invoke('events', { since: lastEventSeq >= 0 ? lastEventSeq : 0, limit: 500 },
          { signal: controller.signal, timeoutMs: Math.max(1, budgetMs - elapsed()) }, {}, true);
        const atMs = elapsed();
        if (closed || atMs > budgetMs) return;
        pushReceipt({ route: 'events', startedMs, atMs, ok: true, internal: true });
        ingestServerEvents(result?.events, atMs);
        if (Number.isFinite(result?.last_seq)) lastEventSeq = Math.max(lastEventSeq, result.last_seq);
        if (!result?.has_more) break;
      } catch (error) {
        pushReceipt({ route: 'events', startedMs, atMs: elapsed(), ok: false, internal: true,
          code: /^[a-z0-9_]{1,80}$/.test(error.code || '') ? error.code : 'gateway_request_failed' });
        return;
      }
    }
  };

  const server = http.createServer(async (request, response) => {
    const reply = (status, data) => {
      if (response.destroyed) return;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(data));
    };
    const url = new URL(request.url, 'http://127.0.0.1');
    const route = url.pathname.replace(/^\/api\/v1\//, '').replace(/^\//, '');
    if (!ROUTES.has(route) || !['GET', 'POST'].includes(request.method)) return reply(403, { ok: false, error: { code: 'benchmark_route_denied' } });
    if (closed || elapsed() >= budgetMs) return reply(410, { ok: false, error: { code: 'benchmark_closed' } });
    let body;
    try {
      let raw = '';
      for await (const chunk of request) {
        raw += chunk;
        if (Buffer.byteLength(raw) > 65536) return reply(413, { ok: false, error: { code: 'request_too_large' } });
      }
      body = raw ? JSON.parse(raw) : undefined;
      const startedMs = elapsed();
      if (closed || startedMs >= budgetMs) return reply(410, { ok: false, error: { code: 'benchmark_closed' } });
      let correlation = {};
      try {
        const header = request.headers['x-benchmark-trace'];
        if (typeof header === 'string' && header.length <= 2048) {
          const parsed = JSON.parse(header);
          for (const key of ['decisionId', 'modelCallId', 'skillId', 'actionId', 'clientRequestId', 'planId']) {
            if (typeof parsed[key] === 'string' && /^[a-zA-Z0-9_:.-]{1,180}$/.test(parsed[key])) correlation[key] = parsed[key];
          }
        }
      } catch { /* Correlation metadata never affects public API behavior. */ }
      const result = await invoke(route + url.search, body, { signal: controller.signal, timeoutMs: Math.max(1, budgetMs - startedMs) }, correlation);
      const atMs = elapsed();
      const durationMs = atMs - startedMs;
      if (!(HIGH_FREQ_READ_ROUTES.has(route) && durationMs < HIGH_FREQ_SLOW_MS)) pushReceipt({ route, startedMs, atMs, ok: true });
      notifyReceipt({ route, body, result, ok: true, atMs });
      if (closed || atMs > budgetMs) return reply(410, { ok: false, error: { code: 'benchmark_closed' } });
      if (route === 'events') {
        ingestServerEvents(result?.events, atMs);
        if (Number.isFinite(result?.last_seq)) lastEventSeq = Math.max(lastEventSeq, result.last_seq);
      } else {
        evidence.push(...normalizeServerEffects({ route, body, result, runId, atMs, furnace, seenAdvancements }));
        if (EVENT_POLL_ROUTES.has(route)) await pollEvents();
      }
      reply(200, { ok: true, result });
    } catch (error) {
      const code = /^[a-z0-9_]{1,80}$/.test(error.code || '') ? error.code : 'gateway_request_failed';
      pushReceipt({ route, atMs: elapsed(), ok: false, code });
      notifyReceipt({ route, body, ok: false, code, atMs: elapsed() });
      // A rate-limit backoff is the one numeric detail the client needs: pass a finite,
      // non-negative retry_after_ms through so the section cache can honour it.
      const retry = Number(error.details?.retry_after_ms ?? error.retry_after_ms);
      const recovered = Number.isFinite(retry) && retry >= 0 ? { retry_after_ms: retry } : {};
      reply(400, { ok: false, error: { code, ...recovered } });
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { url: `http://127.0.0.1:${server.address().port}/api/v1`, evidence, receipts,
    collectEvents: () => pollEvents({ force: true }),
    fence() { closed = true; controller.abort(); },
    async close() {
      closed = true; controller.abort();
      for (const route of readStats.keys()) flushReadSummary(route);
      if (receiptDrops) record('api_receipts_dropped', { dropped: receiptDrops, limit: RECEIPTS_LIMIT });
      const until = Date.now() + 2000;
      while (pending.size && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10));
      for (const request of pending.values()) record('api_unresolved', { ...request, status: 'result_unknown_at_close' });
      server.closeAllConnections();
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      sealed = true;
    },
  };
}
