import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
const loadController = () => import('../../src/competition/task-engine/async-controller.js');
const loadPolicy = () => import('../../src/competition/task-engine/death-recovery.js');

test('death drop policy skips destructive deaths and missing positions', async () => {
  const { planDeathDropRecovery } = await loadPolicy();
  const base = { pos: [4, 63, 4], dropped_items_at: [4, 63, 4], t: 1000 };
  assert.deepEqual(planDeathDropRecovery({ ...base, cause: 'A tried to swim in lava' }, { deathDimension: 'overworld' }),
    { action: 'skip', reason: 'destructive_death', cause: 'A tried to swim in lava' });
  assert.equal(planDeathDropRecovery({ ...base, pos: null, dropped_items_at: null, cause: '' }).reason,
    'death_position_unavailable');
  assert.deepEqual(planDeathDropRecovery({ ...base, cause: 'A was shot by Skeleton' }, { deathDimension: 'overworld' }),
    { action: 'recover', pos: [4, 63, 4], cause: 'A was shot by Skeleton', dimension: 'overworld' });
});

test('drop distance uses manhattan and portal legs across dimensions', async () => {
  const { estimateDropDistance, manhattan } = await loadPolicy();
  assert.equal(manhattan([0, 64, 0], [3, 60, 4]), 11);
  assert.deepEqual(estimateDropDistance({ respawn: [0, 64, 0], respawnDimension: 'overworld',
    dropPos: [4, 63, 2], dropDimension: 'overworld' }),
  { distance: 7, legs: [7], viaPortal: false });
  const nether = estimateDropDistance({ respawn: [0, 64, 0], respawnDimension: 'overworld',
    dropPos: [40, 60, 16], dropDimension: 'the_nether', portal: [80, 64, 0] });
  assert.equal(nether.viaPortal, true);
  assert.deepEqual(nether.linkedPortal, [10, 64, 0]);
  assert.deepEqual(nether.legs, [80, 50]);
  assert.equal(nether.distance, 130);
  assert.equal(estimateDropDistance({ respawn: [0, 64, 0], respawnDimension: 'overworld',
    dropPos: [4, 63, 2], dropDimension: 'the_end', portal: [80, 64, 0] }), null);
});

