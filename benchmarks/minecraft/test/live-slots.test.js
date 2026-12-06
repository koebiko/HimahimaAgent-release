import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { once } from 'node:events';
import { createTaskEngineModelSession } from '../src/task-engine-model.js';
import { createModelQueueClient, startModelQueue } from '../src/model-queue.js';

let sequence = 0;
const liveUrl = new URL('../src/live.js', import.meta.url).href;
const slotAt = index => ({ index, minecraftPort: 25566 + index, rconPort: 25576 + index, apiPort: 18901 + index });
const decodeProperty = text => text.replace(/\\(u[0-9a-f]{4}|.)/gi, (_, value) =>
  value.startsWith('u') ? String.fromCharCode(parseInt(value.slice(1), 16))
    : ({ n: '\n', r: '\r', t: '\t' }[value] ?? value));

// Replace external services only; run the actual driver, filesystem writes,
// server overrides and journal redaction without launching Minecraft or Java.
async function harness(t, { naturalWorld = true } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'live-slots-'));
  const key = `__liveSlots${++sequence}`;
  const h = { directory, processes: [], probes: [], rconConnections: [], clients: [], seeds: [], commands: [], naturalWorld };
  globalThis[key] = h;
  t.after(async () => { delete globalThis[key]; await fs.rm(directory, { recursive: true, force: true }); });
  await fs.writeFile(path.join(directory, 'server.properties'), 'level-name=world\nenable-status=false\nmotd=old\n');
  await fs.writeFile(path.join(directory, 'eula.txt'), 'eula=true\n');
  const mocks = {
    'node:net': `export default { createServer() { return { once() {}, listen(port, host, done) { h.probes.push(port); done(); }, close(done) { done(); } }; } };`,
    'node:timers/promises': 'export const setTimeout = async () => {};',
    '../../../cairn-fork/src/competition/adapter.js': `export class CompetitionClient {
      constructor(options) { h.clients.push(options); }
      async login() {} async waitReady() {} async logout() {}
      async call(route) { return route === 'inventory' ? { items: [] } : { ready: true, health: 20, food: 20, pos: [0,100,0], dimension: 'overworld' }; }
    }`,
    '../../../cairn-fork/src/competition/fixture-admin.js': `export class FixtureRcon {
      async connect(options) { h.rconConnections.push(options); } close() {}
      async reconnect() { h.rconReconnects = (h.rconReconnects ?? 0) + 1;
        if (h.rconReconnectFails) throw Object.assign(new Error('rcon_not_connected'), { code: 'rcon_not_connected' }); }
      async command(command) {
        h.commands.push(command);
        if (h.rconDown) throw Object.assign(new Error('rcon_timeout'), { code: 'rcon_timeout' });
        if (h.rconFailures && /advancements=/.test(command) && h.rconFailures-- > 0) {
          throw Object.assign(new Error('rcon_timeout'), { code: 'rcon_timeout' });
        }
        return 'Test passed';
      }
    }`,
    './world.js': `export const fingerprint = async () => 'hash';
      export const restoreServerTemplate = async options => { h.seeds.push(options.seed); return { directory: h.directory, templateHash: 'hash', seed: options.seed }; };
      export const createNaturalWorld = restoreServerTemplate;`,
    './storage.js': `export const fileHash = async () => 'hash'; export const compressJournal = async () => null;`,
    './fixtures.js': `export const PLAYER = 'Benchmark'; export const fixtureSpec = () => ({
      ...(h.naturalWorld ? { naturalWorld: true } : {}), templateRequirements: [], signals: h.signals ?? [], commands: [], blocks: [], inventory: {}, equipment: [], checks: [], limits: [],
      activateCommands: [], origin: [0,100,0], respawn: [0,100,0], dimension: 'minecraft:overworld',
      bounds: { min: [0,90,0], max: [1,110,1] }
    });`,
    './scene-admin.js': `export const dimensionId = () => 'minecraft:overworld';
      export const scopedCommand = (_, text) => text; export const normalizeSetupCommand = text => text;
      export const equipmentCommand = () => ''; export const validateScene = async () => [];
      export const validateTemplate = async () => {}; export const signalEvent = () => ({});`,
    './processes.js': `export const startProcess = (exe, args, options) => {
      const process = { exe, args, options, exited: false, stop: async () => { process.exited = true; } }; h.processes.push(process); return process;
    }; export const stopWorkerWithFinalSnapshot = async () => ({ acknowledged: true });`,
    './gateway.js': `export const startGateway = async () => ({ url: 'http://127.0.0.1:19000', close: async () => {}, fence() {} });`,
    './initial-world.js': `export const captureInitialWorld = async () => ({ worldHash: 'hash' });`,
    './observers.js': `export const createTaskObserver = () => null; export const frozenWorldIndex = async () => ({});
      export const portalBaseline = () => ({}); export const blazeDatapackEntries = () => ({});`,
    './task-engine-agent.js': `export const validateTaskEngineTask = () => {};
      export const validateTaskEngineConfig = () => ({ taskEngineVersion: 'v2' });
      export const taskEngineWorkerExitFailure = () => null;
      export const taskEngineDeadlineAt = ({ budgetMs, elapsedMs, now = Date.now }) =>
        Math.floor(now() + Math.max(0, budgetMs - elapsedMs));`,
    './checkpoint-pair.js': `export const restoreCheckpointPair = async args => { h.restored = args; };
      export const captureCheckpointPair = async args => { (h.captures ??= []).push(args);
        const next = h.captureResults?.shift();
        if (next instanceof Error) throw next;
        return next === undefined ? null : next; };`,
  };
  const testUrl = `${liveUrl}?test=${sequence}`;
  let source = await fs.readFile(new URL(liveUrl), 'utf8');
  for (const [specifier, body] of Object.entries(mocks)) {
    const mockUrl = `data:text/javascript,${encodeURIComponent(`const h = globalThis[${JSON.stringify(key)}];\n${body}`)}`;
    source = source.replaceAll(`'${specifier}'`, JSON.stringify(mockUrl));
  }
  const hooks = registerHooks({ load(url, context, next) {
    if (url === testUrl) return { format: 'module', source, shortCircuit: true };
    return next(url, context);
  } });
  try { h.createLiveDriver = (await import(testUrl)).createLiveDriver; }
  finally { hooks.deregister(); }
  return h;
}

