import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CompetitionClient } from '../src/competition/adapter.js';
import { FixtureRcon, FIXTURE_USER, loadFixtureConfig, REPO_ROOT } from '../src/competition/fixture-admin.js';
import { callCompetitionAction, createCompetitionActionBoundary, navigateCompetitionApi, navigationIdle, navigationReader } from '../src/competition/task-engine/api-navigation.js';
import { createPlanLedger } from '../src/competition/task-engine/plan-ledger.js';
import { createSmartNavigation } from '../src/competition/task-engine/smart-navigation.js';
import { navigationMaterial } from '../src/competition/task-engine/navigation-materials.js';
import { navigationFixtures } from './basic-action-fixtures.js';

const args = process.argv.slice(2);
const selected = args.filter(value => !value.startsWith('--'));
const improved = args.includes('--composed');
const harness = args.includes('--harness-nav');
const mode = harness ? 'harness-nav' : improved ? 'api-composed' : 'api-baseline';
if (args.some(value => value.startsWith('--') && !['--composed', '--harness-nav'].includes(value))) throw Error('Unknown navigation option');
if (selected.some(id => !navigationFixtures.some(scene => scene.id === id))) throw Error('Unknown navigation fixture');
const config = loadFixtureConfig();
const rcon = new FixtureRcon();
const client = new CompetitionClient({ baseUrl: config.baseUrl });
const center = ([x, y, z]) => [x + 0.5, y, z + 0.5];
const distance = (left, right) => Math.hypot(...left.map((value, axis) => value - right[axis]));
const air = name => ['air', 'cave_air', 'void_air'].includes(name);
const body = ([x, y, z]) => ({ x, y, z });
const moveRoutes = new Set(['move_to', 'control', 'dig', 'place', 'equip']);

async function command(text, accepts) {
  const response = await rcon.command(text);
  if (!accepts.test(response)) throw Error(`${text}: ${response}`);
}

const fill = ({ block, from, to }) => command(`fill ${from.join(' ')} ${to.join(' ')} minecraft:${block} replace`,
  /^(Successfully filled|No blocks (?:were )?filled)/i);
const teleport = pos => command(`tp ${FIXTURE_USER} ${pos.join(' ')}`, /teleported/i);
const readBlock = (pos, api = client) => api.call('get_block', { pos }).then(block => block.name);

async function setup(scene) {
  await command('list', new RegExp(`There are 1 of a max of \\d+ players online:\\s*${FIXTURE_USER}\\s*$`, 'i'));
  await client.call('stop', {});
  await teleport([5.5, 150, 5.5]);
  await command(`clear ${FIXTURE_USER}`, /^(Removed |No items were found)/i);
  await command('kill @e[type=minecraft:item,x=3,y=119,z=3,dx=42,dy=20,dz=24]',
    /^(Killed |No entit(?:y|ies) (?:was |were )?found)/i);
  await fill({ block: 'air', from: [3, 119, 3], to: [45, 139, 27] });
  for (const block of scene.blocks) await fill(block);
  for (const cut of scene.cuts ?? []) await fill({ block: cut.block, from: cut.pos, to: cut.pos });
  for (const [item, quantity] of Object.entries(scene.inventory ?? {})) {
    await command(`give ${FIXTURE_USER} minecraft:${item} ${quantity}`, /^gave /i);
  }
  await teleport(center(scene.start));
  for (let attempt = 0; attempt < 40; attempt++) {
    const status = await client.call('status');
    if (status.pos && status.on_ground && distance(status.pos, center(scene.start)) < 0.3) break;
    if (attempt === 39) throw Error('fixture_origin_not_ready');
    await delay(50);
  }
  const inventory = await client.call('inventory');
  for (const [item, quantity] of Object.entries(scene.inventory ?? {})) {
    if (inventory.items.filter(entry => entry.name === item).reduce((sum, entry) => sum + entry.count, 0) !== quantity) {
      throw Error(`fixture_inventory_mismatch:${item}`);
    }
  }
  for (const [pos, name] of [
    ...(scene.cuts ?? []).map(cut => [cut.pos, cut.block]),
    ...(scene.bridge ?? []).map(pos => [pos, 'air']),
    ...(scene.waterCells ?? []).map(pos => [pos, 'water']),
    ...(scene.protected ?? []).map(pos => [pos, 'bedrock']),
  ]) if (await readBlock(pos) !== name) throw Error(`fixture_block_mismatch:${pos}:${name}`);
  if (scene.held) await client.call('equip', { item: scene.held, slot: 'hand' });
}