function deathFixture({ deathPos, deathDimension = 'overworld', drops = [], deadUntil = 20, spawn = [0.5, 64, 0.5],
  portals = {}, blocks = {}, unsupported = new Set(), initialInventory = { stone_pickaxe: 1 } }) {
  const status = { alive: true, ready: true, busy: null, pos: [...spawn], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20 };
  const lastDeath = { pos: [...deathPos], dropped_items_at: [...deathPos], t: 1740000000000,
    cause: 'Skill_Agent was shot by Skeleton' };
  const traces = [];
  const moves = [];
  const inventory = { ...initialInventory };
  const remaining = drops.map((drop, index) => ({ id: index + 10, item: drop.item, pos: drop.pos, count: drop.count ?? 1 }));
  let statusCalls = 0;
  let respawned = false;
  let deathEventSent = false;
  const portalAt = dimension => portals[dimension] ?? null;
  const client = { async call(route, body = {}) {
    if (route === 'status') {
      statusCalls++;
      if (statusCalls > 6 && statusCalls <= deadUntil) {
        return { ...status, alive: false, health: 0, dimension: deathDimension, pos: [...deathPos], last_death: lastDeath };
      }
      if (!respawned) {
        respawned = true;
        status.pos = [...spawn];
        status.dimension = 'overworld';
      }
      return { ...status, last_death: lastDeath };
    }
    if (route === 'inventory') {
      return { items: Object.entries(inventory).filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })) };
    }
    if (route === 'events') {
      const events = [];
      if (statusCalls > 6 && deadUntil > 0) deathEventSent = true;
      if (deathEventSent) events.push({ seq: 1, type: 'death', ...lastDeath });
      const since = Number(body.since) || 0;
      return { events: events.filter(event => event.seq > since), last_seq: deathEventSent ? 1 : 0 };
    }
    if (route === 'get_entities') {
      if (!(body.types ?? []).includes('item')) return { entities: [] };
      return { entities: remaining.map(item => ({ id: item.id, type: 'object', name: 'item',
        item: `${item.item}x${item.count}`, pos: item.pos, dist: 0 })) };
    }
    if (route === 'find_blocks') {
      const portal = portalAt(status.dimension);
      return { blocks: portal ? [{ name: 'nether_portal', pos: portal }] : [] };
    }
    if (route === 'move_to') {
      if (unsupported.has(`${Math.floor(body.x)},${Math.round(body.y)},${Math.floor(body.z)}`)) return {};
      moves.push({ range: body.range, pos: [body.x, body.y, body.z] });
      const portal = portalAt(status.dimension);
      status.pos = [body.x, body.y, body.z];
      if (portal && body.range <= 1.5 && Math.hypot(portal[0] - body.x, portal[2] - body.z) <= 1.5) {
        const target = portals[status.dimension === 'overworld' ? 'the_nether' : 'overworld'];
        status.dimension = status.dimension === 'overworld' ? 'the_nether' : 'overworld';
        status.pos = target ? [...target] : [0.5, 64, 0.5];
        return {};
      }
      if (body.range <= 0.6) {
        for (const item of [...remaining]) {
          if (Math.hypot(item.pos[0] - body.x, item.pos[2] - body.z) <= 0.9) {
            remaining.splice(remaining.indexOf(item), 1);
            inventory[item.item] = (inventory[item.item] ?? 0) + item.count;
          }
        }
      }
      return {};
    }
    if (route === 'get_block') return { name: blocks[body.pos.join(',')] ?? 'air' };
    if (['stop', 'posture', 'chat'].includes(route)) return {};
    throw new Error(`Unexpected ${route}`);
  } };
  const run = (signal, directory = null) => runAsync(signal, client, traces, directory);
  return { client, traces, moves, remaining, inventory, run };
}

async function runAsync(signal, client, traces, directory = null) {
  const { runAsyncAchievementController } = await loadController();
  return runAsyncAchievementController({
    client,
    task: { target: { item: 'iron_pickaxe', quantity: 1 }, goal: {}, initialMethod: 'surface_gather' },
    scope: { worldId: 'death-drops-test', sessionId: 'player' },
    signal,
    budget: { deadlineAt: Date.now() + 9000 },
    jev: {},
    directory,
    trace: (event, data) => traces.push([event, data]),
  });
}

function repeatedDeathFixture({ spawn = [0.5, 64, 0.5], positions = [[6.5, 63, 0.5], [4.5, 63, 0.5]] }) {
  const status = { alive: true, ready: true, busy: null, pos: [...spawn], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20 };
  const inventory = { wooden_pickaxe: 1 };
  const traces = [];
  const startedAt = Date.now();
  // The controller's first refresh must observe the inventory before the death window opens:
  // module evaluation alone takes ~0.8 s on a cold test process, so the old 400 ms window
  // could start on the very first status call and lose the carrying pickaxe.
  const windows = [[1200, 2000], [3200, 4400]];
  let eventSeq = 0;
  let eventIndex = -1;
  const deathOf = (pos, index) => ({ pos: [...pos], dropped_items_at: [...pos], t: 1740000000000 + index,
    cause: 'Skill_Agent was shot by Skeleton' });
  const client = { async call(route, body = {}) {
    if (route === 'status') {
      const elapsed = Date.now() - startedAt;
      const index = windows.findIndex(([from, to]) => elapsed >= from && elapsed <= to);
      if (index >= 0) {
        if (inventory.wooden_pickaxe) inventory.wooden_pickaxe = 0;
        return { ...status, alive: false, health: 0, pos: [...positions[index]], last_death: deathOf(positions[index], index) };
      }
      return { ...status };
    }
    if (route === 'inventory') return { items: Object.entries(inventory)
      .filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })) };
    if (route === 'events') {
      const elapsed = Date.now() - startedAt;
      const index = windows.findIndex(([from]) => elapsed >= from);
      if (index > eventIndex) {
        eventIndex = index;
        eventSeq = index + 1;
      }
      const since = Number(body.since) || 0;
      const events = eventIndex >= 0 && eventSeq > since
        ? [{ seq: eventSeq, type: 'death', ...deathOf(positions[eventIndex], eventIndex) }] : [];
      return { events, last_seq: eventSeq };
    }
    if (route === 'get_entities') return { entities: [] };
    if (route === 'find_blocks') return { blocks: [] };
    if (route === 'get_block') return { name: body.pos[1] < 63 ? 'stone' : 'air' };
    if (route === 'move_to') { status.pos = [body.x, body.y, body.z]; return {}; }
    if (route === 'control') { status.pos = [status.pos[0] + 1, status.pos[1], status.pos[2]]; return {}; }
    if (['stop', 'posture', 'chat'].includes(route)) return {};
    throw new Error(`Unexpected ${route}`);
  } };
  return { client, traces, inventory, run: signal => runAsync(signal, client, traces) };
}



