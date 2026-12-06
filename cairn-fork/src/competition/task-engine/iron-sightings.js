const CARDINAL = Object.freeze([['north', 0, -1], ['east', 1, 0], ['south', 0, 1], ['west', -1, 0]]);
export const ORE_BLOCKS = Object.freeze(['iron_ore', 'deepslate_iron_ore', 'coal_ore',
  'deepslate_coal_ore', 'copper_ore', 'deepslate_copper_ore', 'diamond_ore', 'deepslate_diamond_ore',
  'lapis_ore', 'deepslate_lapis_ore', 'redstone_ore', 'deepslate_redstone_ore',
  'gold_ore', 'deepslate_gold_ore']);
// A shallow copper vein can fill the 128-hit reply and starve the useful common ores, so the
// common radar keeps only iron and coal; copper is queried explicitly when it is the goal.
export const COMMON_ORE_BLOCKS = Object.freeze(['iron_ore', 'deepslate_iron_ore',
  'coal_ore', 'deepslate_coal_ore']);
// Rare deep ores sit on their own grid: mixing them into the common 72 m query let the 128-hit
// reply cap erase every diamond before it was ever recorded.
export const RARE_ORE_BLOCKS = Object.freeze(['diamond_ore', 'deepslate_diamond_ore',
  'gold_ore', 'deepslate_gold_ore', 'lapis_ore', 'deepslate_lapis_ore',
  'redstone_ore', 'deepslate_redstone_ore']);
export const RARE_ORE_SIGHT_RADIUS = 104;
const ORE_ITEMS = Object.freeze({
  iron_ore: 'raw_iron', deepslate_iron_ore: 'raw_iron',
  coal_ore: 'coal', deepslate_coal_ore: 'coal',
  copper_ore: 'raw_copper', deepslate_copper_ore: 'raw_copper',
  diamond_ore: 'diamond', deepslate_diamond_ore: 'diamond',
  lapis_ore: 'lapis_lazuli', deepslate_lapis_ore: 'lapis_lazuli',
  redstone_ore: 'redstone', deepslate_redstone_ore: 'redstone',
  gold_ore: 'raw_gold', deepslate_gold_ore: 'raw_gold',
});
const bare = name => String(name ?? '').replace(/^minecraft:/, '');
export function oreItemForBlock(name) {
  return ORE_ITEMS[bare(name)] ?? null;
}
const sightingItem = entry => oreItemForBlock(entry?.name);
export const IRON_SIGHT_RADIUS = 72;
export const IRON_SIGHT_TTL_MS = 360000;
const RARE_SIGHT_ITEMS = new Set(['diamond', 'raw_gold', 'redstone', 'lapis_lazuli']);
const SIGHT_LIMITS = Object.freeze({
  rare: { maxDrop: RARE_ORE_SIGHT_RADIUS, maxHorizontal: 80 },
  common: { maxDrop: IRON_SIGHT_RADIUS, maxHorizontal: 64 },
  other: { maxDrop: 60, maxHorizontal: 48 },
});

export function isRareOreBlock(name) {
  return RARE_ORE_BLOCKS.includes(bare(name));
}

export function pickOreSighting(sightings, { pos, dimension, now = Date.now(), ttlMs = IRON_SIGHT_TTL_MS,
  maxDrop, minDrop = 8, maxHorizontal, item = null } = {}) {
  // `find_blocks` filters by a 3D sphere (session.js), so the drop and horizontal bounds are
  // calibrated to the radar radius: Y=16 searching Y=-54 at 60 m horizontal is 92.2 m 3D.
  const limits = SIGHT_LIMITS[RARE_SIGHT_ITEMS.has(item) ? 'rare'
    : item === 'raw_iron' || item === 'coal' ? 'common' : 'other'];
  const dropLimit = maxDrop ?? limits.maxDrop;
  const horizontalLimit = maxHorizontal ?? limits.maxHorizontal;
  const scored = [];
  for (const entry of sightings ?? []) {
    if (!entry || entry.dimension !== dimension || !Array.isArray(entry.pos) || entry.pos.length !== 3) continue;
    if (!Number.isFinite(entry.at) || now - entry.at > ttlMs) continue;
    if ((entry.blockedUntil ?? 0) > now) continue;
    if (item && sightingItem(entry) !== item) continue;
    const drop = pos[1] - entry.pos[1];
    const horizontal = Math.hypot(entry.pos[0] - pos[0], entry.pos[2] - pos[2]);
    if (drop < minDrop || drop > dropLimit || horizontal > horizontalLimit) continue;
    scored.push({ ...entry, drop, horizontal, rank: (horizontal + drop / 2) / 256 });
  }
  scored.sort((left, right) => left.rank - right.rank);
  return scored[0] ?? null;
}

