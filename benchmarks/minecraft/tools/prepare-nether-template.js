#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { startProcess } from '../src/processes.js';
import {
  buildTemplateManifest,
  createEvidenceRecorder,
  fingerprintPreparedTemplate,
  readLevelDatBuffer,
  readRegionDirectory,
  sha256Buffer,
  truncate,
  verifyNetherTemplate,
} from '../src/nether-template.js';

const TOOL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPOSITORY = path.resolve(TOOL_ROOT, '../..');
const CAIRN = path.join(REPOSITORY, 'cairn-fork');
const DEFAULT_JAVA = path.join(REPOSITORY, 'local-test/runtime/jdk-21.0.13+9-jre/bin/java.exe');
const DEFAULT_JAR = path.join(REPOSITORY, 'local-test/server/server.jar');
const DEFAULT_BASE = path.join(REPOSITORY, 'local-test/server');
const DEFAULT_OUT = path.join(TOOL_ROOT, 'templates');
const DEFAULT_BUNDLER_CACHE = path.join(TOOL_ROOT, '.bundler-cache');
const MAX_BUDGET_MS = 180_000;
const MAX_FORCELOAD_CHUNKS = 196;
const COMMAND_ERROR = /unknown (?:or incomplete )?command|incorrect argument|invalid |expected |not a valid|cannot |could not|failed|syntax|<--\[HERE\]/i;
const PROBE_BLOCKS = [
  'minecraft:air',
  'minecraft:cave_air',
  'minecraft:void_air',
  'minecraft:nether_bricks',
  'minecraft:netherrack',
  'minecraft:blackstone',
  'minecraft:basalt',
  'minecraft:smooth_basalt',
  'minecraft:polished_blackstone',
  'minecraft:polished_blackstone_bricks',
  'minecraft:cracked_polished_blackstone_bricks',
  'minecraft:lava',
  'minecraft:fire',
  'minecraft:soul_fire',
  'minecraft:magma_block',
  'minecraft:nether_portal',
  'minecraft:mob_spawner',
  'minecraft:spawner',
  'minecraft:nether_brick_fence',
];

const fail = (code, detail) => Object.assign(new Error(code), detail === undefined ? { code } : { code, detail });

async function exists(target) {
  try { await fs.access(target); return true; } catch { return false; }
}

