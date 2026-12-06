import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Vec3 } from 'vec3';
import { FixtureRcon, FIXTURE_USER, loadFixtureConfig, REPO_ROOT } from '../src/competition/fixture-admin.js';
import { navigationFixtures } from './basic-action-fixtures.js';

const requireApi = createRequire(new URL('../../mc-agent-api/package.json', import.meta.url));
const mineflayer = requireApi('mineflayer');
const { pathfinder, Movements, goals } = requireApi('mineflayer-pathfinder');
const version = requireApi('mineflayer-pathfinder/package.json').version;
const selected = process.argv.slice(2);
if (selected.some(id => !navigationFixtures.some(scene => scene.id === id))) throw Error('Unknown navigation fixture');
const rcon = new FixtureRcon();
const config = loadFixtureConfig();
const vector = pos => new Vec3(...pos);
const position = ([x, y, z]) => new Vec3(x + 0.5, y, z + 0.5);
const keys = ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak'];
const coordinate = point => [point.x, point.y, point.z];
const blockKey = point => coordinate(point).join(',');
const removed = name => name === 'air' || name === 'cave_air';
const controlled = bot => keys.some(key => bot.getControlState(key));
const stop = bot => {
  bot.pathfinder.setGoal(null);
  if (bot.targetDigBlock) bot.stopDigging();
  bot.clearControlStates();
};

async function command(text, accepts) {
  const response = await rcon.command(text);
  if (accepts && !accepts.test(response)) throw Error(`${text}: ${response}`);
  return response;
}

const place = ({ block, from, to }) => command(`fill ${from.join(' ')} ${to.join(' ')} minecraft:${block} replace`,
  /^(Successfully filled|No blocks (?:were )?filled)/i);

async function ready(bot, expected, conditions) {
  for (let attempt = 0; attempt < 80; attempt++) {
    if (bot.entity?.position.distanceTo(expected) < 0.3 && bot.entity.onGround && conditions()) return;
    await delay(50);
  }
  throw Error(`Fixture did not settle at ${expected}; actual=${bot.entity?.position}`);
}

async function setup(bot, scene) {
  stop(bot);
  await command(`clear ${FIXTURE_USER}`, /^(Removed |No items were found)/i);
  await command(`tp ${FIXTURE_USER} 5.5 150 5.5`, /teleported/i);
  await delay(150);
  await place({ block: 'air', from: [3, 119, 3], to: [45, 139, 27] });
  for (const block of scene.blocks) await place(block);
  for (const cut of scene.cuts ?? []) await place({ block: cut.block, from: cut.pos, to: cut.pos });
  for (const [item, quantity] of Object.entries(scene.inventory ?? {})) {
    await command(`give ${FIXTURE_USER} minecraft:${item} ${quantity}`, /^gave /i);
  }
  await command(`tp ${FIXTURE_USER} ${coordinate(position(scene.start)).join(' ')}`, /teleported/i);
  const blockAt = pos => bot.blockAt(vector(pos))?.name;
  await ready(bot, position(scene.start), () =>
    (scene.cuts ?? []).every(cut => blockAt(cut.pos) === cut.block)
    && (scene.bridge ?? []).every(pos => removed(blockAt(pos)))
    && (scene.waterCells ?? []).every(pos => blockAt(pos) === 'water')
    && (scene.protected ?? []).every(pos => blockAt(pos) === 'bedrock')
    && Object.entries(scene.inventory ?? {}).every(([name, count]) =>
      bot.inventory.items().filter(item => item.name === name).reduce((sum, item) => sum + item.count, 0) === count));
  if (scene.held) await bot.equip(bot.inventory.items().find(item => item.name === scene.held), 'hand');
}