test('a replayed death event does not hand off twice after respawn', async () => {
  const fixture = deathFixture({ deathPos: [500, 63, 0.5], deadUntil: 14 });
  await fixture.run(AbortSignal.timeout(6000));
  const handoffs = fixture.traces.filter(([event, data]) => event === 'threat_detected' && data.reason === 'death');
  assert.equal(handoffs.length, 1, `expected one death handoff, got ${handoffs.length}`);
  // 掉落点 500 格外，只允许计划后被距离检查放弃，不能真的走过去。
  assert.ok(fixture.traces.some(([event, data]) => event === 'death_drops_done' && data.reason === 'too_far'),
    `expected too_far skip, got ${fixture.traces.map(([event]) => event).join(',')}`);
  assert.equal(fixture.traces.some(([event]) => event === 'death_drops_arrived'), false);
  assert.equal(fixture.traces.some(([event]) => event === 'death_drops_pickup'), false);
});

test('hasSurvivalItem ignores empty and junk-only drops but keeps legacy snapshots', async () => {
  const { hasSurvivalItem } = await loadController();
  assert.equal(hasSurvivalItem(null), true);
  assert.equal(hasSurvivalItem(undefined), true);
  assert.equal(hasSurvivalItem({}), false);
  assert.equal(hasSurvivalItem({ sand: 24, rotten_flesh: 4 }), false);
  assert.equal(hasSurvivalItem({ wooden_pickaxe: 1, sand: 24 }), true);
  assert.equal(hasSurvivalItem({ stone_sword: 0 }), false);
});

test('a second death never reuses the first consumed inventory snapshot', async () => {
  const fixture = repeatedDeathFixture({});
  await fixture.run(AbortSignal.timeout(6500));
  const plans = fixture.traces.filter(([event]) => event === 'death_drops_planned').map(([, data]) => data);
  const types = fixture.traces.map(([event, data]) => `${event}:${data?.reason ?? ''}`);
  assert.ok(plans.length >= 2, `expected a second death plan, got ${types.join(',')}`);
  assert.equal(plans[0].items, 1, 'the first death carries the pickaxe');
  assert.ok(plans.slice(1).every(plan => plan.items === 0),
    `later deaths reused an old inventory: ${JSON.stringify(plans)}`);
  assert.equal(fixture.traces.some(([event, data]) =>
    event === 'death_drops_site_selected' && data.siteId !== plans[0].siteId), false,
    'an empty later site must not preempt the demand graph');
  // The carrying site no longer counts as cleared while its pickaxe is missing: it is retried
  // and then reported as gear_unrecovered. Nothing navigates to the empty later site.
  assert.ok(fixture.traces.some(([event, data]) => event === 'death_drops_done'
    && ['cleared', 'gear_unrecovered'].includes(data.reason)),
  `expected the carrying site to finish its retry budget, got ${types.join(',')}`);
});