test('live slots route every service and worker independently with safe two-line MOTDs', async t => {
  for (const index of [0, 1, 2]) await t.test(`slot ${index}`, async t => {
    const h = await harness(t);
    const slot = slotAt(index);
    const config = { templateDirectory: h.directory, serverJar: 'server.jar', java: 'java',
      bundlerRepoDir: path.join(h.directory, 'cache'), worldSeed: '42', taskEngineScenarioVariant: 'natural_seed' };
    const modelQueue = { url: 'http://127.0.0.1:19010', token: 'queue-secret' };
    const driver = h.createLiveDriver(config, { instance: 'default', agent: 'task-engine', slot, repeat: 1, timeoutMs: 90500, modelQueue });
    const task = { id: '07_iron_pickaxe', goal: 'craft\r\nmotd=injected\\n pickaxe 中文' };
    const signal = new AbortController().signal;
    await driver.prepare({ task, runId: `run-${index}`, signal });
    await driver.start({ task, signal, budgetMs: 90500, elapsed: () => 1250 });
    assert.ok(h.commands.some(command => /gamerule .*spawn_?mobs true/i.test(command)),
      'natural worlds keep natural mob spawning without TinyJev');
    assert.deepEqual(h.probes, [slot.minecraftPort, slot.rconPort, slot.apiPort]);
    assert.equal(h.rconConnections[0].port, slot.rconPort);
    assert.equal(h.clients[0].baseUrl, `http://127.0.0.1:${slot.apiPort}/api/v1`);
    assert.deepEqual(h.seeds, ['42']);
    const api = JSON.parse(await fs.readFile(path.join(h.directory, 'benchmark-api.json'), 'utf8'));
    assert.equal(api.http.port, slot.apiPort);
    assert.equal(api.minecraft.port, slot.minecraftPort);
    const raw = await fs.readFile(path.join(h.directory, 'server.properties'), 'utf8');
    const properties = Object.fromEntries(raw.split('\n').filter(Boolean).map(line => {
      const separator = line.indexOf('='); return [line.slice(0, separator), line.slice(separator + 1)];
    }));
    assert.equal(properties['server-port'], String(slot.minecraftPort));
    assert.equal(properties['rcon.port'], String(slot.rconPort));
    assert.equal(properties['enable-status'], 'true');
    const motd = decodeProperty(properties.motd);
    assert.equal(motd.split('\n').length, 2);
    for (const text of [`slot #${index + 1}`, task.id, 'craft', 'pickaxe 中文', 'task-engine', '2', '90.5s', 'natural_seed', '42']) {
      assert.ok(motd.toLowerCase().includes(text.toLowerCase()), `missing ${text}: ${motd}`);
    }
    assert.equal(raw.includes('\nmotd=injected'), false);
    assert.equal(driver.diagnostics.artifacts.programCache, path.join(config.bundlerRepoDir, `slot-${index}`));
    assert.ok(h.processes[0].args.includes(`-DbundlerRepoDir=${driver.diagnostics.artifacts.programCache}`));
    const input = h.processes.find(process => process.options.role === 'benchmark-agent').options.input;
    assert.deepEqual(input.modelQueue, modelQueue);
    assert.equal(input.runId, `run-${index}`);
    assert.deepEqual(input.slot, slot);
    assert.equal(input.repeat, 1);
    assert.equal(input.deadlineAt, input.taskEngineDeadlineAt);
    assert.ok(Math.abs(input.deadlineAt - (Date.now() + 89250)) < 1000);
    assert.deepEqual(driver.diagnostics.slot, slot);
    const journal = await fs.readFile(path.join(h.directory, 'environment.jsonl'), 'utf8');
    assert.equal(journal.includes('queue-secret'), false);
    assert.deepEqual(JSON.parse(journal.split('\n')[0]).slot, slot);
    assert.equal(JSON.stringify(driver.diagnostics).includes('queue-secret'), false);
    await driver.close();
  });
});

