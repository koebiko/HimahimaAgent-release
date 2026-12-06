import assert from 'node:assert/strict';
import test from 'node:test';

const load = () => import('../../src/competition/task-engine/death-recovery.js');
const loadPolicy = load;

test('drop site snapshot round-trips without entity ids', async () => {
  const { createDropSite, snapshotDeathDrops, restoreDeathDrops } = await load();
  const site = createDropSite({ pos: [4, 63, 2], dimension: 'overworld', cause: 'fall' },
    { at: 1000, id: 1, route: { stands: [{ dimension: 'overworld', pos: [0.5, 64, 0.5] }], dugCells: [[4, 62, 2]] } });
  site.picked = 2;
  site.ignored.add(77);
  const restored = restoreDeathDrops(JSON.parse(JSON.stringify(snapshotDeathDrops([site]))));
  assert.equal(restored.length, 1);
  assert.deepEqual(restored[0].pos, [4, 63, 2]);
  assert.equal(restored[0].at, 1000);
  assert.equal(restored[0].picked, 2);
  assert.deepEqual(restored[0].route.stands, [{ dimension: 'overworld', pos: [0.5, 64, 0.5] }]);
  assert.deepEqual(restored[0].route.dugCells, [[4, 62, 2]]);
  assert.equal(restored[0].ignored.size, 0, 'entity ids must not survive a restart');
  assert.equal(restored[0].bestDistance, Infinity, 'JSON turns Infinity into null; restore must repair it');
});

test('restore rejects a malformed snapshot and accepts absence', async () => {
  const { restoreDeathDrops } = await load();
  assert.deepEqual(restoreDeathDrops(null), []);
  assert.throws(() => restoreDeathDrops({ schema: 2, sites: [] }), /invalid_death_drops_snapshot/);
});

test('expired sites are dropped and the nearest live site wins', async () => {
  const { createDropSite, pickDropSite, siteExpired, DEATH_DROP_TTL_MS } = await load();
  const now = DEATH_DROP_TTL_MS + 5000;
  const old = createDropSite({ pos: [1, 64, 1], dimension: 'overworld' }, { at: 0, id: 1 });
  const far = createDropSite({ pos: [40, 64, 40], dimension: 'overworld' }, { at: now, id: 2 });
  const near = createDropSite({ pos: [3, 64, 3], dimension: 'overworld' }, { at: now, id: 3 });
  assert.equal(siteExpired(old, now), true);
  const picked = pickDropSite([old, far, near], { now, pos: [0.5, 64, 0.5], dimension: 'overworld' });
  assert.equal(picked.id, 3);
});

test('deferred sites are skipped until cleared', async () => {
  const { createDropSite, pickDropSite } = await load();
  const deferred = createDropSite({ pos: [3, 60, 3], dimension: 'overworld' }, { at: 1000, id: 1 });
  deferred.defer = { reason: 'needs_pickaxe' };
  assert.equal(pickDropSite([deferred], { now: 1000, pos: [0.5, 64, 0.5], dimension: 'overworld' }), null);
  deferred.defer = null;
  assert.equal(pickDropSite([deferred], { now: 1000, pos: [0.5, 64, 0.5], dimension: 'overworld' }).id, 1);
});

test('captureRoute dedupes stands and keeps nearby dug cells', async () => {
  const { captureRoute } = await load();
  const route = captureRoute({
    safePositions: [[0.5, 82, 0.5], [0.5, 82, 0.5], [-4.5, 74, -2.5]],
    crumbs: [[-8.5, 63, -4.5]],
    dugCells: [{ dimension: 'overworld', pos: [-8, 62, -4] }, { dimension: 'overworld', pos: [200, 62, 200] },
      { dimension: 'the_nether', pos: [-8, 62, -4] }],
    dimension: 'overworld', dropPos: [-8.5, 63, -4.5],
  });
  assert.deepEqual(route.stands.map(entry => entry.pos), [[0.5, 82, 0.5], [-4.5, 74, -2.5], [-8.5, 63, -4.5]]);
  assert.deepEqual(route.dugCells, [[-8, 62, -4]]);
});

