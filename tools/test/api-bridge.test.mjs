import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApiProxy, parseBridgeArgs } from '../api-bridge.mjs';

test('createApiProxy forwards GET, POST, query params, and Authorization headers', async t => {
  const received = [];
  const upstream = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    received.push({ method: req.method, url: req.url, auth: req.headers.authorization, contentType: req.headers['content-type'], body });
    res.writeHead(req.url === '/api/v1/status' && !req.headers.authorization ? 401 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, method: req.method, url: req.url, body: body ? JSON.parse(body) : null }));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));

  const upstreamPort = upstream.address().port;
  const proxy = await createApiProxy({ target: `http://127.0.0.1:${upstreamPort}`, port: 0 });
  t.after(() => proxy.close());

  const unauthRes = await fetch(`${proxy.url}/api/v1/status`);
  assert.equal(unauthRes.status, 401);

  const postRes = await fetch(`${proxy.url}/api/v1/events?since=10&limit=50`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer test-token-123' },
    body: JSON.stringify({ hello: 'world' }),
  });
  assert.equal(postRes.status, 200);
  const payload = await postRes.json();
  assert.equal(payload.ok, true);
  assert.equal(payload.url, '/api/v1/events?since=10&limit=50');
  assert.deepEqual(payload.body, { hello: 'world' });
  assert.equal(received[1].auth, 'Bearer test-token-123');
});

test('createApiProxy returns 502 bridge_upstream_failed when upstream is unreachable', async t => {
  const deadServer = http.createServer();
  await new Promise(resolve => deadServer.listen(0, '127.0.0.1', resolve));
  const deadPort = deadServer.address().port;
  await new Promise(resolve => deadServer.close(resolve));

  const proxy = await createApiProxy({ target: `http://127.0.0.1:${deadPort}`, port: 0 });
  t.after(() => proxy.close());

  const res = await fetch(`${proxy.url}/api/v1/status`);
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.deepEqual(body, { ok: false, error: { code: 'bridge_upstream_failed' } });
});

test('parseBridgeArgs parses flags and defaults', () => {
  const defaults = parseBridgeArgs([]);
  assert.equal(defaults.port, 18999);
  assert.equal(defaults.target, process.env.MC_AGENT_BRIDGE_TARGET);
  assert.equal(defaults.proxyOnly, false);

  const custom = parseBridgeArgs(['--port', '19001', '--remote-host', 'linux-worker.example.invalid', '--proxy-only']);
  assert.equal(custom.port, 19001);
  assert.equal(custom.remoteHost, 'linux-worker.example.invalid');
  assert.equal(custom.proxyOnly, true);
});
