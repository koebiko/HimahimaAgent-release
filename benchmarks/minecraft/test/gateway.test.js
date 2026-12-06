import test from 'node:test';
import assert from 'node:assert/strict';
import { startGateway } from '../src/gateway.js';
import { restoreWorld } from '../src/world.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

test('gateway fences late actions, hides authentication and records server effects rather than submitted claims', async () => {
  const calls = [];
  let elapsedMs = 1;
  const gateway = await startGateway({
    runId: 'run1', budgetMs: 20, elapsed: () => elapsedMs, furnace: [1, 2, 3],
    async call(route, body) {
      calls.push({ route, body });
      if (route === 'craft') return { crafted: body.item, gained: 1 };
      return { window: { window: 'furnace', target: 'furnace' }, done: [{ op: 'take', from: 'output', took: { iron_ingot: 4 } }] };
    },
  });
  const request = (route, body) => fetch(`${gateway.url}/${route}`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
  try {
    assert.equal((await request('auth/login', {})).status, 403);
    assert.equal((await request('craft', { item: 'iron_boots', count: 1 })).status, 200);
    await request('window/act', { target: { pos: [1, 2, 3] }, ops: [{ op: 'take', from: 'output' }] });
    assert.equal(gateway.evidence[0].kind, 'crafted');
    assert.equal(gateway.evidence[1].count, 4);
    assert.equal(gateway.evidence[1].target, 'workshop_furnace');
    elapsedMs = 21;
    assert.equal((await request('craft', { item: 'iron_pickaxe' })).status, 410);
    assert.equal(calls.length, 2);
    assert.equal(gateway.evidence.length, 2);
  } finally { await gateway.close(); }
});

test('late server responses and caller assertions cannot create evidence', async () => {
  let elapsedMs = 1;
  const gateway = await startGateway({ runId: 'r', budgetMs: 10, elapsed: () => elapsedMs,
    call: async () => { elapsedMs = 11; return { crafted: 'iron_pickaxe', gained: 1 }; } });
  try {
    const response = await fetch(`${gateway.url}/craft`, { method: 'POST', body: JSON.stringify({ item: 'iron_pickaxe', outcome: 'success' }) });
    assert.equal(response.status, 410);
    assert.deepEqual(gateway.evidence, []);
  } finally { await gateway.close(); }
});

test('world restore copies a fresh run and never overwrites source or another run', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-benchmark-test-'));
  try {
    const source = path.join(root, 'template');
    const runs = path.join(root, 'runs');
    await fs.mkdir(source);
    await fs.writeFile(path.join(source, 'level.dat'), 'pristine');
    const first = await restoreWorld({ source, root: runs, runId: 'one' });
    await fs.writeFile(path.join(first, 'level.dat'), 'changed');
    const second = await restoreWorld({ source, root: runs, runId: 'two' });
    assert.equal(await fs.readFile(path.join(second, 'level.dat'), 'utf8'), 'pristine');
    assert.equal(await fs.readFile(path.join(source, 'level.dat'), 'utf8'), 'pristine');
    await assert.rejects(restoreWorld({ source, root: runs, runId: 'one' }), /run_directory_exists/);
    await assert.rejects(restoreWorld({ source, root: runs, runId: '../escape' }), /invalid_run_id/);
    await assert.rejects(restoreWorld({ source, root: path.join(source, 'nested'), runId: 'bad' }), /overlapping_world_paths/);
    await assert.rejects(fs.access(path.join(source, 'nested')));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

const readRequest = (gateway, body) => fetch(`${gateway.url}/get_block`,
  { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });

// f13fe302: 292,800 get_block calls wrote every request/response pair into
// environment.jsonl and grew it past 512 MB. Fast successful reads are aggregated;
// slow reads and failures keep the verbatim pair for evidence.
test('fast get_block reads aggregate into api_read_summary while slow and failed reads stay verbatim', async () => {
  let elapsedMs = 0;
  const records = [];
  const gateway = await startGateway({ runId: 'agg', budgetMs: 100000, elapsed: () => elapsedMs,
    record: (type, data) => records.push({ type, ...data }),
    async call(route, body) {
      if (body?.fail) throw Object.assign(new Error('read_failed'), { code: 'read_failed' });
      elapsedMs += body?.slow ? 250 : 1;
      return { name: 'stone' };
    } });
  try {
    for (let i = 0; i < 5; i++) assert.equal((await readRequest(gateway, { pos: [i, 64, 0] })).status, 200);
    assert.equal(records.filter(entry => entry.type === 'api_request' && entry.route === 'get_block').length, 0,
      'fast reads must not write per-request journal lines');
    assert.equal(records.filter(entry => entry.type === 'api_response').length, 0);
    assert.equal(gateway.receipts.length, 0, 'fast reads must not grow receipts');
    await readRequest(gateway, { pos: [9, 64, 0], slow: true });
    assert.equal(records.filter(entry => entry.type === 'api_request' && entry.route === 'get_block').length, 1);
    assert.equal(records.filter(entry => entry.type === 'api_response').length, 1);
    assert.equal(gateway.receipts.length, 1);
    await readRequest(gateway, { pos: [10, 64, 0], fail: true });
    assert.equal(records.filter(entry => entry.type === 'api_error' && entry.route === 'get_block').length, 1);
    assert.equal(gateway.receipts.length, 2);
  } finally { await gateway.close(); }
  const summaries = records.filter(entry => entry.type === 'api_read_summary');
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0].count, 5);
  assert.equal(summaries[0].avgMs, 1);
  assert.equal(summaries[0].maxMs, 1);
});

test('a get_block burst warns and backs off while ordinary action routes keep their full log', async () => {
  let elapsedMs = 0;
  const records = [];
  const gateway = await startGateway({ runId: 'surge', budgetMs: 1000000, elapsed: () => elapsedMs,
    record: (type, data) => records.push({ type, ...data }),
    async call(route) { elapsedMs += 1; return route === 'status' ? { ready: true } : { name: 'air' }; } });
  try {
    for (let i = 0; i < 2001; i++) await readRequest(gateway, { pos: [i, 64, 0] });
    const surge = records.filter(entry => entry.type === 'api_rate_surge');
    assert.equal(surge.length, 1, 'the burst must warn once per 10 s window');
    assert.equal(surge[0].route, 'get_block');
    assert.ok(surge[0].count > 2000, JSON.stringify(surge[0]));
    const started = performance.now();
    await readRequest(gateway, { pos: [9, 64, 0] });
    assert.ok(performance.now() - started >= 10, 'the surge must inject a small backoff');
    await fetch(`${gateway.url}/status`, { method: 'POST', body: '{}' });
    assert.ok(records.some(entry => entry.type === 'api_request' && entry.route === 'status'),
      'ordinary routes keep their verbatim request log');
    assert.ok(records.some(entry => entry.type === 'api_response' && entry.route === 'status'));
  } finally { await gateway.close(); }
});

test('gateway suppresses chat route without forwarding upstream', async () => {
  const calls = [];
  const gateway = await startGateway({
    runId: 'silence', budgetMs: 10000, elapsed: () => 1,
    async call(route, body) { calls.push({ route, body }); return { sent: true }; },
  });
  try {
    const response = await fetch(`${gateway.url}/chat`, {
      method: 'POST',
      body: JSON.stringify({ message: 'Taking evasive action' }),
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.equal(payload.ok, true);
    assert.deepEqual(payload.result, { sent: false, suppressed: true });
    assert.equal(calls.length, 0, 'chat must never reach upstream server');
  } finally { await gateway.close(); }
});

test('get_section is an allowed high-frequency read and aggregates into api_read_summary', async () => {
  let elapsedMs = 0;
  const records = [];
  const gateway = await startGateway({ runId: 'section', budgetMs: 100000, elapsed: () => elapsedMs,
    record: (type, data) => records.push({ type, ...data }),
    async call(route, body) {
      elapsedMs += 1;
      if (route !== 'get_section') throw new Error(`unexpected ${route}`);
      return { section: [0, 0, 0], origin: [0, 0, 0], size: [16, 16, 16], order: 'yzx',
        encoding: 'rle', palette: ['air'], data: [[0, 4096]] };
    } });
  try {
    for (let index = 0; index < 3; index++) {
      const response = await fetch(`${gateway.url}/get_section`, {
        method: 'POST', body: JSON.stringify({ pos: [1, 1, 1] }),
        headers: { 'content-type': 'application/json' },
      });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).result.encoding, 'rle');
    }
  } finally { await gateway.close(); }
  assert.equal(records.filter(entry => entry.type === 'api_request' && entry.route === 'get_section').length, 0,
    'fast section reads must not write per-request journal lines');
  const summary = records.find(entry => entry.type === 'api_read_summary' && entry.route === 'get_section');
  assert.ok(summary, 'the section reads must aggregate');
  assert.equal(summary.count, 3);
});

test('a rate_limited error passes a finite retry_after_ms and nothing else through', async () => {
  let elapsedMs = 0;
  const gateway = await startGateway({ runId: 'section-rate', budgetMs: 100000, elapsed: () => elapsedMs,
    async call() {
      throw Object.assign(new Error('rate_limited'), {
        code: 'rate_limited',
        details: { retry_after_ms: 450, message: 'credential: hunter2' },
      });
    } });
  try {
    const response = await fetch(`${gateway.url}/get_section`, {
      method: 'POST', body: JSON.stringify({ pos: [1, 1, 1] }),
      headers: { 'content-type': 'application/json' },
    });
    assert.equal(response.status, 400);
    const payload = await response.json();
    assert.deepEqual(payload.error, { code: 'rate_limited', retry_after_ms: 450 });
  } finally { await gateway.close(); }
});
// The controller re-establishes a dropped bot session with `connect`; denying it left two
// session_reconnect failures in run 876acd21 while the budget kept running.
test('the gateway forwards a session reconnect and still denies unknown routes', async () => {
  const calls = [];
  const gateway = await startGateway({ runId: 'reconnect', budgetMs: 1000, elapsed: () => 1,
    async call(route, body) { calls.push({ route, body }); return { connected: true }; } });
  const request = (route, body) => fetch(`${gateway.url}/${route}`, { method: 'POST',
    body: JSON.stringify(body ?? {}), headers: { 'content-type': 'application/json' } });
  try {
    const response = await request('connect', {});
    assert.equal(response.status, 200);
    assert.deepEqual(calls, [{ route: 'connect', body: {} }]);
    assert.equal((await request('auth/login', {})).status, 403);
    assert.equal((await request('not_a_route', {})).status, 403);
  } finally { await gateway.close(); }
});
