import minecraftData from 'minecraft-data';
import { getAchievement } from '../achievement-catalog/index.js';
import { ACQUISITION_SOURCES, KILL_SOURCES, SMELTING_RULES } from './catalog.js';
import { isRareOreBlock } from './iron-sightings.js';

const data = minecraftData('1.21.11');
const dimensions = new Set(['overworld', 'the_nether', 'the_end']);
const mining = /^(cobblestone|cobbled_deepslate|raw_(iron|gold|copper)|coal|diamond|redstone|lapis_lazuli|emerald|obsidian)$/;
export const isMinedItem = item => mining.test(item);
const mobItems = new Set([...Object.keys(KILL_SOURCES), 'blaze_rod', 'ender_pearl']);
const operations = new Set(['keep', 'switch_method', 'push_subgoal', 'abandon_subgoal', 'replace_goal']);
export const METHOD_RULES = Object.freeze({
  surface_gather: { timeoutMs: 35000 },
  cave_mine: { timeoutMs: 40000 },
  underground_mine: { timeoutMs: 45000 },
  explore: { timeoutMs: 20000 },
  hunt: { timeoutMs: 30000 },
});
const toolTiers = ['wooden', 'stone', 'iron', 'diamond', 'netherite'];
export function stoneToolGate(inventory, items = null, { pickaxeOnly = false } = {}) {
  const tools = Object.fromEntries(['pickaxe', 'sword', 'shovel', 'axe'].map(type =>
    [type, toolTiers.map(tier => `${tier}_${type}`).findLast(item => inventory[item] > 0) ?? null]));
  // The best remaining pickaxe decides the gate. Stack durability comes from the inventory
  // packet (maxDurability - durability_used); without stack data the count-only gate stays.
  const pickaxes = items?.filter(item => /^(?:stone|iron|diamond|netherite)_pickaxe$/.test(item.name)) ?? [];
  const durability = pickaxes.length ? Math.max(0, ...pickaxes.map(item =>
    (data.itemsByName[item.name]?.maxDurability ?? 0) - (item.durability_used ?? 0))) : null;
  if (tools.pickaxe && durability !== null && durability < 20) tools.pickaxe = null;
  // A kit/mainline objective is blocked only by the pickaxe: demanding a stone axe or shovel
  // from a body at Y=-58 with no wood parked the boots/obsidian kit for a whole hour.
  const missing = Object.keys(tools)
    .filter(type => (!pickaxeOnly || type === 'pickaxe') && (!tools[type] || tools[type].startsWith('wooden_')))
    .map(type => `stone_${type}`);
  return { tools, missing, durability };
}
export const MAINLINE_METHODS = Object.freeze({
  portal: { surface_gather: 'cast', underground_mine: 'obsidian', explore: 'repair' },
  kit: { surface_gather: 'full nether kit', explore: 'quick kit: shield, one iron armor piece, water bucket' },
});

export function mainlineMethods(goal, world) {
  const dimension = bare(world.status?.dimension);
  if (goal.key === 'kit:nether') return MAINLINE_METHODS.kit;
  if (goal.item === 'ender_pearl') {
    if (dimension === 'the_nether') return { hunt: 'enderman', surface_gather: 'piglin barter' };
    if (dimension === 'overworld') return { hunt: 'enderman', explore: 'villager trade' };
    return { hunt: 'enderman' };
  }
  if (goal.dimension === 'the_nether' || (goal.dimension === 'overworld' && dimension === 'the_nether')) {
    const { surface_gather, ...dry } = MAINLINE_METHODS.portal;
    return dimension === 'overworld' ? MAINLINE_METHODS.portal : dry;
  }
  return null;
}

const bare = value => value?.replace(/^minecraft:/, '');
const count = (world, item) => world.inventory?.[item] ?? 0;
export const distance = (from, to) => from && to
  ? Math.hypot(...from.map((value, index) => value - to[index])) : Infinity;
export const cellKey = (dimension, pos) => `${dimension}:${pos.map(Math.floor).join(',')}`;
const clusterKey = (dimension, name, pos) => `${dimension}:${name}:${pos.map(value => Math.floor(value / 16)).join(',')}`;
const fail = code => { throw new Error(code); };

export const NETHER_KIT = Object.freeze({ iron_helmet: 1, iron_chestplate: 1, iron_leggings: 1, iron_boots: 1,
  shield: 1, water_bucket: 1, stone_sword: 1,
  cooked_beef: 12, flint_and_steel: 1, cobblestone: 64 });