test('live driver defaults keep slot zero, first repeat and no model queue', async t => {
  const h = await harness(t, { naturalWorld: false });
  const driver = h.createLiveDriver({ templateDirectory: h.directory, java: 'java', serverJar: 'server.jar' },
    { instance: 'default', agent: 'script' });
  const task = { id: '07_iron_pickaxe', goal: 'craft pickaxe', budgetMs: 60000 };
  const signal = new AbortController().signal;
  await driver.prepare({ task, runId: 'default-run', signal });
  assert.ok(h.commands.some(command => /gamerule .*spawn_?mobs false/i.test(command)), h.commands.join('\n'));
  await driver.start({ task, signal, budgetMs: 60000, elapsed: () => 100 });
  assert.deepEqual(driver.diagnostics.slot, slotAt(0));
  const input = h.processes.find(process => process.options.role === 'benchmark-agent').options.input;
  assert.equal(input.repeat, 0);
  assert.equal(input.modelQueue, undefined);
  assert.ok(Math.abs(input.deadlineAt - (Date.now() + 59900)) < 1000);
  const properties = await fs.readFile(path.join(h.directory, 'server.properties'), 'utf8');
  assert.match(properties, /budget=60s/);
  assert.match(properties, /repeat=1/);
  await fs.writeFile(path.join(h.directory, 'agent-report.json'), JSON.stringify({ requests: [{ callId: 1 }], reason: 'completed' }));
  await driver.close();
  const report = JSON.parse(await fs.readFile(path.join(h.directory, 'agent-report.json'), 'utf8'));
  assert.deepEqual(report.slot, slotAt(0));
  assert.equal(report.repeat, 0);
  assert.deepEqual(report.requests, [{ callId: 1 }]);
});