export function pickIronSighting(sightings, options = {}) {
  return pickOreSighting(sightings, { ...options, item: 'raw_iron' });
}

export function cardinalToward(from, to) {
  const dx = to[0] - from[0];
  const dz = to[2] - from[2];
  if (Math.abs(dx) >= Math.abs(dz)) return dx >= 0 ? 'east' : 'west';
  return dz >= 0 ? 'south' : 'north';
}

// Branch descent directions sorted by the horizontal distance the step leaves to the target.
// Without a target the historic ironDirections rotation is kept so blind branches behave as before.
const DESCEND_FALLBACK = [0, 3, 1, 2];
export function descendDirectionsToward(from, target, fallbackHeading = 'north') {
  const first = CARDINAL.findIndex(([name]) => name === fallbackHeading);
  const rotated = first < 0 ? CARDINAL : DESCEND_FALLBACK.map(turn => CARDINAL[(first + turn) % CARDINAL.length]);
  if (!Array.isArray(from) || from.length !== 3 || !from.every(Number.isFinite)) return rotated;
  if (!Array.isArray(target) || target.length !== 3 || !target.every(Number.isFinite)) return rotated;
  const cardinalIndex = new Map(CARDINAL.map(([name], index) => [name, index]));
  const rank = ([name, dx, dz]) => [
    Math.hypot(target[0] - (from[0] + dx), target[2] - (from[2] + dz)),
    name === fallbackHeading ? -1 : cardinalIndex.get(name),
  ];
  return [...CARDINAL].sort((left, right) => {
    const [leftDistance, leftOrder] = rank(left);
    const [rightDistance, rightOrder] = rank(right);
    return leftDistance - rightDistance || leftOrder - rightOrder;
  });
}

// A same-level ore the branch can take over without a new expedition: close, fresh, unblocked.
export function pickNearbyLevelOreSighting(sightings, { pos, dimension, now = Date.now(),
  ttlMs = IRON_SIGHT_TTL_MS, maxDy = 2, maxHorizontal = 12, currentTarget = null, item = null,
  skip = () => false } = {}) {
  let best = null;
  let bestHorizontal = Infinity;
  for (const entry of sightings ?? []) {
    if (!entry || entry.dimension !== dimension || !Array.isArray(entry.pos) || entry.pos.length !== 3) continue;
    if (!sightingItem(entry)) continue;
    if (item && sightingItem(entry) !== item) continue;
    if (!Number.isFinite(entry.at) || now - entry.at > ttlMs) continue;
    if ((entry.blockedUntil ?? 0) > now) continue;
    if (Math.abs(entry.pos[1] - pos[1]) > maxDy) continue;
    if (skip(entry)) continue;
    const horizontal = Math.hypot(entry.pos[0] - pos[0], entry.pos[2] - pos[2]);
    if (horizontal > maxHorizontal || horizontal >= bestHorizontal) continue;
    best = { ...entry, horizontal };
    bestHorizontal = horizontal;
  }
  if (!best) return null;
  if (Array.isArray(currentTarget) && currentTarget.length === 3) {
    const currentHorizontal = Math.hypot(currentTarget[0] - pos[0], currentTarget[2] - pos[2]);
    if (best.horizontal + 0.5 >= currentHorizontal) return null;
  }
  return best;
}

export function pickNearbyLevelIronSighting(sightings, options = {}) {
  return pickNearbyLevelOreSighting(sightings, { ...options, item: 'raw_iron' });
}