function insidePath(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

async function assertFreePort(port, host = '127.0.0.1') {
  const probe = net.createServer();
  await new Promise((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(port, host, resolve);
  });
  await new Promise(resolve => probe.close(resolve));
}

async function assertPortsFree(ports) {
  for (const port of ports) {
    try {
      await assertFreePort(port);
    } catch (error) {
      throw fail('port_in_use', { port, code: error.code || 'listen_failed' });
    }
  }
}

async function waitForExit(handle, timeoutMs) {
  const until = Date.now() + timeoutMs;
  while (!handle.exited && Date.now() < until) await delay(100);
  return handle.exited;
}

class RconClient {
  #socket = null;
  #buffer = Buffer.alloc(0);
  #pending = null;
  #nextId = 1;
  #chain = Promise.resolve();

  async connect({ host, port, password }, timeoutMs = 8000) {
    if (this.#socket) throw fail('rcon_already_connected');
    const socket = net.createConnection({ host, port });
    this.#socket = socket;
    socket.setNoDelay(true);
    socket.on('data', chunk => this.#receive(chunk));
    socket.on('error', () => this.#reject('rcon_socket_error'));
    socket.on('close', () => this.#reject('rcon_closed'));
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { socket.destroy(); reject(fail('rcon_connect_timeout')); }, timeoutMs);
      const done = (callback, value) => { clearTimeout(timer); socket.off('connect', onConnect); socket.off('error', onError); callback(value); };
      const onConnect = () => done(resolve);
      const onError = () => done(reject, fail('rcon_connect_failed'));
      socket.once('connect', onConnect);
      socket.once('error', onError);
    });
    const id = this.#nextId++;
    await this.#exchange({ id, type: 3, body: password, timeoutMs, auth: true });
  }

  command(command, timeoutMs = 8000) {
    if (typeof command !== 'string' || !command.length || /[\0\r\n]/.test(command)) throw fail('invalid_rcon_command');
    const work = this.#chain.then(() => this.#exchange({ id: this.#nextId++, type: 2, body: command, timeoutMs }));
    this.#chain = work.catch(() => {});
    return work;
  }

  close() {
    this.#reject('rcon_closed');
    this.#socket?.destroy();
    this.#socket = null;
  }

  #reject(code) {
    const pending = this.#pending;
    this.#pending = null;
    pending?.reject(fail(code));
  }

  #exchange({ id, type, body, timeoutMs, auth = false }) {
    if (!this.#socket || this.#socket.destroyed) return Promise.reject(fail('rcon_not_connected'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending = null;
        this.close();
        reject(fail('rcon_timeout'));
      }, Math.max(1, timeoutMs));
      this.#pending = {
        id,
        auth,
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); },
      };
      const bytes = Buffer.from(body, 'utf8');
      if (bytes.length > 4000) {
        clearTimeout(timer);
        this.#pending = null;
        reject(fail('rcon_command_too_large'));
        return;
      }
      const packet = Buffer.alloc(bytes.length + 14);
      packet.writeInt32LE(bytes.length + 10, 0);
      packet.writeInt32LE(id, 4);
      packet.writeInt32LE(type, 8);
      bytes.copy(packet, 12);
      this.#socket.write(packet);
    });
  }

  #receive(chunk) {
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    while (this.#buffer.length >= 4) {
      const length = this.#buffer.readInt32LE(0);
      if (length < 10 || length > 4 * 1024 * 1024) {
        this.close();
        return;
      }
      if (this.#buffer.length < length + 4) return;
      const packet = this.#buffer.subarray(0, length + 4);
      this.#buffer = this.#buffer.subarray(length + 4);
      const pending = this.#pending;
      if (!pending) continue;
      const id = packet.readInt32LE(4);
      const type = packet.readInt32LE(8);
      if (id === -1) {
        this.#pending = null;
        pending.reject(fail('rcon_auth_failed'));
        this.close();
        return;
      }
      if (pending.auth && id === pending.id && type === 2) {
        this.#pending = null;
        pending.resolve('authenticated');
      } else if (!pending.auth && id === pending.id && type === 0) {
        this.#pending = null;
        pending.resolve(packet.subarray(12, packet.length - 2).toString('utf8'));
      }
    }
  }
}

function randomSeed() {
  return BigInt.asIntN(64, randomBytes(8).readBigUInt64BE(0)).toString();
}

function timestampName() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').replace('T', '-');
}

async function prepareMasterDirectory({ baseTemplate, serverDirectory }) {
  const eula = await fs.readFile(path.join(baseTemplate, 'eula.txt'), 'utf8').catch(() => '');
  if (!/^eula=true\s*$/m.test(eula)) throw fail('eula_not_accepted', { baseTemplate });
  await fs.mkdir(serverDirectory, { recursive: false });
  await fs.writeFile(path.join(serverDirectory, 'eula.txt'), eula);
  for (const name of ['ops.json', 'whitelist.json', 'banned-ips.json', 'banned-players.json']) {
    await fs.writeFile(path.join(serverDirectory, name), '[]');
  }
}

async function countJarFiles(directory) {
  let count = 0;
  async function walk(current) {
    let entries;
    try { entries = await fs.readdir(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const file = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile() && entry.name.endsWith('.jar')) count++;
    }
  }
  await walk(directory);
  return count;
}

function serverProperties({ gamePort, rconPort, rconPassword, levelName, seed }) {
  return [
    'server-ip=127.0.0.1',
    `server-port=${gamePort}`,
    'online-mode=false',
    'enforce-secure-profile=false',
    'enable-rcon=true',
    `rcon.port=${rconPort}`,
    `rcon.password=${rconPassword}`,
    'broadcast-rcon-to-ops=false',
    'spawn-protection=0',
    'pause-when-empty-seconds=-1',
    'view-distance=6',
    'simulation-distance=6',
    'max-players=1',
    'difficulty=normal',
    'allow-nether=true',
    'generate-structures=true',
    // The overworld generator is flat only to bound startup time. The nether is
    // generated fresh by the nether generator with structures enabled; no old
    // flat-template DIM-1 data is reused.
    'level-type=minecraft:flat',
    'sync-chunk-writes=true',
    'max-tick-time=-1',
    `level-name=${levelName}`,
    `level-seed=${seed}`,
    '',
  ].join('\n');
}

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(value, null, 2) + '\n');
}