async function baseline(api, destination, { remaining }) {
  await api.call('move_to', { ...body(destination), range: 0.35, timeout: remaining(), stop_on: [] });
  return 'arrived';
}

async function harnessNavigation(client, destination, { signal, remaining }) {
  const ledger = createPlanLedger({ finalGoal: 'brick:1' });
  const boundary = createCompetitionActionBoundary(client);
  const read = navigationReader(client, { signal, remaining });
  const world = { status: await read('status'), inventory: {} };
  const actions = { async call(route, body, options) {
    const receipt = await callCompetitionAction({ boundary, client, route, body, signal,
      deadlineAt: Date.now() + Math.min(remaining(), options.timeoutMs) });
    if (!signal.aborted) world.status = await read('status');
    return receipt;
  } };
  const move = createSmartNavigation({ client, actions, ledger, getWorld: () => world, remaining });
  const rules = { edit: 'mine', place: true, bridge: true, shallow: true, swim: true };
  try {
    for (let segment = 0; segment < 12; segment++) {
      world.status = await read('status');
      const result = await move.segment(destination, { signal, rules, range: 0.45,
        localRadius: 24, maxSteps: 8 });
      if (result.status !== 'moving') return result.status === 'path_not_found' ? 'no_path' : result.status;
    }
    return 'stalled';
  } finally {
    await boundary.interrupt({ reason: 'navigation_fixture_finished' });
  }
}

async function run(scene, navigate) {
  await setup(scene);
  const started = performance.now();
  const ms = () => Math.round(performance.now() - started);
  const remaining = () => Math.max(1, scene.budgetMs - ms());
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort('deadline'), scene.budgetMs);
  const actions = [];
  const samples = [];
  const supports = new Set((scene.bridge ?? []).map(pos => pos.join(',')));
  const confirmed = new Map();
  const placed = new Map();
  let cancelAt;
  const api = { async call(route, args, { timeoutMs, signal } = {}) {
    signal?.throwIfAborted();
    const startedMs = ms();
    try {
      const receipt = await client.call(route, args, { timeoutMs: route === 'stop' ? timeoutMs : Math.min(remaining(), timeoutMs ?? Infinity), signal });
      if (moveRoutes.has(route)) actions.push({ route, args, startedMs, at: ms(), receipt });
      if (route === 'place') placed.set(args.pos.join(','), args.item);
      if (route === 'get_block' && receipt.name === placed.get(args.pos?.join(','))
        && navigationMaterial(receipt.name) === 'stable' && supports.has(args.pos?.join(','))) {
        const key = args.pos.join(',');
        if (!confirmed.has(key)) confirmed.set(key, ms());
        if (scene.cancelOnPlace && cancelAt === undefined) {
          cancelAt = ms();
          abort.abort('cancelled');
        }
      }
      return receipt;
    } catch (error) {
      if (moveRoutes.has(route)) actions.push({ route, args, startedMs, at: ms(), error: error.code ?? error.message });
      throw error;
    }
  } };
  let sampling = true;
  const watcher = (async () => {
    while (sampling && !abort.signal.aborted) {
      const status = await api.call('status', undefined, { timeoutMs: 250 }).catch(() => null);
      if (status?.pos) samples.push({ ms: ms(), ...status });
      await delay(40);
    }
  })();
  const destination = center(scene.end);
  let outcome, detail, settled;
  try {
    outcome = await navigate(api, destination, { remaining, signal: abort.signal });
    if (outcome === 'arrived') {
      const first = await api.call('status');
      await delay(110, undefined, { signal: abort.signal });
      const last = await api.call('status');
      settled = last.on_ground && !last.in_water && navigationIdle(last)
        && distance(first.pos, last.pos) < 0.2 && distance(last.pos, destination) <= 0.65;
    }
  } catch (error) {
    detail = error.code ?? error.message;
    outcome = detail === 'path_not_found' ? 'no_path' : detail;
  } finally {
    clearTimeout(timer);
    sampling = false;
  }
  const elapsedMs = ms();
  if (abort.signal.aborted) outcome = abort.signal.reason;
  else if (elapsedMs > scene.budgetMs) outcome = 'deadline';
  const cleanupStarted = performance.now();
  await client.call('stop', {}, { timeoutMs: 5500 });
  const last = await client.call('status');
  await watcher;
  const cleanupMs = Math.round(performance.now() - cleanupStarted);
  const checks = { result: outcome === (scene.expected ?? 'arrived'), timing: elapsedMs <= scene.budgetMs,
    stopped: navigationIdle(last) };
  if (!scene.expected) checks.stableArrival = Boolean(settled);
  if (scene.protected) checks.wallIntact = (await Promise.all(scene.protected.map(pos => readBlock(pos)))).every(name => name === 'bedrock');
  if (scene.cuts) {
    const dug = actions.filter(action => action.route === 'dig' && action.receipt);
    checks.onlyRequiredCuts = dug.every(action => scene.cuts.some(cut => cut.pos.join(',') === action.args.pos.join(',')));
    checks.allCuts = (await Promise.all(scene.cuts.map(cut => readBlock(cut.pos)))).every(air);
    checks.correctTools = scene.cuts.every(cut => dug.some(action => cut.pos.join(',') === action.args.pos.join(',')
      && action.receipt.tool === (cut.block === 'dirt' ? 'stone_shovel' : 'stone_pickaxe')));
  }
  if (supports.size) {
    const entries = samples.filter(sample => sample.pos.every((value, axis) => axis === 1
      || value - Math.floor(value) >= 0.3 && value - Math.floor(value) <= 0.7))
      .map(sample => ({ ms: sample.ms, key: sample.pos.map((value, axis) => Math.floor(value) - Number(axis === 1)).join(',') }))
      .filter(entry => supports.has(entry.key));
    checks.noUnsupportedStep = entries.every(entry => confirmed.has(entry.key) && confirmed.get(entry.key) <= entry.ms);
    if (!scene.expected) checks.bridgeComplete = confirmed.size === supports.size
      && (await Promise.all(scene.bridge.map(async pos => await readBlock(pos) === placed.get(pos.join(','))))).every(Boolean);
    if (scene.expected === 'missing_material') checks.stoppedSafely = last.on_ground;
    if (scene.cancelOnPlace) checks.noLateActions = confirmed.size === 1
      && actions.every(action => action.startedMs <= cancelAt);
  }
  const waterTravel = samples.reduce((sum, sample, index) => {
    const previous = samples[index - 1];
    return sum + (previous?.in_water && sample.in_water ? Math.hypot(sample.pos[0] - previous.pos[0], sample.pos[2] - previous.pos[2]) : 0);
  }, 0);
  if (scene.water) checks.waterMode = scene.water === 'shallow' ? samples.some(sample => sample.in_water && sample.on_ground)
    : samples.some(sample => sample.in_water && !sample.on_ground) && waterTravel >= (scene.id === 'deep-fourteen' ? 12 : 1);
  return { id: scene.id, outcome, detail, elapsedMs, cleanupMs, budgetMs: scene.budgetMs, position: last.pos,
    passed: Object.values(checks).every(Boolean), checks, waterTravel, actions };
}

