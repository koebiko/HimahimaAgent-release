import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { CompetitionClient, executePlan } from '../../src/competition/adapter.js';

const status = { ready: true, alive: true, health: 20, food: 20, pos: [0.5, 64, 0.5], on_ground: true };

test('HTTP session uses bearer auth, preserves API codes without exposing messages, and logs out', async () => {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk;
    requests.push({ path: req.url, auth: req.headers.authorization, body });
    const response = req.url.endsWith('auth/login') ? { ok: true, token: 'private-token' }
      : req.url.endsWith('dig') ? { ok: false, error: { code: 'busy', message: 'private-token secret-password' } }
        : { ok: true, result: status };
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(response));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const client = new CompetitionClient({ baseUrl: `http://127.0.0.1:${server.address().port}/api/v1` });
  try {
    await client.login('Agent', 'secret-password');
    await client.waitReady({ timeoutMs: 1000, pollMs: 1 });
    await assert.rejects(client.call('dig', {}), err => err.code === 'busy' && !/private-token|secret-password/.test(err.message));
    await client.logout();
    assert.equal(requests[0].auth, undefined);
    assert.equal(requests[1].auth, 'Bearer private-token');
    assert.equal(requests.at(-1).path, '/api/v1/auth/logout');
    assert.equal(client.token, null);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('HTTP timeout is bounded and mutating requests are never retried', async () => {
  let requests = 0;
  const server = http.createServer(() => { requests++; });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    const client = new CompetitionClient({ baseUrl: `http://127.0.0.1:${server.address().port}/api/v1`, timeoutMs: 40 });
    await assert.rejects(client.call('dig', {}), err => err.code === 'request_timeout');
    assert.equal(requests, 1);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('request_failed preserves only a sanitized transport cause', async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async () => {
      throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    };
    const client = new CompetitionClient({ baseUrl: 'http://127.0.0.1:18900/api/v1' });
    await assert.rejects(client.call('status'), err => err.code === 'request_failed'
      && err.details?.cause === 'ECONNRESET' && !/fetch failed/.test(err.message));

    globalThis.fetch = async () => {
      throw new TypeError('fetch failed', { cause: { code: 'bad code\nsecret-token' } });
    };
    await assert.rejects(client.call('status'), err => err.code === 'request_failed'
      && err.details === undefined && !/secret-token/.test(err.message));
  } finally {
    globalThis.fetch = original;
  }
});

test('planner cannot schedule runtime-only recovery or workstation authority', async () => {
  let touched = false;
  const client = { snapshot: async () => { touched = true; throw new Error('must not execute'); } };
  for (const call of [
    { skill: 'recover_drops', params: { x: 0, y: 64, z: 0 } },
    { skill: 'place_workstation', params: { workstation: 'furnace', action: 'place' } },
  ]) {
    const result = await executePlan(client, [call]);
    assert.equal(result.ok, false);
  }
  assert.equal(touched, false);
});

test('dig_unconfirmed receipts keep the ray diagnostics without server messages', async () => {
  const receipts = [
    { pos: [87.6, 67, -94.5], eye_dist: 3.25, on_ground: true, ping_ms: 0,
      message: 'private-token secret-password' },
    { pos: [87.6, 67, -94.5], eye_dist: 2.9, on_ground: false, ping_ms: null,
      message: 'private-token secret-password' },
  ];
  let index = 0;
  const server = http.createServer((req, res) => {
    const receipt = receipts[Math.min(index++, receipts.length - 1)];
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: false, error: { code: 'dig_unconfirmed', ...receipt } }));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const client = new CompetitionClient({ baseUrl: `http://127.0.0.1:${server.address().port}/api/v1` });
  try {
    await assert.rejects(client.call('dig', { x: 88, y: 65, z: -95 }), error => {
      assert.equal(error.message, 'dig_unconfirmed');
      assert.deepEqual(error.details, {
        pos: [87.6, 67, -94.5], eye_dist: 3.25, on_ground: true, ping_ms: 0,
      });
      assert.ok(!/private-token|secret-password/.test(error.message));
      return true;
    });
    await assert.rejects(client.call('dig', { x: 88, y: 65, z: -95 }), error => {
      assert.equal(error.message, 'dig_unconfirmed');
      assert.deepEqual(error.details, {
        pos: [87.6, 67, -94.5], eye_dist: 2.9, on_ground: false, ping_ms: null,
      });
      return true;
    });
    // The three extra keys are scoped to this route and code only.
    await assert.rejects(client.call('status', {}), error => {
      assert.equal(error.code, 'dig_unconfirmed');
      assert.deepEqual(error.details, { pos: [87.6, 67, -94.5] });
      return true;
    });
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});