test('a TinyJev natural-seed worker cancels the upstream 4B request and can plan again', { timeout: 5000 }, async t => {
  const broker = await startModelQueue({ upstreamTimeoutMs: 750 });
  const firstStarted = Promise.withResolvers();
  const upstreamClosed = Promise.withResolvers();
  let active = false, requests = 0;
  const upstream = http.createServer(async (req, res) => {
    for await (const _ of req) { /* read the complete request */ }
    requests++;
    if (requests === 1) {
      active = true;
      res.once('close', () => { active = false; upstreamClosed.resolve(); });
      firstStarted.resolve();
    } else {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content: '{"ready":true}' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 6, completion_tokens: 3, total_tokens: 9 } }));
    }
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(async () => {
    upstream.closeAllConnections();
    await Promise.all([broker.close(), new Promise(resolve => upstream.close(resolve))]);
  });
  const origin = `http://127.0.0.1:${upstream.address().port}`;
  const originalEndpoint = process.env.MC_TINYJEV_ENDPOINT;
  process.env.MC_TINYJEV_ENDPOINT = `${origin}/api/alpha/decisions`;
  t.after(() => {
    if (originalEndpoint === undefined) delete process.env.MC_TINYJEV_ENDPOINT;
    else process.env.MC_TINYJEV_ENDPOINT = originalEndpoint;
  });
  const h = await harness(t);
  const driver = h.createLiveDriver({ templateDirectory: h.directory, java: 'java', serverJar: 'server.jar',
    localSkillController: 'tinyjev', taskEngineScenarioVariant: 'natural_seed', worldSeed: '42' },
  { instance: 'default', agent: 'task-engine', modelQueue: { url: broker.url, token: broker.token } });
  const task = { id: '07_iron_pickaxe', goal: 'craft pickaxe' };
  const signal = new AbortController().signal;
  await driver.prepare({ task, runId: 'tinyjev-natural', signal });
  await driver.start({ task, signal, budgetMs: 5000, elapsed: () => 100 });
  assert.ok(h.commands.some(command => /gamerule .*spawn_?mobs true/i.test(command)));
  const input = h.processes.find(process => process.options.role === 'benchmark-agent').options.input;
  const [{ default: OpenAI }, { completeWithMetrics }] = await Promise.all([
    import('../../../cairn-fork/node_modules/openai/index.mjs'), import('../../../cairn-fork/src/advisor/deepseek.js'),
  ]);
  const model = await createTaskEngineModelSession({ maxModelCalls: 2, modelBilling: 'local',
    modelQueue: input.modelQueue && createModelQueueClient({ ...input.modelQueue, runId: input.runId }),
    loadDependencies: async () => ({ config: { baseUrl: `${origin}/api/v1`, model: 'Qwen3.5-4B' }, OpenAI, completeWithMetrics }) });
  const cancelled = new AbortController();
  const messages = [{ role: 'user', content: 'Choose a method.' }];
  const first = model.complete({ messages, signal: cancelled.signal });
  await firstStarted.promise;
  cancelled.abort('death');
  await assert.rejects(first, { code: 'operation_aborted' });
  // The shared provider broker has a 750ms drain deadline. A close after
  // that deadline would also poison it, which is covered by the assertions below.
  await upstreamClosed.promise;
  assert.equal(active, false);
  assert.equal(broker.diagnostics.poisoned, false);
  assert.equal(await model.complete({ messages }), '{"ready":true}');
  assert.equal(requests, 2);
  await driver.close();
});

