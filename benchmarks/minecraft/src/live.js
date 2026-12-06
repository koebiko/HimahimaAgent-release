import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { CompetitionClient } from '../../../cairn-fork/src/competition/adapter.js';
import { FixtureRcon } from '../../../cairn-fork/src/competition/fixture-admin.js';
import { restoreServerTemplate, createNaturalWorld, fingerprint } from './world.js';
import { fileHash, compressJournal } from './storage.js';
import { fixtureSpec, PLAYER } from './fixtures.js';
import { applyTaskEngineScenarioVariant, applyNaturalSeedVariant } from './scenarios/progression.js';
import { dimensionId, scopedCommand, normalizeSetupCommand, equipmentCommand, validateScene, validateTemplate, signalEvent } from './scene-admin.js';
import { startProcess, stopWorkerWithFinalSnapshot } from './processes.js';
import { startGateway } from './gateway.js';
import { createJournal, reconcileWorkerFile, publicConfig } from './journal.js';
import { advancementScore } from './evaluator.js';
import { captureInitialWorld } from './initial-world.js';
import { captureCheckpointPair, restoreCheckpointPair } from './checkpoint-pair.js';
import { createTaskObserver, frozenWorldIndex, portalBaseline, blazeDatapackEntries } from './observers.js';
import { applyManifestToScenario } from './nether-template.js';
import { validateTaskEngineConfig, validateTaskEngineTask, taskEngineWorkerExitFailure, taskEngineDeadlineAt } from './task-engine-agent.js';
import { benchmarkSlot, buildServerOverrides } from './server-config.js';
import { countDeaths } from './death-count.js';

export { taskEngineWorkerExitFailure, taskEngineDeadlineAt };

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPOSITORY = path.resolve(ROOT, '../..');
const CAIRN = path.join(REPOSITORY, 'cairn-fork');
const fail = code => Object.assign(new Error(code), { code });
// RCON transport errors that a reconnect can fix: the server listener died while
// the world survived (f13fe302 rcon_timeout followed by stop_failed).
const RCON_TRANSIENT = new Set(['rcon_timeout', 'rcon_not_connected', 'rcon_closed']);
// Snapshot transport failures the local API can recover from on its own: a single socket reset
// must not end a 60-minute run. Service exit and cancellation are never transient.
const SNAPSHOT_TRANSIENT = new Set(['request_failed', 'request_timeout', 'backend_unavailable']);

export async function snapshotWithRetry(snapshot, { signal, serviceExited = () => false,
  record = () => {}, wait = delay, attempts = 3 } = {}) {
  for (let attempt = 1; ; attempt++) {
    if (signal?.aborted) throw fail('operation_aborted');
    if (serviceExited()) throw fail('service_exited');
    try {
      return await snapshot(signal);
    } catch (error) {
      if (!SNAPSHOT_TRANSIENT.has(error.code) || attempt >= attempts) throw error;
      record('observe_snapshot_retry', { code: error.code, attempt, details: error.details ?? null });
      try {
        await wait(attempt === 1 ? 250 : 500, undefined, { signal });
      } catch (waitError) {
        if (signal?.aborted) throw fail('operation_aborted');
        throw waitError;
      }
    }
  }
}
const STOP_SKIPPABLE_UNPLUGGED = new Set([...RCON_TRANSIENT, 'operation_aborted']);
const counts = items => (items || []).reduce((result, item) => { result[item.name] = (result[item.name] || 0) + item.count; return result; }, {});