test('routeWaypoints walks from far to near and skips stands behind us', async () => {
  const { createDropSite, routeWaypoints } = await load();
  const site = createDropSite({ pos: [-8.5, 63, -4.5], dimension: 'overworld' }, { at: 0, id: 1,
    route: { stands: [
      { dimension: 'overworld', pos: [0.5, 82, 0.5] },
      { dimension: 'overworld', pos: [-4.5, 74, -2.5] },
      { dimension: 'overworld', pos: [-8.5, 65, -4.5] },
      { dimension: 'the_nether', pos: [-8.5, 63, -4.5] }], dugCells: [] } });
  const waypoints = routeWaypoints(site, { pos: [-2.5, 78, -1.5], dimension: 'overworld', limit: 2 });
  assert.deepEqual(waypoints, [[-4.5, 74, -2.5], [-8.5, 65, -4.5]]);
});

test('progress resets the zero-progress counter; identical failures accumulate', async () => {
  const { createDropSite, noteSiteOutcome } = await load();
  const site = createDropSite({ pos: [0, 60, 0], dimension: 'overworld' }, { at: 0, id: 1 });
  assert.equal(noteSiteOutcome(site, { status: 'search_exhausted', progressed: true }, { now: 100, distance: 20 }), false);
  assert.equal(site.zeroProgressFailures, 0);
  assert.equal(site.bestDistance, 20);
  assert.equal(noteSiteOutcome(site, { status: 'search_exhausted' }, { now: 200, distance: 20 }), false);
  assert.equal(site.zeroProgressFailures, 1);
  assert.equal(site.nextAttemptAt, 1200);
  assert.equal(noteSiteOutcome(site, { status: 'path_not_found' }, { now: 1300, distance: 20 }), false);
  assert.equal(noteSiteOutcome(site, { status: 'path_not_found' }, { now: 2600, distance: 20 }), true);
  assert.equal(site.zeroProgressFailures, 3);
});

test('timed-out approaches accumulate zero-progress failures like a failed search', async () => {
  const { createDropSite, noteSiteOutcome } = await load();
  const site = createDropSite({ pos: [0, 60, 0], dimension: 'overworld' }, { at: 0, id: 1 });
  site.bestDistance = 40;
  assert.equal(noteSiteOutcome(site, { status: 'deadline' }, { now: 100, distance: 40 }), false);
  assert.equal(site.zeroProgressFailures, 1);
  assert.equal(noteSiteOutcome(site, { status: 'request_timeout' }, { now: 1200, distance: 40 }), false);
  assert.equal(noteSiteOutcome(site, { status: 'deadline' }, { now: 3000, distance: 40 }), true);
  assert.equal(site.zeroProgressFailures, 3);
  assert.equal(noteSiteOutcome(site, { status: 'request_timeout', progressed: true }, { now: 4000, distance: 30 }), false);
  assert.equal(site.zeroProgressFailures, 0);
});

test('a deep drop needs a pickaxe before recovery is worth retrying', async () => {
  const { createDropSite, shouldDeferForPickaxe } = await load();
  const site = createDropSite({ pos: [0, 50, 0], dimension: 'overworld' }, { at: 0, id: 1 });
  assert.equal(shouldDeferForPickaxe(site, { pos: [0.5, 64, 0.5], pickaxe: null }), true);
  assert.equal(shouldDeferForPickaxe(site, { pos: [0.5, 64, 0.5], pickaxe: 'wooden_pickaxe' }), true);
  assert.equal(shouldDeferForPickaxe(site, { pos: [0.5, 64, 0.5], pickaxe: 'stone_pickaxe' }), false);
  assert.equal(shouldDeferForPickaxe(site, { pos: [0.5, 51, 0.5], pickaxe: null }), false, 'shallow drops stay walkable');
});

test('resumeDeferredSites ignores wooden pickaxes and clears the defer', async () => {
  const { createDropSite, resumeDeferredSites } = await loadPolicy();
  const site = createDropSite({ pos: [0, 50, 0], dimension: 'overworld' }, { at: 0, id: 1 });
  site.defer = { reason: 'needs_pickaxe' };
  assert.deepEqual(resumeDeferredSites([site], { pickaxe: null }), []);
  assert.deepEqual(resumeDeferredSites([site], { pickaxe: 'wooden_pickaxe' }), []);
  assert.deepEqual(resumeDeferredSites([site], { pickaxe: 'stone_pickaxe' }), [site]);
  assert.equal(site.defer, null);
});