async function run(bot, scene) {
  await setup(bot, scene);
  const movement = new Movements(bot);
  movement.canDig = true;
  movement.allow1by1towers = true;
  movement.allowParkour = scene.parkour ?? true;
  movement.scafoldingBlocks = [bot.registry.itemsByName.cobblestone.id];
  bot.pathfinder.setMovements(movement);
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const expected = scene.expected ?? 'arrived';
  const observed = { updates: [], pathUpdates: [], visitedCells: [], bridgeEntries: [], bridgeSupportViolations: [], lateActions: [], heldTools: {},
    wetGround: false, wetSwimming: false, waterTravel: 0 };
  const plannedCuts = new Map((scene.cuts ?? []).map(cut => [cut.pos.toString(), cut.block]));
  const bridgeCells = new Set((scene.bridge ?? []).map(pos => pos.toString()));
  const confirmedBridge = new Set();
  let previousWet = null;
  let outcome;
  let error;
  let endedAt;
  let cancelAt;
  let cleanupMs;
  const end = position(scene.end);
  const blockAt = pos => bot.blockAt(vector(pos))?.name;
  const update = (before, after) => {
    if (!before || !after || before.name === after.name) return;
    const key = blockKey(after.position);
    if (scene.cuts && removed(after.name) && ['dirt', 'stone'].includes(before.name)) {
      observed.updates.push({ ms: elapsed(), kind: 'dig', pos: key, block: before.name, held: bot.heldItem?.name });
      if (plannedCuts.get(key) === before.name) observed.heldTools[key] = bot.heldItem?.name;
    }
    if (bridgeCells.has(key) && after.name === 'cobblestone' && !confirmedBridge.has(key)) {
      confirmedBridge.add(key);
      observed.updates.push({ ms: elapsed(), kind: 'place', pos: key });
      if (scene.cancelOnPlace && cancelAt === undefined) cancelAt = elapsed();
    }
  };
  const tick = () => {
    const entity = bot.entity;
    const feet = entity.position.floored();
    const cell = blockKey(feet);
    if (observed.visitedCells.at(-1) !== cell) observed.visitedCells.push(cell);
    const support = blockKey(feet.offset(0, -1, 0));
    const footInside = [entity.position.x - feet.x, entity.position.z - feet.z]
      .every(offset => offset >= 0.3 && offset <= 0.7);
    if (bridgeCells.has(support) && footInside && !observed.bridgeEntries.some(entry => entry.pos === support)) {
      const supported = confirmedBridge.has(support);
      observed.bridgeEntries.push({ ms: elapsed(), pos: support, supported });
      if (!supported) observed.bridgeSupportViolations.push(support);
    }
    if (entity.isInWater) {
      observed.wetGround ||= entity.onGround;
      observed.wetSwimming ||= !entity.onGround;
      if (previousWet) observed.waterTravel += Math.hypot(entity.position.x - previousWet.x, entity.position.z - previousWet.z);
      previousWet = entity.position.clone();
    } else previousWet = null;
  };
  const pathUpdate = result => observed.pathUpdates.push({ ms: elapsed(), status: result.status,
    path: result.path.map(node => ({ pos: [node.x, node.y, node.z], dig: node.toBreak.length, place: node.toPlace.length })) });
  const intercepted = new Map();
  if (scene.cancelOnPlace) {
    for (const method of ['setControlState', 'dig', 'placeBlock']) {
      const original = bot[method];
      intercepted.set(method, original);
      bot[method] = (...args) => {
        if (cancelAt !== undefined && (method !== 'setControlState' || args[1] === true)) {
          observed.lateActions.push({ ms: elapsed(), method });
        }
        return original.apply(bot, args);
      };
    }
  }
  bot.on('blockUpdate', update);
  bot.on('physicsTick', tick);
  bot.on('path_update', pathUpdate);
  const travel = bot.pathfinder.goto(new goals.GoalBlock(...scene.end)).then(
    () => { outcome ??= 'arrived'; },
    failure => {
      error = `${failure.name}: ${failure.message}`;
      outcome ??= failure.name === 'NoPath' ? 'no_path' : 'path_error';
    });
  let settled = false;
  try {
    while (elapsed() < scene.budgetMs && cancelAt === undefined) {
      if (outcome === 'arrived') {
        const former = bot.entity.position.clone();
        await delay(110);
        settled = bot.entity.position.distanceTo(former) < 0.15 && bot.entity.onGround && !bot.entity.isInWater
          && !controlled(bot) && bot.entity.position.distanceTo(end) <= 0.65;
        if (settled) break;
      } else if (outcome) break;
      await delay(20);
    }
    endedAt = elapsed();
    outcome = cancelAt !== undefined ? 'cancelled' : endedAt >= scene.budgetMs ? 'deadline' : outcome;
  } finally {
    const cleanupStarted = performance.now();
    stop(bot);
    await Promise.race([travel, delay(350)]);
    await delay(200);
    cleanupMs = Math.round(performance.now() - cleanupStarted);
    bot.off('blockUpdate', update);
    bot.off('physicsTick', tick);
    bot.off('path_update', pathUpdate);
    for (const [method, original] of intercepted) bot[method] = original;
  }
  const materialShortfall = expected === 'missing_material'
    && (scene.inventory?.cobblestone ?? 0) < bridgeCells.size;
  const checks = { result: outcome === expected, timing: endedAt <= scene.budgetMs,
    stopped: !controlled(bot) && !bot.pathfinder.isMoving() && !bot.targetDigBlock };
  if (expected === 'arrived') checks.stableArrival = settled;
  if (scene.protected) checks.wallIntact = scene.protected.every(pos => blockAt(pos) === 'bedrock');
  if (scene.cuts) {
    checks.onlyRequiredCuts = observed.updates.filter(event => event.kind === 'dig').every(event => plannedCuts.has(event.pos));
    observed.remainingCuts = scene.cuts.filter(cut => !removed(blockAt(cut.pos)));
    checks.allCuts = observed.remainingCuts.length === 0;
    checks.correctTools = scene.cuts.every(cut => observed.heldTools[cut.pos.toString()]
      === (cut.block === 'dirt' ? 'stone_shovel' : 'stone_pickaxe'));
  }
  if (bridgeCells.size) {
    checks.noUnsupportedStep = observed.bridgeSupportViolations.length === 0;
    if (expected === 'arrived') checks.bridgeComplete = confirmedBridge.size === bridgeCells.size
      && observed.bridgeEntries.length === bridgeCells.size
      && scene.bridge.every(pos => blockAt(pos) === 'cobblestone');
    if (expected === 'missing_material') checks.stoppedSafely = bot.entity.onGround;
    if (expected === 'cancelled') checks.noLateActions = confirmedBridge.size === 1 && observed.lateActions.length === 0;
  }
  if (scene.water) checks.waterMode = scene.water === 'shallow' ? observed.wetGround
    : observed.wetSwimming && observed.waterTravel >= (scene.id === 'deep-fourteen' ? 12 : 1);
  observed.waterTravel = Number(observed.waterTravel.toFixed(2));
  return { id: scene.id, budgetMs: scene.budgetMs, elapsedMs: endedAt, cleanupMs, expected, outcome, materialShortfall,
    passed: Object.values(checks).every(Boolean), checks, position: coordinate(bot.entity.position), error, observed };
}

