import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CompetitionClient } from '../src/competition/adapter.js';
import { FixtureAdmin, FixtureRcon, FIXTURE_TAG, FIXTURE_USER, loadFixtureConfig, REPO_ROOT } from '../src/competition/fixture-admin.js';
import { runAsyncAchievementController } from '../src/competition/task-engine/async-controller.js';
import { navigationIdle } from '../src/competition/task-engine/api-navigation.js';
import { harnessCombatFixtures, verifyCombatHandoff } from './basic-action-fixtures.js';

const origin = [13.5, 100, 16.5];
const distance = (a, b) => Math.hypot(...a.map((value, axis) => value - b[axis]));
const mobTag = role => 'cairn_harness_' + role;
const selector = role => '@e[tag=' + mobTag(role) + ',limit=1]';
const ok = /summoned|changed the block|successfully filled|applied|effect|false|easy|time/i;
const config = loadFixtureConfig();
const admin = new FixtureAdmin();
const commands = new FixtureRcon();
const witness = new FixtureRcon();
const api = new CompetitionClient({ baseUrl: config.baseUrl });

const issue = async (command, expected = ok) => {
  const receipt = await commands.command(command);
  assert.match(receipt, expected, command);
  return receipt;
};
const health = async target => {
  const response = await witness.command('data get entity ' + target + ' Health', 1000);
  const match = response.match(/data: (-?[\d.]+)f?$/);
  return match ? Number(match[1]) : null;
};
const position = async target => {
  const response = await witness.command('data get entity ' + target + ' Pos', 1000);
  const match = response.match(/data: \[(-?[\d.]+)d, (-?[\d.]+)d, (-?[\d.]+)d\]$/);
  return match ? match.slice(1).map(Number) : null;
};
const summon = (mob, role, pos, stationary = false) => issue(
  'summon minecraft:' + mob + ' ' + pos.join(' ')
    + ' {Tags:["' + FIXTURE_TAG + '","' + mobTag(role) + '"],PersistenceRequired:1b,CanPickUpLoot:0b'
    + (stationary ? ',NoAI:1b' : '') + '}'
);
const remove = role => issue('kill ' + selector(role), /killed|no entit/i);

async function prepare(scene) {
  admin.beginScene(Date.now() + 30000);
  await api.call('stop', {});
  await admin.reset(origin);
  await issue('gamerule minecraft:spawn_mobs false');
  await issue('gamerule minecraft:natural_health_regeneration false');
  await issue('time set midnight');
  await issue('difficulty easy');
  for (const item of ['stone_pickaxe', 'stone_shovel', 'stone_axe']) await admin.give(item, 1);
  await admin.give('iron_sword', 1);
  await api.call('equip', { item: 'stone_pickaxe', slot: 'hand' });
  const target = scene.id === 'escape-blocked' ? [15, 100, 16]
    : scene.interrupted === 'move_to' ? [22, 100, 16] : [15, 100, 16];
  await admin.block(target, 'iron_ore');
  if (scene.id === 'wall-zombie') await admin.fill([12, 100, 18], [15, 102, 18], 'stone');
  if (scene.id === 'escape-blocked') {
    for (const [from, to] of [
      [[12, 100, 15], [12, 102, 17]], [[14, 100, 15], [14, 102, 17]],
      [[13, 100, 15], [13, 102, 15]], [[13, 100, 17], [13, 102, 17]],
      [[13, 102, 16], [13, 102, 16]],
    ]) await admin.fill(from, to, 'stone');
  }
  if (scene.id === 'creeper-during-combat') {
    await issue('scoreboard objectives add handoff_creeper minecraft.killed:minecraft.creeper', /already exists|created/i);
    await issue('scoreboard players set ' + FIXTURE_USER + ' handoff_creeper 0', /set/i);
  }
  for (let poll = 0; poll < 25; poll++) {
    const { blocks } = await api.call('find_blocks', { types: ['iron_ore'], radius: 48, limit: 64 });
    if (blocks.some(block => block.pos.join() === target.join())) break;
    if (poll === 24) throw new Error('ore_not_visible');
    await delay(40);
  }
  const state = await api.call('status');
  assert.ok(distance(state.pos, origin) <= 0.25, 'fixture origin');
  assert.equal(state.health, 20);
  assert.equal(state.held.name, 'stone_pickaxe');
  assert.equal(state.on_ground, true);
  return target;
}

