import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { CompetitionClient } from '../../../cairn-fork/src/competition/adapter.js';
import { validateInitial } from '../src/evaluator.js';
import { createExternalLiveDriver, loadExternalApiCredentials } from '../src/external-live.js';
import { getTask } from '../src/tasks.js';

test('loadExternalApiCredentials reads env vars first and parses cairn-fork .env quotes safely', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ext-creds-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const envFile = path.join(directory, '.env');
  await fs.writeFile(envFile, [
    '# comment',
    "MC_AGENT_URL='http://127.0.0.1:18999/api/v1/'",
    'MC_AGENT_USERNAME="JensenHuang"',
    "MC_AGENT_PASSWORD='s#cr!t pass'",
    'DEEPSEEK_API_KEY=ignored',
  ].join('\n'));

  const fromFile = loadExternalApiCredentials({ env: {}, envFile });
  assert.deepEqual(fromFile, {
    url: 'http://127.0.0.1:18999/api/v1',
    username: 'JensenHuang',
    password: 's#cr!t pass',
  });

  const fromEnv = loadExternalApiCredentials({
    env: { MC_AGENT_URL: 'https://game-api.example.invalid/api/v1', MC_AGENT_USERNAME: 'EnvUser', MC_AGENT_PASSWORD: 'env-password' },
    envFile,
  });
  assert.deepEqual(fromEnv, {
    url: 'https://game-api.example.invalid/api/v1',
    username: 'EnvUser',
    password: 'env-password',
  });
});

test('CompetitionClient.waitReady waits for ready=true and matching survival gamemode', async t => {
  const responses = [
    { ok: false, error: { code: 'wrong_server' } },
    { ok: true, result: { ready: false, alive: true, health: 20, gamemode: 'adventure', readiness_state: 'switching' } },
    { ok: true, result: { ready: true, alive: true, health: 20, gamemode: 'adventure', readiness_state: 'ready' } },
    { ok: true, result: { ready: true, alive: true, health: 17, gamemode: 'survival', readiness_state: 'ready' } },
  ];
  let statusCalls = 0;
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/v1/status') {
      const payload = responses[Math.min(statusCalls++, responses.length - 1)];
      res.end(JSON.stringify(payload));
      return;
    }
    res.end(JSON.stringify({ ok: true, result: { ok: true } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const client = new CompetitionClient({ baseUrl: `http://127.0.0.1:${server.address().port}/api/v1` });
  const ready = await client.waitReady({ timeoutMs: 2000, pollMs: 5, requireGamemode: 'survival' });
  assert.equal(ready.gamemode, 'survival');
  assert.equal(ready.health, 17);
  assert.equal(statusCalls, 4);
});

test('validateInitial allows non-empty partial-health state for external runs', () => {
  const task = getTask('survival_mainline');
  const valid = validateInitial(task, {
    ready: true,
    alive: true,
    health: 12,
    food: 10,
    counts: { cobblestone: 12 },
    evidence: [{ kind: 'advancement' }],
  }, { external: true });
  assert.deepEqual(valid, { ok: true, reasons: [] });

  const notReady = validateInitial(task, {
    ready: false,
    alive: true,
    health: 20,
    food: 20,
    counts: {},
  }, { external: true });
  assert.equal(notReady.ok, false);
});

test('createExternalLiveDriver logs in, refreshes expired tokens, handles transient errors, and logs out', async t => {
  const calls = [];
  let tokenSeq = 0;
  let forceUnauthorizedNextStatus = false;
  let forceTransientOnce = false;
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    calls.push({ url: req.url, auth: req.headers.authorization, body });
    if (req.url === '/api/v1/auth/login') {
      const token = `tok-${++tokenSeq}`;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        token,
        bot_username: 'JensenHuang',
        expires_at: new Date(Date.now() + 7200_000).toISOString(),
      }));
      return;
    }
    const expectedAuth = `Bearer tok-${tokenSeq}`;
    if (req.headers.authorization !== expectedAuth || forceUnauthorizedNextStatus) {
      forceUnauthorizedNextStatus = false;
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'unauthorized' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/api/v1/status') {
      if (forceTransientOnce) {
        forceTransientOnce = false;
        res.end(JSON.stringify({ ok: false, error: { code: 'not_ready' } }));
        return;
      }
      res.end(JSON.stringify({
        ok: true,
        result: {
          ready: true,
          alive: true,
          health: 18,
          food: 16,
          gamemode: 'survival',
          dimension: 'overworld',
          pos: [10.5, 64, -5.5],
          server: 'survival2',
        },
      }));
      return;
    }
    if (req.url === '/api/v1/inventory') {
      res.end(JSON.stringify({ ok: true, result: { items: [{ name: 'oak_log', count: 3 }] } }));
      return;
    }
    if (req.url === '/api/v1/advancements') {
      res.end(JSON.stringify({
        ok: true,
        result: { advancements: [{ id: 'minecraft:story/mine_stone', status: 'completed' }] },
      }));
      return;
    }
    if (req.url.startsWith('/api/v1/events')) {
      res.end(JSON.stringify({ ok: true, result: { events: [], last_seq: 1, has_more: false } }));
      return;
    }
    res.end(JSON.stringify({ ok: true, result: { ok: true } }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const baseUrl = `http://127.0.0.1:${server.address().port}/api/v1`;
  const runId = `ext-test-${Date.now()}`;
  const runtimeDir = path.resolve('benchmarks/minecraft/runtime', runId);
  t.after(() => fs.rm(runtimeDir, { recursive: true, force: true }));

  const config = {
    maxModelCalls: 100,
    maxTokens: 4096,
    modelBilling: 'local',
    taskEngineVersion: 'v2',
    taskEngineRunBudget: { maxAttempts: 4000 },
    taskEngineLimits: { maxDependencyDepth: 16 },
    localSkillController: 'tinyjev',
    jevActionPolicy: 'active',
    externalApi: { url: baseUrl, requireGamemode: 'survival' },
  };
  const driver = createExternalLiveDriver(config, {
    agent: 'task-engine',
    env: { MC_AGENT_USERNAME: 'JensenHuang', MC_AGENT_PASSWORD: 'secret-password' },
    envFile: null,
  });

  const initial = await driver.prepare({ task: getTask('survival_mainline'), runId, signal: new AbortController().signal });
  assert.equal(initial.ready, true);
  assert.equal(initial.counts.oak_log, 3);
  assert.equal(driver.diagnostics.externalApi.botUsername, 'JensenHuang');

  // Force 401 on the next call and verify transparent single-flight relogin + retry.
  forceUnauthorizedNextStatus = true;
  const refreshedState = await driver.observe({ signal: new AbortController().signal });
  assert.equal(refreshedState.ready, true);
  assert.equal(tokenSeq, 2);

  // Force a transient not_ready during observe and confirm it degrades to ready=false instead of throwing.
  forceTransientOnce = true;
  const transientState = await driver.observe({ signal: new AbortController().signal });
  assert.equal(transientState.ready, false);

  await driver.stop({ outcome: 'timeout', reason: 'test_done' });
  await driver.close();
  await driver.finalize({ outcome: 'timeout' });

  assert.ok(calls.some(entry => entry.url === '/api/v1/stop'));
  assert.ok(calls.some(entry => entry.url === '/api/v1/auth/logout'));
});
