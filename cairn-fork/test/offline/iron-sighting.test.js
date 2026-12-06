import assert from 'node:assert/strict';
import test from 'node:test';

const loadSightings = () => import('../../src/competition/task-engine/iron-sightings.js');
const loadWork = () => import('../../src/competition/task-engine/plan-work.js');
const loadLedger = () => import('../../src/competition/task-engine/plan-ledger.js');

const sighting = (name, pos, at = 1000) => ({ key: `overworld:${pos.join(',')}`, dimension: 'overworld', name, pos, at });
const here = { pos: [0.5, 70, 0.5], dimension: 'overworld' };


test('pickIronSighting prefers iron and filters by drop, distance and TTL', async () => {
  const { pickIronSighting } = await loadSightings();
  const coal = sighting('coal_ore', [4, 52, 4], 1000);
  const ironFar = sighting('deepslate_iron_ore', [70, 40, 0], 1000);
  const ironNear = sighting('iron_ore', [8, 44, 6], 1000);
  const stale = sighting('iron_ore', [2, 40, 2], -400000);
  const picked = pickIronSighting([coal, ironFar, ironNear, stale], { ...here, now: 1000 });
  assert.equal(picked?.pos.join(','), '8,44,6');
  assert.equal(pickIronSighting([sighting('iron_ore', [2, 69, 2], 1000)], { ...here, now: 1000 }), null,
    'an ore one block below the surface is not a descent target');
});

test('scanWork returns ore hits only when the ore query is requested', async () => {
  const { scanWork } = await loadWork();
  const calls = [];
  const client = { async call(route, body) {
    calls.push([route, body]);
    if (route === 'find_blocks' && Array.isArray(body.types) && body.types.includes('iron_ore')) {
      return { blocks: [{ name: 'iron_ore', pos: [10, 40, 10], dist: 30 }] };
    }
    if (route === 'find_blocks') return { blocks: [] };
    return { entities: [] };
  } };
  const goal = { kind: 'item', item: 'raw_iron', quantity: 3, key: 'raw_iron:3' };
  const world = { status: { pos: [0.5, 70, 0.5], dimension: 'overworld' }, inventory: { stone_pickaxe: 1 } };
  const off = await scanWork(client, goal, world, { blocks: ['iron_ore'], needs: [] }, {});
  assert.deepEqual(off.ore, []);
  const on = await scanWork(client, goal, world, { blocks: ['iron_ore'], needs: [] }, { ore: true });
  assert.deepEqual(on.ore.map(block => block.pos), [[10, 40, 10]]);
  const oreCall = calls.find(([route, body]) => route === 'find_blocks' && body.radius === 72);
  assert.equal(oreCall[1].radius, 72);
  assert.equal(oreCall[1].limit, 128);
});

test('blockIronSighting hides an unreachable sighting across refreshes until its block expires', async () => {
  const { createPlanLedger } = await loadLedger();
  const { pickIronSighting } = await loadSightings();
  let clock = 1_000_000;
  const ledger = createPlanLedger({ finalGoal: 'raw_iron:3', now: () => clock });
  const ore = sighting('iron_ore', [10, 40, 10], clock);
  ledger.recordIronSighting(ore);
  const pick = at => pickIronSighting(ledger.ironSightings(), { pos: [10.5, 70, 10.5], dimension: 'overworld', now: at });
  assert.equal(pick(clock)?.pos.join(','), '10,40,10');

  ledger.blockIronSighting('overworld:10,40,10', 300000);
  assert.equal(pick(clock), null, 'a blocked sighting is not a descent target');

  // find_blocks refreshes the same key every scan; the active block must survive the refresh.
  clock += 5000;
  ledger.recordIronSighting({ ...ore, at: clock });
  assert.equal(pick(clock), null, 'a scan refresh must not clear blockedUntil');

  // After the block expires the refreshed sighting is selectable again.
  clock += 300000;
  ledger.recordIronSighting({ ...ore, at: clock });
  assert.equal(pick(clock)?.pos.join(','), '10,40,10');
});

test('pickIronSighting skips sightings without a finite scan time', async () => {
  const { pickIronSighting } = await loadSightings();
  const undated = { ...sighting('iron_ore', [10, 40, 10]), at: undefined };
  assert.equal(pickIronSighting([undated], { ...here, now: 1000 }), null);
});