async function readLogTail(serverDirectory, limit = 24_000) {
  const text = await fs.readFile(path.join(serverDirectory, 'logs/latest.log'), 'utf8').catch(() => '');
  return text.length > limit ? text.slice(-limit) : text;
}

async function main() {
  const startedAt = Date.now();
  const { values: args } = parseArgs({ options: {
    help: { type: 'boolean' },
    config: { type: 'string' },
    java: { type: 'string' },
    'server-jar': { type: 'string' },
    'base-template': { type: 'string' },
    'bundler-repo-dir': { type: 'string' },
    out: { type: 'string' },
    name: { type: 'string' },
    seed: { type: 'string' },
    'game-port': { type: 'string' },
    'rcon-port': { type: 'string' },
    'budget-ms': { type: 'string' },
    'max-chunks': { type: 'string' },
  } });

  if (args.help) {
    console.log([
      'Usage: node benchmarks/minecraft/tools/prepare-nether-template.js [options]',
      '',
      'Creates a new independent server master, generates a real nether fortress,',
      'verifies it from locate structure + DIM-1 region NBT, and writes a manifest',
      'compatible with src/scene-admin.js validateTemplate().',
      '',
      'Options:',
      '  --config <file>        Optional JSON with java/serverJar/baseTemplate/bundlerRepoDir.',
      '  --java <exe>           Java 21 executable.',
      '  --server-jar <jar>     Bundled 1.21.11 server jar.',
      '  --base-template <dir>  Existing server dir used only to reuse the accepted EULA.',
      '  --bundler-repo-dir <dir> Shared bundler cache for versions/ and libraries/.',
      '                         Defaults to benchmarks/minecraft/.bundler-cache.',
      '  --out <dir>            Parent directory for the new master.',
      '  --name <name>          New master name. Must not already exist.',
      '  --seed <value>         Level seed. Defaults to a random signed 64-bit value.',
      '  --game-port <n>        Loopback game port (default 25566).',
      '  --rcon-port <n>        Loopback RCON port (default 25576).',
      '  --budget-ms <n>        Hard wall-clock budget, capped at 180000.',
      '  --max-chunks <n>       Force-load cap, capped at 196.',
    ].join('\n'));
    return;
  }

  const config = args.config
    ? JSON.parse(await fs.readFile(path.resolve(args.config), 'utf8'))
    : {};
  const java = path.resolve(args.java ?? config.java ?? DEFAULT_JAVA);
  const serverJar = path.resolve(args['server-jar'] ?? config.serverJar ?? DEFAULT_JAR);
  const baseTemplate = path.resolve(args['base-template'] ?? config.baseTemplate ?? DEFAULT_BASE);
  const bundlerRepoDir = path.resolve(args['bundler-repo-dir'] ?? config.bundlerRepoDir ?? DEFAULT_BUNDLER_CACHE);
  const outputRoot = path.resolve(args.out ?? DEFAULT_OUT);
  const name = args.name ?? `nether-fortress-${timestampName()}`;
  const seed = String(args.seed ?? randomSeed());
  const gamePort = Number(args['game-port'] ?? 25566);
  const rconPort = Number(args['rcon-port'] ?? 25576);
  const requestedBudget = Number(args['budget-ms'] ?? 180_000);
  const budgetMs = Math.min(Number.isFinite(requestedBudget) ? requestedBudget : MAX_BUDGET_MS, MAX_BUDGET_MS);
  const maxChunks = Math.min(Number(args['max-chunks'] ?? MAX_FORCELOAD_CHUNKS), MAX_FORCELOAD_CHUNKS);
  if (!Number.isSafeInteger(gamePort) || gamePort < 1 || gamePort > 65535
    || !Number.isSafeInteger(rconPort) || rconPort < 1 || rconPort > 65535 || rconPort === gamePort) {
    throw fail('invalid_port');
  }
  if (!Number.isFinite(budgetMs) || budgetMs < 30_000) throw fail('invalid_budget');
  if (!Number.isSafeInteger(maxChunks) || maxChunks < 9) throw fail('invalid_max_chunks');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$/.test(name)) throw fail('invalid_name');

  const preparationId = `nether-${new Date(startedAt).toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)}-${randomBytes(4).toString('hex')}`;
  const deadline = startedAt + budgetMs;
  const recorder = createEvidenceRecorder({ runId: preparationId, startedAt });
  const evidence = recorder.record;
  const masterRoot = path.join(outputRoot, name);
  const serverDirectory = path.join(masterRoot, 'server');
  const levelName = 'nether-fortress-world';
  const worldDirectory = path.join(serverDirectory, levelName);
  const manifestFile = path.join(masterRoot, 'manifest.json');
  const fragmentFile = path.join(masterRoot, 'template-manifest.fragment.json');
  const reportFile = path.join(masterRoot, 'preparation-report.json');
  const regionIndexFile = path.join(masterRoot, 'region-index.json');
  const rconPassword = randomBytes(24).toString('hex');
  const commandLog = [];
  let rcon = null;
  let server = null;
  let lease = null;
  let verification = { ok: false, status: 'not_started', reasons: ['preparation_not_started'] };
  let cleanup = { ok: false, portsFree: false, forcedKill: false };
  let levelDat = null;
  let templateHash = null;
  let jarSha256 = null;
  let finalRegions = null;
  let consoleTail = '';
  let failure = null;
  let launchInfo = null;
  let bundlerCache = null;
  const cacheVersionJar = path.join(bundlerRepoDir, 'versions/1.21.11/server-1.21.11.jar');

  try {
    if (!(await exists(java))) throw fail('java_not_found', { java });
    if (!(await exists(serverJar))) throw fail('server_jar_not_found', { serverJar });
    if (!(await exists(baseTemplate))) throw fail('base_template_not_found', { baseTemplate });
    if (insidePath(masterRoot, bundlerRepoDir) || insidePath(bundlerRepoDir, masterRoot)) {
      throw fail('invalid_bundler_repo_dir', { bundlerRepoDir, masterRoot });
    }
    await assertPortsFree([gamePort, rconPort]);
    if (await exists(masterRoot)) throw fail('master_already_exists', { masterRoot });

    const { acquireOrJoinResourceLockSync, applyLowImpactNodeScheduling } = await import('../../../cairn-fork/scripts/resource-lock.js');
    try {
      applyLowImpactNodeScheduling();
      evidence({ kind: 'low_impact_scheduling', source: 'local_process', ok: true });
    } catch (error) {
      evidence({
        kind: 'low_impact_scheduling',
        source: 'local_process',
        ok: false,
        code: error.code || 'scheduling_failed',
        message: truncate(error.message),
        note: 'Java still uses -XX:ActiveProcessorCount=2 and -Xmx2G.',
      });
    }
    lease = acquireOrJoinResourceLockSync({
      repositoryRoot: CAIRN,
      purpose: 'nether-template-preparation',
      waitMs: 0,
      details: { serialized: true, uvThreadpoolSize: 2, v8PoolSize: 1, budgetMs },
    });
    evidence({ kind: 'resource_lock_acquired', source: 'local_process', purpose: 'nether-template-preparation' });

    jarSha256 = sha256Buffer(await fs.readFile(serverJar));
    await fs.mkdir(bundlerRepoDir, { recursive: true });
    const cachePreexisting = await exists(cacheVersionJar);
    const cacheLibrariesBefore = await countJarFiles(path.join(bundlerRepoDir, 'libraries'));
    await fs.mkdir(masterRoot, { recursive: true });
    await prepareMasterDirectory({ baseTemplate, serverDirectory });
    await fs.writeFile(path.join(serverDirectory, 'server.properties'),
      serverProperties({ gamePort, rconPort, rconPassword, levelName, seed }));
    bundlerCache = {
      path: bundlerRepoDir,
      shared: true,
      hashed: false,
      versionJar: cacheVersionJar,
      preexisting: cachePreexisting,
      libraryJarCountBefore: cacheLibrariesBefore,
    };
    evidence({
      kind: 'master_created',
      source: 'local_file_write',
      masterRoot,
      serverDirectory,
      baseTemplate,
      java,
      serverJar,
      serverJarSha256: jarSha256,
      bundlerRepoDir,
      bundlerCachePreexisting: cachePreexisting,
      bundlerCacheLibrariesBefore: cacheLibrariesBefore,
      gamePort,
      rconPort,
      levelName,
      seed,
      budgetMs,
      maxChunks,
      eulaReused: true,
      generateStructures: true,
    });

    const command = async (text, { allowError = false, timeoutMs = 8000 } = {}) => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw fail('preparation_timeout', { phase: 'command', command: text });
      const response = await rcon.command(text, Math.min(timeoutMs, remaining));
      if (commandLog.length < 600) commandLog.push({ atMs: Date.now() - startedAt, command: text, response: truncate(response, 300) });
      if (!allowError && COMMAND_ERROR.test(response)) throw fail('command_rejected', { command: text, response: truncate(response) });
      return response;
    };

    const readBlock = async (dimension, pos) => {
      for (const block of PROBE_BLOCKS) {
        const response = await command(`execute in ${dimension} run execute if block ${pos.join(' ')} ${block}`,
          { allowError: true, timeoutMs: 5000 });
        if (/Test passed/.test(response)) return { name: block, source: 'server_command' };
      }
      return { name: null, source: 'server_command_unknown' };
    };

    // The bundled server jar extracts versions/ and libraries/ into the shared
    // repo directory. The master itself contains only eula/properties/world, so
    // no dependency files are copied per template and none enter the world hash.
    const javaArgs = [
      '-XX:ActiveProcessorCount=2',
      '-Xms512M',
      '-Xmx2G',
      '-Djava.awt.headless=true',
      `-DbundlerRepoDir=${bundlerRepoDir}`,
      '-jar',
      serverJar,
      'nogui',
    ];
    const launchMode = 'bundler_shared_repo';
    launchInfo = { launchMode, bundlerRepoDir, libraryJarCount: cacheLibrariesBefore };
    server = startProcess(java, javaArgs, {
      cwd: serverDirectory,
      env: { ...process.env, UV_THREADPOOL_SIZE: '2' },
      lease,
      repositoryRoot: CAIRN,
      role: 'nether-template-server',
    });
    evidence({
      kind: 'server_process_started',
      source: 'local_process',
      pid: server.child.pid,
      java,
      args: javaArgs,
      cwd: serverDirectory,
      activeProcessorCount: 2,
      maxHeap: '2G',
      launchMode,
      bundlerRepoDir,
      libraryJarCount: cacheLibrariesBefore,
    });

    rcon = new RconClient();
    const connectUntil = Math.min(deadline - 20_000, Date.now() + 120_000);
    if (connectUntil <= Date.now()) throw fail('preparation_timeout', { phase: 'server_start' });
    let connected = false;
    while (!connected) {
      if (server.exited) throw fail('server_exited_during_setup');
      if (Date.now() >= connectUntil) throw fail('server_ready_timeout');
      try {
        await rcon.connect({ host: '127.0.0.1', port: rconPort, password: rconPassword },
          Math.max(1000, connectUntil - Date.now()));
        connected = true;
      } catch (error) {
        rcon.close();
        rcon = new RconClient();
        if (error.code === 'rcon_auth_failed') throw error;
        await delay(500);
      }
    }
    evidence({ kind: 'rcon_connected', source: 'server_command', host: '127.0.0.1', port: rconPort });
    const extractedLibraryJarCount = await countJarFiles(path.join(bundlerRepoDir, 'libraries'));
    const versionJarReady = await exists(cacheVersionJar);
    bundlerCache = {
      ...bundlerCache,
      versionJarExists: versionJarReady,
      libraryJarCount: extractedLibraryJarCount,
      seededByBundler: bundlerCache.preexisting !== true,
    };
    evidence({
      kind: 'bundler_cache_ready',
      source: 'local_file_read',
      path: bundlerRepoDir,
      shared: true,
      hashed: false,
      versionJar: cacheVersionJar,
      versionJarExists: versionJarReady,
      libraryJarCount: extractedLibraryJarCount,
      seededByBundler: bundlerCache.seededByBundler,
    });
    if (!versionJarReady) throw fail('bundler_cache_incomplete', { bundlerRepoDir, cacheVersionJar });
    await command('gamerule doMobSpawning false', { allowError: true });
    await command('gamerule doDaylightCycle false', { allowError: true });
    await command('difficulty normal');

    verification = await verifyNetherTemplate({
      command,
      readBlock,
      call: null,
      evidence,
      deadline,
      worldDirectory,
      maxChunks,
    });
    evidence({
      kind: 'verification_finished',
      source: 'local_file_read',
      ok: verification.ok,
      status: verification.status,
      reasons: verification.reasons || [],
      chunksLoaded: verification.chunksLoaded || 0,
      origin: verification.origin || null,
      bounds: verification.bounds || null,
    });
  } catch (error) {
    failure = error;
    verification = {
      ...verification,
      ok: false,
      status: error.code || 'preparation_failed',
      reasons: [...(verification.reasons || []), error.code || 'preparation_failed'],
    };
    evidence({
      kind: 'preparation_failed',
      source: 'local_process',
      code: error.code || 'preparation_failed',
      detail: error.detail ? truncate(error.detail) : null,
      message: truncate(error.message),
      atMs: Date.now() - startedAt,
    });
  } finally {
    if (rcon) {
      try {
        const remaining = deadline - Date.now();
        if (remaining > 0) await rcon.command('save-all flush', Math.min(20_000, remaining)).catch(() => {});
        await rcon.command('stop', 5000).catch(() => {});
      } catch { /* server may close RCON before replying */ }
    }
    let stopError = null;
    if (server) {
      const exited = await waitForExit(server, 45_000);
      if (!exited) {
        cleanup.forcedKill = true;
        try { await server.stop({ timeoutMs: 10_000 }); } catch (error) { stopError = error.code || 'stop_failed'; }
      }
      cleanup.exited = server.exited;
      evidence({
        kind: 'server_stopped',
        source: 'local_process',
        exited: server.exited,
        forcedKill: cleanup.forcedKill,
        stopError,
      });
    }
    rcon?.close();
    let portsFree = false;
    try {
      await assertPortsFree([gamePort, rconPort]);
      portsFree = true;
    } catch (error) {
      cleanup.reason = error.code || 'port_still_in_use';
      evidence({ kind: 'cleanup_failed', source: 'local_process', reason: cleanup.reason, detail: truncate(error.detail) });
    }
    cleanup.portsFree = portsFree;
    cleanup.ok = portsFree && (!server || server.exited === true);
    if (!cleanup.ok && !cleanup.reason) cleanup.reason = server && !server.exited ? 'server_not_stopped' : 'cleanup_incomplete';
    if (lease) {
      try { lease.releaseSync(); } catch { /* best effort */ }
    }
  }

  if (await exists(serverDirectory)) {
    try {
      levelDat = readLevelDatBuffer(await fs.readFile(path.join(worldDirectory, 'level.dat')));
      evidence({
        kind: 'world_metadata',
        source: 'local_file_read',
        version: levelDat.version,
        snapshot: levelDat.snapshot,
        seed: levelDat.seed,
        requestedSeed: seed,
        dataVersion: levelDat.dataVersion,
        levelName: levelDat.levelName,
        worldDirectory,
      });
    } catch (error) {
      evidence({ kind: 'world_metadata_failed', source: 'local_file_read', code: error.code || 'level_dat_unreadable' });
    }
    try {
      finalRegions = await readRegionDirectory(path.join(worldDirectory, 'DIM-1', 'region'));
      evidence({
        kind: 'final_region_index',
        source: 'local_file_read',
        regions: finalRegions.regions,
        chunks: finalRegions.chunks.length,
        parseErrors: finalRegions.errors.slice(0, 20),
      });
    } catch (error) {
      evidence({ kind: 'final_region_index_failed', source: 'local_file_read', code: error.code || 'region_read_failed' });
    }
    try {
      templateHash = await fingerprintPreparedTemplate(worldDirectory);
      evidence({
        kind: 'template_hashed',
        source: 'local_file_hash',
        templateHashScope: 'world-directory-v1',
        worldDirectory,
        templateHash,
      });
    } catch (error) {
      evidence({ kind: 'template_hash_failed', source: 'local_file_hash', code: error.code || 'fingerprint_failed' });
    }
    consoleTail = await readLogTail(serverDirectory);
  }

  const preparedAt = new Date().toISOString();
  if (levelDat?.version && levelDat.version !== '1.21.11') {
    verification = {
      ...verification,
      ok: false,
      status: 'unexpected_server_version',
      reasons: [...(verification.reasons || []), `server_version:${levelDat.version}`],
    };
  }
  const ok = verification.ok === true && cleanup.ok === true && typeof templateHash === 'string';
  if (!ok) {
    verification = {
      ...verification,
      ok: false,
      status: verification.status === 'verified' ? 'cleanup_failed' : verification.status,
      reasons: [
        ...(verification.reasons || []),
        ...(verification.ok === true && cleanup.ok !== true ? ['cleanup_failed'] : []),
        ...(verification.ok === true && typeof templateHash !== 'string' ? ['template_hash_failed'] : []),
      ],
    };
  }
  const manifest = buildTemplateManifest({
    verification,
    templateHash: templateHash || null,
    templateDirectory: serverDirectory,
    templateWorldDirectory: worldDirectory,
    worldDirectory,
    levelName,
    dependencyCache: bundlerCache,
    server: {
      version: levelDat?.version || null,
      dataVersion: levelDat?.dataVersion ?? null,
      requestedSeed: seed,
      actualSeed: levelDat?.seed ?? null,
      java,
      javaMajor: 21,
      serverJar,
      serverJarSha256: jarSha256,
      activeProcessorCount: 2,
      maxHeap: '2G',
      gamePort,
      rconPort,
      levelName,
      worldDirectory,
      templateWorldDirectory: worldDirectory,
      bundlerRepoDir,
      dependencyCacheHashed: false,
      generateStructures: true,
      overworldLevelType: 'minecraft:flat',
      netherGenerated: true,
      launchMode: launchInfo?.launchMode || null,
      libraryJarCount: launchInfo?.libraryJarCount ?? null,
      bundlerCacheSeededByBundler: bundlerCache?.seededByBundler ?? null,
      eulaReused: true,
    },
    preparationId,
    preparedAt,
    evidence: recorder.events,
  });
  manifest.cleanup = cleanup;
  manifest.safeToContinue = cleanup.ok === true;
  manifest.budgetMs = budgetMs;
  manifest.elapsedMs = Date.now() - startedAt;
  manifest.regions = finalRegions?.regions || verification.regions || [];
  manifest.regionChunkCount = finalRegions?.chunks.length ?? verification.chunksLoaded ?? 0;
  manifest.dependencyCache = bundlerCache;

  await fs.mkdir(masterRoot, { recursive: true });
  const manifestText = JSON.stringify(manifest, null, 2) + '\n';
  await fs.writeFile(manifestFile, manifestText);
  await fs.writeFile(`${manifestFile}.sha256`, `${sha256Buffer(Buffer.from(manifestText, 'utf8'))}\n`);
  await writeJson(fragmentFile, { templateManifest: { nether_fortress: manifest } });
  await writeJson(regionIndexFile, {
    schemaVersion: 1,
    preparationId,
    templateHash,
    templateHashScope: 'world-directory-v1',
    worldDirectory,
    regions: manifest.regions,
    chunkCount: manifest.regionChunkCount,
    structureStarts: finalRegions
      ? finalRegions.chunks.flatMap(chunk => (chunk.structureStarts || [])
        .filter(start => start.id === 'minecraft:fortress')
        .map(start => ({ chunk: [chunk.xPos, chunk.zPos], chunkX: start.chunkX, chunkZ: start.chunkZ, pieces: start.pieces.length })))
      : [],
  });
  await writeJson(reportFile, {
    schemaVersion: 1,
    preparationId,
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: preparedAt,
    budgetMs,
    elapsedMs: manifest.elapsedMs,
    status: manifest.status,
    verified: manifest.verified,
    reasons: manifest.reasons,
    cleanup,
    verification,
    levelDat,
    templateHash,
    templateHashScope: 'world-directory-v1',
    worldDirectory,
    dependencyCache: bundlerCache,
    manifestFile,
    fragmentFile,
    regionIndexFile,
    commandLog,
    consoleTail,
    evidence: recorder.events,
  });

  const summary = {
    status: manifest.status,
    verified: manifest.verified,
    preparationId,
    templateDirectory: serverDirectory,
    templateWorldDirectory: worldDirectory,
    manifest: manifestFile,
    fragment: fragmentFile,
    report: reportFile,
    templateHash,
    templateHashScope: 'world-directory-v1',
    dependencyCache: bundlerCache,
    origin: manifest.origin,
    bounds: manifest.bounds,
    safeLanding: manifest.safeLanding,
    sentinelBlocks: manifest.sentinelBlocks,
    fortress: manifest.fortress,
    blazeArea: manifest.blazeArea,
    elapsedMs: manifest.elapsedMs,
    cleanup,
    reasons: manifest.reasons,
  };
  console.log(JSON.stringify(summary, null, 2));
  if (!manifest.verified) process.exitCode = 2;
}

try {
  await main();
} catch (error) {
  console.error(error.code || (process.env.DEBUG ? error.stack : 'prepare_nether_template_failed'));
  if (error.detail) console.error(JSON.stringify(error.detail));
  process.exitCode = 1;
}