test('after death the controller walks to the drop point and picks up items', async () => {
  const deathPos = [6.5, 63, 0.5];
  const fixture = deathFixture({ deathPos, drops: [{ item: 'stone_pickaxe', pos: [9.5, 63, 0.5] }] });
  await fixture.run(AbortSignal.timeout(6000));
  const types = fixture.traces.map(([event]) => event);
  assert.ok(types.includes('death_drops_planned'), `expected a drop plan, got ${types.join(',')}`);
  assert.ok(types.includes('death_drops_arrived'), `expected arrival at the drops, got ${types.join(',')}`);
  assert.ok(fixture.traces.some(([event, data]) => event === 'death_drops_pickup' && data.item === 'stone_pickaxex1'),
    `expected a stone_pickaxe pickup, got ${types.join(',')}`);
  assert.ok(fixture.traces.some(([event, data]) => event === 'death_drops_done' && data.reason === 'cleared' && data.picked === 1),
    `expected cleared recovery, got ${types.join(',')}`);
  assert.equal(fixture.remaining.length, 0);
  assert.equal(fixture.inventory.stone_pickaxe, 2);
  assert.equal(fixture.traces.filter(([event, data]) => event === 'threat_detected' && data.reason === 'death').length, 1);
});

test('a cross-dimension death estimates portal legs and returns after pickup', async () => {
  const deathPos = [4.5, 64, 0.5];
  const fixture = deathFixture({ deathPos, deathDimension: 'the_nether',
    drops: [{ item: 'stone_pickaxe', pos: [7.5, 64, 0.5] }],
    portals: { overworld: [2, 64, 0], the_nether: [0, 64, 0] } });
  await fixture.run(AbortSignal.timeout(8000));
  const types = fixture.traces.map(([event]) => event);
  assert.ok(types.includes('death_drops_cross_dimension'), `expected a portal estimate, got ${types.join(',')}`);
  assert.ok(fixture.traces.some(([event, data]) => event === 'death_drops_portal' && data.to === 'the_nether'),
    `expected entry into the nether, got ${types.join(',')}`);
  assert.ok(fixture.traces.some(([event, data]) => event === 'death_drops_pickup'),
    `expected a pickup in the nether, got ${types.join(',')}`);
  assert.ok(fixture.traces.some(([event, data]) => event === 'death_drops_done' && data.reason === 'recovered_returned'),
    `expected a return to the overworld, got ${types.join(',')}`);
  assert.equal(fixture.remaining.length, 0);
  assert.equal(fixture.inventory.stone_pickaxe, 2);
});

test('a drop plan survives a restart through checkpoint.json', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'drop-site-'));
  const first = deathFixture({ deathPos: [6.5, 63, 0.5], drops: [], deadUntil: 200 });
  await first.run(AbortSignal.timeout(1500), directory);
  const saved = JSON.parse(fs.readFileSync(path.join(directory, 'checkpoint.json'), 'utf8'));
  assert.equal(saved.deathDrops.sites.length, 1, 'plan must be written immediately, not on the 15s timer');
  assert.deepEqual(saved.deathDrops.sites[0].pos, [6.5, 63, 0.5]);

  const second = deathFixture({ deathPos: [500, 63, 0.5], deadUntil: 0,
    drops: [{ item: 'stone_pickaxe', pos: [7.5, 63, 0.5] }] });
  await second.run(AbortSignal.timeout(6000), directory);
  assert.ok(second.traces.some(([event, data]) => event === 'death_drops_pickup' && data.item === 'stone_pickaxex1'),
    `restored site must be recovered, got ${second.traces.map(([event]) => event).join(',')}`);
  fs.rmSync(directory, { recursive: true, force: true });
});