test('descendDirectionsToward folds back toward a shallow target and keeps the blind rotation', async () => {
  const { descendDirectionsToward } = await loadSightings();
  const { ironDirections } = await import('../../src/competition/task-engine/iron-expedition.js');
  const target = [2, 20, -2];
  let pos = [0, 40, 0];
  const horizontals = [];
  for (let step = 0; step < 32 && pos[1] > target[1]; step++) {
    const [[, dx, dz]] = descendDirectionsToward(pos, target, 'north');
    pos = [pos[0] + dx, pos[1] - 1, pos[2] + dz];
    horizontals.push(Math.hypot(target[0] - pos[0], target[2] - pos[2]));
  }
  assert.ok(Math.max(...horizontals) <= 2.3,
    `a targeted descent must not wander away from the ore: ${horizontals.join(',')}`);
  assert.ok(Math.hypot(target[0] - pos[0], target[2] - pos[2]) <= 1,
    `expected a landing beside the ore, got ${pos.join(',')}`);
  assert.deepEqual(descendDirectionsToward([0, 40, 0], null, 'north').map(([name]) => name),
    ironDirections('north').map(([name]) => name), 'a blind descent keeps the historic rotation');
});

test('pickNearbyLevelIronSighting filters level, range, TTL, blocks and the current target', async () => {
  const { pickNearbyLevelIronSighting } = await loadSightings();
  const entries = [
    sighting('iron_ore', [3, 70, 0], 1000),
    sighting('deepslate_iron_ore', [0, 68, -2], 1000),
    sighting('coal_ore', [1, 70, 1], 1000),
    sighting('iron_ore', [30, 70, 0], 1000),
    sighting('iron_ore', [1, 60, 0], 1000),
    { ...sighting('iron_ore', [2, 70, 0], 1000), at: -400000 },
    { ...sighting('iron_ore', [1, 70, 2], 1000), blockedUntil: 2000 },
    { ...sighting('iron_ore', [1, 70, 0], 1000), dimension: 'the_nether' },
  ];
  const here = { pos: [0, 70, 0], dimension: 'overworld', now: 1000 };
  assert.equal(pickNearbyLevelIronSighting(entries, here)?.pos.join(','), '0,68,-2');
  assert.equal(pickNearbyLevelIronSighting(entries, { ...here, currentTarget: [0, 70, -2] }), null,
    'an equal-distance ore must not replace the current target');
  assert.equal(pickNearbyLevelIronSighting(entries, { ...here, currentTarget: [5, 70, 0] })?.pos.join(','),
    '0,68,-2', 'a strictly closer ore takes over');
});

test('rare diamond sightings use the 3D-calibrated 104/80 thresholds', async () => {
  const { pickOreSighting } = await loadSightings();
  const diamond = sighting('deepslate_diamond_ore', [60, -54, 0], 1000);
  const picked = pickOreSighting([diamond], { pos: [0.5, 16, 0.5], dimension: 'overworld', now: 1000, item: 'diamond' });
  assert.equal(picked?.pos.join(','), '60,-54,0', 'Y=16 -> Y=-54 at 60m horizontal is 92.2m 3D');
  const { cardinalToward } = await loadSightings();
  assert.equal(cardinalToward([0, 16, 0], picked.pos), 'east');
  assert.equal(pickOreSighting([diamond], { pos: [0.5, 16, 0.5], dimension: 'overworld',
    now: 1000, item: 'diamond', maxHorizontal: 50 }), null, 'the same sighting is outside a 50m horizontal cap');
  const farHorizontal = sighting('diamond_ore', [85, 0, 0], 1000);
  assert.equal(pickOreSighting([farHorizontal], { ...here, now: 1000, item: 'diamond' }), null);
  const ironTooDeep = sighting('deepslate_iron_ore', [0, -3, 0], 1000);
  assert.equal(pickOreSighting([ironTooDeep], { pos: [0.5, 70, 0.5], dimension: 'overworld',
    now: 1000, item: 'raw_iron' }), null, 'common iron keeps the 72m drop cap');
});

