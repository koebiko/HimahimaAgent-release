import assert from 'node:assert/strict';
import test from 'node:test';
import { createSectionCache, decodeSection, sectionIndex } from '../../src/competition/task-engine/section-cache.js';
import { caveReader, caveFrontier, surveyCave, CAVE_WALK, columnRoofed } from '../../src/competition/task-engine/plan-work.js';
import { searchApiRoute } from '../../src/competition/task-engine/api-navigation.js';
import { createSmartNavigation } from '../../src/competition/task-engine/smart-navigation.js';
import { createTacticalTerrain } from '../../src/competition/task-engine/tactical-combat.js';
import { pickBranchCorridorTool } from '../../src/competition/task-engine/async-controller.js';
import { createPlanLedger } from '../../src/competition/task-engine/plan-ledger.js';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const SIDE = 16;
const sectionOf = pos => pos.map(value => Math.floor(value / SIDE));

// Build a real /get_section payload for one 16³ section from a world-coordinate terrain function.
function sectionPayload(section, terrain, encoding = 'rle') {
  const origin = section.map(value => value * SIDE);
  const palette = [];
  const indices = [];
  const paletteIndex = name => {
    let index = palette.indexOf(name);
    if (index < 0) { index = palette.length; palette.push(name); }
    return index;
  };
  for (let dy = 0; dy < SIDE; dy++) {
    for (let dz = 0; dz < SIDE; dz++) {
      for (let dx = 0; dx < SIDE; dx++) {
        indices.push(paletteIndex(terrain(origin[0] + dx, origin[1] + dy, origin[2] + dz)));
      }
    }
  }
  if (encoding === 'flat') return { order: 'yzx', origin, encoding, palette, data: indices };
  const data = [];
  for (const index of indices) {
    const last = data.at(-1);
    if (last && last[0] === index) last[1]++;
    else data.push([index, 1]);
  }
  return { order: 'yzx', origin, encoding, palette, data };
}

function sectionServer(terrain, { encoding = 'rle', hold = null, failSection = null } = {}) {
  const calls = [];
  const call = async (route, body) => {
    calls.push({ route, body });
    if (route === 'get_block') return { name: terrain(...body.pos) };
    if (route !== 'get_section') throw new Error(`unexpected ${route}`);
    if (hold) await hold;
    if (failSection) throw failSection;
    return sectionPayload(sectionOf(body.pos), terrain, encoding);
  };
  return { call, calls, count: route => calls.filter(entry => entry.route === route).length };
}

test('section payloads decode rle and flat in yzx order at negative coordinates', () => {
  const terrain = (x, y, z) => x === -5 && y === -9 && z === -7 ? 'deepslate' : 'stone';
  for (const encoding of ['rle', 'flat']) {
    const section = sectionOf([-5, -9, -7]);
    const decoded = decodeSection(sectionPayload(section, terrain, encoding));
    assert.deepEqual(decoded.origin, section.map(value => value * SIDE));
    const dx = -5 - section[0] * SIDE;
    const dy = -9 - section[1] * SIDE;
    const dz = -7 - section[2] * SIDE;
    assert.equal(decoded.palette[decoded.values[sectionIndex(dx, dy, dz)]], 'deepslate');
    assert.equal(decoded.values.length, 4096);
  }
});

test('20 concurrent reads in one section issue exactly one get_section request', async () => {
  const server = sectionServer(() => 'stone', { hold: wait(20) });
  const cache = createSectionCache({ call: server.call });
  const reads = await Promise.all(Array.from({ length: 20 }, (_, index) =>
    cache.read([index % 8, 1, index % 5], { allowOccluded: true })));
  assert.ok(reads.every(block => block.name === 'stone'));
  assert.equal(server.count('get_section'), 1);
  assert.equal(cache.stats().getSection, 1);
  assert.equal(cache.stats().hits, 20);
});

test('an in-flight section response never backfills across an invalidation', async () => {
  let release;
  let terrainName = 'stone';
  const firstGate = new Promise(resolve => { release = resolve; });
  let firstSection = true;
  const calls = [];
  const call = async (route, body) => {
    calls.push({ route, body });
    if (route === 'get_block') return { name: terrainName };
    if (route !== 'get_section') throw new Error('unexpected');
    if (firstSection) {
      firstSection = false;
      await firstGate;
      return sectionPayload(sectionOf(body.pos), () => 'stone');
    }
    return sectionPayload(sectionOf(body.pos), () => terrainName);
  };
  const cache = createSectionCache({ call });
  const pending = cache.read([1, 1, 1], { allowOccluded: true });
  await wait(1);
  terrainName = 'air';
  // Both supported coordinate formats must invalidate.
  cache.invalidateBody({ pos: [1, 1, 1] });
  const second = cache.read([1, 1, 1], { allowOccluded: true });
  release();
  const [stale, fresh] = await Promise.all([pending, second]);
  assert.equal(stale.name, 'air', 'the stale caller must retry and observe the new terrain');
  assert.equal(fresh.name, 'air', 'the post-invalidation read must fetch the new terrain');
  assert.equal(calls.filter(entry => entry.route === 'get_section').length, 2);
  assert.equal((await cache.read([1, 1, 1], { allowOccluded: true })).name, 'air');

  // The {x,y,z} body form invalidates exactly like {pos}.
  terrainName = 'gravel';
  cache.invalidateBody({ x: 1, y: 1, z: 1 });
  assert.equal((await cache.read([1, 1, 1], { allowOccluded: true })).name, 'gravel');
});

