// 死亡掉落回收策略：决定一次死亡后是否值得跑回掉落点。
// 掉落物 5 分钟消失；判定用曼哈顿距离，跨维度时按最近的传送门拆成两段估算。
import { pickupName } from './plan-work.js';

const destructiveDeath = /\b(?:lava|fire|flame|flames|burned|burnt|void)\b/i;
const normal = value => value == null ? null : String(value).replace(/^minecraft:/, '');
const position = value => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite)
  ? value.map(Number) : null;

export const DEATH_DROP_MAX_DISTANCE = 240;
// A tool-bearing pile is the difference between respawning with and without the run: give it a
// 420 s effective TTL instead of the generic 240 s.
export const DEATH_DROP_TOOL_TTL_MS = 420000;
const TOOL_ITEM = /^(?:.*_(?:pickaxe|sword|axe|shovel|hoe|helmet|chestplate|leggings|boots)|shield|bow|crossbow)$/;
export const DEATH_DROP_TTL_MS = 240000;
export const DEATH_DROP_ROUTE = Object.freeze({ edit: 'mine', place: true, bridge: true, shallow: true,
  swim: true, ascend: true, descend: true, maxNodes: 320, checkSupply: false, maxBlockReads: 260 });
export const DEATH_DROP_PICKUP = Object.freeze({ ...DEATH_DROP_ROUTE, place: false, bridge: false });

export function manhattan(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== 3 || right.length !== 3) return Infinity;
  if (![...left, ...right].every(Number.isFinite)) return Infinity;
  return Math.abs(left[0] - right[0]) + Math.abs(left[1] - right[1]) + Math.abs(left[2] - right[2]);
}

// 下界与主世界坐标 8:1 对应；末地没有这类坐标链接，不做跨维度估算。
function linkedPortal(portal, from, to) {
  if (from === 'overworld' && to === 'the_nether') return [portal[0] / 8, portal[1], portal[2] / 8];
  if (from === 'the_nether' && to === 'overworld') return [portal[0] * 8, portal[1], portal[2] * 8];
  return null;
}

export function estimateDropDistance({ respawn, respawnDimension, dropPos, dropDimension, portal = null }) {
  const from = normal(respawnDimension);
  const to = normal(dropDimension);
  if (!from || !to) return null;
  const direct = manhattan(respawn, dropPos);
  if (from === to) return { distance: direct, legs: [direct], viaPortal: false };
  if (!portal) return null;
  const linked = linkedPortal(portal, from, to);
  if (!linked) return null;
  const legs = [manhattan(respawn, portal), manhattan(linked, dropPos)];
  return { distance: legs[0] + legs[1], legs, viaPortal: true, linkedPortal: linked };
}

export function planDeathDropRecovery(lastDeath, { deathDimension = null } = {}) {
  if (!lastDeath || typeof lastDeath !== 'object') return { action: 'skip', reason: 'no_death_record' };
  const cause = typeof lastDeath.cause === 'string' ? lastDeath.cause : '';
  if (destructiveDeath.test(cause)) return { action: 'skip', reason: 'destructive_death', cause };
  const pos = position(lastDeath.dropped_items_at) ?? position(lastDeath.pos);
  if (!pos) return { action: 'skip', reason: 'death_position_unavailable', cause };
  return { action: 'recover', pos, cause: cause || null, dimension: normal(deathDimension) };
}

const SITE_DATA_KEYS = ['id', 'pos', 'dimension', 'cause', 'at', 'items', 'failures', 'zeroProgressFailures',
  'bestDistance', 'lastProgressAt', 'nextAttemptAt', 'arrived', 'phase', 'crossed', 'originDimension',
  'portal', 'portalFor', 'picked', 'stuck', 'defer', 'route'];

export function createDropSite(plan, { at, id, route = null, items = null }) {
  return { id, pos: [...plan.pos], dimension: plan.dimension ?? null, cause: plan.cause ?? null, at,
    items: items ? { ...items } : null,
    failures: 0, zeroProgressFailures: 0, bestDistance: Infinity, lastProgressAt: at, nextAttemptAt: 0,
    arrived: false, phase: 'approach', crossed: false, originDimension: null, portal: null, portalFor: null,
    picked: 0, stuck: 0, defer: null, ignored: new Set(), skippedWaypoints: new Set(),
    route: route ?? { stands: [], dugCells: [] } };
}