async function writeReportAtomically(file, report) {
  const temporary = `${file}.${randomBytes(12).toString('hex')}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(report), { encoding: 'utf8', mode: 0o600 });
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

async function restoreWorkingDirectory({ source, runId, manifest }) {
  const directory = path.join(ROOT, 'runtime', runId);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, 'server.properties'), await fs.readFile(path.join(source, 'server.properties'), 'utf8'));
  await fs.writeFile(path.join(directory, 'eula.txt'), await fs.readFile(path.join(source, 'eula.txt'), 'utf8'));
  await restoreCheckpointPair({ manifest, worldDirectory: directory, agentDirectory: path.join(directory, 'task-engine-state') });
  return { directory, levelName: manifest.levelName, templateHash: manifest.worldHash,
    templateHashScope: 'world-directory-v1', generation: 'restored-checkpoint', seed: manifest.seed ?? null };
}

export function validateTaskEngineScenarioVariant(agent, task, variant) {
  if (variant === undefined) return undefined;
  const taskId = typeof task === 'string' ? task : task?.id;
  const ironExpedition = taskId === 'iron_expedition' && variant === 'natural_seed';
  const ironPickaxe = taskId === '07_iron_pickaxe' && ['blocked_local_sources', 'natural_seed'].includes(variant);
  const undergroundDiamond = taskId === 'underground_diamond' && variant === 'natural_seed';
  const diamondPickaxe = taskId === 'diamond_pickaxe' && variant === 'natural_seed';
  if (agent !== 'task-engine' || (!ironExpedition && !ironPickaxe && !undergroundDiamond && !diamondPickaxe)) {
    throw fail('task_engine_scenario_variant_unsupported');
  }
  return variant;
}

export function validateCairnScenarioVariant(agent, task, variant) {
  if (variant === undefined) return undefined;
  const taskId = typeof task === 'string' ? task : task?.id;
  if (agent !== 'cairn' || taskId !== '07_iron_pickaxe' || variant !== 'natural_seed') {
    throw fail('cairn_scenario_variant_unsupported');
  }
  return variant;
}

async function assertFree(port) {
  const probe = net.createServer();
  await new Promise((resolve, reject) => { probe.once('error', reject); probe.listen(port, '127.0.0.1', resolve); });
  await new Promise(resolve => probe.close(resolve));
}

export function createLiveDriver(config, { instance, agent, lease, codeProvenance, observerMode = false,
  slot = benchmarkSlot(0), repeat = 0, modelQueue = undefined, timeoutMs = undefined, onStarted }) {
  let server, api, worker, client, gateway, working, runId, spec, clock, taskEngineConfig, levelName;
  let latestCheckpoint = null, checkpointSequence = 0, checkpointSkipped = 0, checkpointFailed = 0;
  // Set when the trial started from a saved checkpoint pair; the agent needs the old code label
  // to accept a cross-commit restore, and the report must never look like a from-scratch run.
  let restoreInfo = null;
  let workerSnapshotAcknowledged;
  let workerSummary;
  let deathCursor = 0, deathCount = 0;
  let rcon = new FixtureRcon({ port: slot.rconPort });
  const evidence = [];
  let observerEvidence = [];
  const adminReceipts = [];
  let prepared = false, activeTask;
  let rconDegraded = false, consecutiveRconErrors = 0;
  // Vanilla advancement scoring: capture the t=0 set after the setup revoke, then log the first
  // observation of every completed id inside the run budget.
  let initialAdvancements = new Set();
  const advancementLog = new Map();
  let advancementPollAt = -Infinity;
  let runBudgetMs = Infinity;
  let observer = null, observerVerdict = null, observerBaseline = null;
  let startupReported = false;
  let serverSettings;
  const observedSignals = new Set();
  const initialChecks = [];
  const phasesMs = {};
  const artifacts = {};
  let recordingQuality;
  const serverId = randomBytes(12).toString('hex');
  let record = () => {}, originWallMs;
  let phaseOrigin = performance.now();
  const mark = name => { const now = performance.now(); phasesMs[name] = now - phaseOrigin; phaseOrigin = now; };
  const command = async (text, signal, timeoutMs) => {
    if (signal?.aborted) throw fail('setup_aborted');
    const budgetMs = timeoutMs ?? (/\bforceload add\b/.test(text) ? 60000 : 8000);
    record('admin_command_start', { command: text, timeoutMs: budgetMs, taskMs: clock?.() });
    let result;
    try {
      try { result = await rcon.command(text, budgetMs); }
      catch (error) {
        const code = error.code || 'rcon_command_failed';
        if (!prepared || !RCON_TRANSIENT.has(code)) throw error;
        rconDegraded = true;
        record('admin_rcon_reconnect', { command: text, code });
        await rcon.reconnect(Math.min(8000, budgetMs));
        result = await rcon.command(text, budgetMs);
      }
    } catch (error) {
      const details = { command: text, timeoutMs: budgetMs };
      adminReceipts.push({ ...details, error: error.code || 'rcon_command_failed' });
      record('admin_command_error', { ...details, error: error.code || 'rcon_command_failed' });
      error.details = { ...error.details, ...details };
      throw error;
    }
    adminReceipts.push({ command: text, response: result });
    record('admin_receipt', { command: text, response: result, taskMs: clock?.() });
    if (/unknown (?:or incomplete )?command|incorrect argument|invalid |expected |too many blocks|cannot place blocks outside|that position is not loaded|<--\[HERE\]/i.test(result))
      throw Object.assign(fail('fixture_command_rejected'), { details: { command: text, response: result } });
    return result;
  };
  // Observer reads are provenance, not scene setup: they stay out of the
  // restore recipe and return the raw response so the observer can classify
  // rejected or unloaded reads itself.
  let observerReads = 0;
  const observerCommand = async (text, signal) => {
    if (signal?.aborted) throw fail('setup_aborted');
    const result = await rcon.command(text, 15000);
    if (observerReads++ < 400) record('observer_command', { command: text, response: result, taskMs: clock?.() });
    return result;
  };
  let observerCalls = 0;
  const observerCall = async (route, body, options) => {
    const result = await client.call(route, body, options);
    if (observerCalls++ < 400) record('observer_api', { route, body, result, taskMs: clock?.() });
    return result;
  };
  const snapshot = async signal => {
    const status = await client.call('status', undefined, { signal });
    const inventory = await client.call('inventory', undefined, { signal });
    return { status, inventory, ready: status.ready === true, alive: status.alive !== false && status.health > 0,
      health: status.health, food: status.food, counts: counts(inventory.items), position: status.pos,
      dimension: dimensionId(status.dimension),
      evidence: [...evidence, ...(gateway?.evidence || []), ...observerEvidence].sort((left, right) => left.atMs - right.atMs),
      agentExited: worker?.exited || false };
  };
  const pollAdvancements = async (signal = undefined) => {
    if (!client) return null;
    const result = await client.call('advancements', { status: 'completed', include_recipes: false },
      signal ? { signal, timeoutMs: 2000 } : { timeoutMs: 2000 }).catch(() => null);
    if (!Array.isArray(result?.advancements)) return null;
    const atMs = clock?.() ?? 0;
    for (const entry of result.advancements) {
      if (entry?.status === 'completed' && typeof entry.id === 'string' && !advancementLog.has(entry.id)) {
        advancementLog.set(entry.id, atMs);
      }
    }
    return result;
  };

  return {
    async prepare({ task, runId: id, signal, restore = null }) {
      phaseOrigin = performance.now();
      originWallMs = Date.now();
      const scenarioVariant = validateTaskEngineScenarioVariant(agent, task, config?.taskEngineScenarioVariant);
      const cairnVariant = validateCairnScenarioVariant(agent, task, config?.cairnScenarioVariant);
      if (agent === 'cairn' && ['01_skeleton', '02_bed_and_beef', '05_shield', '06_phantom', '09_cast_portal', '10_blaze_rods', '12_trade'].includes(task.id)) throw fail('unsupported');
      taskEngineConfig = null;
      if (agent === 'task-engine') {
        validateTaskEngineTask(task);
        taskEngineConfig = validateTaskEngineConfig(config, task);
      }
      if (!['cairn', 'api-model', 'script', 'task-engine'].includes(agent)) throw fail('unsupported');
      for (const port of [slot.minecraftPort, slot.rconPort, slot.apiPort]) await assertFree(port);
      runId = id;
      activeTask = task;
      spec = fixtureSpec(task, instance);
      if (scenarioVariant === 'natural_seed') spec = applyNaturalSeedVariant(spec, { taskId: task.id });
      else if (scenarioVariant) spec = applyTaskEngineScenarioVariant(spec, { taskId: task.id, variant: scenarioVariant, instance });
      if (cairnVariant) spec = applyNaturalSeedVariant(spec, { taskId: task.id });
      const taskTemplate = config.taskTemplates?.[task.id] || null;
      const templateManifest = { ...(config.templateManifest || {}), ...(taskTemplate?.templateManifest || {}) };
      for (const [key, file] of Object.entries({ ...(config.templateManifestFiles || {}),
        ...(taskTemplate?.templateManifestFiles || {}) })) {
        templateManifest[key] = JSON.parse(await fs.readFile(path.resolve(file), 'utf8'));
      }
      if (task.id === '10_blaze_rods') {
        if (!templateManifest.nether_fortress) throw fail('missing_template:nether_fortress');
        applyManifestToScenario(spec, templateManifest.nether_fortress);
        // The verified scene spans a whole fortress; only the landing area needs
        // to be pinned, so chunk generation stays inside the setup budget.
        const center = spec.origin.map(Math.floor);
        spec.forceloadBounds = { min: [center[0] - 32, spec.bounds.min[1], center[2] - 32],
          max: [center[0] + 32, spec.bounds.max[1], center[2] + 32] };
      }
      for (const requirement of spec.templateRequirements) {
        if (!templateManifest[requirement.key]) throw fail(`missing_template:${requirement.key}`);
      }
      const source = path.resolve(taskTemplate?.templateDirectory || config.templateDirectory);
      const restored = restore
        ? await restoreWorkingDirectory({ source, runId, manifest: restore.manifest })
        : await (spec.naturalWorld ? createNaturalWorld : restoreServerTemplate)({
          source, root: path.join(ROOT, 'runtime'), runId, seed: config.worldSeed });
      working = restored.directory;
      restoreInfo = restore ? { commit: restore.manifest.commit ?? null, sequence: restore.manifest.sequence ?? null,
        consumedMs: restore.consumedMs ?? restore.manifest.consumedMs ?? 0,
        allowCodeChange: restore.allowCodeChange === true,
        allowGoalChange: restore.allowGoalChange === true } : null;
      artifacts.environmentJournal = path.join(working, 'environment.jsonl');
      record = createJournal(artifacts.environmentJournal, { runId: id, serverId, taskId: task.id, instance, slot, repeat,
        streamId: 'environment', originWallMs });
      record('episode_prepare', { agent, task, config: publicConfig(config), template: restored,
        serverReuse: false, modelContextReset: 'fresh_worker', originWallMs });
      if (spec.naturalWorld) {
        artifacts.worldGeneration = { mode: restored.generation, seed: restored.seed, type: 'minecraft:normal' };
        record('world_generation', artifacts.worldGeneration);
      }
      mark('worldHashCopyVerify');
      // Older external manifests used the complete server-directory hash.
      const legacyManifest = spec.templateRequirements.some(requirement =>
        templateManifest[requirement.key]?.templateHashScope !== 'world-directory-v1');
      const before = legacyManifest ? await fingerprint(source) : restored.templateHash;
      artifacts.templateHashScope = legacyManifest ? 'legacy-server-directory' : restored.templateHashScope;
      artifacts.worldHash = restored.templateHash;
      artifacts.serverJarHash = await fileHash(path.resolve(config.serverJar));
      artifacts.javaExecutableHash = await fileHash(path.resolve(config.java));
      artifacts.javaArguments = ['-XX:ActiveProcessorCount=2', '-Xms512M', '-Xmx4G', '-Xlog:gc*:file=gc.log:time,uptime,level,tags'];
      artifacts.programCache = path.resolve(config.bundlerRepoDir || process.env.MC_BUNDLER_CACHE_DIR || path.join(ROOT, '.bundler-cache'), `slot-${slot.index}`);
      await fs.mkdir(artifacts.programCache, { recursive: true });
      mark('programIdentity');
      if (signal.aborted) throw fail('setup_aborted');
      const propertiesFile = path.join(working, 'server.properties');
      const properties = await fs.readFile(propertiesFile, 'utf8');
      if (!(await fs.readFile(path.join(working, 'eula.txt'), 'utf8')).match(/^eula=true\s*$/m)) throw fail('eula_not_accepted');
      levelName = properties.match(/^level-name=(.+)$/m)?.[1]?.trim();
      if (!levelName || !/^[a-zA-Z0-9_-]+$/.test(levelName)) throw fail('invalid_world_name');
      if (!restore) await validateTemplate(spec, templateManifest, before, source, levelName);
      const password = randomBytes(24).toString('hex');
      const apiPassword = randomBytes(24).toString('hex');
      const field = value => String(value ?? '').replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim();
      const variant = scenarioVariant || cairnVariant;
      const motd = [
        `Slot #${slot.index + 1} | ${field(task.id)}: ${field(task.goal).slice(0, 160)}`,
        `agent=${field(agent)} | repeat=${repeat + 1} | budget=${(timeoutMs ?? task.budgetMs) / 1000}s`
          + (variant ? ` | variant=${field(variant)}` : '')
          + (spec.naturalWorld ? ` | seed=${field(restored.seed)}` : ''),
      ].join('\n');
      const overrides = { ...buildServerOverrides({ naturalWorld: spec.naturalWorld,
        observer: observerMode, seed: restored.seed, slot, motd }),
        'enable-rcon': 'true', 'rcon.password': password,
        'broadcast-rcon-to-ops': 'false', 'spawn-protection': '0', 'pause-when-empty-seconds': '-1' };
      const retained = properties.split(/\r?\n/).filter(line => !Object.hasOwn(overrides, line.split('=')[0]));
      await fs.writeFile(propertiesFile, retained.concat(Object.entries(overrides).map(([key, value]) => `${key}=${value}`)).join('\n'));
      serverSettings = { minecraftPort: slot.minecraftPort, maxPlayers: Number(overrides['max-players']),
        spectator: overrides.gamemode === 'spectator' };
      record('effective_server_configuration', { properties: publicConfig(Object.fromEntries(
        (await fs.readFile(propertiesFile, 'utf8')).split(/\r?\n/).filter(line => line && !line.startsWith('#')).map(line => {
          const index = line.indexOf('='); return [line.slice(0, index), line.slice(index + 1)];
        }))) });
      await fs.writeFile(path.join(working, 'ops.json'), '[]');
      const pack = path.join(working, levelName, 'datapacks/benchmark');
      await fs.mkdir(path.join(pack, 'data/benchmark/advancement', task.id), { recursive: true });
      await fs.writeFile(path.join(pack, 'pack.mcmeta'), JSON.stringify({ pack: { min_format: [94, 1], max_format: [94, 1], description: 'Independent benchmark target attribution' } }));
      for (const signalSpec of spec.signals) {
        if (!/^[a-z0-9_]+$/.test(signalSpec.key)) throw fail('invalid_signal_key');
        await fs.writeFile(path.join(pack, 'data/benchmark/advancement', task.id, `${signalSpec.key}.json`), JSON.stringify(signalSpec.advancement));
      }
      if (task.id === '10_blaze_rods') {
        for (const [relative, content] of Object.entries(blazeDatapackEntries({ runId, player: PLAYER }))) {
          if (relative === 'pack.mcmeta') continue;
          const target = path.join(pack, relative);
          await fs.mkdir(path.dirname(target), { recursive: true });
          await fs.writeFile(target, content);
        }
      }
      const env = { ...process.env, ...lease?.environment, UV_THREADPOOL_SIZE: '2' };
      const processOptions = { cwd: working, env, lease, repositoryRoot: CAIRN };
      if (signal.aborted) throw fail('setup_aborted');
      mark('serverConfiguration');
      server = startProcess(path.resolve(config.java), [`-DbundlerRepoDir=${artifacts.programCache}`, '-XX:ActiveProcessorCount=2', '-Xms512M', '-Xmx4G', '-Xlog:gc*:file=gc.log:time,uptime,level,tags', '-jar', path.resolve(config.serverJar), 'nogui'], { ...processOptions, role: 'benchmark-server' });
      let connected = false;
      const until = Date.now() + 150000;
      while (!connected && Date.now() < until && !signal.aborted) {
        if (server.exited) throw fail('server_exited_during_setup');
        try { await rcon.connect({ host: '127.0.0.1', port: slot.rconPort, password }); connected = true; }
        catch { rcon.close(); rcon = new FixtureRcon({ port: slot.rconPort }); await delay(500, undefined, { signal }); }
      }
      if (!connected) throw fail('server_ready_timeout');
      mark('serverStartToRcon');
      const apiConfig = { http: { host: '127.0.0.1', port: slot.apiPort }, minecraft: { host: '127.0.0.1', port: slot.minecraftPort, version: '1.21.11' },
        auth: { type: 'offline', password: apiPassword, allowedUsernames: [PLAYER] }, readiness: { type: 'direct' }, session: { tokenTtlHours: 2 } };
      const apiFile = path.join(working, 'benchmark-api.json');
      await fs.writeFile(apiFile, JSON.stringify(apiConfig));
      if (signal.aborted) throw fail('setup_aborted');
      api = startProcess(process.execPath, ['--v8-pool-size=1', path.join(REPOSITORY, 'mc-agent-api/src/index.js'), apiFile], { ...processOptions, role: 'benchmark-api' });
      client = new CompetitionClient({ baseUrl: `http://127.0.0.1:${slot.apiPort}/api/v1`, timeoutMs: 15000 });
      let loggedIn = false;
      for (let attempt = 0; attempt < 40 && !signal.aborted; attempt++) {
        if (api.exited) throw fail('api_exited_during_setup');
        try { await client.login(PLAYER, apiPassword); loggedIn = true; break; } catch { await delay(250, undefined, { signal }); }
      }
      if (!loggedIn) throw fail('api_ready_timeout');
      await client.waitReady({ timeoutMs: 30000 });
      if (spec.naturalWorld) {
        const status = await client.call('status', undefined, { signal });
        const pos = status?.pos;
        if (!Array.isArray(pos) || pos.length !== 3 || !pos.every(Number.isFinite)) {
          throw fail('natural_spawn_unavailable');
        }
        const x = Math.floor(pos[0]);
        const y = Math.floor(pos[1]);
        const z = Math.floor(pos[2]);
        spec.origin = [pos[0], pos[1], pos[2]];
        spec.respawn = [x, y, z];
        spec.bounds = { min: [x - 64, Math.max(-64, y - 64), z - 64],
          max: [x + 64, Math.min(320, y + 64), z + 64] };
        spec.forceloadBounds = { min: [Math.floor((x - 32) / 16) * 16, spec.bounds.min[1], Math.floor((z - 32) / 16) * 16],
          max: [Math.floor((x + 32) / 16) * 16 + 15, spec.bounds.max[1], Math.floor((z + 32) / 16) * 16 + 15] };
        record('natural_spawn', { status, origin: spec.origin, bounds: spec.bounds, forceloadBounds: spec.forceloadBounds });
      }
      mark('apiStartToReady');
      await command('tick freeze', signal);
      const freezeCompletedAt = new Date().toISOString();
      if (!restore) {
      let spawnRuleSet = false;
      // Natural worlds keep natural mob spawning for every agent/model; only controlled fixture
      // scenes pin it off so their scene contract stays reproducible.
      const spawnMobs = spec.naturalWorld === true;
      for (const rule of ['minecraft:spawn_mobs', 'spawn_mobs', 'doMobSpawning']) {
        try { await command(`gamerule ${rule} ${spawnMobs}`, signal); spawnRuleSet = true; break; }
        catch (error) { if (error.code !== 'fixture_command_rejected') throw error; }
      }
      if (!spawnRuleSet) throw fail('spawn_rule_unavailable');
      const worldTime = config.worldTime ?? 6000;
      if (!Number.isSafeInteger(worldTime) || worldTime < 0 || worldTime >= 24000) throw fail('invalid_world_time');
      for (const text of [
        'difficulty normal', `time set ${worldTime}`, 'weather clear',
        ...(spec.naturalWorld ? [] : [`kill @e[type=!minecraft:player,x=0,y=90,z=0,dx=48,dy=40,dz=32]`]),
        `clear ${PLAYER}`, `effect clear ${PLAYER}`, `gamemode survival ${PLAYER}`,
        `effect give ${PLAYER} minecraft:resistance 60 255 true`,
        `advancement revoke ${PLAYER} everything`, `experience set ${PLAYER} 0 levels`,
        `effect give ${PLAYER} minecraft:instant_health 1 10 true`, `effect give ${PLAYER} minecraft:saturation 1 10 true`,
      ]) await command(text, signal);
      const area = spec.forceloadBounds || spec.bounds;
      if ((Math.floor(area.max[0] / 16) - Math.floor(area.min[0] / 16) + 1)
        * (Math.floor(area.max[2] / 16) - Math.floor(area.min[2] / 16) + 1) <= 256) {
        await command(scopedCommand(spec.dimension, `forceload add ${area.min[0]} ${area.min[2]} ${area.max[0]} ${area.max[2]}`), signal, 60000);
        for (let chunkX = Math.floor(area.min[0] / 16); chunkX <= Math.floor(area.max[0] / 16); chunkX++) {
          for (let chunkZ = Math.floor(area.min[2] / 16); chunkZ <= Math.floor(area.max[2] / 16); chunkZ++) {
            const loaded = `execute if loaded ${chunkX * 16} ${Math.floor(spec.origin[1])} ${chunkZ * 16}`;
            const untilLoaded = Date.now() + 30000;
            while (!/Test passed/.test(await command(scopedCommand(spec.dimension, loaded), signal))) {
              if (Date.now() >= untilLoaded) throw fail('scene_chunk_not_loaded');
              await delay(250, undefined, { signal });
            }
          }
        }
      }
      for (const text of spec.commands) {
        await command(scopedCommand(spec.dimension, normalizeSetupCommand(text)), signal);
        const load = text.match(/^(?:execute in (minecraft:[a-z_]+) run )?forceload add (-?\d+) (-?\d+) (-?\d+) (-?\d+)$/);
        if (load) {
          const [, dimension = spec.dimension, x1, z1, x2, z2] = load;
          const until = Date.now() + 60000;
          for (let x = Math.floor(Number(x1) / 16); x <= Math.floor(Number(x2) / 16); x++) {
            for (let z = Math.floor(Number(z1) / 16); z <= Math.floor(Number(z2) / 16); z++) {
              const probe = scopedCommand(dimension, `execute if loaded ${x * 16} 100 ${z * 16}`);
              while (!/Test passed/.test(await command(probe, signal, 15000))) {
                if (Date.now() >= until) throw Object.assign(fail('scene_chunk_not_loaded'), { details: { dimension, x, z } });
                await delay(300, undefined, { signal });
              }
            }
          }
        }
      }
      for (const block of spec.blocks) await command(scopedCommand(block.dimension || spec.dimension, `setblock ${block.pos.join(' ')} minecraft:${block.name}`), signal);
      await command(scopedCommand(spec.dimension, `tp ${PLAYER} ${spec.origin.join(' ')} 0 0`), signal);
      await command(scopedCommand(spec.dimension, `spawnpoint ${PLAYER} ${spec.respawn.join(' ')}`), signal);
      // Frozen-tick setup: assign distinct slots rather than repeated give
      // operations competing with inventory synchronisation on the same slot.
      let initialSlot = 0;
      for (const [item, count] of Object.entries(spec.inventory)) {
        if (initialSlot >= 36 || !Number.isInteger(count) || count < 1 || count > 64) throw fail('invalid_initial_stack');
        const slot = initialSlot < 9 ? `hotbar.${initialSlot}` : `inventory.${initialSlot - 9}`;
        await command(`item replace entity ${PLAYER} ${slot} with minecraft:${item} ${count}`, signal);
        initialSlot++;
      }
      for (const equipment of spec.equipment) await command(equipmentCommand(PLAYER, equipment), signal);
      await command('tick step 25', signal, 30000);
      await delay(1400, undefined, { signal });
      }
      let state = await snapshot(signal);
      if (!restore) {
      if (spec.naturalWorld && Array.isArray(state.position)) {
        spec.origin = [state.position[0], state.position[1], state.position[2]];
        spec.respawn = state.position.map(Math.floor);
        await command(scopedCommand(spec.dimension, `spawnpoint ${PLAYER} ${spec.respawn.join(' ')}`), signal);
      }
      const expected = spec.inventory;
      const inventoryDeadline = Date.now() + 15000;
      const matchesInventory = () => JSON.stringify(Object.entries(state.counts).sort()) === JSON.stringify(Object.entries(expected).sort());
      while (!matchesInventory() && Date.now() < inventoryDeadline) {
        await delay(300, undefined, { signal });
        state = await snapshot(signal);
      }
      if (JSON.stringify(Object.entries(state.counts).sort()) !== JSON.stringify(Object.entries(expected).sort())) {
        const serverInventory = await command(`data get entity ${PLAYER} Inventory`, signal);
        throw Object.assign(fail('initial_inventory_mismatch'), { details: { expected, actual: state.counts, serverInventory } });
      }
      if (!state.position || Math.hypot(...state.position.map((value, index) => value - spec.origin[index])) > 2) {
        throw Object.assign(fail('initial_position_mismatch'), { details: { expected: spec.origin, actual: state.position } });
      }
      await command(`effect clear ${PLAYER}`, signal);
      state = await snapshot(signal);
      initialChecks.push(...await validateScene({ scenario: spec, state, command: text => command(text, signal), player: PLAYER }));
      }
      prepared = true;
      state.templateHash = before;
      if (!restore) {
        await command('save-off', signal);
        const saveOffCompletedAt = new Date().toISOString();
        try {
          await command('save-all flush', signal, 60000);
          const flushCompletedAt = new Date().toISOString();
          artifacts.initialWorld = await captureInitialWorld(path.join(working, levelName), path.join(ROOT, 'artifacts'),
            { freezeCompletedAt, saveOffCompletedAt, flushCompletedAt });
          if (task.id === '09_cast_portal') {
            const index = await frozenWorldIndex(path.join(working, levelName), 'minecraft:overworld');
            observerBaseline = portalBaseline({ index, digest: artifacts.initialWorld.worldHash });
            artifacts.baselineSnapshot = { source: 'server_world_snapshot', digest: artifacts.initialWorld.worldHash,
              dimension: index.dimension, regionFiles: index.regionFiles, chunkCount: index.chunkCount };
          }
        } finally { await command('save-on', signal, 15000); }
      } else {
        artifacts.initialWorld = { worldHash: restore.manifest.worldHash, file: restore.manifest.worldArchive,
          format: restore.manifest.worldArchiveFormat, restored: true };
      }
      if (!restore) {
      observer = createTaskObserver({ task, spec, runId, player: PLAYER, elapsed: () => clock?.() ?? 0,
        command: observerCommand, call: observerCall, evidence, record,
        baseline: observerBaseline, fortress: templateManifest.nether_fortress });
      if (observer) {
        const initialized = await observer.initialize({ state, signal });
        if (!initialized.ok) throw fail(`observer_init_failed:${initialized.reasons?.[0] || 'unknown'}`);
      }
      }
      const initialAdvancementsResult = await pollAdvancements(signal);
      initialAdvancements = new Set((initialAdvancementsResult?.advancements ?? [])
        .map(entry => entry.id).filter(id => typeof id === 'string'));
      record('initial_state', { state, checks: initialChecks, scenario: spec, initialWorld: artifacts.initialWorld,
        restoreRecipe: { levelName, templateWorldHash: restored.templateHash, setupCommands: adminReceipts,
          note: 'Restore archived deployed world into a stopped server; connect a fresh session; verify initial checks. Live RNG/network scheduling is not bitwise deterministic.' } });
      mark('sceneSetupAndValidation');
      return state;
    },
    async start({ task, signal, budgetMs, elapsed }) {
      clock = elapsed;
      runBudgetMs = budgetMs;
      record('episode_start', { taskMs: elapsed(), budgetMs });
      observer?.setBudget(budgetMs);
      gateway = await startGateway({ runId, budgetMs, elapsed, furnace: spec.furnace, record,
        call: (...args) => client.call(...args), onReceipt: receipt => observer?.noteReceipt(receipt) });
      for (const text of spec.activateCommands) await command(scopedCommand(spec.dimension, text), signal);
      await command('tick unfreeze', signal);
      if (signal.aborted) throw fail('deadline');
      const deadlineAt = taskEngineDeadlineAt({ budgetMs, elapsedMs: elapsed() });
      const tinyJevEndpoint = config.localSkillController === 'tinyjev' ? process.env.MC_TINYJEV_ENDPOINT : undefined;
      if (config.localSkillController === 'tinyjev' && !tinyJevEndpoint) throw fail('tinyjev_endpoint_missing');
      const input = { mode: agent, baseUrl: gateway.url, goal: task.goal, budgetMs,
        runId, serverId, originWallMs, slot, repeat, deadlineAt,
        // The local gateway owns the single 4B slot and cancels generation on
        // socket close. The provider broker intentionally drains that socket.
        ...(modelQueue && !tinyJevEndpoint ? { modelQueue: { url: modelQueue.url, token: modelQueue.token } } : {}),
        codeProvenance: codeProvenance ? { commit: codeProvenance.revisions?.['.'] ?? null,
          codeSha256: codeProvenance.sha256, dirty: codeProvenance.dirty } : null,
        maxModelCalls: config.maxModelCalls, tinyJevEndpoint,
        ...(agent === 'task-engine' ? {} : { actions: config.scriptActions?.[task.id] || [] }),
        maxTokens: config.maxTokens, m7: config.m7,
        chatNarration: false,
        ...(taskEngineConfig ? { taskEngineVersion: taskEngineConfig.taskEngineVersion,
          taskEngineRunBudget: taskEngineConfig.taskEngineRunBudget,
          taskEngineGoal: taskEngineConfig.taskEngineGoal,
          taskEngineLimits: taskEngineConfig.taskEngineLimits, modelBilling: taskEngineConfig.modelBilling,
          jevActionPolicy: taskEngineConfig.jevActionPolicy ?? 'legacy',
          taskEngineDeadlineAt: deadlineAt }
          : { actionInterface: config.actionInterface || 'raw' }),
        reportFile: path.join(working, 'agent-report.json'), journalFile: path.join(working, 'model-io.jsonl'),
        ...(agent === 'task-engine' ? { taskEngineDirectory: path.join(working, 'task-engine-state'),
          checkpointIntervalMs: config.agentCheckpointIntervalMs ?? 15000 } : {}),
        // A cross-commit restore is only accepted when the caller opted in and the saved
        // contract can be reproduced from the manifest's commit; otherwise the agent refuses.
        ...(restoreInfo ? { checkpointRestore: { ...restoreInfo,
          expectedCode: restoreInfo.allowCodeChange && restoreInfo.commit
            ? `task-engine-async-4b-jev@${restoreInfo.commit.slice(0, 12)}` : null } } : {}) };
      worker = startProcess(process.execPath, ['--v8-pool-size=1', path.join(ROOT, 'worker.js')], {
        cwd: CAIRN, env: { ...process.env, ...lease?.environment, UV_THREADPOOL_SIZE: '2' }, lease, repositoryRoot: CAIRN,
        role: 'benchmark-agent', input,
      });
    },
    async observe({ signal }) {
      if (server?.exited || api?.exited) throw fail('service_exited');
      if (agent === 'task-engine' && worker?.exited) {
        const reportPath = path.join(working, 'agent-report.json');
        try { workerSummary = JSON.parse(await fs.readFile(reportPath, 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') throw fail('task_engine_worker_report_invalid'); }
        const failure = taskEngineWorkerExitFailure(workerSummary);
        if (failure) throw failure;
      }
      if (clock() - advancementPollAt >= 2500) {
        advancementPollAt = clock();
        await pollAdvancements(signal);
      }
      let signalPollError = null;
      for (const signalSpec of spec.signals) {
        if (observedSignals.has(signalSpec.key)) continue;
        try {
          const response = await command(`execute if entity @a[name=${PLAYER},advancements={benchmark:${activeTask.id}/${signalSpec.key}=true}]`, signal);
          if (/Test passed/.test(response)) {
            observedSignals.add(signalSpec.key);
            evidence.push({ ...signalEvent(activeTask.id, signalSpec.key), runId, atMs: clock() });
          }
        } catch (error) {
          // A single RCON hiccup must not kill the trial: the world and the agent
          // keep running while the listener recovers. Three consecutive failed
          // observation rounds are proof the scene is gone (f13fe302).
          const code = error.code || error.name;
          if (!RCON_TRANSIENT.has(code) || server?.exited || api?.exited) throw error;
          signalPollError = error;
          break;
        }
      }
      if (signalPollError) {
        consecutiveRconErrors++;
        rconDegraded = true;
        record('observe_rcon_retry', { code: signalPollError.code, consecutive: consecutiveRconErrors });
        if (consecutiveRconErrors >= 3) throw signalPollError;
      } else consecutiveRconErrors = 0;
      await gateway?.collectEvents?.();
      const state = await snapshotWithRetry(signal => snapshot(signal), {
        signal, serviceExited: () => Boolean(server?.exited || api?.exited), record,
      });
      if (client) {
        const deathEvents = await client.call('events', { since: deathCursor, limit: 50 }, { signal })
          .catch(() => null);
        if (deathEvents) {
          deathCursor = deathEvents.last_seq ?? deathCursor;
          deathCount += countDeaths(deathEvents.events);
        }
      }
      state.deaths = deathCount;
      if (onStarted && !startupReported && state.ready && !worker?.exited) {
        const started = await fs.stat(path.join(working, 'agent-report.json')).then(() => true, error => {
          if (error.code === 'ENOENT') return false;
          throw error;
        });
        if (started) {
          await onStarted(serverSettings);
          startupReported = true;
        }
      }
      if (activeTask.id === 'iron_expedition' && workerSummary?.ok) {
        state.expeditionEntrance = workerSummary.result?.expeditionEntrance;
      }
      if (observer) {
        const produced = await observer.observe({ state, signal });
        if (produced?.events) observerEvidence = produced.events;
        state.evidence = [...evidence, ...(gateway?.evidence || []), ...observerEvidence]
          .sort((left, right) => left.atMs - right.atMs);
      }
      return state;
    },
    async stop({ outcome, reason } = {}) {
      phaseOrigin = performance.now();
      gateway?.fence();
      if (working && worker) {
        const reconciliation = await reconcileWorkerFile(path.join(working, 'model-io.jsonl'), { outcome, reason });
        recordingQuality = reconciliation;
        for (const pending of reconciliation.pending) record('execution_interrupted', { ...pending, taskMs: clock?.() });
        record('worker_reconciled', reconciliation);
        const reportPath = path.join(working, 'agent-report.json');
        const stopped = await stopWorkerWithFinalSnapshot({ worker, reportPath, outcome, reason, timeoutMs: 5000,
          unresolvedOperations: reconciliation.pending });
        workerSnapshotAcknowledged = stopped.acknowledged;
        if (stopped.report) workerSummary = stopped.report;
      } else await worker?.stop();
      if (working && worker) {
        const file = path.join(working, 'agent-report.json');
        let summary;
        try { summary = JSON.parse(await fs.readFile(file, 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (summary) workerSummary = summary;
        // The coordinator atomically enriches an acknowledged snapshot; on
        // timeout this read leaves the worker's last report untouched.
        record('worker_summary', { summary });
      }
      mark('workerStop');
      // Final advancement read after the worker stopped: the last grant lands between polls.
      await pollAdvancements().catch(() => null);
      if (observer) {
        const finalization = new AbortController();
        const timer = setTimeout(() => finalization.abort(), 25000);
        try {
          const state = await snapshot(finalization.signal);
          observerVerdict = await observer.finalize({ state, signal: finalization.signal });
          if (observer.evidenceMode === 'replace' && observerVerdict?.events) observerEvidence = observerVerdict.events;
        } catch (error) {
          record('observer_finalize_failed', { code: error.code || error.name, message: String(error.message).slice(0, 200) });
        } finally { clearTimeout(timer); }
      }
      // Cleanup talks to a service that may already be gone (f13fe302: the killed
      // server left stop_failed, which blocked the next trial although close()
      // finished cleanly). Degrade the unplugged RCON/API steps; close() below
      // still proves that every process was terminated.
      const skip = async (step, work) => {
        try { return await work(); }
        catch (error) {
          const code = error.code || error.name;
          if (!(outcome === 'infra_error' || rconDegraded) || !STOP_SKIPPABLE_UNPLUGGED.has(code)) throw error;
          record('stop_rcon_skipped', { step, code });
          return null;
        }
      };
      if (client?.token) {
        const stopped = await skip('client_stop', () => client.call('stop', {}, { timeoutMs: 15000 }));
        if (stopped !== null) {
          const status = await skip('client_status', () => client.call('status', undefined, { timeoutMs: 15000 }));
          if (status) {
            if (status.busy) throw fail('action_still_busy');
            const inventory = await skip('client_inventory', () => client.call('inventory'));
            record('post_stop_state', { status, inventory, scope: 'cleanup_readback_not_scored' });
          }
        }
      }
      if (prepared) await skip('tick_freeze', () => command('tick freeze'));
      if (agent === 'task-engine' && prepared && working && levelName) {
        await skip('final_checkpoint', () => this.checkpoint({ waitForFresh: false }));
        await skip('tick_freeze_final', () => command('tick freeze'));
      }
      mark('actionDrainAndFreeze');
    },
    async close() {
      const failures = [];
      for (const cleanup of [() => worker?.stop(), () => gateway?.close(), () => client?.logout(),
        () => api?.stop(), () => server?.stop({ gracefulCommand: 'stop' })]) {
        try { await cleanup(); } catch { failures.push(true); }
      }
      rcon.close();
      record('services_closed', { failures: failures.length });
      if (failures.length) throw fail('cleanup_failed');
      mark('serviceShutdown');
      if (working) {
        artifacts.modelJournal = await compressJournal(path.join(working, 'model-io.jsonl'));
        const file = path.join(working, 'agent-report.json');
        let summary;
        try { summary = JSON.parse(await fs.readFile(file, 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (summary) {
          summary.slot = slot;
          summary.repeat = repeat;
          if (artifacts.modelJournal) {
          summary.journalFile = artifacts.modelJournal;
          if (agent === 'task-engine') summary.nodeTracePath = artifacts.modelJournal;
          }
          workerSummary = summary;
          if (workerSnapshotAcknowledged !== false) await writeReportAtomically(file, summary);
        }
      }
      mark('journalCompression');
    },
    async checkpoint({ signal, waitForFresh = true } = {}) {
      if (agent !== 'task-engine' || !prepared || !working || !levelName) return null;
      if (waitForFresh && (!worker || worker.exited)) return null;
      try {
        const result = await captureCheckpointPair({ command, worldDirectory: working, levelName,
          agentDirectory: path.join(working, 'task-engine-state'), artifactsDirectory: path.join(ROOT, 'artifacts'),
          runId, taskId: activeTask.id, commit: codeProvenance?.revisions?.['.'] ?? null,
          consumedMs: clock?.() ?? 0, signal, sequence: checkpointSequence + 1, waitForFresh });
        if (result?.skipped) {
          checkpointSkipped++;
          record('checkpoint_skipped', { reason: result.reason ?? 'skipped', consumedMs: clock?.() ?? 0 });
          return result;
        }
        if (result?.manifest) {
          checkpointSequence++;
          latestCheckpoint = result.file;
          record('checkpoint_captured', { sequence: checkpointSequence, worldHash: result.manifest.worldHash,
            consumedMs: result.manifest.consumedMs });
        }
        return result;
      } catch (error) {
        const code = error.code || error.name;
        const message = String(error.message).slice(0, 200);
        checkpointFailed++;
        record('checkpoint_failed', { code, message });
        return { failed: true, code, message };
      }
    },
    record(type, data) { record(type, data); },
    async finalize(termination) {
      record('episode_end', { ...termination, taskMs: clock?.(), initialWorld: artifacts.initialWorld,
        observer: observer ? { taskId: observer.taskId, ok: observerVerdict?.ok ?? null, reasons: observerVerdict?.reasons || null } : null,
        endWorld: working ? { directory: working, status: 'retained_after_shutdown' } : null });
      if (working) artifacts.environmentJournal = await compressJournal(path.join(working, 'environment.jsonl'));
    },
    get receipts() { return gateway?.receipts || []; },
    get diagnostics() {
      const score = advancementScore({ initial: [...initialAdvancements],
        observed: [...advancementLog].map(([id, atMs]) => ({ id, atMs })), budgetMs: runBudgetMs });
      return { slot, repeat, adminReceipts, initialChecks, scenarioLimits: spec?.limits || [], phasesMs, artifacts,
      advancementScore: score,
      checkpoints: { latest: latestCheckpoint, count: checkpointSequence, skipped: checkpointSkipped, failed: checkpointFailed },
      ...(agent === 'task-engine' ? { taskEngineWorker: workerSummary ? {
        controllerVersion: workerSummary.controllerVersion, status: workerSummary.taskEngineStatus,
        jevActionPolicy: workerSummary.jevActionPolicy ?? null,
        reason: workerSummary.reason, modelCalls: workerSummary.modelCalls, modelBilling: workerSummary.modelBilling,
        goal: workerSummary.goal, limits: workerSummary.limits, nodeTracePath: workerSummary.nodeTracePath,
        exceptionFingerprints: workerSummary.exceptionFingerprints,
      } : null } : {}),
      observer: observer ? { taskId: observer.taskId, evidenceMode: observer.evidenceMode,
        verdict: observerVerdict, summary: observer.summary() } : null,
      recording: { schemaVersion: 3, quality: recordingQuality,
        coverage: ['full_model_io', 'client_api_io', 'gateway_api_io', 'decisions', 'cairn_skills_and_recovery',
          'memory_changes', 'effective_config', 'initial_world', 'evaluator_states', 'termination'] },
      processTimings: { server: server?.timings, api: api?.timings, worker: worker?.timings } };
    },
  };
}