test('scanWork reports common and rare ore success independently and keeps cave_air tight', async () => {
  const { scanWork } = await loadWork();
  const { RARE_ORE_BLOCKS } = await loadSightings();
  const calls = [];
  const client = { async call(route, body) {
    calls.push([route, body]);
    if (route === 'get_entities') return { entities: [] };
    if (route !== 'find_blocks') throw new Error('unexpected ' + route);
    if (body.radius === 24) return { blocks: [{ name: 'cave_air', pos: [1, 40, 1] }] };
    if (body.radius === 72) return { blocks: [{ name: 'iron_ore', pos: [10, 58, 10] }] };
    if (body.radius === 104) return { blocks: [{ name: 'deepslate_diamond_ore', pos: [0, -30, 0] }] };
    return { blocks: [] };
  } };
  const world = { status: { pos: [0.5, 70, 0.5], dimension: 'overworld' }, inventory: { stone_pickaxe: 1 } };
  const goal = { kind: 'item', item: 'raw_iron', quantity: 3, key: 'raw_iron:3' };
  const result = await scanWork(client, goal, world, { blocks: ['iron_ore'], needs: [] },
    { ore: true, rareOre: true, caves: true });
  assert.equal(result.oreOk, true);
  assert.deepEqual(result.ore.map(block => block.pos), [[10, 58, 10]]);
  assert.equal(result.rareOreOk, true);
  assert.deepEqual(result.rareOre.map(block => block.pos), [[0, -30, 0]]);
  const caveCall = calls.find(([route, body]) => route === 'find_blocks' && body.types.includes('cave_air'));
  assert.equal(caveCall[1].radius, 24);
  assert.equal(caveCall[1].limit, 48);
  const rareCall = calls.find(([route, body]) => route === 'find_blocks' && body.radius === 104);
  assert.deepEqual(rareCall[1].types, [...RARE_ORE_BLOCKS]);
});

test('a timed-out rare query is reported as failed instead of an empty scan', async () => {
  const { scanWork } = await loadWork();
  const client = { async call(route, body) {
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks' && body.radius === 104) {
      throw Object.assign(new Error('request_timeout'), { code: 'request_timeout' });
    }
    if (route === 'find_blocks') return { blocks: [] };
    throw new Error('unexpected ' + route);
  } };
  const world = { status: { pos: [0.5, 70, 0.5], dimension: 'overworld' }, inventory: { stone_pickaxe: 1 } };
  const goal = { kind: 'item', item: 'diamond', quantity: 1, key: 'diamond:1' };
  const result = await scanWork(client, goal, world, { blocks: [], needs: [] }, { rareOre: true });
  assert.equal(result.rareOreOk, false);
  assert.deepEqual(result.rareOre, []);
  assert.equal(result.oreOk, false, 'an unrequested common scan is not a success');
});

test('150 common sightings cannot evict a recorded rare diamond ore', async () => {
  const { createPlanLedger } = await loadLedger();
  const ledger = createPlanLedger({ finalGoal: 'diamond:1' });
  ledger.recordOreSighting({ key: 'overworld:1,-54,1', dimension: 'overworld',
    name: 'deepslate_diamond_ore', pos: [1, -54, 1], at: 1000 });
  for (let index = 0; index < 150; index++) {
    ledger.recordOreSighting({ key: `overworld:${index},40,0`, dimension: 'overworld',
      name: index % 2 ? 'iron_ore' : 'coal_ore', pos: [index, 40, 0], at: 1000 });
  }
  const sightings = ledger.oreSightings();
  assert.ok(sightings.some(entry => entry.name === 'deepslate_diamond_ore'),
    'the rare pool must survive 150 common writes');
  assert.ok(sightings.filter(entry => entry.name !== 'deepslate_diamond_ore').length <= 128);
});

test('a deferred same-level sighting is filtered before the picker scores the rest', async () => {
  const { pickNearbyLevelOreSighting } = await loadSightings();
  const first = sighting('iron_ore', [1, 70, 0]);
  const second = sighting('iron_ore', [3, 70, 0]);
  const options = { ...here, item: 'raw_iron', now: 1000 };
  assert.equal(pickNearbyLevelOreSighting([first, second], options).key, first.key);
  assert.equal(pickNearbyLevelOreSighting([first, second], {
    ...options, skip: entry => entry.key === first.key,
  }).key, second.key, 'the second sighting must still be selectable');
  assert.equal(pickNearbyLevelOreSighting([first], {
    ...options, skip: entry => entry.key === first.key,
  }), null);
});