const results = [];
let fatal;
try {
  await rcon.connect(config.rcon);
  await command('list', /There are 0 of a max of \d+ players online:\s*$/i);
  await client.login(config.username, config.password);
  await client.waitReady({ timeoutMs: 15000, pollMs: 100 });
  for (const scene of navigationFixtures.filter(scene => !selected.length || selected.includes(scene.id))) {
    try {
      const result = await run(scene, harness ? harnessNavigation : improved ? navigateCompetitionApi : baseline);
      results.push(result);
      console.log(`${result.passed ? 'PASS' : 'FAIL'} ${scene.id} ${result.elapsedMs}/${scene.budgetMs} ms ${result.outcome} ${Object.keys(result.checks).filter(key => !result.checks[key]).join(',')}`);
    } catch (error) {
      results.push({ id: scene.id, outcome: 'fixture_error', passed: false, detail: error.code ?? error.message });
      console.error(`ERROR ${scene.id} ${error.code ?? error.message}`);
    }
  }
} catch (error) {
  fatal = error.code ?? error.message;
} finally {
  await client.logout().catch(error => { fatal ??= error.code ?? error.message; });
  rcon.close();
}
const folder = join(REPO_ROOT, 'reports', 'basic-actions', new Date().toISOString().replaceAll(':', '-'));
await mkdir(folder, { recursive: true });
const report = join(folder, `${mode}.json`);
await writeFile(report, JSON.stringify({ mode, modelCalls: 0, fatal, results }, null, 2));
console.log(report);
if (fatal) console.error(fatal);
if (fatal || results.some(result => !result.passed)) process.exitCode = 1;