// 实体 id 在重启后可能变化，故 ignored 不入档。
export function snapshotDeathDrops(sites) {
  return { schema: 1, sites: sites.map(site => {
    const data = {};
    for (const key of SITE_DATA_KEYS) data[key] = structuredClone(site[key] ?? null);
    return data;
  }) };
}

export function restoreDeathDrops(data) {
  if (data == null) return [];
  if (data.schema !== 1 || !Array.isArray(data.sites)) throw new Error('invalid_death_drops_snapshot');
  return data.sites.map(saved => {
    const site = createDropSite({ pos: saved.pos, dimension: saved.dimension, cause: saved.cause },
      { at: saved.at, id: saved.id });
    for (const key of SITE_DATA_KEYS) if (saved[key] !== undefined) site[key] = structuredClone(saved[key]);
    // JSON.stringify(Infinity) === null，恢复时必须修回，否则 bestDistance 比较失效。
    site.bestDistance = Number.isFinite(saved.bestDistance) ? saved.bestDistance : Infinity;
    site.ignored = new Set();
    // 已消费航点与实体 id 一样只是本进程的推进状态，不入快照。
    site.skippedWaypoints = new Set();
    return site;
  });
}

export function siteTtlMs(site) {
  return Object.entries(site?.items ?? {}).some(([item, count]) => count > 0 && TOOL_ITEM.test(item))
    ? Math.max(DEATH_DROP_TTL_MS, DEATH_DROP_TOOL_TTL_MS) : DEATH_DROP_TTL_MS;
}
export function siteExpired(site, now) { return now - site.at > siteTtlMs(site); }

export function pickDropSite(sites, { now, pos, dimension }) {
  const live = sites.filter(site => !siteExpired(site, now) && !site.defer);
  if (!live.length) return null;
  const sameDimension = live.filter(site => !site.dimension || !dimension || site.dimension === dimension);
  const pool = sameDimension.length ? sameDimension : live;
  return pool.map(site => ({ site, cost: manhattan(pos, site.pos) }))
    .sort((left, right) => left.cost - right.cost || right.site.at - left.site.at)[0].site;
}

// Night policy for a drop site: a surface site is given up for the night (the 240 s TTL decides
// when it disappears; night is far longer than the TTL, so deferring it is pointless). An
// underground site stays eligible only along a confirmed roofed route. Daytime keeps 240 blocks.
export function dropSiteDecision({ site, pos, night = false, roofed = true, routeRoofed = true,
  arrived = false } = {}) {
  const distance = manhattan(pos, site.pos);
  if (arrived) return { dispatch: true, reason: null, distance };
  if (distance > DEATH_DROP_MAX_DISTANCE) return { dispatch: false, reason: 'too_far', distance };
  if (!night) return { dispatch: true, reason: null, distance };
  if (!roofed) return { dispatch: false, reason: 'night_surface', distance };
  if (!routeRoofed) return { dispatch: false, reason: 'night_surface_route', distance };
  return { dispatch: true, reason: null, distance };
}

// 死亡瞬间捕获几何记忆：站过的落脚点（有序）+ 自己挖过的方块（永久世界改动）。
export function captureRoute({ safePositions = [], crumbs = [], dugCells = [], dimension, dropPos }) {
  const stands = [];
  for (const pos of [...safePositions, ...crumbs]) {
    if (!Array.isArray(pos) || pos.length !== 3 || !pos.every(Number.isFinite)) continue;
    if (stands.some(entry => manhattan(entry.pos, pos) < 0.5)) continue;
    stands.push({ dimension, pos: [...pos] });
  }
  return { stands: stands.slice(-48),
    dugCells: dugCells.filter(cell => cell.dimension === dimension && manhattan(cell.pos, dropPos) <= 24)
      .map(cell => [...cell.pos]).slice(-64) };
}

// 航点键只用于本进程的去重：半格精度足以区分相邻落脚点。
export const waypointKey = pos => pos.map(n => Math.round(n * 2) / 2).join(',');