test('routeWaypoints skips waypoints already in reach and consumed ones', async () => {
  const { createDropSite, routeWaypoints, waypointKey } = await load();
  const site = createDropSite({ pos: [-8.5, 63, -4.5], dimension: 'overworld' }, { at: 0, id: 1,
    route: { stands: [
      { dimension: 'overworld', pos: [0.5, 70, -1.5] },
      { dimension: 'overworld', pos: [-4.5, 68, -2.5] },
      { dimension: 'overworld', pos: [-6.5, 65, -3.5] }], dugCells: [] } });
  const pos = [0.5, 70, 0.5];
  assert.deepEqual(routeWaypoints(site, { pos, dimension: 'overworld' }),
    [[-4.5, 68, -2.5], [-6.5, 65, -3.5]],
    'the in-place waypoint and the stand behind us must not be selected');
  site.skippedWaypoints.add(waypointKey([-4.5, 68, -2.5]));
  assert.deepEqual(routeWaypoints(site, { pos, dimension: 'overworld' }), [[-6.5, 65, -3.5]]);
  assert.deepEqual(routeWaypoints(site, { pos, dimension: 'overworld', skip: new Set() }),
    [[-4.5, 68, -2.5], [-6.5, 65, -3.5]], 'an explicit skip set overrides the site runtime set');
});

test('a waypoint arrival without distance progress counts as a zero-progress failure', async () => {
  const { createDropSite, noteSiteOutcome } = await load();
  const site = createDropSite({ pos: [0, 60, 0], dimension: 'overworld' }, { at: 0, id: 1 });
  site.bestDistance = 30;
  assert.equal(noteSiteOutcome(site, { status: 'arrived' },
    { now: 100, distance: 30, targetKind: 'waypoint' }), false);
  assert.equal(site.zeroProgressFailures, 1);
  assert.equal(site.nextAttemptAt, 1100);
  assert.equal(noteSiteOutcome(site, { status: 'arrived' },
    { now: 1200, distance: 30, targetKind: 'waypoint' }), false);
  assert.equal(noteSiteOutcome(site, { status: 'arrived' },
    { now: 3500, distance: 30, targetKind: 'waypoint' }), true);
  assert.equal(site.zeroProgressFailures, 3);
});

test('a waypoint arrival that gets closer to the drop is progress, not a failure', async () => {
  const { createDropSite, noteSiteOutcome } = await load();
  const site = createDropSite({ pos: [0, 60, 0], dimension: 'overworld' }, { at: 0, id: 1 });
  site.bestDistance = 30;
  assert.equal(noteSiteOutcome(site, { status: 'arrived' },
    { now: 100, distance: 24, targetKind: 'waypoint' }), false);
  assert.equal(site.zeroProgressFailures, 0);
  assert.equal(site.bestDistance, 24);
});