test('prepare restores a checkpoint pair without scene setup', async t => {
  const h = await harness(t);
  const slot = slotAt(0);
  const config = { templateDirectory: h.directory, serverJar: 'server.jar', java: 'java',
    bundlerRepoDir: path.join(h.directory, 'cache'), worldSeed: '42', taskEngineScenarioVariant: 'natural_seed' };
  const driver = h.createLiveDriver(config, { instance: 'default', agent: 'task-engine', slot, repeat: 1, timeoutMs: 90500 });
  const task = { id: '07_iron_pickaxe', goal: 'craft pickaxe' };
  const runId = `restore-${sequence}`;
  const manifest = { schema: 1, kind: 'checkpoint-pair', worldHash: 'hash', worldArchive: 'archive',
    worldArchiveFormat: 'world-jsonl-gzip-v1', levelName: 'world', seed: '42', consumedMs: 5000,
    agentCheckpoint: { schema: 1, contract: 'c' } };
  try {
    const state = await driver.prepare({ task, runId, signal: new AbortController().signal, restore: { consumedMs: 5000, manifest } });
    assert.ok(h.restored, 'restoreCheckpointPair must be called');
    assert.equal(h.restored.manifest, manifest);
    assert.ok(h.commands.includes('tick freeze'));
    assert.equal(h.commands.includes('tick step 25'), false);
    assert.equal(h.commands.some(c => c.startsWith('item replace')), false);
    assert.equal(h.commands.some(c => c.startsWith('setblock')), false);
    assert.equal(h.commands.includes('save-off'), false);
    assert.equal(driver.diagnostics.artifacts.initialWorld.restored, true);
    assert.equal(state.ready, true);
  } finally {
    await fs.rm(fileURLToPath(new URL(`../runtime/${runId}`, import.meta.url)), { recursive: true, force: true });
  }
});

test('stop captures a final checkpoint pair even after the worker exits', async t => {
  const h = await harness(t);
  const config = { templateDirectory: h.directory, serverJar: 'server.jar', java: 'java',
    bundlerRepoDir: path.join(h.directory, 'cache'), worldSeed: '42', taskEngineScenarioVariant: 'natural_seed' };
  const driver = h.createLiveDriver(config, { instance: 'default', agent: 'task-engine', slot: slotAt(0), repeat: 1, timeoutMs: 90500 });
  const task = { id: '07_iron_pickaxe', goal: 'craft pickaxe' };
  const signal = new AbortController().signal;
  const runId = `final-${sequence}`;
  try {
    await driver.prepare({ task, runId, signal });
    await driver.start({ task, signal, budgetMs: 90500, elapsed: () => 1000 });
    await driver.stop({ outcome: 'timeout', reason: 'deadline' });
    assert.ok((h.captures ?? []).some(c => c.waitForFresh === false),
      `final capture must run after worker exit, got ${JSON.stringify(h.captures ?? [])}`);
  } finally {
    await fs.rm(fileURLToPath(new URL(`../runtime/${runId}`, import.meta.url)), { recursive: true, force: true });
  }
});

// A save can legitimately skip (busy agent) or fail on I/O. Both must be counted and must never
// abort the trial: de89c44 crashed with a TypeError on the skip because the driver read
// result.manifest unconditionally.
test('checkpoint skips and failures are counted without breaking the pair sequence', async t => {
  const h = await harness(t);
  h.captureResults = [
    { file: 'artifacts/checkpoints/run/0001.json', manifest: { worldHash: 'h1', consumedMs: 100 } },
    { skipped: true, reason: 'agent_not_quiescent' },
    Object.assign(new Error('save failed'), { code: 'checkpoint_io' }),
    { file: 'artifacts/checkpoints/run/0002.json', manifest: { worldHash: 'h2', consumedMs: 400 } },
  ];
  const driver = h.createLiveDriver({ templateDirectory: h.directory, serverJar: 'server.jar', java: 'java',
    bundlerRepoDir: path.join(h.directory, 'cache'), worldSeed: '42', taskEngineScenarioVariant: 'natural_seed' },
  { instance: 'default', agent: 'task-engine', slot: slotAt(0), repeat: 1, timeoutMs: 90500 });
  const task = { id: '07_iron_pickaxe', goal: 'craft pickaxe' };
  const signal = new AbortController().signal;
  const runId = `checkpoint-${sequence}`;
  try {
    await driver.prepare({ task, runId, signal });
    await driver.start({ task, signal, budgetMs: 90500, elapsed: () => 1000 });
    const results = [];
    for (let index = 0; index < 4; index++) results.push(await driver.checkpoint({ signal }));
    assert.equal(results[1].skipped, true);
    assert.deepEqual(results[2], { failed: true, code: 'checkpoint_io', message: 'save failed' });
    assert.deepEqual(h.captures.map(capture => capture.sequence), [1, 2, 2, 2],
      'a skip or failure must not consume a checkpoint number');
    assert.deepEqual(driver.diagnostics.checkpoints, {
      latest: 'artifacts/checkpoints/run/0002.json', count: 2, skipped: 1, failed: 1,
    });
    const journal = await fs.readFile(driver.diagnostics.artifacts.environmentJournal, 'utf8');
    assert.match(journal, /"type":"checkpoint_skipped"/);
    assert.match(journal, /"reason":"agent_not_quiescent"/);
    assert.match(journal, /"type":"checkpoint_failed"/);
    assert.match(journal, /"code":"checkpoint_io"/);
  } finally {
    await driver.close().catch(() => {});
    await fs.rm(fileURLToPath(new URL(`../runtime/${runId}`, import.meta.url)), { recursive: true, force: true });
  }
});