test('a boundary cell invalidates the neighbouring section as well', async () => {
  const server = sectionServer(() => 'stone');
  const cache = createSectionCache({ call: server.call });
  await cache.read([0, 1, 1], { allowOccluded: true });
  await cache.read([-1, 1, 1], { allowOccluded: true });
  assert.equal(server.count('get_section'), 2);
  cache.invalidateBody({ pos: [0, 1, 1] });
  await cache.read([-1, 1, 1], { allowOccluded: true });
  assert.equal(server.count('get_section'), 3, 'the -1 section must be refetched after its +0 neighbour changed');
});

test('property-dependent blocks and occluded cells fall back to get_block unless allowed', async () => {
  const terrain = (x, y, z) => {
    if (x === 2 && z === 1) return 'water';
    if (x === 3 && z === 1) return 'sweet_berry_bush';
    return x === 4 && z === 1 ? 'occluded' : 'stone';
  };
  const server = sectionServer(terrain);
  const cache = createSectionCache({ call: server.call });
  assert.equal((await cache.read([2, 1, 1])).name, 'water');
  assert.equal(server.count('get_block'), 1);
  assert.equal(cache.stats().propFallbacks, 1);
  assert.equal((await cache.read([3, 1, 1])).name, 'sweet_berry_bush');
  assert.equal(cache.stats().propFallbacks, 2);
  assert.equal((await cache.read([4, 1, 1])).name, 'occluded');
  assert.equal(cache.stats().occludedFallbacks, 1);
  const marker = await cache.read([4, 1, 1], { allowOccluded: true });
  assert.deepEqual(marker, { name: 'occluded', occluded: true });
});

test('an unsupported route degrades to single-block reads without retrying every cell', async () => {
  const server = sectionServer(() => 'stone',
    { failSection: Object.assign(new Error('benchmark_route_denied'), { code: 'benchmark_route_denied' }) });
  const cache = createSectionCache({ call: server.call });
  assert.equal((await cache.read([1, 1, 1])).name, 'stone');
  assert.equal((await cache.read([2, 1, 1])).name, 'stone');
  assert.equal(server.count('get_section'), 1, 'the route degrades instead of retrying every read');
  assert.equal(server.count('get_block'), 2);
});

test('rate_limited retry_after_ms passes through the real gateway and client and sets the backoff', async () => {
  const { startGateway } = await import('../../../benchmarks/minecraft/src/gateway.js');
  const { CompetitionClient } = await import('../../src/competition/adapter.js');
  let sectionCalls = 0;
  const gateway = await startGateway({ runId: 'section-rate', budgetMs: 100000, elapsed: () => 0,
    async call(route) {
      if (route === 'get_section') {
        sectionCalls++;
        throw Object.assign(new Error('rate_limited'),
          { code: 'rate_limited', details: { retry_after_ms: 450 } });
      }
      if (route === 'get_block') return { name: 'stone' };
      throw new Error(`unexpected ${route}`);
    } });
  try {
    const client = new CompetitionClient({ baseUrl: gateway.url });
    let clock = 0;
    const cache = createSectionCache({ now: () => clock, call: (route, body, options) =>
      client.call(route, body, options) });
    assert.equal((await cache.read([1, 1, 1])).name, 'stone');
    assert.equal(sectionCalls, 1);
    clock = 300;
    assert.equal((await cache.read([1, 1, 1])).name, 'stone');
    assert.equal(sectionCalls, 1, 'the 450ms retry window suppresses new section requests');
    clock = 500;
    await cache.read([1, 1, 1]);
    assert.equal(sectionCalls, 2, 'the backoff expires after retry_after_ms');
  } finally { await gateway.close(); }
});

// The section cache exists to remove remote get_block traffic on pure name scans: same cave
// geometry, same survey/frontier/search sequence, on vs off.
test('section-backed cave scans cut remote get_block traffic by at least 70% on the same terrain', async () => {
  const terrain = (x, y) => y <= 0 ? 'stone' : 'air';
  const world = { status: { dimension: 'overworld', pos: [8.5, 1, 8.5] },
    inventory: {}, equipped: new Set(), reservations: {} };
  const run = async enabled => {
    const server = sectionServer(terrain, { hold: null });
    const cache = enabled ? createSectionCache({ call: server.call }) : null;
    const read = caveReader({ call: server.call }, null, 4000, { sectionCache: cache }).read;
    const ledger = createPlanLedger({ finalGoal: 'raw_iron:3' });
    ledger.landmarks.set('overworld:cave_entrance', []);
    await surveyCave(world, ledger, read, null);
    await caveFrontier(world, read, []);
    await searchApiRoute({ start: [8, 1, 8], goal: [8, 1, 12], read, inventory: {},
      rules: CAVE_WALK, signal: null });
    return { getBlock: server.count('get_block'), getSection: server.count('get_section') };
  };
  const off = await run(false);
  const on = await run(true);
  assert.ok(off.getBlock > 30, `the control scan must actually probe: ${off.getBlock}`);
  assert.ok(on.getSection > 0);
  const reduction = 1 - on.getBlock / off.getBlock;
  assert.ok(reduction >= 0.7,
    `expected >=70% fewer get_block reads, got ${(reduction * 100).toFixed(1)}% (${on.getBlock}/${off.getBlock})`);
});