const equippedKitItems = /^(?:.*_helmet|.*_chestplate|.*_leggings|.*_boots|shield)$/;
export const NETHER_ARMOR = Object.freeze(Object.keys(NETHER_KIT).filter(item => item.startsWith('iron_')));
export const QUICK_NETHER_KIT = Object.freeze({ shield: 1, water_bucket: 1 });
export const IRON_EXPEDITION_RECIPES = Object.freeze({
  iron_pickaxe: 3, iron_sword: 2, iron_chestplate: 8, iron_leggings: 7, iron_helmet: 5, iron_boots: 4,
});
// Stage A scores 20 + 5 + 15 + 60 = 100: iron pickaxe, four iron ingots of boots, then the
// first four diamonds go to diamond boots. The 3-diamond pickaxe waits for stage B.
export const DIAMOND_BOOTS_RUSH_KIT = Object.freeze({ iron_pickaxe: 1, iron_boots: 1, diamond_boots: 1 });
// Stage B adds 15 + 15 = 30: one lava bucket and a diamond pickaxe mining one obsidian.
export const UNDERGROUND_DIAMOND_EXTENDED_KIT = Object.freeze({ ...DIAMOND_BOOTS_RUSH_KIT,
  lava_bucket: 1, diamond_pickaxe: 1, obsidian: 1 });
const KIT_IRON_COST = Object.freeze({ ...IRON_EXPEDITION_RECIPES, bucket: 3 });
const KIT_DIAMOND_COST = Object.freeze({ diamond_boots: 4, diamond_pickaxe: 3 });
const OPPORTUNISTIC_ORE_CAPS = Object.freeze({ coal: 16, lapis_lazuli: 4, redstone: 4, raw_gold: 4 });
const kitsByName = {
  nether: NETHER_KIT,
  iron_expedition: Object.freeze(Object.fromEntries(Object.keys(IRON_EXPEDITION_RECIPES).map(item => [item, 1]))),
  diamond_boots_rush: DIAMOND_BOOTS_RUSH_KIT,
  underground_diamond: UNDERGROUND_DIAMOND_EXTENDED_KIT,
};
const safeFood = /^(?:cooked_\w+|bread|baked_potato|carrot|apple|golden_carrot|sweet_berries|melon_slice|dried_kelp)$/;
// Temporary subgoal retention: a 4B food detour must expire instead of pinning the stack, and an
// abandoned goal may not be re-pushed from prerequisites until its cooldown has elapsed.
export const ATTEMPTED_TTL_MS = 45000;
export const SUBGOAL_COOLDOWN_MS = 120000;
// Food search is a regional effort: a berry-gather search at Y=34 exhausted one 48-block scan
// and the planner then pushed a different food item into the same radius. The region record
// suppresses every food goal until the body leaves the radius or food is actually observed.
export const FOOD_SEARCH_RADIUS = 48;
export const isFoodGoal = goal => /^(?:cooked_\w+|beef|porkchop|mutton|chicken|rabbit|bread|baked_potato|carrot|apple|golden_carrot|sweet_berries|melon_slice|dried_kelp)$/
  .test(bare(goal?.item ?? ''));

export function parseGoal(value, kits = kitsByName) {
  if (typeof value !== 'string') return null;
  const item = /^(?:minecraft:)?([a-z0-9_]+):([1-9][0-9]?)$/.exec(value);
  if (item && Number(item[2]) <= 64 && Object.hasOwn(data.itemsByName, item[1])) {
    return { kind: 'item', item: item[1], quantity: Number(item[2]), key: `${item[1]}:${item[2]}` };
  }
  if (value.startsWith('kit:') && Object.hasOwn(kits, value.slice(4))) {
    return { kind: 'kit', items: kits[value.slice(4)], key: value };
  }
  if (value.startsWith('dimension:') && dimensions.has(bare(value.slice(10)))) {
    const dimension = bare(value.slice(10));
    return { kind: 'dimension', dimension, key: `dimension:${dimension}` };
  }
  const id = value.startsWith('milestone:') ? value.slice(10) : value;
  if (getAchievement(id)) return { kind: 'milestone', achievementId: id, key: id };
  return null;
}