// f13fe302: one RCON timeout aborted the trial and a second timeout in stop()
// replaced the original error with stop_failed. Transient poll failures must
// reconnect and retry; only three consecutive failures prove the scene is gone.
test('a transient RCON poll reconnects once and retries the same advancement check', async t => {
  const h = await harness(t);
  h.signals = [{ key: 'iron_pickaxe', advancement: {} }];
  h.rconFailures = 1;
  const driver = h.createLiveDriver({ templateDirectory: h.directory, java: 'java', serverJar: 'server.jar' },
    { instance: 'default', agent: 'script' });
  const task = { id: '07_iron_pickaxe', goal: 'craft pickaxe', budgetMs: 60000 };
  const signal = new AbortController().signal;
  const runId = `rcon-reconnect-${sequence}`;
  try {
    await driver.prepare({ task, runId, signal });
    await driver.start({ task, signal, budgetMs: 60000, elapsed: () => 100 });
    const state = await driver.observe({ signal });
    assert.equal(state.ready, true);
    assert.equal(h.rconReconnects, 1, 'one transient timeout must reconnect exactly once');
    const journal = await fs.readFile(path.join(h.directory, 'environment.jsonl'), 'utf8');
    assert.match(journal, /"type":"admin_rcon_reconnect"/);
    assert.doesNotMatch(journal, /"type":"observe_rcon_retry"/);
    await driver.close();
  } finally {
    await fs.rm(fileURLToPath(new URL(`../runtime/${runId}`, import.meta.url)), { recursive: true, force: true });
  }
});

test('three consecutive RCON poll failures fail the observation and stop() degrades instead of replacing the error', async t => {
  const h = await harness(t);
  h.signals = [{ key: 'iron_pickaxe', advancement: {} }];
  const driver = h.createLiveDriver({ templateDirectory: h.directory, java: 'java', serverJar: 'server.jar' },
    { instance: 'default', agent: 'script' });
  const task = { id: '07_iron_pickaxe', goal: 'craft pickaxe', budgetMs: 60000 };
  const signal = new AbortController().signal;
  const runId = `rcon-degrade-${sequence}`;
  try {
    await driver.prepare({ task, runId, signal });
    await driver.start({ task, signal, budgetMs: 60000, elapsed: () => 100 });
    h.rconDown = true;
    await driver.observe({ signal });
    await driver.observe({ signal });
    await assert.rejects(driver.observe({ signal }), { code: 'rcon_timeout' });
    await driver.stop({ outcome: 'infra_error', reason: 'rcon_timeout' });
    const journal = await fs.readFile(path.join(h.directory, 'environment.jsonl'), 'utf8');
    assert.match(journal, /"type":"observe_rcon_retry"/);
    assert.match(journal, /"type":"stop_rcon_skipped"/);
    assert.doesNotMatch(journal, /"type":"admin_command_error",[^\n]*"command":"tick freeze"/,
      'the final tick freeze must be skipped, not recorded as a new failure');
    await driver.close();
  } finally {
    await fs.rm(fileURLToPath(new URL(`../runtime/${runId}`, import.meta.url)), { recursive: true, force: true });
  }
});