async function run(scene, repetition) {
  const target = await prepare(scene);
  const start = performance.now();
  const stamp = () => Math.round(performance.now() - start);
  const trace = [];
  const evidence = [];
  const publicHealth = [];
  const stops = [];
  const abort = new AbortController();
  let modelCalls = 0;
  let triggerAt;
  let visibleAt;
  let lowAt;
  let lowOrigin;
  let openedAt;
  let firstHurtAt;
  let swingAt;
  let droppedAt;
  let secondaryAt;
  let recoverAt;
  let noMobSince;
  let running = true;
  let fixtureWork = Promise.resolve();
  const agent = { async call(route, body, options) {
    const begin = stamp();
    const receipt = await api.call(route, body, options);
    if (route === 'stop') stops.push({ begin, end: stamp(), ...receipt });
    if (route === 'equip' && scene.id === 'vanishing-zombie' && body.item === 'iron_sword' && droppedAt === undefined) {
      await issue('tp ' + selector('primary') + ' 47.5 100 30.5', /teleported/i);
      for (let poll = 0; poll < 10; poll++) {
        const { entities } = await api.call('get_entities', { radius: 20, types: ['zombie'] });
        if (!entities.length) { droppedAt = stamp(); break; }
        await delay(20);
      }
    }
    return receipt;
  } };
  const monitor = (async () => {
    let initialMobHealth;
    while (running) {
      const state = await api.call('status');
      if (state.health < 20) firstHurtAt ??= stamp();
      if (state.health <= 3 && lowAt === undefined) {
        lowAt = stamp();
        lowOrigin = await position(FIXTURE_USER);
      }
      if (triggerAt === undefined && state.busy === scene.interrupted) {
        await summon(scene.mob, 'primary', scene.interrupted === 'move_to'
          ? [state.pos[0] + 2.7, 100, state.pos[2]]
          : scene.id === 'wall-zombie' ? [13.5, 100, 19.5]
            : [state.pos[0], 100, state.pos[2] + (scene.id === 'far-zombie' ? 10 : scene.id === 'zombie-during-dig' ? 2.9 : 2.5)],
        scene.id !== 'zombie-during-dig');
        triggerAt = stamp();
      }
      if (triggerAt !== undefined) {
        const { entities } = await api.call('get_entities', { radius: 20, types: ['hostile'] });
        const primary = entities.find(entity => entity.name === scene.mob);
        if (primary) {
          visibleAt ??= stamp();
          publicHealth.push({ ms: stamp(), available: Number.isFinite(primary.health), health: primary.health });
        }
        const mobHealth = await health(selector('primary'));
        const mobHealthAt = stamp();
        if (initialMobHealth === undefined && mobHealth !== null) initialMobHealth = mobHealth;
        const playerPos = await position(FIXTURE_USER);
        const primaryPos = await position(selector('primary'));
        const mobPos = secondaryAt === undefined ? primaryPos : await position(selector('secondary'));
        evidence.push({ ms: stamp(), mobHealthAt, mobHealth, initialMobHealth, playerPos, mobPos,
          playerHealth: await health(FIXTURE_USER) });
        if (!primary) noMobSince ??= stamp();
        else noMobSince = undefined;
        if (lowAt !== undefined && playerPos && mobPos && recoverAt === undefined
          && distance(playerPos, mobPos) >= 9 && (!primaryPos || distance(playerPos, primaryPos) >= 9)
          && distance(playerPos, lowOrigin) >= 0.5 && navigationIdle(state)) {
          recoverAt = stamp();
          await issue('effect give ' + FIXTURE_USER + ' minecraft:instant_health 1 10 true');
          await remove('primary');
          if (secondaryAt !== undefined) await remove('secondary');
        }
      }
      await delay(30);
    }
  })().catch(error => {
    evidence.push({ error: error.message });
    abort.abort('witness_failed');
  });

  const modelCall = async () => { modelCalls++; throw new Error('unexpected_model_call'); };
  let outcome;
  try {
    if (scene.id === 'escape-blocked') {
      await summon('zombie', 'primary', [15.5, 100, 16.5], true);
      triggerAt = stamp();
      await issue('damage ' + FIXTURE_USER + ' 17 minecraft:generic');
      for (let poll = 0; poll < 25; poll++) {
        if ((await api.call('status')).health === 3) {
          if (lowAt === undefined) {
            lowAt = stamp();
            lowOrigin = await position(FIXTURE_USER);
          }
          break;
        }
        if (poll === 24) throw new Error('initial_low_health_not_visible');
        await delay(20);
      }
    }
    outcome = await runAsyncAchievementController({
      client: agent,
      task: { target: { item: 'raw_iron', quantity: 1 }, goal: {}, initialMethod: 'explore' },
      scope: { worldId: 'harness-combat', sessionId: scene.id + ':' + repetition },
      budget: { deadlineAt: Date.now() + 20000 },
      signal: abort.signal, model: { complete: modelCall }, jev: { choose: modelCall },
      trace(event, data) {
        const ms = stamp();
        trace.push({ event, ms, ...data });
        if (event === 'combat_swing' && swingAt === undefined) {
          swingAt = ms;
          fixtureWork = fixtureWork.then(async () => {
            if (scene.id === 'creeper-during-combat' || scene.id === 'creeper-with-low-health') {
              const current = await position(FIXTURE_USER);
              await summon('creeper', 'secondary', [current[0] - 2.8, 100, current[2]], true);
              secondaryAt = stamp();
            }
            if (scene.id === 'low-health-during-combat' || scene.id === 'creeper-with-low-health') {
              const current = await health(FIXTURE_USER);
              await issue('damage ' + FIXTURE_USER + ' ' + (current - 3) + ' minecraft:generic');
            }
          });
        }
        if (event === 'combat_ended' && data.reason === 'escape_blocked' && openedAt === undefined && scene.id === 'escape-blocked') {
          fixtureWork = fixtureWork.then(async () => {
            if (openedAt !== undefined) return;
            await delay(250);
            await admin.fill([12, 100, 16], [12, 102, 16], 'air');
            openedAt = stamp();
          });
        }
        fixtureWork.catch(error => { evidence.push({ error: error.message }); abort.abort('fixture_failed'); });
      },
    });
    await fixtureWork;
  } finally {
    running = false;
    await monitor;
  }
  const final = await api.call('status');
  const finalPosition = await position(FIXTURE_USER);
  const oreRemoved = /blocks matched|test passed/i.test(await witness.command(
    'execute if block ' + target.join(' ') + ' minecraft:air'));
  const killedCreeper = scene.id === 'creeper-during-combat' && /has [1-9]\d* /i.test(
    await witness.command('scoreboard players get ' + FIXTURE_USER + ' handoff_creeper'));
  const record = { killedCreeper, outcome, modelCalls, triggerAt, visibleAt, lowAt, lowOrigin, openedAt, firstHurtAt,
    swingAt, droppedAt, secondaryAt, recoverAt, noMobSince, finalPosition, trace, evidence, stops, oreRemoved,
    idle: navigationIdle(final), onGround: final.on_ground };
  const checks = verifyCombatHandoff(scene, record);
  return { id: scene.id, repetition, passed: Object.values(checks).every(Boolean), checks, ...record, publicHealth };
}

