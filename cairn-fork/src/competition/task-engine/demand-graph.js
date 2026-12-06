// Demand-graph orchestration: expand the final goal through inspectWork's needs/alternatives
// and return the next executable leaf. The graph is a pure function of the current world and
// ledger knowledge; it never looks at execution history or the task stack.
import { ACQUISITION_SOURCES } from './catalog.js';
import { DEATH_DROP_TTL_MS, manhattan } from './death-recovery.js';
import { goalSatisfied, isMinedItem, parseGoal } from './plan-ledger.js';
import { inspectWork } from './plan-work.js';

const MAX_DEPTH = 8;
const MAX_PATH = 8;
const MAX_BLOCKERS = 8;
// Deterministic wood preference: the same recipe list shuffles per item, so the graph must not
// depend on catalog order to pick a plank variant. Oak is the common overworld wood.
const WOOD_ORDER = ['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove', 'cherry', 'pale_oak'];
// A recipe alternative whose only sources live in another dimension is a dead end: f13fe302
// asked for nether blackstone to craft a furnace while the agent stood on overworld cobblestone.
const NETHER_BLOCKS = ['blackstone', 'netherrack', 'soul_sand', 'soul_soil', 'basalt', 'magma_block',
  'glowstone', 'nether_quartz_ore', 'nether_gold_ore', 'ancient_debris', 'crimson_stem', 'warped_stem',
  'shroomlight', 'weeping_vines', 'twisting_vines', 'nether_wart_block', 'warped_wart_block',
  'gilded_blackstone', 'crying_obsidian'];
const END_BLOCKS = ['end_stone', 'purpur_block', 'chorus_flower', 'chorus_plant'];
const OVERWORLD_BLOCKS = ['stone', 'deepslate', 'cobblestone', 'cobbled_deepslate', 'dirt', 'grass_block',
  'sand', 'gravel', 'coal_ore', 'iron_ore', 'copper_ore', 'diamond_ore', 'raw_iron_block'];
const BLOCK_DIMENSION = new Map([
  ...NETHER_BLOCKS.map(block => [block, 'the_nether']),
  ...END_BLOCKS.map(block => [block, 'the_end']),
  ...OVERWORLD_BLOCKS.map(block => [block, 'overworld']),
]);
const bareDimension = value => String(value ?? '').replace(/^minecraft:/, '');
// Within a dimension, stone is reachable from any surface; deepslate lives below Y=0.
// A furnace built from cobblestone therefore beats one built from cobbled deepslate.
const SOURCE_DEPTH = new Map([['stone', 0], ['cobblestone', 0], ['deepslate', 1], ['cobbled_deepslate', 1]]);

function dimensionPenalty(item, dimension) {
  const sources = ACQUISITION_SOURCES[item];
  const here = bareDimension(dimension);
  if (!here || !sources?.length) return 0;
  return sources.every(source => {
    const home = BLOCK_DIMENSION.get(source.block);
    return home !== undefined && home !== here;
  }) ? 1 : 0;
}

function depthPenalty(item) {
  const sources = ACQUISITION_SOURCES[item];
  if (!sources?.length) return 0;
  return Math.min(...sources.map(source => SOURCE_DEPTH.get(source.block) ?? 0));
}

function compareRanks(left, right) {
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const delta = (left[index] ?? 0) - (right[index] ?? 0);
    if (delta) return delta;
  }
  return 0;
}

const itemOf = key => String(key).split(':')[0];
const woodOf = item => {
  const match = /^(?:stripped_)?([a-z_]+)_(?:log|planks|stem)$/.exec(item ?? '');
  return match?.[1] ?? null;
};

function heldWood(ctx) {
  if (!ctx.heldWood) {
    ctx.heldWood = new Set();
    for (const [item, count] of Object.entries(ctx.world.inventory ?? {})) {
      if (count <= 0) continue;
      const wood = woodOf(item);
      if (wood) ctx.heldWood.add(wood);
    }
  }
  return ctx.heldWood;
}

function alternativeRank(key, index, held, dimension) {
  const item = itemOf(key);
  const stripped = item.startsWith('stripped_') ? 1 : 0;
  const wood = woodOf(item);
  // Keep the species the agent already holds first so a gathered substitute is actually used.
  const heldRank = wood && held?.has(wood) ? 0 : 1;
  return [dimensionPenalty(item, dimension), depthPenalty(item), stripped, heldRank,
    wood ? WOOD_ORDER.indexOf(wood) : WOOD_ORDER.length, index];
}

function orderKeys(keys, ctx) {
  const held = heldWood(ctx);
  const dimension = ctx.world?.status?.dimension;
  return keys.map((key, index) => ({ key, rank: alternativeRank(key, index, held, dimension) }))
    .sort((left, right) => compareRanks(left.rank, right.rank))
    .map(entry => entry.key);
}

// Recipe variants arrive as sibling alternative groups; prefer the canonical wood across
// groups while preserving the catalog's group order for everything else. A group that needs
// an off-dimension block ranks after every group that can be completed here.
function orderedGroups(groups, ctx) {
  const held = heldWood(ctx);
  const dimension = ctx.world?.status?.dimension;
  return (groups ?? [])
    .map((group, index) => {
      const missing = (group ?? []).filter(key => {
        const need = parseGoal(key);
        return need && !goalSatisfied(need, ctx.world);
      });
      if (!missing.length) return null;
      const ordered = orderKeys(missing, ctx);
      const penalty = Math.max(...ordered.map(key => dimensionPenalty(itemOf(key), dimension)));
      const depth = Math.max(...ordered.map(key => depthPenalty(itemOf(key))));
      return { ordered, rank: [penalty, depth, ordered.length, ...alternativeRank(ordered[0], index, held, dimension)] };
    })
    .filter(Boolean)
    .sort((left, right) => compareRanks(left.rank, right.rank))
    .map(entry => entry.ordered);
}