test('a second death appends a site instead of overwriting the queued one', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'drop-sites-'));
  const file = path.join(directory, 'checkpoint.json');
  const first = deathFixture({ deathPos: [6.5, 63, 0.5], drops: [], deadUntil: 200 });
  await first.run(AbortSignal.timeout(1500), directory);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.deathDrops.sites.length, 1);
  assert.ok(Array.isArray(saved.deathDrops.sites[0].route.stands), 'every site carries a route object');
  // 让 1 号站点保持 defer，且第二次运行空手 ⇒ 它不会被 resume，也不会被完成。
  saved.deathDrops.sites[0].defer = { reason: 'needs_pickaxe' };
  fs.writeFileSync(file, JSON.stringify(saved));

  const second = deathFixture({ deathPos: [9.5, 63, 0.5], drops: [], initialInventory: {} });
  await second.run(AbortSignal.timeout(2500), directory);
  const planData = second.traces.filter(([event]) => event === 'death_drops_planned').map(([, data]) => data);
  assert.deepEqual(planData.map(plan => plan.siteId), [2], 'a new death must append with a fresh id, not reuse site 1');
  assert.equal(planData[0].items, 0, 'an empty respawn inventory must not inherit the earlier drop');
  assert.equal(second.traces.some(([event, data]) =>
    event === 'death_drops_site_selected' && data.siteId === 2), false,
  'an empty drop site must not preempt the demand graph');
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(after.deathDrops.sites.some(site => site.id === 1), 'the queued site must survive the new death');
  fs.rmSync(directory, { recursive: true, force: true });
});

test('navigation targets the item entity, not the excavated death cell', async () => {
  const fixture = deathFixture({ deathPos: [6.5, 63, 0.5],
    drops: [{ item: 'stone_pickaxe', pos: [8.5, 62, 0.5] }],
    blocks: { '8,61,0': 'stone', '8,62,0': 'air', '8,63,0': 'air' } });
  await fixture.run(AbortSignal.timeout(6000));
  assert.equal(fixture.moves.some(move => Math.abs(move.pos[0] - 6.5) < 0.01 && Math.abs(move.pos[1] - 63) < 0.01), false,
    `navigation must not target the excavated death cell, got ${JSON.stringify(fixture.moves)}`);
  assert.ok(fixture.moves.some(move => Math.abs(move.pos[0] - 8.5) < 0.01 && Math.abs(move.pos[1] - 62) < 0.01),
    `expected a move to the item cell, got ${JSON.stringify(fixture.moves)}`);
  assert.ok(fixture.traces.some(([event, data]) => event === 'death_drops_pickup' && data.item === 'stone_pickaxex1'),
    `expected pickup, got ${fixture.traces.map(([event]) => event).join(',')}`);
});

test('a deferred site is skipped, then resumed once a pickaxe exists', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'drop-defer-'));
  const first = deathFixture({ deathPos: [6.5, 50, 0.5], drops: [], deadUntil: 200, initialInventory: { wooden_sword: 1 } });
  await first.run(AbortSignal.timeout(1500), directory);
  const file = path.join(directory, 'checkpoint.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.deathDrops.sites[0].defer = { reason: 'needs_pickaxe' };
  fs.writeFileSync(file, JSON.stringify(saved));

  // 第二个 fixture 默认带 stone_pickaxe：sweep 必须解除 defer 并继续该站点。
  const second = deathFixture({ deathPos: [500, 63, 0.5], deadUntil: 0,
    drops: [{ item: 'stone_pickaxe', pos: [7.5, 50, 0.5] }] });
  await second.run(AbortSignal.timeout(6000), directory);
  const types = second.traces.map(([event]) => event);
  assert.ok(types.includes('death_drops_resumed'), `expected resume, got ${types.join(',')}`);
  assert.ok(types.includes('death_drops_pickup'), `expected pickup after resume, got ${types.join(',')}`);
  fs.rmSync(directory, { recursive: true, force: true });
});

test('zero-progress approach failures defer a deep site without a pickaxe', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'drop-defer-fail-'));
  const fixture = deathFixture({ deathPos: [6.5, 50, 0.5], drops: [], deadUntil: 14, initialInventory: { wooden_sword: 1 },
    unsupported: new Set(['6,50,0']) });
  await fixture.run(AbortSignal.timeout(9000), directory);
  const types = fixture.traces.map(([event]) => event);
  assert.ok(types.includes('death_drops_approach_failed'), `expected approach failures, got ${types.join(',')}`);
  assert.ok(types.includes('death_drops_deferred'), `expected defer, got ${types.join(',')}`);
  const saved = JSON.parse(fs.readFileSync(path.join(directory, 'checkpoint.json'), 'utf8'));
  assert.equal(saved.deathDrops.sites[0].defer.reason, 'needs_pickaxe');
  fs.rmSync(directory, { recursive: true, force: true });
});