// 只取「比现在更靠近掉落点、且不已经在脚下或消费过」的落脚点，由远及近回放。
export function routeWaypoints(site, { pos, dimension, limit = 4, minDistance = 2.5, skip = null } = {}) {
  const here = manhattan(pos, site.pos);
  const skipped = skip ?? site.skippedWaypoints ?? null;
  return (site.route?.stands ?? [])
    .filter(stand => stand.dimension === dimension && manhattan(stand.pos, site.pos) < here - 1)
    // smartMoveTo(..., { range: 2 }) reports "arrived" for a waypoint already in reach: walking
    // to it again burns the attempt budget without moving a single step.
    .filter(stand => manhattan(stand.pos, pos) > minDistance)
    .filter(stand => !skipped?.has(waypointKey(stand.pos)))
    .sort((left, right) => manhattan(right.pos, site.pos) - manhattan(left.pos, site.pos))
    .slice(0, limit).map(stand => [...stand.pos]);
}

// 返回 true 表示「已换过参数仍连续零进展」，调用方据此 defer 或放弃。
export function noteSiteOutcome(site, outcome, { now, distance, targetKind = null }) {
  const stalledWaypoint = targetKind === 'waypoint' && outcome.status === 'arrived';
  const terminal = ['path_not_found', 'search_exhausted', 'stalled', 'missing_material',
    'deadline', 'request_timeout'].includes(outcome.status) || stalledWaypoint;
  const progressed = Boolean(outcome.progressed) || distance < site.bestDistance - 0.5;
  if (progressed) {
    site.bestDistance = Math.min(site.bestDistance, distance);
    site.lastProgressAt = now;
    site.zeroProgressFailures = 0;
    site.nextAttemptAt = now + 200;
    return false;
  }
  // Reaching a waypoint without getting any closer to the drop is a zero-progress turn; counting
  // it as a failure is what stops an in-place waypoint from being re-selected forever.
  if (!terminal) return false;
  site.failures++;
  site.zeroProgressFailures++;
  site.nextAttemptAt = now + 1000 * site.zeroProgressFailures;
  return site.zeroProgressFailures >= 3;
}

export function shouldDeferForPickaxe(site, { pos, pickaxe }) {
  // The pile that holds the pickaxe must never wait for a pickaxe: trial 1 of run d4e42cdb died
  // with a diamond pickaxe, respawned above the site, and the deferral then locked it out for
  // 49.6 minutes because resuming required the very tool lying in the pile.
  const carriesPickaxe = Object.entries(site?.items ?? {})
    .some(([item, count]) => count > 0 && /_pickaxe$/.test(item));
  if (carriesPickaxe) return false;
  return pos[1] - site.pos[1] >= 3 && (!pickaxe || pickaxe.startsWith('wooden_'));
}

export function resumeDeferredSites(sites, { pickaxe }) {
  if (!pickaxe || pickaxe.startsWith('wooden_')) return [];
  const resumed = sites.filter(site => site.defer?.reason === 'needs_pickaxe');
  for (const site of resumed) { site.defer = null; site.failures = 0; site.zeroProgressFailures = 0; site.nextAttemptAt = 0; }
  return resumed;
}
// Tools and gear are the reason a body runs back to a death site; common drops only ride along.
export const DROP_SCAN_CAP = 40;
const GEAR_ITEM = /^(?:.*_(?:pickaxe|sword|axe|shovel|hoe|helmet|chestplate|leggings|boots)|shield|bow|crossbow)$/;
const DROP_SUPPLY = /_(?:ingot|diamond|stick|planks|log|stem|string|cobblestone|coal)$/;

export function missingGearItems(siteItems, inventory = {}) {
  return Object.entries(siteItems ?? {})
    .filter(([item, count]) => count > 0 && GEAR_ITEM.test(item) && (inventory[item] ?? 0) < count)
    .map(([item]) => item);
}

// Rank scanned drops: missing key gear first, its ingredients/supplies next, everything else
// last; within one class the nearest entity wins. `present` keeps the scan order for equal
// distances (the server already returns near-to-far).
export function rankDropEntities(entities, { siteItems = null, inventory = {}, pos = null } = {}) {
  const missing = new Set(missingGearItems(siteItems, inventory));
  return (entities ?? []).filter(entity => pickupName(entity)).map(entity => {
    const item = pickupName(entity);
    return {
      entity,
      item,
      rank: missing.has(item) ? 0 : missing.size && DROP_SUPPLY.test(item) ? 1 : 2,
      distance: pos && entity.pos ? manhattan(pos, entity.pos) : Infinity,
    };
  }).sort((left, right) => left.rank - right.rank || left.distance - right.distance);
}