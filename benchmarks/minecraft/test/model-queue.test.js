import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';

// Dynamic import makes the first TDD failure an assertion about the missing API.
let api;
try { api = await import('../src/model-queue.js'); } catch (error) {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
}
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
async function until(predicate) {
  for (let i = 0; i < 200; i++) { if (predicate()) return; await delay(5); }
  assert.fail('condition did not become true');
}
async function setup(t, handler, options) {
  assert.equal(typeof api?.startModelQueue, 'function', 'startModelQueue must exist');
  const broker = await api.startModelQueue(options);
  t.after(() => broker.close());
  const upstream = http.createServer(handler ?? ((req, res) => res.end('{"id":"ok"}')));
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  t.after(() => { upstream.closeAllConnections(); return new Promise(r => upstream.close(r)); });
  const baseUrl = `http://127.0.0.1:${upstream.address().port}/v1`;
  const client = (extra = {}) => api.createModelQueueClient({ url: broker.url, token: broker.token, runId: 'test', ...extra });
  const post = (path, body, token = broker.token) => fetch(broker.url + path, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { broker, client, baseUrl, post };
}

test('authenticated ephemeral broker grants FIFO leases, release is idempotent', async t => {
  const { broker, client, post } = await setup(t);
  assert.match(broker.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(broker.token.length >= 32);
  assert.equal((await post('/acquire', {}, 'wrong')).status, 401);
  const first = await client().acquire();
  const order = [];
  const second = client().acquire().then(r => { order.push(2); return r; });
  await until(() => broker.diagnostics.queued === 1);
  const third = client().acquire().then(r => { order.push(3); return r; });
  await until(() => broker.diagnostics.queued === 2);
  await first(); await first();
  const release2 = await second;
  assert.deepEqual(order, [2]);
  await release2(); await (await third)();
  assert.deepEqual(order, [2, 3]);
});

test('queued cancellation and deadlines leave no stale waiters; idle leases expire', async t => {
  const { broker, client } = await setup(t);
  const first = await client().acquire({ deadlineAt: Date.now() + 400 });
  const controller = new AbortController();
  const cancelled = assert.rejects(client().acquire({ signal: controller.signal }), /abort/i);
  await until(() => broker.diagnostics.queued === 1);
  controller.abort(); await cancelled;
  await until(() => broker.diagnostics.queued === 0);
  await assert.rejects(client().acquire({ deadlineAt: Date.now() + 40 }), /deadline/i);
  await until(() => broker.diagnostics.queued === 0);
  const release = await client().acquire();
  await first(); // Expired lease cannot release the new holder.
  assert.equal(broker.diagnostics.active, true);
  await release();
});

test('wrapped provider forwards JSON, credentials, path and timing without calling SDK', async t => {
  const seen = [];
  const { client, baseUrl } = await setup(t, async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    seen.push({ path: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
    res.setHeader('content-type', 'application/json'); res.end('{"id":"chat-1","choices":[]}');
  });
  const events = [];
  const c = client({ record: e => events.push(e) });
  const provider = c.wrapProvider({ untouched: 42 }, { baseUrl, apiKey: 'secret' });
  const body = { model: 'local', messages: [{ role: 'user', content: 'hi' }] };
  assert.equal(provider.untouched, 42);
  assert.deepEqual(await provider.chat.completions.create(body), { id: 'chat-1', choices: [] });
  const release = await c.acquire();
  await provider.chat.completions.create(body); await release();
  assert.deepEqual(seen, [1, 2].map(() => ({ path: '/v1/chat/completions', auth: 'Bearer secret', body })));
  assert.ok(events.some(e => Number.isFinite(e.queueWaitMs)));
  assert.ok(events.some(e => Number.isFinite(e.upstreamMs)));
});

test('disconnect and early release drain the upstream body before granting next lease', async t => {
  const started = deferred(), finish = deferred();
  let active = 0, maximum = 0, calls = 0;
  const { broker, client, baseUrl } = await setup(t, async (req, res) => {
    calls++; active++; maximum = Math.max(maximum, active);
    res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"id":');
    if (calls === 1) { started.resolve(); await finish.promise; }
    active--; res.end('"ok"}');
  });
  t.after(() => finish.resolve());
  const controller = new AbortController();
  const c = client(); const release = await c.acquire();
  const pending = assert.rejects(c.wrapProvider({}, { baseUrl }).chat.completions.create({}, { signal: controller.signal }), /abort/i);
  await started.promise;
  const next = client().wrapProvider({}, { baseUrl }).chat.completions.create({});
  await until(() => broker.diagnostics.queued === 1);
  controller.abort(); await pending; await release();
  await delay(50); assert.equal(calls, 1); assert.equal(broker.diagnostics.active, true);
  finish.resolve(); await next;
  assert.equal(calls, 2); assert.equal(maximum, 1);
});

test('unknown upstream transport outcome poisons pending and future acquisitions', async t => {
  const started = deferred(), breakConnection = deferred();
  const { broker, client, baseUrl } = await setup(t, async (req, res) => {
    started.resolve(); await breakConnection.promise; res.destroy();
  });
  const first = assert.rejects(client().wrapProvider({}, { baseUrl }).chat.completions.create({}), /poison|transport/i);
  await started.promise;
  const waiting = assert.rejects(client().acquire(), /poison|transport/i);
  await until(() => broker.diagnostics.queued === 1);
  breakConnection.resolve(); await first; await waiting;
  await assert.rejects(client().acquire(), /poison/i);
  assert.equal(broker.diagnostics.poisoned, true);
});

test('rejects remote targets, redirects and streaming; completed HTTP errors remain usable', async t => {
  const { client, baseUrl } = await setup(t, (req, res) => {
    res.writeHead(429, { 'content-type': 'application/json' }); res.end('{"error":{"message":"busy"}}');
  });
  await assert.rejects(client().wrapProvider({}, { baseUrl: 'http://example.com/v1' }).chat.completions.create({}), /loopback/i);
  await assert.rejects(client().wrapProvider({}, { baseUrl }).chat.completions.create({ stream: true }), /stream/i);
  await assert.rejects(client().wrapProvider({}, { baseUrl }).chat.completions.create({}), e => e.status === 429);
  await (await client().acquire())();
});

test('close rejects waiters and is idempotent and bounded with a stalled upstream', async t => {
  const started = deferred();
  const { broker, client, baseUrl } = await setup(t, () => started.resolve(), { upstreamTimeoutMs: 100 });
  const request = assert.rejects(client().wrapProvider({}, { baseUrl }).chat.completions.create({}));
  await started.promise;
  const waiting = assert.rejects(client().acquire(), /clos|poison/i);
  await until(() => broker.diagnostics.queued === 1);
  const start = Date.now();
  await Promise.all([broker.close(), broker.close()]);
  assert.ok(Date.now() - start < 2500);
  await waiting; await request;
});

test('invalid acquire deadline does not strand the client state', async t => {
  const { client } = await setup(t);
  const c = client();
  await assert.rejects(c.acquire({ deadlineAt: NaN }), /deadline/i);
  await (await c.acquire())();
});

test('invalid upstream headers do not strand a manually held lease', async t => {
  const { client, baseUrl } = await setup(t);
  const c = client(); const release = await c.acquire();
  await assert.rejects(c.wrapProvider({}, { baseUrl, apiKey: 'bad\nheader' }).chat.completions.create({}));
  assert.deepEqual(await c.wrapProvider({}, { baseUrl }).chat.completions.create({}), { id: 'ok' });
  await release();
});

test('does not follow upstream redirects outside loopback', async t => {
  const { client, baseUrl, broker } = await setup(t, (req, res) => {
    res.writeHead(302, { location: 'http://example.com/v1/chat/completions' }); res.end('{}');
  });
  await assert.rejects(client().wrapProvider({}, { baseUrl }).chat.completions.create({}), e => e.status === 302);
  assert.equal(broker.diagnostics.poisoned, false);
  await (await client().acquire())();
});

test('rejects overlapping completions using the same manual lease', async t => {
  const started = deferred(), finish = deferred();
  const { client, baseUrl } = await setup(t, async (req, res) => {
    started.resolve(); await finish.promise; res.end('{}');
  });
  t.after(() => finish.resolve());
  const c = client(); const release = await c.acquire();
  const provider = c.wrapProvider({}, { baseUrl });
  const pending = provider.chat.completions.create({});
  await started.promise;
  await assert.rejects(provider.chat.completions.create({}), e => e.status === 409);
  finish.resolve(); await pending; await release();
});

test('closing after a client disconnect still waits for upstream completion', async t => {
  const started = deferred(), finish = deferred();
  const { broker, client, baseUrl } = await setup(t, async (req, res) => {
    started.resolve(); await finish.promise; res.end('{}');
  });
  const controller = new AbortController();
  const request = assert.rejects(client().wrapProvider({}, { baseUrl }).chat.completions.create({}, { signal: controller.signal }));
  await started.promise; controller.abort(); await request;
  let closed = false;
  const closing = broker.close().then(() => { closed = true; });
  await delay(30); assert.equal(closed, false);
  finish.resolve(); await closing;
  assert.equal(broker.diagnostics.completed, 1);
});
