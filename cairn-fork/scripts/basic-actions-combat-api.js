import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CompetitionClient } from '../src/competition/adapter.js';
import { FixtureAdmin, FixtureRcon, FIXTURE_TAG, FIXTURE_USER, loadFixtureConfig, REPO_ROOT } from '../src/competition/fixture-admin.js';
import { clearHostiles, climbTactical } from '../src/competition/task-engine/tactical-combat.js';

const start = [13.5, 100, 16.5];
const cover = [[17, 100, 17], [17, 103, 21]];
const scenes = [
  { id: 'full-health-zombie', mobs: [['zombie', 16, 16]] },
  { id: 'creeper', mobs: [['creeper', 20, 16]] },
  { id: 'zombie-and-creeper', mobs: [['zombie', 16, 16], ['creeper', 21, 17]] },
  { id: 'two-zombies', mobs: [['zombie', 16, 16], ['zombie', 20, 16]] },
  { id: 'zombie-and-spider', mobs: [['zombie', 16, 16], ['spider', 11, 20]], walls: [cover] },
  { id: 'skeleton-16', mobs: [['skeleton', 30, 16]], walls: [cover], arrowDistance: 15 },
  { id: 'skeleton-22', mobs: [['skeleton', 35, 16]], walls: [cover], arrowDistance: 20 },
  { id: 'crossfire', mobs: [['skeleton', 32, 16], ['skeleton', 13, 31], ['zombie', 16, 16]],
    origin: [13.5, 100, 13.5], walls: [cover, [[8, 100, 19], [12, 103, 19]]], arrowDistance: 15 },
  { id: 'recover-then-clear-zombie', mobs: [['zombie', 16, 16]], emergency: true },
  { id: 'recover-then-clear-two', mobs: [['zombie', 16, 16], ['zombie', 13, 20]], emergency: true, walls: [cover] },
];
const originalIds = scenes.map(scene => scene.id);
const enclosure = [
  [[12, 100, 15], [12, 102, 17]], [[13, 100, 15], [14, 102, 15]],
  [[13, 100, 17], [14, 102, 17]], [[13, 102, 16], [14, 102, 16]],
];
scenes.push(
  ...['wooden_sword', 'iron_sword', 'stone_axe', 'iron_axe'].map(weapon =>
    ({ id: weapon, mobs: [['zombie', 16, 16]], inventory: { [weapon]: 1 }, weapon })),
  { id: 'mixed-weapons', mobs: [['zombie', 16, 16]], inventory: { stone_axe: 1, iron_sword: 1 }, weapon: 'iron_sword' },
  { id: 'no-weapon', mobs: [['zombie', 16, 16]], inventory: { stone_pickaxe: 1 }, expected: 'unarmed_safe' },
  { id: 'up-two-steps', mobs: [['zombie', 18, 16, 102]], stationary: true, walls: [
    [[15, 100, 1], [15, 100, 31]], [[16, 100, 1], [22, 101, 31]],
    [[14, 100, 15], [22, 104, 15]], [[14, 100, 17], [22, 104, 17]]], height: 102 },
  { id: 'drop-two', origin: [13.5, 102, 16.5], mobs: [['zombie', 18, 16]],
    walls: [[[9, 100, 12], [14, 101, 21]]], height: 100 },
  { id: 'drop-three', origin: [13.5, 103, 16.5], mobs: [['zombie', 18, 16]], stationary: true,
    walls: [[[9, 100, 12], [14, 102, 21]]], height: 100, noDamage: true },
  { id: 'pillar-two', mobs: [], inventory: { cobblestone: 2 }, climb: [13.5, 102, 16.5] },
  { id: 'pillar-missing', mobs: [], inventory: { cobblestone: 1 }, climb: [13.5, 102, 16.5], expected: 'missing_material' },
  { id: 'pillar-ceiling', mobs: [], inventory: { cobblestone: 2 }, climb: [13.5, 102, 16.5],
    walls: [[[13, 102, 16], [13, 102, 16]]], expected: 'blocked' },
  { id: 'recover-eat', emergency: true, hungry: true, mobs: [['zombie', 16, 16]],
    inventory: { stone_sword: 1, cooked_beef: 3 } },
  { id: 'recover-one-food', emergency: true, hungry: true, mobs: [],
    inventory: { stone_sword: 1, apple: 1 }, expected: 'low_health_safe' },
  { id: 'recover-no-food', emergency: true, hungry: true, mobs: [],
    inventory: { stone_sword: 1 }, expected: 'low_health_safe' },
  { id: 'recover-sealed', emergency: true, hungry: true, mobs: [['zombie', 18, 16]],
    inventory: { stone_sword: 1, dirt: 2, cooked_beef: 3 }, walls: enclosure, seal: true },
  { id: 'recover-sealed-roof', emergency: true, hungry: true, mobs: [['skeleton', 21, 16]],
    inventory: { stone_sword: 1, dirt: 3, cooked_beef: 3 }, seal: true, roof: true,
    walls: [...enclosure.slice(0, 3), [[14, 102, 16], [14, 102, 16]]] },
  { id: 'recover-pillar', emergency: true, mobs: [['zombie', 17, 16]], stationary: true,
    inventory: { stone_sword: 1, cobblestone: 3 }, height: 103,
    walls: [[[12, 100, 15], [12, 102, 17]], [[14, 100, 15], [14, 102, 17]],
      [[13, 100, 15], [13, 102, 15]], [[13, 100, 17], [13, 102, 17]],
      [[15, 100, 15], [15, 100, 17]], [[16, 100, 16], [16, 100, 16]]] },
);
const selected = process.argv.slice(2);
if (selected.includes('--harness-combat')) {
  const { runHarnessCombat } = await import('./basic-actions-combat-harness.js');
  await runHarnessCombat(selected.filter(value => value !== '--harness-combat'));
} else {
assert(selected.every(id => ['--original', '--extended'].includes(id) || scenes.some(scene => scene.id === id)), 'unknown combat fixture');
const config = loadFixtureConfig();
const client = new CompetitionClient({ baseUrl: config.baseUrl });
const admin = new FixtureAdmin();
const rcon = new FixtureRcon();
const mobTypes = [...new Set(scenes.flatMap(scene => scene.mobs.map(([name]) => name)))];
const objective = name => `cc_${name}`;
const observeRoutes = new Set(['status', 'get_entities', 'get_block', 'inventory', 'events']);
const actionRoutes = new Set(['stop', 'equip', 'control', 'posture', 'place', 'dig', 'use_item']);
const command = async (request, expected) => {
  const response = await rcon.command(request);
  assert.match(response, expected, request);
  return response;
};

async function setup(scene) {
  admin.beginScene(Date.now() + 30000);
  await client.call('stop', {});
  await admin.reset(scene.origin ?? start);
  await command('gamerule minecraft:spawn_mobs false', /false/);
  await command('time set midnight', /time/i);
  for (const wall of scene.walls ?? []) await admin.fill(...wall, 'stone');
  if (scene.origin?.[1] > 100) await admin.teleport(scene.origin);
  for (const [item, count] of Object.entries(scene.inventory ?? { stone_sword: 1 })) await admin.give(item, count);
  const inventory = await client.call('inventory');
  assert.deepEqual(Object.fromEntries(inventory.items.map(item => [item.name, item.count])), scene.inventory ?? { stone_sword: 1 });
  await command('difficulty easy', /easy/i);
  if (scene.emergency) {
    await command('gamerule minecraft:natural_health_regeneration false', /false/);
    if (scene.hungry) {
      await command(`effect give ${FIXTURE_USER} minecraft:hunger 30 255 true`, /effect/i);
      let food;
      for (let attempt = 0; attempt < 150; attempt++) {
        ({ food } = await client.call('status'));
        if (food <= 17) break;
        await delay(100);
      }
      assert(food >= 12 && food <= 17, `hunger setup: ${food}`);
      await command(`effect clear ${FIXTURE_USER} minecraft:hunger`, /removed/i);
    }
    await command(`damage ${FIXTURE_USER} 17 minecraft:generic`, /Applied/i);
  }
  for (const [name, x, z, height = 100] of scene.mobs) {
    await command(`summon minecraft:${name} ${x + 0.5} ${height} ${z + 0.5} {Tags:["${FIXTURE_TAG}"],PersistenceRequired:1b,CanPickUpLoot:0b${scene.stationary ? ',NoAI:1b' : ''}}`, /summoned/i);
  }
  let status;
  for (let attempt = 0; attempt < 20; attempt++) {
    status = await client.call('status');
    if (status.health === (scene.emergency ? 3 : 20)) break;
    await delay(25);
  }
  assert.equal(status.armor_points, 0);
  assert.equal(status.health, scene.emergency ? 3 : 20);
  if (scene.hungry) assert(status.food < 18);
  else assert.equal(status.food, 20);
  assert.equal(status.offhand, null);
  let entities;
  for (let attempt = 0; attempt < 20; attempt++) {
    ({ entities } = await client.call('get_entities', { radius: 32, types: mobTypes }));
    if (entities.length === scene.mobs.length) break;
    await delay(25);
  }
  assert.deepEqual(entities.map(entity => entity.name).sort(), scene.mobs.map(([name]) => name).sort());
  return { status, entities };
}

async function killCount(name) {
  const response = await rcon.command(`scoreboard players get ${FIXTURE_USER} ${objective(name)}`);
  if (/has no score/i.test(response)) return 0;
  const match = response.match(/\bhas (-?\d+)\b/);
  assert(match, response);
  return Number(match[1]);
}

async function launchLongShots(scene, initial) {
  const origin = initial.status.pos;
  const shooters = initial.entities.filter(entity => entity.name === 'skeleton');
  return Promise.all(shooters.map(async (shooter, index) => {
    const pos = [...shooter.pos];
    assert(shooter.dist > scene.arrowDistance, 'shooter started too close');
    const length = distance(pos, origin);
    const dx = (origin[0] - pos[0]) / length;
    const dz = (origin[2] - pos[2]) / length;
    const height = pos[1] + 1.55;
    const tag = `cairn_long_arrow_${index}`;
    await command(`summon minecraft:arrow ${pos[0] + dx * 0.8} ${height} ${pos[2] + dz * 0.8} {Tags:["${FIXTURE_TAG}","${tag}"],Motion:[${dx * 1.5}d,0.33d,${dz * 1.5}d],pickup:0b}`, /summoned/i);
    await command(`data modify entity @e[type=minecraft:arrow,tag=${tag},limit=1] Owner set from entity @e[type=minecraft:skeleton,tag=${FIXTURE_TAG},x=${pos[0]},y=${pos[1]},z=${pos[2]},sort=nearest,limit=1] UUID`, /modified/i);
    return { shooter: shooter.id, dist: shooter.dist, ms: 0 };
  }));
}

async function run(scene) {
  for (const name of mobTypes) await command(`scoreboard players set ${FIXTURE_USER} ${objective(name)} 0`, /set/i);
  const initial = await setup(scene);
  const launched = scene.arrowDistance ? await launchLongShots(scene, initial) : [];
  if (scene.emergency) await command('gamerule minecraft:natural_health_regeneration true', /true/);
  const began = performance.now();
  const elapsed = () => Math.round(performance.now() - began);
  const samples = [];
  const actions = [];
  const arrows = [];
  const covered = [];
  const changes = [];
  let lastStatus = initial.status;
  let watching = Boolean(scene.arrowDistance);
  const seenArrows = new Set();
  const watcher = (async () => {
    while (watching) {
      const { entities } = await client.call('get_entities', { radius: 32, types: ['arrow', 'skeleton'] });
      const skeletons = entities.filter(entity => entity.name === 'skeleton');
      for (const arrow of entities.filter(entity => entity.name === 'arrow' && !seenArrows.has(entity.id))) {
        seenArrows.add(arrow.id);
        const shooter = skeletons.toSorted((left, right) => distance(left.pos, arrow.pos) - distance(right.pos, arrow.pos))[0];
        if (shooter && distance(shooter.pos, arrow.pos) <= 4) arrows.push({ ms: elapsed(), shooter: shooter.id, dist: shooter.dist });
      }
      await delay(40);
    }
  })();
  watcher.catch(() => {});
  let result, error;
  try {
    const api = { async call(route, args, options) {
      assert(observeRoutes.has(route) || actionRoutes.has(route), `unexpected route: ${route}`);
      const entry = { route, args, ms: elapsed(), health: lastStatus.health };
      if (actionRoutes.has(route)) actions.push(entry);
      const receipt = await client.call(route, args, options);
      if (route === 'status') {
        lastStatus = receipt;
        samples.push({ ms: elapsed(), health: receipt.health, pos: receipt.pos });
      }
      if (route === 'get_entities' && scene.arrowDistance) {
        const shooters = receipt.entities.filter(entity => entity.name === 'skeleton');
        if (shooters.length === launched.length
          && shooters.every(shooter => behindWall(lastStatus.pos, shooter.pos, scene.walls))) {
          covered.push({ ms: elapsed(), pos: lastStatus.pos });
        }
      }
      if (actionRoutes.has(route)) entry.receipt = receipt;
      return receipt;
    } };
    result = scene.climb ? await climbTactical(api, scene.climb)
      : await clearHostiles(api, { budgetMs: scene.emergency ? 45000 : 35000, shelter: scene.seal,
      onState: state => changes.push({ ms: elapsed(), state }) });
  } catch (failure) {
    error = failure.code ?? failure.message;
  } finally {
    watching = false;
    await watcher;
    await client.call('stop', {});
  }
  const final = await client.call('status');
  const counts = Object.fromEntries(await Promise.all(mobTypes.map(async name => [name, await killCount(name)])));
  const checks = {
    cleared: result?.status === (scene.expected ?? (scene.climb ? 'arrived' : 'area_clear')),
    killedAll: !scene.expected && !scene.climb ? mobTypes.every(name => counts[name] === scene.mobs.filter(([type]) => name === type).length)
      : Object.values(counts).every(count => !count),
    survived: final.alive && final.health > 0,
    stopped: !final.busy && !final.held_controls?.keys?.length,
    usedWeapon: scene.expected || scene.climb ? !actions.some(action => action.args?.hit)
      : actions.some(action => action.args?.hit && action.receipt?.held === (scene.weapon ?? 'stone_sword')),
  };
  if (scene.height !== undefined) checks.elevationChanged = samples.some(sample => sample.pos[1] === scene.height);
  if (scene.noDamage) checks.noDamage = final.on_ground && final.health === initial.status.health
    && samples.every(sample => sample.health === initial.status.health);
  if (scene.climb && !scene.expected) checks.stableAbove = final.on_ground && final.pos[1] === scene.climb[1];
  if (scene.id === 'no-weapon') checks.retreated = distance(final.pos, initial.status.pos) >= 0.5;
  if (scene.hungry && (scene.inventory.cooked_beef || scene.inventory.apple)) {
    checks.consumedFood = actions.some(action => action.route === 'use_item' && action.receipt?.food > initial.status.food);
  }
  if (scene.seal) {
    checks.sealedAndReopened = actions.filter(action => action.route === 'place' && action.receipt).length === (scene.roof ? 3 : 2)
      && actions.filter(action => action.route === 'dig' && action.receipt && action.health >= 15).length === 2;
  }
  if (scene.arrowDistance) {
    checks.realLongShot = launched.every(shot => arrows.some(arrow => arrow.shooter === shot.shooter
      && arrow.dist > scene.arrowDistance));
    const retreat = changes.find(change => change.state === 'taking_cover');
    const swing = actions.find(action => action.args?.hit);
    checks.coverResponse = Boolean(retreat && swing && covered.some(sample => retreat.ms <= sample.ms && sample.ms < swing.ms));
  }
  if (scene.emergency) {
    const recovered = samples.find(sample => sample.health >= 15);
    const gap = (left, right) => Math.hypot(distance(left, right), left[1] - right[1]);
    const initialGap = Math.min(...initial.entities.map(entity => gap(initial.status.pos, entity.pos)));
    if (scene.mobs.length && !scene.seal) checks.escapedWithin2s = samples.some(sample => sample.ms <= 2000
      && Math.min(...initial.entities.map(entity => gap(sample.pos, entity.pos))) >= initialGap + 0.5);
    checks.healedBeforeAttacking = (scene.expected || Boolean(recovered))
      && actions.filter(action => action.args?.hit).every(action => recovered && action.ms >= recovered.ms);
  }
  return { id: scene.id, passed: Object.values(checks).every(Boolean), checks, error, result, initial, final,
    counts, changes, launched, arrows, covered, actions, samples };
}

function distance(left, right) {
  return Math.hypot(...left.map((value, axis) => value - right[axis]));
}

function behindWall(agent, shooter, walls) {
  const segments = Math.ceil(distance(agent, shooter) * 8);
  for (let step = 1; step < segments; step++) {
    const voxel = agent.map((value, axis) => Math.floor(value + (shooter[axis] - value) * step / segments
      + (axis === 1 ? 1.6 : 0)));
    if (walls.some(([min, max]) => voxel.every((value, axis) => value >= min[axis] && value <= max[axis]))) return true;
  }
  return false;
}

const results = [];
try {
  await rcon.connect(config.rcon);
  await admin.connect(config);
  assert.deepEqual(await admin.players({ allowEmpty: true }), []);
  await client.login(config.username, config.password);
  await client.waitReady({ timeoutMs: 15000, pollMs: 100 });
  for (const name of mobTypes) {
    await command(`scoreboard objectives add ${objective(name)} minecraft.killed:minecraft.${name}`, /created|exists/i);
  }
  for (const scene of scenes.filter(scene => !selected.length || selected.includes(scene.id)
    || selected.includes('--original') && originalIds.includes(scene.id)
    || selected.includes('--extended') && !originalIds.includes(scene.id))) {
    try {
      const result = await run(scene);
      results.push(result);
      console.log(`${result.passed ? 'PASS' : 'FAIL'} ${scene.id} ${result.result?.status ?? result.error} ${Object.keys(result.checks).filter(key => !result.checks[key]).join(',')}`);
    } catch (error) {
      results.push({ id: scene.id, passed: false, error: error.message });
      console.error(`ERROR ${scene.id}: ${error.message}`);
    }
  }
} finally {
  if (client.token) {
    await client.call('stop', {}).catch(() => {});
    await command('difficulty peaceful', /peaceful/i).catch(() => {});
    await command('gamerule minecraft:natural_health_regeneration true', /true/).catch(() => {});
    await client.logout();
  }
  admin.close();
  rcon.close();
}
const folder = join(REPO_ROOT, 'reports', 'basic-actions', new Date().toISOString().replaceAll(':', '-'));
await mkdir(folder, { recursive: true });
const report = join(folder, 'api-combat.json');
await writeFile(report, JSON.stringify({ modelCalls: 0, results }, null, 2));
console.log(report);
if (results.some(result => !result.passed)) process.exitCode = 1;

}