const results = [];
let bot;
let fatal;
try {
  await rcon.connect(config.rcon);
  await command('list', /There are 0 of a max of \d+ players online:\s*$/i);
  bot = mineflayer.createBot({ host: '127.0.0.1', port: 25566, version: '1.21.11', username: FIXTURE_USER, auth: 'offline' });
  bot.loadPlugin(pathfinder);
  await once(bot, 'spawn', { signal: AbortSignal.timeout(15000) });
  bot.on('error', error => { fatal ??= error.message; });
  await command('list', new RegExp(`There are 1 of a max of \\d+ players online:\\s*${FIXTURE_USER}\\s*$`, 'i'));
  for (const scene of navigationFixtures.filter(scene => !selected.length || selected.includes(scene.id))) {
    try {
      const result = await run(bot, scene);
      results.push(result);
      console.log(`${result.passed ? 'PASS' : 'FAIL'} ${result.id} ${result.elapsedMs}/${result.budgetMs} ms ${result.outcome} ${Object.keys(result.checks).filter(key => !result.checks[key]).join(',')}`);
    } catch (error) {
      results.push({ id: scene.id, passed: false, outcome: 'fixture_error', error: error.message });
      console.log(`ERROR ${scene.id} ${error.message}`);
    }
    if (fatal) break;
  }
} catch (error) {
  fatal = error.message;
} finally {
  if (bot?.entity) stop(bot);
  bot?.quit();
  rcon.close();
}

const folder = join(REPO_ROOT, 'reports', 'basic-actions', new Date().toISOString().replaceAll(':', '-'));
await mkdir(folder, { recursive: true });
const report = join(folder, 'native-navigation.json');
await writeFile(report, JSON.stringify({ mineflayerPathfinder: version, modelCalls: 0, fatal, results }, null, 2));
console.log(report);
if (fatal || results.some(result => !result.passed)) {
  if (fatal) console.error(fatal);
  process.exitCode = 1;
}
