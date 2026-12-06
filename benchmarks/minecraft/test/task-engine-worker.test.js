import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { adaptBenchmarkTaskGoal, TASK_ENGINE_CONTROLLER_VERSION } from '../src/task-engine-agent.js';

test('worker runs task-engine with zero model configuration, writes node journal and preserves structured reports', { timeout: 10000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'task-engine-worker-'));
  const requests = [];
  const server = http.createServer((request, response) => {
    requests.push(request.url);
    const route = request.url.split('/').at(-1);
    const result = route === 'status' ? { ready: true, alive: true, health: 20, busy: false, on_ground: true,
      pos: [0, 64, 0], dimension: 'minecraft:overworld' }
      : route === 'inventory' ? { items: [] }
        : route === 'find_blocks' ? { blocks: [] }
          : route === 'get_block' ? { name: 'air' } : {};
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify({ ok: true, result }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let child;
  try {
    const reportFile = join(dir, 'report.json'), journalFile = join(dir, 'journal.jsonl');
    child = spawn(process.execPath, ['--v8-pool-size=1', fileURLToPath(new URL('../worker.js', import.meta.url))], {
      env: { ...process.env, DEEPSEEK_API_KEY: '', DEEPSEEK_BASE_URL: 'invalid-unneeded-endpoint' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stdout.resume(); child.stderr.on('data', chunk => { stderr += chunk; });
    const absoluteDeadline = Date.now() + 5000;
    child.stdin.end(JSON.stringify({ mode: 'task-engine', taskEngineVersion: 'v1', baseUrl: `http://127.0.0.1:${server.address().port}/api/v1`,
      budgetMs: 5000, maxModelCalls: 0, reportFile, journalFile,
      taskEngineDeadlineAt: absoluteDeadline,
      taskEngineGoal: { id: 'obtain-iron-pickaxe', output: { item: 'iron_pickaxe', count: 1 }, requirements: { craftedThisRun: true } },
      taskEngineLimits: {},
    }));
    const [code] = await once(child, 'exit');
    const report = JSON.parse(await readFile(reportFile, 'utf8'));
    assert.equal(code, 1, stderr);
    assert.equal(report.modelCalls, 0);
    assert.equal(report.finished, true);
    assert.equal(report.result.status, 'blocked');
    assert.equal(report.result.reason, 'resource_search_exhausted');
    assert.equal(report.goal.output.item, 'iron_pickaxe');
    assert.ok(report.controllerVersion);
    assert.equal(report.nodeTracePath, journalFile);
    assert.equal(report.requestPolicy.deadlineAt, absoluteDeadline);
    const events = (await readFile(journalFile, 'utf8')).trim().split('\n').map(JSON.parse);
    assert.ok(events.some(event => event.type === 'leaf_end'));
    assert.ok(!events.some(event => event.type === 'model_request'));
    assert.ok(requests.includes('/api/v1/status'));
  } finally {
    if (child && child.exitCode === null) child.kill();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});

test('worker runs the persisted v2 controller to success with a generic external oak planks task and no model calls', {
  timeout: 30000,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'task-engine-worker-v2-'));
  const requests = [];
  let advancementPackets = 0;
  let inventory = { oak_log: 1 };
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const method = request.method;
    const path = new URL(request.url, 'http://127.0.0.1').pathname;
    const route = path.split('/').filter(Boolean).at(-1);
    let body;
    try {
      body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    } catch {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: false, error: { code: 'invalid_json' } }));
      return;
    }
    requests.push({ method, path, route, body });
    const reply = (status, payload) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(payload));
    };
    let result;
    if (method === 'GET' && route === 'status') {
      result = { ready: true, alive: true, health: 20, food: 20, saturation: 5, busy: false,
        on_ground: true, pos: [0, 64, 0], dimension: 'minecraft:overworld' };
    } else if (method === 'GET' && route === 'inventory') {
      result = { items: Object.entries(inventory).map(([name, count]) => ({ name, count })) };
    } else if (method === 'POST' && route === 'find_blocks') {
      result = { blocks: [] };
    } else if (method === 'POST' && route === 'get_entities') {
      result = { entities: [] };
    } else if (method === 'POST' && route === 'advancements') {
      result = { ready: true, advancements: [], updated_at: Date.now(),
        packets_received: ++advancementPackets };
    } else if (method === 'POST' && route === 'craft') {
      if (body?.item !== 'oak_planks' || body?.count !== 1) {
        reply(400, { ok: false, error: { code: 'unexpected_craft' } });
        return;
      }
      inventory = { oak_planks: 4 };
      result = { crafted: 'oak_planks', gained: 4 };
    } else {
      reply(404, { ok: false, error: { code: 'unknown_route' } });
      return;
    }
    reply(200, { ok: true, result });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let child;
  try {
    const reportFile = join(dir, 'report.json');
    const journalFile = join(dir, 'worker.jsonl');
    const runtimeDirectory = join(dir, 'task-engine-state');
    const task = adaptBenchmarkTaskGoal('07_iron_pickaxe', {
      id: 'obtain-iron-pickaxe',
      output: { item: 'iron_pickaxe', count: 1 },
      requirements: { craftedThisRun: true },
    });
    task.target = { item: 'minecraft:oak_planks', quantity: 4, mode: 'total' };
    task.legacyGoal = { id: 'generic:planks', output: { item: 'oak_planks', count: 4 }, requirements: { craftedThisRun: true } };
    task.goal = { ...task.goal, id: 'generic:planks', completion: { kind: 'all', conditions: [
      { kind: 'item', item: 'minecraft:oak_planks', quantity: 4, scope: 'current' },
      { kind: 'event', eventType: 'crafted', subject: 'minecraft:oak_planks', quantity: 4, scope: 'run', sourceConstraint: null },
    ] } };
    assert.equal(task.version, 'v2');
    assert.equal(task.external, true);
    assert.equal(task.target.item, 'minecraft:oak_planks');
    assert.equal(task.target.quantity, 4);

    const commit = '0123456789abcdef0123456789abcdef01234567';
    const codeSha256 = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
    const absoluteDeadline = Date.now() + 15000;
    const baseUrl = `http://127.0.0.1:${server.address().port}/api/v1`;
    child = spawn(process.execPath, ['--v8-pool-size=1', fileURLToPath(new URL('../worker.js', import.meta.url))], {
      env: { ...process.env, DEEPSEEK_API_KEY: '', DEEPSEEK_BASE_URL: `${baseUrl}/must-not-call-model` },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stdout.resume();
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.stdin.end(JSON.stringify({
      mode: 'task-engine',
      taskEngineVersion: 'v2',
      baseUrl,
      budgetMs: 15000,
      maxModelCalls: 0,
      runId: 'worker-v2-oak-planks',
      serverId: 'worker-v2-mock-server',
      originWallMs: Date.now(),
      reportFile,
      journalFile,
      taskEngineDeadlineAt: absoluteDeadline,
      taskEngineGoal: task,
      taskEngineLimits: {},
      taskEngineRunBudget: { maxAttempts: 16 },
      taskEngineDirectory: runtimeDirectory,
      codeProvenance: { commit, codeSha256, dirty: true },
    }));

    const [code] = await once(child, 'exit');
    assert.equal(code, 0, stderr);
    const report = JSON.parse(await readFile(reportFile, 'utf8'));
    assert.equal(report.controllerVersion, TASK_ENGINE_CONTROLLER_VERSION);
    assert.equal(report.result.controllerVersion, TASK_ENGINE_CONTROLLER_VERSION);
    assert.equal(report.result.status, 'success');
    assert.equal(report.result.reason, 'goal_contract_satisfied');
    assert.equal(report.taskEngineStatus, 'success');
    assert.equal(report.modelCalls, 0);
    assert.equal(report.result.modelCalls, 0);
    assert.equal(report.result.modelBudgetConsumed, 0);
    assert.deepEqual(report.requests, []);
    assert.equal(report.versionLabel,
      `${TASK_ENGINE_CONTROLLER_VERSION}@${commit.slice(0, 12)}-dirty.${codeSha256.slice(0, 12)}`);
    assert.deepEqual(report.codeProvenance, { commit, codeSha256, dirty: true });

    const runtime = report.result.runtime;
    assert.equal(runtime.format, 2);
    assert.equal(runtime.run.versions.code, report.versionLabel);
    assert.equal(runtime.operations.length, 1);
    assert.equal(runtime.receipts.length, runtime.operations.length);
    assert.equal(runtime.receipts[0].status, 'success');
    assert.equal(runtime.receipts[0].operationId, runtime.operations[0].id);
    assert.ok(runtime.receipts[0].evidenceIds.length > 0);
    assert.ok(runtime.ledger.evidence.some(entry => entry.origin === 'skill_receipt'));
    assert.ok(runtime.ledger.facts.some(entry => entry.kind === 'inventory'
      && entry.subject === 'minecraft:oak_planks' && entry.quantity === 4));
    assert.ok(runtime.ledger.facts.some(entry => entry.kind === 'event'
      && entry.eventType === 'crafted' && entry.subject === 'minecraft:oak_planks'
      && entry.quantity === 4));
    assert.deepEqual(runtime.modelRequests, []);

    const checkpoint = JSON.parse(await readFile(join(runtimeDirectory, 'checkpoint.json'), 'utf8'));
    assert.equal(checkpoint.sequence, runtime.run.eventSequence);
    assert.equal(checkpoint.state.receipts[0].status, 'success');

    const events = (await readFile(journalFile, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
    const started = events.find(event => event.type === 'controller_started');
    assert.ok(started);
    assert.deepEqual(started.modules.filter(module => /^M[2-7]$/.test(module)),
      ['M2', 'M3', 'M4', 'M5', 'M6', 'M7']);
    assert.ok(!events.some(event => ['model_request', 'model_response', 'model_error'].includes(event.type)));
    assert.ok(!requests.some(entry => /model|chat|completions/i.test(entry.path)));
    for (const [route, method] of [['status', 'GET'], ['inventory', 'GET'], ['find_blocks', 'POST'],
      ['get_entities', 'POST'], ['advancements', 'POST'], ['craft', 'POST']]) {
      assert.ok(requests.some(entry => entry.route === route && entry.method === method),
        `expected ${method} ${route}`);
    }
    assert.ok(requests.filter(entry => entry.route === 'craft')
      .every(entry => entry.body.item === 'oak_planks' && entry.body.count === 1));
  } finally {
    if (child && child.exitCode === null) child.kill();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