export function goalSatisfied(goal, world) {
  switch (goal.kind) {
    case 'item': return count(world, goal.item) >= goal.quantity;
    case 'kit': {
      const quick = goal.key === 'kit:nether' && goal.method === 'explore';
      return Object.entries(quick ? QUICK_NETHER_KIT : goal.items).every(([item, quantity]) =>
        count(world, item) >= quantity && (!equippedKitItems.test(item) || world.equipped?.has(item)))
        && (!quick || NETHER_ARMOR.some(item => count(world, item) > 0 && world.equipped?.has(item)));
    }
    case 'dimension': return bare(world.status?.dimension) === goal.dimension;
    case 'milestone': return world.advancements?.has(goal.achievementId) === true;
    default: return false;
  }
}

export function availableMethods(goal, world) {
  const mainline = mainlineMethods(goal, world);
  if (mainline) return Object.keys(mainline);
  if (goal.kind !== 'item') return ['explore'];
  if (mobItems.has(goal.item)) return ['hunt'];
  if (/_(log|stem)$/.test(goal.item)) return ['surface_gather'];
  if (SMELTING_RULES[goal.item] && !ACQUISITION_SOURCES[goal.item]
    && !mobItems.has(goal.item) && !/^cooked_/.test(goal.item)) return ['explore'];
  if (!mining.test(goal.item)) return ['surface_gather', 'explore'];
  const hasPick = canMine(goal, world);
  const result = goal.item === 'diamond' ? [] : ['surface_gather'];
  if (hasPick) {
    if (!caveReadiness(goal, world).missing.length && world.cave) result.push('cave_mine');
    result.push('underground_mine');
  }
  return [...result, 'explore'];
}

function canMine(goal, world) {
  const sources = goal.item === 'obsidian' ? [{ requiredTool: 'diamond_pickaxe' }]
    : ACQUISITION_SOURCES[goal.item] ?? [];
  return sources.some(({ requiredTool }) => ownsTool(world.inventory, requiredTool));
}

export function caveReadiness(goal, world) {
  if (!mining.test(goal.item ?? '')) return null;
  const missing = [];
  if (!canMine(goal, world)) missing.push('suitable pickaxe');
  if (!Object.keys(world.inventory).some(item => item.endsWith('_sword') && count(world, item) > 0)) missing.push('sword');
  if (!count(world, 'shield')) missing.push('shield');
  if (!Object.keys(world.inventory).some(item => safeFood.test(item) && count(world, item) > 0)) missing.push('food');
  return { missing, entrance: world.cave };
}

// Strategy owned by the demand graph: mined items prefer the deterministic underground pass,
// everything else uses the first available method (craftable -> surface_gather, smelt -> explore).
export function methodFor(goal, world) {
  const methods = availableMethods(goal, world);
  if (isMinedItem(goal.item) && methods.includes('underground_mine')) return 'underground_mine';
  return methods[0] ?? null;
}

export function ownsTool(inventory, required) {
  if (!required) return true;
  const [tier, tool] = required.split('_');
  const rank = toolTiers.indexOf(tier);
  return rank >= 0 ? toolTiers.slice(rank).some(level => inventory?.[`${level}_${tool}`] > 0)
    : inventory?.[required] > 0;
}

// Short-range "on the way" ore demand: iron and diamonds still owed by the active/final kit
// plus bounded companion ores. Only ores the current pickaxe can mine are reported, so the
// controller never offers a diamond block to a stone pickaxe.
export function opportunisticOreNeeds(finalGoal, world, ledger) {
  const inventory = world?.inventory ?? {};
  const goals = [finalGoal, ledger?.active].filter(goal => goal?.kind === 'kit');
  if (!goals.length) return {};
  const items = new Set(goals.flatMap(goal => Object.keys(goal.items ?? {})));
  const needOf = item => Math.max(0, ...goals.map(goal => (goal.items?.[item] ?? 0) - (inventory[item] ?? 0)));
  let iron = 0;
  for (const item of items) iron += needOf(item) * (KIT_IRON_COST[item] ?? 0);
  const missingBuckets = needOf('lava_bucket') + needOf('water_bucket');
  if (missingBuckets && (inventory.bucket ?? 0) < missingBuckets) {
    iron += 3 * (missingBuckets - (inventory.bucket ?? 0));
  }
  const ironStock = (inventory.iron_ingot ?? 0) + (inventory.raw_iron ?? 0) + (inventory.iron_ore ?? 0);
  const rush = goals.some(goal => goal.key === 'kit:diamond_boots_rush')
    || (ledger?.stageKeys ?? []).includes('kit:diamond_boots_rush');
  const bootsMissing = needOf('diamond_boots');
  const pickMissing = needOf('diamond_pickaxe');
  // Stage A spends the first four diamonds on boots; the pickaxe only counts once the boots
  // are in the bag (or when the final kit is the only goal left after stage A pops).
  const diamondCost = bootsMissing * (KIT_DIAMOND_COST.diamond_boots ?? 0)
    + (bootsMissing === 0 || !rush ? pickMissing * (KIT_DIAMOND_COST.diamond_pickaxe ?? 0) : 0);
  const needs = {
    raw_iron: iron - ironStock,
    diamond: diamondCost - (inventory.diamond ?? 0),
    ...Object.fromEntries(Object.entries(OPPORTUNISTIC_ORE_CAPS).map(([item, cap]) =>
      [item, cap - (inventory[item] ?? 0)])),
  };
  for (const [item, quantity] of Object.entries(needs)) {
    const sources = ACQUISITION_SOURCES[item] ?? [];
    if (sources.length && !sources.some(source => ownsTool(inventory, source.requiredTool))) delete needs[item];
    else if (!(quantity > 0)) delete needs[item];
  }
  return needs;
}