test('night drop sites stay eligible underground, surface sites expire, and 240 blocks caps the run', async () => {
  const { createDropSite, dropSiteDecision, siteExpired, DEATH_DROP_MAX_DISTANCE } = await load();
  const site = createDropSite({ pos: [0, 60, 0], dimension: 'overworld' }, { at: 1000, id: 1 });
  // Daytime keeps the existing rule (the surface is fine).
  assert.equal(dropSiteDecision({ site, pos: [4, 64, 0] }).dispatch, true);
  // Night: a surface site is given up, an underground roofed site stays.
  assert.deepEqual(dropSiteDecision({ site, pos: [4, 64, 0], night: true, roofed: false }),
    { dispatch: false, reason: 'night_surface', distance: 8 });
  assert.equal(dropSiteDecision({ site, pos: [4, 60, 0], night: true, roofed: true }).dispatch, true);
  assert.equal(dropSiteDecision({ site, pos: [4, 60, 0], night: true, roofed: true,
    routeRoofed: false }).reason, 'night_surface_route');
  // The 240-block limit is checked for every mode, including the two observed 284/461-block deaths.
  assert.equal(dropSiteDecision({ site, pos: [284, 60, 0] }).reason, 'too_far');
  assert.equal(dropSiteDecision({ site, pos: [0, 60, 461], night: true, roofed: true }).reason, 'too_far');
  // An abandoned night site disappears on the existing TTL instead of being deferred to dawn.
  assert.equal(DEATH_DROP_MAX_DISTANCE, 240);
  assert.equal(siteExpired(site, 1000 + 240000), false);
  assert.equal(siteExpired(site, 1000 + 240001), true);
});
test('drops are ranked by missing key gear, then supplies, then common loot', async () => {
  const { rankDropEntities, missingGearItems } = await load();
  const items = name => ({ id: name.length, name: 'item', item: name, pos: [items.pos++, 64, 0] });
  items.pos = 0;
  const entities = [
    { id: 1, name: 'item', item: 'dirtx3', pos: [1, 64, 0] },
    { id: 2, name: 'item', item: 'iron_pickaxex1', pos: [8, 64, 0] },
    { id: 3, name: 'item', item: 'iron_ingotx2', pos: [3, 64, 0] },
    { id: 4, name: 'item', item: 'stone_pickaxex1', pos: [6, 64, 0] },
  ];
  const siteItems = { iron_pickaxe: 1, iron_ingot: 2, stone_pickaxe: 1 };
  assert.deepEqual(missingGearItems(siteItems, {}), ['iron_pickaxe', 'stone_pickaxe']);
  const ranked = rankDropEntities(entities, { siteItems, inventory: {}, pos: [0, 64, 0] });
  assert.deepEqual(ranked.map(entry => entry.item), ['stone_pickaxe', 'iron_pickaxe', 'iron_ingot', 'dirt']);
  assert.deepEqual(ranked.map(entry => entry.rank), [0, 0, 1, 2]);
  // A recovered pickaxe no longer leads: the remaining gear and its supplies do.
  const recovered = rankDropEntities(entities, { siteItems, inventory: { stone_pickaxe: 1 }, pos: [0, 64, 0] });
  assert.deepEqual(recovered.map(entry => entry.item), ['iron_pickaxe', 'iron_ingot', 'dirt', 'stone_pickaxe']);
});

test('a tool-bearing drop site keeps a 420 s TTL instead of the generic 240 s', async () => {
  const { createDropSite, siteExpired, siteTtlMs } = await load();
  const toolSite = createDropSite({ pos: [1, 63, 1], dimension: 'overworld' }, { at: 0, id: 1,
    items: { iron_pickaxe: 1, dirt: 3 } });
  const junkSite = createDropSite({ pos: [2, 63, 2], dimension: 'overworld' }, { at: 0, id: 2,
    items: { dirt: 8 } });
  assert.equal(siteTtlMs(toolSite), 420000);
  assert.equal(siteTtlMs(junkSite), 240000);
  assert.equal(siteExpired(toolSite, 300000), false, 'the tool site is still recoverable at 5 min');
  assert.equal(siteExpired(junkSite, 300000), true);
  assert.equal(siteExpired(toolSite, 420001), true);
});

test('a drop pile holding the pickaxe is never deferred for lacking a pickaxe', async () => {
  const { shouldDeferForPickaxe } = await load();
  const site = { pos: [10, -53, 10], items: { diamond_pickaxe: 1, cobblestone: 64 } };
  const body = { pos: [10, 62, 10], pickaxe: null };
  assert.equal(shouldDeferForPickaxe(site, body), false, 'the pile itself supplies the tool');
  // A pile without a pickaxe keeps the old deferral when the body cannot dig down to it.
  assert.equal(shouldDeferForPickaxe({ pos: [10, -53, 10], items: { dirt: 8 } }, body), true);
  assert.equal(shouldDeferForPickaxe({ pos: [10, -53, 10], items: { dirt: 8 } },
    { pos: [10, 62, 10], pickaxe: 'iron_pickaxe' }), false);
});