test('branch corridor digs pass a stone pickaxe tool and leave ores on the iron pickaxe', async () => {
  assert.equal(pickBranchCorridorTool('stone', { stone_pickaxe: 1, iron_pickaxe: 1 }), 'stone_pickaxe');
  assert.equal(pickBranchCorridorTool('deepslate', { stone_pickaxe: 1, iron_pickaxe: 1 }), 'stone_pickaxe');
  assert.equal(pickBranchCorridorTool('iron_ore', { stone_pickaxe: 1, iron_pickaxe: 1 }), undefined);
  assert.equal(pickBranchCorridorTool('obsidian', { stone_pickaxe: 1, iron_pickaxe: 1 }), undefined);
  assert.equal(pickBranchCorridorTool('stone', { iron_pickaxe: 1 }), undefined);

  // Walk the real smart-navigation → api-navigation dig dispatch on a stone corridor.
  const status = { pos: [0.5, 64, 0.5], alive: true, ready: true, on_ground: true, in_water: false,
    dimension: 'overworld', busy: null, food: 20 };
  const inventory = { stone_pickaxe: 1, iron_pickaxe: 1 };
  const digs = [];
  const client = { async call(route, body) {
    if (route === 'status') return { ...status };
    if (route === 'inventory') return { items: [{ name: 'stone_pickaxe', count: 1 }, { name: 'iron_pickaxe', count: 1 }] };
    if (route === 'get_block') return { name: body.pos[1] <= 66 ? 'stone' : 'air', diggable: true };
    throw new Error(`unexpected ${route}`);
  } };
  const actions = { async call(route, body) {
    if (route === 'dig') { digs.push(body); return {}; }
    if (route === 'control' || route === 'place') return {};
    throw new Error(`unexpected action ${route}`);
  } };
  const ledger = createPlanLedger({ finalGoal: 'raw_iron:3' });
  const move = createSmartNavigation({ client, actions, ledger, getWorld: () => ({ status, inventory, reservations: {} }) });
  await move([8.5, 64, 0.5], { range: 0.4, forceLocal: true, maxBlockReads: 400,
    rules: { edit: 'mine', place: false, bridge: false, shallow: true, swim: true, ascend: true, descend: true },
    cutTool: (_pos, block, counts) => pickBranchCorridorTool(block?.name, counts) });
  assert.ok(digs.length >= 1, 'the corridor must be cut through');
  assert.ok(digs.every(dig => dig.tool === 'stone_pickaxe'), JSON.stringify(digs));
});

// de89c44 night-1: 49,261 occluded fallbacks turned every roof probe into get_block traffic.
// Roof geometry may accept the buried marker, but dig-verification reads must keep real names.
test('roof geometry accepts occluded sections while dig verification keeps true names', async () => {
  const server = sectionServer(() => 'occluded');
  const cache = createSectionCache({ call: server.call });
  const roof = caveReader({ call: server.call }, null, 16, { sectionCache: cache, allowOccluded: true }).read;
  assert.equal(await columnRoofed(roof, [1, 10, 1], { depth: 4 }), true);
  assert.equal(cache.stats().occludedFallbacks, 0);
  assert.equal(server.count('get_block'), 0);

  const dig = caveReader({ call: server.call }, null, 16, { sectionCache: cache }).read;
  assert.equal((await dig([1, 12, 1])).name, 'occluded');
  assert.equal(cache.stats().occludedFallbacks, 1, 'a true-name read must fall back to get_block');
  assert.equal(server.count('get_block'), 1);
});

test('combat rays treat an occluded wall as blocked with zero get_block fallbacks', async () => {
  const server = sectionServer(() => 'occluded');
  const cache = createSectionCache({ call: server.call });
  const terrain = createTacticalTerrain(server.call, {
    readBlock: pos => cache.read(pos),
    rayReadBlock: pos => cache.read(pos, { allowOccluded: true }),
  });
  assert.equal(await terrain.line([0, 10, 0], [8, 10, 0]), 'blocked');
  assert.equal(await terrain.arrowCover([0, 10, 0], [8, 10, 0]), 'blocked');
  assert.equal(cache.stats().occludedFallbacks, 0);
  assert.equal(server.count('get_block'), 0);
});