function boundedSet(map, key, value, capacity) {
  map.delete(key);
  map.set(key, value);
  if (map.size > capacity) map.delete(map.keys().next().value);
}

export function createPlanLedger({ finalGoal, mode = 'task', kits, stages = [], now = Date.now,
  isFinalSatisfied = goalSatisfied, snapshot = null }) {
  let final = parseGoal(finalGoal, kits);
  if (!final) fail('invalid_final_goal');
  const declared = stages.map(key => parseGoal(key, kits));
  if (declared.includes(null)) fail('invalid_stage_goal');
  const stack = [final, ...declared.map(goal => ({ ...goal, source: 'stage' })).reverse()];
  const facilities = new Map();
  const landmarks = new Map();
  const clusters = new Map();
  // Two pools: 150 common iron/coal sightings must never evict the one deep diamond ore that
  // the diamond_pickaxe branch depends on. The checkpoint field stays `ironSightings`.
  const commonOreSightings = new Map();
  const rareOreSightings = new Map();
  const orePool = name => isRareOreBlock(name) ? rareOreSightings : commonOreSightings;
  const findOreSighting = key => commonOreSightings.get(key) ?? rareOreSightings.get(key);
  const storeOreSighting = sighting => {
    if (!sighting?.key) return;
    boundedSet(orePool(sighting.name), sighting.key, sighting, 128);
  };
  const cells = new Map();
  const anchors = new Map();
  // ids → expiry. The planner's "replan" rejection used to hide a facility forever; entries now
  // lapse unless a caller explicitly asks for a longer backoff.
  const attempted = new Map();
  const subgoalCooldowns = new Map();
  const foodRegions = new Map();
  const pruneAttempted = () => {
    for (const [id, until] of attempted) if (!(until > now())) attempted.delete(id);
  };
  const attemptedView = {
    add(id, ttlMs = ATTEMPTED_TTL_MS) {
      if (id == null) return this;
      attempted.set(String(id), now() + (Number.isFinite(ttlMs) ? ttlMs : ATTEMPTED_TTL_MS));
      return this;
    },
    has(id) {
      const until = attempted.get(String(id));
      if (until === undefined) return false;
      if (!(until > now())) {
        attempted.delete(String(id));
        return false;
      }
      return true;
    },
    delete(id) { return attempted.delete(String(id)); },
    clear() { attempted.clear(); },
    get size() {
      pruneAttempted();
      return attempted.size;
    },
    [Symbol.iterator]() {
      pruneAttempted();
      return attempted.keys();
    },
    entries() {
      pruneAttempted();
      return attempted.entries();
    },
  };
  const coolSubgoal = (goal, ttlMs = SUBGOAL_COOLDOWN_MS) => {
    const until = now() + Math.max(0, Number.isFinite(ttlMs) ? ttlMs : SUBGOAL_COOLDOWN_MS);
    if (goal?.key) subgoalCooldowns.set(`key:${goal.key}`, until);
    if (goal?.item) subgoalCooldowns.set(`item:${goal.item}`, until);
  };
  const pruneCooldowns = () => {
    for (const [id, until] of subgoalCooldowns) if (!(until > now())) subgoalCooldowns.delete(id);
  };
  const sameFoodDimension = (left, right) =>
    String(left ?? '').replace(/^minecraft:/, '') === String(right ?? '').replace(/^minecraft:/, '');
  // Region items expire on the TTL, leave the dimension, or leave the recorded radius. The
  // returned flag is the active state for the current body.
  const pruneFoodRegions = world => {
    const status = world?.status;
    let active = false;
    for (const [key, region] of [...foodRegions]) {
      if (!(region.until > now())) { foodRegions.delete(key); continue; }
      if (!status?.pos || !status.dimension
        || !sameFoodDimension(region.dimension, status.dimension)
        || distance(status.pos, region.pos) > region.radius) {
        foodRegions.delete(key);
        continue;
      }
      active = true;
    }
    return active;
  };
  const isSubgoalCooledDown = (goal, world = null) => {
    if (!goal) return false;
    pruneCooldowns();
    if (isFoodGoal(goal) && world && pruneFoodRegions(world)) return true;
    const until = id => subgoalCooldowns.get(id) ?? 0;
    return Boolean((goal.key && until(`key:${goal.key}`) > now())
      || (goal.item && until(`item:${goal.item}`) > now()));
  };
  const visited = new Map();
  const trail = [];
  const safePositions = [];
  const caveHistory = new Map();
  let safetyDimension;
  const failures = [];
  let version = 0;
  let lastProgress = now();
  let deathCount = 0;
  let lock = null;
  let emergency = null;
  if (snapshot) {
    if (snapshot.schema !== 1 || snapshot.finalKey !== final.key || snapshot.mode !== mode
      || !Array.isArray(snapshot.stack) || !snapshot.stack.length) fail('invalid_ledger_snapshot');
    stack.splice(0, stack.length, ...structuredClone(snapshot.stack));
    const fillMap = (map, entries) => { map.clear(); for (const [key, value] of entries ?? []) map.set(key, value); };
    fillMap(facilities, snapshot.facilities); fillMap(landmarks, snapshot.landmarks);
    fillMap(clusters, snapshot.clusters); fillMap(cells, snapshot.cells);
    fillMap(anchors, snapshot.anchors); fillMap(visited, snapshot.visited); fillMap(caveHistory, snapshot.caveHistory);
    for (const [, sighting] of snapshot.ironSightings ?? []) storeOreSighting(sighting);
    attempted.clear();
    for (const entry of snapshot.attempted ?? []) {
      if (Array.isArray(entry)) {
        const until = Number(entry[1]);
        if (entry[0] != null) attempted.set(String(entry[0]), Number.isFinite(until) ? until : now() + ATTEMPTED_TTL_MS);
      } else if (entry != null) {
        // Legacy checkpoints stored a plain string[]; give each entry a full TTL from restore.
        attempted.set(String(entry), now() + ATTEMPTED_TTL_MS);
      }
    }
    subgoalCooldowns.clear();
    for (const [id, until] of snapshot.subgoalCooldowns ?? []) {
      if (id != null && Number.isFinite(Number(until))) subgoalCooldowns.set(String(id), Number(until));
    }
    foodRegions.clear();
    for (const [id, region] of snapshot.foodRegions ?? []) {
      if (id != null && region?.pos && Number.isFinite(Number(region.until))) {
        foodRegions.set(String(id), structuredClone(region));
      }
    }
    trail.length = 0; trail.push(...snapshot.trail ?? []);
    safePositions.length = 0; safePositions.push(...snapshot.safePositions ?? []);
    failures.length = 0; failures.push(...snapshot.failures ?? []);
    safetyDimension = snapshot.safetyDimension;
    version = snapshot.version ?? 0; lastProgress = snapshot.lastProgress ?? now();
    deathCount = snapshot.deathCount ?? 0; lock = snapshot.lock ?? null; emergency = snapshot.emergency ?? null;
  }

  function revised() {
    version++;
    lock = null;
    attempted.clear();
    trail.length = 0;
    lastProgress = now();
  }

  return {
    get final() { return final; },
    get stageKeys() { return stack.filter(entry => entry.source === 'stage').map(entry => entry.key); },
    get milestoneIds() {
      return [...new Set([final, ...stack].filter(goal => goal?.kind === 'milestone')
        .map(goal => goal.achievementId))];
    },
    get active() { return stack.at(-1); },
    get planVersion() { return version; },
    get deathCount() { return deathCount; },
    get activeTargetLock() { return lock; },
    set activeTargetLock(value) { lock = value; },
    get emergency() { return emergency; },
    set emergency(value) { emergency = value; },
    get done() { return stack.length === 0; },
    facilities, landmarks, attempted: attemptedView, visited, trail, failures, safePositions, caveHistory,
    isSubgoalCooledDown,
    coolFoodRegion({ dimension, pos, radius = FOOD_SEARCH_RADIUS, ttlMs = SUBGOAL_COOLDOWN_MS } = {}) {
      if (!dimension || !Array.isArray(pos) || !pos.every(Number.isFinite)) return null;
      const center = pos.map(Math.floor);
      const ttl = Math.max(0, Number.isFinite(ttlMs) ? ttlMs : SUBGOAL_COOLDOWN_MS);
      const key = `${String(dimension).replace(/^minecraft:/, '')}:${center.join(',')}:${radius}`;
      boundedSet(foodRegions, key, { dimension: String(dimension), pos: center, radius, until: now() + ttl }, 16);
      return key;
    },
    clearFoodRegionCooldown({ dimension = null } = {}) {
      let cleared = 0;
      for (const [key, region] of [...foodRegions]) {
        if (dimension != null && !sameFoodDimension(region.dimension, dimension)) continue;
        foodRegions.delete(key);
        cleared++;
      }
      return cleared;
    },
    foodRegionCooldown(world) { return pruneFoodRegions(world); },
    abandonTopSubgoal(reason = 'abandoned', ttlMs = SUBGOAL_COOLDOWN_MS, { cool = true } = {}) {
      const top = stack.at(-1);
      if (!top || top.source !== '4b' || stack.length <= 1) return null;
      stack.pop();
      if (cool) coolSubgoal(top, ttlMs);
      revised();
      return top;
    },
    syncSafetyDimension(dimension) {
      if (dimension === safetyDimension) return;
      safetyDimension = dimension;
      safePositions.length = 0;
      caveHistory.clear();
    },
    recordSafePosition(dimension, pos) {
      this.syncSafetyDimension(dimension);
      const point = [Math.floor(pos[0]) + 0.5, Math.round(pos[1]), Math.floor(pos[2]) + 0.5];
      const known = safePositions.findIndex(entry => distance(entry, point) === 0);
      if (known !== -1) safePositions.splice(known);
      safePositions.push(point);
      if (safePositions.length > 96) safePositions.shift();
    },
    rememberCave(key, value) { boundedSet(caveHistory, key, value, 32); },
    validate(value, world) {
      const proposal = typeof value === 'string' ? JSON.parse(value.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/, '$1')) : value;
      if (!proposal || Object.keys(proposal).length !== 5 || !operations.has(proposal.op)
        || typeof proposal.hint !== 'string' || !Object.hasOwn(METHOD_RULES, proposal.method)) fail('invalid_plan');
      const nextFinal = parseGoal(proposal.final_goal, kits);
      const active = parseGoal(proposal.active_goal, kits);
      if (!nextFinal || !active) fail('invalid_goal_or_method');
      const top = stack.at(-1);
      if (proposal.op === 'abandon_subgoal') {
        if (stack.length <= 1 || top?.source !== '4b') fail('no_abandonable_subgoal');
        if (active.key !== top.key) fail('active_goal_changed');
        if (proposal.method !== top.method) fail('abandon_method_mismatch');
      } else if (!availableMethods(active, world).includes(proposal.method)) fail('invalid_goal_or_method');
      const replacing = proposal.op === 'replace_goal';
      if (replacing ? mode !== 'competition' : nextFinal.key !== final.key) fail('final_goal_locked');
      if (['keep', 'switch_method'].includes(proposal.op) && active.key !== top?.key) fail('active_goal_changed');
      if (proposal.op === 'keep' && proposal.method !== top?.method) fail('keep_changes_method');
      if (proposal.op === 'push_subgoal' && isSubgoalCooledDown(active, world)) fail('subgoal_cooled_down');
      if (proposal.op === 'push_subgoal' && stack.some(goal => goal.key === active.key
        && (goal === top || goal.source !== 'stage'))) fail('goal_already_on_stack');
      const source = ['push_subgoal', 'abandon_subgoal'].includes(proposal.op) ? '4b' : top?.source;
      return { op: proposal.op, final: nextFinal, active: { ...active, source, method: proposal.method, hint: proposal.hint } };
    },
    apply(decision) {
      if (decision.op === 'replace_goal') {
        final = decision.final;
        stack.splice(0, stack.length, final);
        if (decision.active.key !== final.key) stack.push(decision.active);
        else stack[0] = decision.active;
      } else if (decision.op === 'push_subgoal') stack.push(decision.active);
      else if (decision.op === 'abandon_subgoal') {
        const top = stack.pop();
        if (top) coolSubgoal(top);
      } else stack[stack.length - 1] = decision.active;
      if (decision.op !== 'keep') revised();
    },
    // Demand-sourced goals are the graph's execution cursor. Planner 4b, stage and navigation
    // goals are interrupts/stages: the graph never preempts them. A same-key top keeps the
    // method the planner changed within the progress gate.
    focusDemand(goal, world) {
      const top = stack.at(-1);
      if (top?.source === '4b' || top?.source === 'stage' || top?.source === 'navigation') return false;
      if (top?.source === 'demand' && goal && top.key === goal.key) return false;
      const hadDemand = stack.some(entry => entry.source === 'demand');
      if (!hadDemand && !goal) return false;
      stack.splice(0, stack.length, ...stack.filter(entry => entry.source !== 'demand'));
      if (goal) stack.push({ ...goal, method: methodFor(goal, world), source: 'demand' });
      revised();
      return true;
    },
    pushNavigationSupply(world, deficit) {
      if (stack.at(-1)?.source === 'navigation' || !Number.isSafeInteger(deficit) || deficit <= 0) return null;
      const hasPickaxe = Object.entries(world.inventory).some(([name, count]) => name.endsWith('_pickaxe') && count > 0);
      const item = bare(world.status.dimension) === 'the_nether' ? 'netherrack' : hasPickaxe ? 'cobblestone' : 'dirt';
      const goal = parseGoal(item + ':' + ((world.inventory[item] ?? 0) + deficit), kits);
      const suspended = lock;
      stack.push({ ...goal, method: item === 'cobblestone' && world.status.pos[1] < 58 ? 'underground_mine' : 'surface_gather',
        source: 'navigation', suspended });
      revised();
      return stack.at(-1);
    },
    abandonNavigationSupply() {
      if (stack.at(-1)?.source !== 'navigation') return false;
      const { suspended } = stack.pop();
      revised();
      lock = suspended;
      return true;
    },
    observe(world) {
      let changed = false;
      let resumed;
      while (stack.length && (stack.length === 1 ? isFinalSatisfied(stack[0], world) : goalSatisfied(stack.at(-1), world))) {
        const completed = stack.pop();
        if (completed.source === 'navigation') resumed = completed.suspended;
        // The demand cursor can mirror the root; its chosen method is the root's strategy.
        if (completed.source === 'demand' && completed.key === final.key && completed.method) {
          final = { ...final, method: completed.method };
        }
        changed = true;
      }
      if (changed) {
        revised();
        if (stack.length) lock = resumed ?? null;
      }
      return changed;
    },
    noteDeath() {
      deathCount++;
      safePositions.length = 0;
      // A respawn invalidates the old detour: every 4B food subgoal is dropped (and cooled) so
      // the demand graph resumes instead of the frozen berry goal surviving the death.
      for (let index = stack.length - 1; index > 0; index--) {
        const goal = stack[index];
        if (goal?.source === '4b' && isFoodGoal(goal)) {
          stack.splice(index, 1);
          coolSubgoal(goal);
        }
      }
      revised();
    },
    progress() { lastProgress = now(); },
    expired(method) { return now() - lastProgress >= METHOD_RULES[method].timeoutMs; },
    rememberFailure(method, reason) {
      const previous = failures.findIndex(entry => entry.method === method && entry.reason === reason);
      if (previous !== -1) failures.splice(previous, 1);
      failures.unshift({ method, reason });
      failures.length = Math.min(failures.length, 3);
    },
    blockedCluster(dimension, name, pos, { tier, dist }) {
      const key = clusterKey(dimension, name, pos);
      const record = clusters.get(key);
      if (!record) return false;
      // A stalled cluster is authoritative until its TTL: approaching it (dist halves) or a
      // better pickaxe must not unlock the same failed access attempt.
      if (record.until <= now()
        || (!record.stalled && (tier > record.tier || dist < record.dist / 2))) {
        clusters.delete(key);
        return false;
      }
      boundedSet(clusters, key, record, 128);
      return record.attempts >= 2;
    },
    failCluster(dimension, name, pos, { tier, dist, stalled = false, ttlMs = 90000 }) {
      const key = clusterKey(dimension, name, pos);
      const existing = clusters.get(key);
      const live = existing?.until > now();
      // A generic failure reported right after an access attempt must not shorten the long
      // stalled block recorded by the access path.
      const keepStalled = Boolean(live && existing.stalled);
      const attempts = stalled ? 2 : 1 + (live ? existing.attempts : 0);
      boundedSet(clusters, key, { tier, dist, attempts, stalled: stalled || keepStalled,
        until: keepStalled ? Math.max(existing.until, now() + ttlMs) : now() + ttlMs }, 128);
    },
    blockCell(dimension, pos) { boundedSet(cells, cellKey(dimension, pos), now() + 45000, 256); },
    blockedCell(dimension, pos) { return (cells.get(cellKey(dimension, pos)) ?? 0) > now(); },
    // Ore sightings are generic: branches pick by item while the snapshot key stays
    // `ironSightings` for old checkpoints and the legacy method names remain aliases.
    recordOreSighting(sighting) {
      const existing = findOreSighting(sighting.key);
      const record = existing?.blockedUntil > now() ? { ...sighting, blockedUntil: existing.blockedUntil } : sighting;
      storeOreSighting(record);
    },
    // A branch target that could not be reached stays blacklisted even while find_blocks keeps
    // refreshing the same key: otherwise every scan re-targets the same unreachable ore.
    blockOreSighting(key, ttlMs = 300000) {
      if (!key) return;
      const existing = findOreSighting(key);
      if (!existing) return;
      storeOreSighting({ ...existing, blockedUntil: Math.max(existing.blockedUntil ?? 0, now() + ttlMs) });
    },
    oreSightings() { return [...commonOreSightings.values(), ...rareOreSightings.values()]; },
    forgetOreSighting(key) { commonOreSightings.delete(key); rareOreSightings.delete(key); },
    recordIronSighting(sighting) { this.recordOreSighting(sighting); },
    blockIronSighting(key, ttlMs) { this.blockOreSighting(key, ttlMs); },
    ironSightings() { return this.oreSightings(); },
    forgetIronSighting(key) { this.forgetOreSighting(key); },
    blockAnchor(dimension, method, pos, ttlMs = 90000) {
      boundedSet(anchors, cellKey(`${dimension}:${method}`, pos), now() + ttlMs, 64);
    },
    blockedAnchor(dimension, method, pos) {
      return (anchors.get(cellKey(`${dimension}:${method}`, pos)) ?? 0) > now();
    },
    clearAnchors(dimension, method) {
      const prefix = `${dimension}:${method}:`;
      for (const key of anchors.keys()) {
        if (key.startsWith(prefix)) anchors.delete(key);
      }
    },
    clearExpiredAnchors() {
      for (const [key, until] of anchors) if (!(until > now())) anchors.delete(key);
    },
    clearAllAnchors() { anchors.clear(); },
    resetSpatialBlocks() { clusters.clear(); cells.clear(); },
    recordPosition(dimension, pos) {
      const key = cellKey(dimension, pos);
      if (trail.at(-1) === key) return false;
      trail.push(key);
      if (trail.length > 12) trail.shift();
      if (trail.filter(entry => entry === key).length >= 3) this.blockCell(dimension, pos);
      const region = `${dimension}:${Math.floor(pos[0] / 16)},${Math.floor(pos[2] / 16)}`;
      const seen = visited.get(region) ?? 0;
      boundedSet(visited, region, seen + 1, 4096);
      return seen === 0;
    },
    snapshot() {
      return { schema: 1, finalKey: final.key, mode, final: structuredClone(final), stack: structuredClone(stack),
        facilities: [...facilities], landmarks: [...landmarks], clusters: [...clusters], cells: [...cells],
        anchors: [...anchors], visited: [...visited], caveHistory: [...caveHistory],
        ironSightings: [...commonOreSightings, ...rareOreSightings],
        attempted: [...attempted],
        subgoalCooldowns: [...subgoalCooldowns],
        foodRegions: [...foodRegions],
        trail: [...trail], safePositions: [...safePositions], failures: [...failures], safetyDimension,
        version, lastProgress, deathCount, lock, emergency };
    },
  };
}