export async function runHarnessCombat(args) {
  const folder = join(REPO_ROOT, 'reports', 'basic-actions', new Date().toISOString().replaceAll(':', '-'));
  await mkdir(folder, { recursive: true });
  const report = join(folder, 'harness-combat.json');
  const result = { modelCalls: 0, results: [] };
  console.log(report);
  assert(args.every(id => harnessCombatFixtures.some(scene => scene.id === id)), 'unknown harness combat fixture');
  try {
    await Promise.all([admin.connect(config), commands.connect(config.rcon), witness.connect(config.rcon)]);
    assert.deepEqual(await admin.players({ allowEmpty: true }), []);
    await api.login(config.username, config.password);
    await api.waitReady({ timeoutMs: 15000, pollMs: 100 });
    for (const scene of harnessCombatFixtures.filter(scene => !args.length || args.includes(scene.id))) {
      for (let repetition = 1; repetition <= 3; repetition++) {
        let sample;
        try { sample = await run(scene, repetition); }
        catch (error) { sample = { id: scene.id, repetition, passed: false, error: error.message, checks: {} }; }
        result.results.push(sample);
        result.modelCalls += sample.modelCalls ?? 0;
        await writeFile(report, JSON.stringify(result, null, 2));
        const problems = Object.keys(sample.checks).filter(key => !sample.checks[key]);
        console.log([sample.passed ? 'PASS' : 'FAIL', scene.id, repetition, ...problems, sample.error].filter(Boolean).join(' '));
      }
    }
  } catch (error) {
    result.fatal = error.message;
  } finally {
    await api.logout().catch(() => {});
    admin.close();
    commands.close();
    witness.close();
  }
  const miningStops = result.results.filter(sample => sample.id === 'zombie-during-dig')
    .flatMap(sample => (sample.stops ?? []).filter(stop => stop.action === 'dig'));
  const healthSamples = result.results.flatMap(sample => sample.publicHealth ?? []);
  result.apiContract = {
    digStop: miningStops.map(stop => ({ released: stop.released, apiWaitMs: stop.wait_ms, roundTripMs: stop.end - stop.begin })),
    entityHealth: { samples: healthSamples.length, available: healthSamples.filter(sample => sample.available).length },
  };
  await writeFile(report, JSON.stringify(result, null, 2));
  if (result.fatal || result.results.some(sample => !sample.passed)) process.exitCode = 1;
}