test('an arrived site left far behind is not finished as cleared', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'drop-arrived-'));
  const first = deathFixture({ deathPos: [6.5, 63, 0.5], drops: [], deadUntil: 200 });
  await first.run(AbortSignal.timeout(1500), directory);
  const file = path.join(directory, 'checkpoint.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.deathDrops.sites[0].arrived = true;
  fs.writeFileSync(file, JSON.stringify(saved));

  const second = deathFixture({ deathPos: [500, 63, 0.5], deadUntil: 0, spawn: [500, 64, 0.5], drops: [] });
  await second.run(AbortSignal.timeout(3000), directory);
  assert.ok(second.traces.some(([event, data]) => event === 'death_drops_done' && data.reason === 'too_far'),
    `expected too_far, got ${second.traces.map(([event, data]) => `${event}:${data?.reason ?? ''}`).join(',')}`);
  fs.rmSync(directory, { recursive: true, force: true });
});

test('expired queued sites are swept with a trace', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'drop-expire-'));
  const first = deathFixture({ deathPos: [6.5, 63, 0.5], drops: [], deadUntil: 200 });
  await first.run(AbortSignal.timeout(1500), directory);
  const file = path.join(directory, 'checkpoint.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.deathDrops.sites[0].at = 0;
  fs.writeFileSync(file, JSON.stringify(saved));

  const second = deathFixture({ deathPos: [500, 63, 0.5], deadUntil: 0, drops: [] });
  await second.run(AbortSignal.timeout(2500), directory);
  assert.ok(second.traces.some(([event]) => event === 'death_drops_expired'),
    `expected expiry, got ${second.traces.map(([event]) => event).join(',')}`);
  const after = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(after.deathDrops.sites.length, 0);
  fs.rmSync(directory, { recursive: true, force: true });
});

test('an in-place waypoint at the respawn point is skipped instead of looping forever', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'drop-waypoint-'));
  const file = path.join(directory, 'checkpoint.json');
  const first = deathFixture({ deathPos: [70.5, 63, 0.5], drops: [], deadUntil: 200 });
  await first.run(AbortSignal.timeout(1500), directory);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.deathDrops.sites.length, 1);
  // The death site's route remembers a stand 1.5 cells from the respawn point: smartMoveTo with
  // range 2 reports "arrived" without moving, which used to re-select the same waypoint forever.
  saved.deathDrops.sites[0].route.stands = [{ dimension: 'overworld', pos: [0.5, 64, -1] }];
  fs.writeFileSync(file, JSON.stringify(saved));

  const second = deathFixture({ deathPos: [500, 63, 0.5], deadUntil: 0, drops: [],
    unsupported: new Set(['70,63,0']) });
  await second.run(AbortSignal.timeout(9000), directory);
  const types = second.traces.map(([event, data]) => `${event}:${data?.reason ?? ''}`);
  assert.equal(second.moves.some(move => move.pos.join(',') === '0.5,64,-1'), false,
    `the in-place waypoint must never be a navigation target, got ${JSON.stringify(second.moves)}`);
  assert.ok(second.traces.some(([event, data]) =>
    event === 'death_drops_approach_failed' && data.reason !== 'waypoint_arrived'),
  `expected the site approach to fail fast, got ${types.join(',')}`);
  assert.ok(second.traces.some(([event, data]) => event === 'death_drops_done' && data.reason === 'approach_failed'),
    `expected approach_failed, got ${types.join(',')}`);
  assert.ok(second.traces.filter(([event]) => event === 'death_drops_arrived').length <= 1,
    'the controller must not keep arriving at the same spot');
  fs.rmSync(directory, { recursive: true, force: true });
});