function waitUntil(goal, world, ledger) {
  const dimension = world.status?.dimension;
  const stations = [...(ledger.facilities?.values?.() ?? [])]
    .filter(station => !dimension || !station.dimension || station.dimension === dimension);
  const match = stations.find(station => station.output === goal.item && station.state !== 'idle')
    ?? stations.find(station => station.state !== 'idle');
  return match?.checkAt ?? null;
}

function pickupSite(goal, ctx) {
  if (goal.kind !== 'item') return null;
  const { status } = ctx.world;
  const here = status?.pos;
  return ctx.dropSites
    .filter(site => site?.pos && !ctx.exclude.has(site.id)
      && ctx.now - (site.at ?? 0) <= DEATH_DROP_TTL_MS
      && (site.items?.[goal.item] ?? 0) > 0)
    .map(site => ({
      site,
      sameDimension: !site.dimension || !status?.dimension || site.dimension === status.dimension,
      distance: here ? manhattan(here, site.pos) : 0,
      remaining: site.items[goal.item],
    }))
    .sort((left, right) => Number(right.sameDimension) - Number(left.sameDimension)
      || left.distance - right.distance || right.remaining - left.remaining)[0]?.site ?? null;
}

const surfaceFor = (goal, ctx) => /_(?:log|stem)$/.test(goal.item ?? '')
  ? (ctx.surfaceY ?? ctx.ledger.safePositions?.[0]?.[1] ?? null) : null;

function missingKeys(work, ctx) {
  const keys = [...work.needs ?? []];
  for (const group of work.alternatives ?? []) keys.push(...group ?? []);
  return [...new Set(keys)].filter(key => {
    const need = parseGoal(key);
    return need && !goalSatisfied(need, ctx.world);
  }).slice(0, MAX_BLOCKERS);
}

function walk(goal, depth, path, ancestors, ctx) {
  if (!goal || depth > MAX_DEPTH || ancestors.has(goal.key)) return null;
  if (goalSatisfied(goal, ctx.world)) return null;
  const trajectory = [...path, goal.key].slice(-MAX_PATH);
  const nextAncestors = new Set([...ancestors, goal.key]);
  const work = inspectWork(goal, ctx.world, ctx.ledger) ?? { needs: [], alternatives: [] };
  // A burning furnace is progress in flight, not a stalled goal.
  if (work.waiting && !work.station) {
    return { goal, path: trajectory, strategy: { kind: 'wait', until: waitUntil(goal, ctx.world, ctx.ledger) } };
  }
  // A satisfied need cannot hide the station step: furnaceWork keeps needs:['furnace:1'] while a
  // furnace is already in the bag, so station is evaluated after skipping satisfied needs.
  // Equipping a crafted kit piece is free and blocks the stage completion check: do it before
  // expanding the next missing kit item, otherwise stage B's lava bucket outruns stage A's boots.
  if (work.station?.op === 'equip') return { goal, path: trajectory, strategy: { kind: 'station', station: work.station } };
  for (const key of [...new Set(work.needs ?? [])]) {
    const need = parseGoal(key);
    if (!need || goalSatisfied(need, ctx.world)) continue;
    const found = walk(need, depth + 1, trajectory, nextAncestors, ctx);
    if (found) return found;
  }
  for (const group of orderedGroups(work.alternatives, ctx)) {
    for (const key of group) {
      const need = parseGoal(key);
      if (!need) continue;
      const found = walk(need, depth + 1, trajectory, nextAncestors, ctx);
      if (found) return found;
    }
  }
  if (work.station) return { goal, path: trajectory, strategy: { kind: 'station', station: work.station } };
  // A lost demanded item is cheaper to collect than to mine/craft again.
  const site = pickupSite(goal, ctx);
  if (site) return { goal, path: trajectory, strategy: { kind: 'pickup', site } };
  const blocks = work.blocks?.length ? work.blocks : (ACQUISITION_SOURCES[goal.item] ?? []).map(source => source.block);
  if (blocks.length) {
    return { goal, path: trajectory, strategy: {
      kind: isMinedItem(goal.item) ? 'mine' : 'gather', blocks, surfaceY: surfaceFor(goal, ctx),
    } };
  }
  return { goal, path: trajectory, strategy: { kind: 'blocked', missing: missingKeys(work, ctx) } };
}

// Returns null when the root is satisfied, otherwise the next actionable demand leaf:
// { goal, path, strategy }.
export function nextDemand(root, world, ledger, { exclude = new Set(), dropSites = [], surfaceY = null } = {}) {
  if (!root || !world || !ledger) return null;
  const ctx = {
    world,
    ledger,
    surfaceY,
    dropSites: dropSites ?? [],
    exclude: exclude instanceof Set ? exclude : new Set(exclude ?? []),
    now: world.at ?? Date.now(),
  };
  return walk(root, 0, [], new Set(), ctx);
}