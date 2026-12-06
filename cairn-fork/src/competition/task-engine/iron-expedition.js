import minecraftData from 'minecraft-data';
import { canClearNavigationBlock, knownDryStand, knownSolidStand, navigationIdle, searchApiRoute } from './api-navigation.js';
import { distance, IRON_EXPEDITION_RECIPES } from './plan-ledger.js';
import { CAVE_DIG, observedCaveSteps } from './plan-work.js';
import { CARDINAL } from './smart-navigation.js';
import { isBodyClear, isTraversalHazard, isWaterCell, standSurface } from './traversal-geometry.js';

const data = minecraftData('1.21.11');
const gravity = /(?:^|_)(?:sand|gravel|concrete_powder|anvil)$/;
const log = /_(?:log|wood)$/;
const planks = /_planks$/;
const sticks = { iron_pickaxe: 2, iron_sword: 1 };
const meals = { cow: ['beef', 'cooked_beef'], pig: ['porkchop', 'cooked_porkchop'],
  sheep: ['mutton', 'cooked_mutton'], chicken: ['chicken', 'cooked_chicken'] };
const foodWeights = {
  cooked_beef: 1, cooked_porkchop: 1, cooked_mutton: 1, cooked_chicken: 1,
  cooked_salmon: 1, cooked_cod: 1, bread: 1, baked_potato: 1, apple: 0.5, carrot: 0.5,
  sweet_berries: 0.5, melon_slice: 0.5,
};
export const IRON_EXPEDITION_SUPPLIES = Object.freeze({ wood: 16, repairWood: 6, food: 8, torches: 0, pickaxeUses: 12, routeSteps: 64 });
export const ironCell = ([x, y, z]) => [Math.floor(x), Math.round(y), Math.floor(z)];
export const ironCenter = ([x, y, z]) => [x + 0.5, y, z + 0.5];
const key = point => point.join(',');
const same = (first, second) => key(first) === key(second);
export const ironSupport = ([x, y, z]) => [x, y - 1, z];
const above = ([x, y, z], offset = 1) => [x, y + offset, z];
const safe = block => block && !isTraversalHazard(block) && !isWaterCell(block)
  && ![true, 'true'].includes(block.properties?.waterlogged);
export const ironOre = /^(?:deepslate_)?iron_ore$/;
export const coalOre = /^(?:deepslate_)?coal_ore$/;
export const ironSlots = { iron_helmet: 'head', iron_chestplate: 'torso', iron_leggings: 'legs', iron_boots: 'feet' };
export const returnFood = steps => 2 + Math.ceil(steps / 16);
export const stableIronCut = block => safe(block) && !gravity.test(block.name);
export const IRON_BRANCH_Y = 16;
export const DIAMOND_BRANCH_Y = -59;
export const BRANCH_SPACING = 3;
export const BRANCH_LENGTH = 12;
export const BRANCH_STALL_SURVEYS = 8;
export const BRANCH_STALL_EXHAUST = 32;
export const BRANCH_DESCEND_LIMIT = 64;
export const BRANCH_MAIN_LIMIT = 64;
export const BRANCH_TORCH_EVERY = 8;

const BRANCH_LAYERS = Object.freeze({ raw_iron: IRON_BRANCH_Y, coal: 32, lapis_lazuli: 0,
  raw_gold: -16, diamond: DIAMOND_BRANCH_Y, redstone: DIAMOND_BRANCH_Y });
const BRANCH_TOOLS = Object.freeze({ raw_iron: 'stone_pickaxe', coal: 'wooden_pickaxe',
  lapis_lazuli: 'stone_pickaxe', raw_gold: 'iron_pickaxe', diamond: 'iron_pickaxe',
  redstone: 'iron_pickaxe' });
const PICKAXE_TIERS = ['wooden', 'stone', 'iron', 'diamond', 'netherite'];
function ownsPickaxe(inventory, required) {
  const rank = PICKAXE_TIERS.indexOf(required.split('_')[0]);
  return rank >= 0 && PICKAXE_TIERS.slice(rank).some(tier => (inventory?.[`${tier}_pickaxe`] ?? 0) > 0);
}

export function branchTargetY(item, inventory) {
  const y = BRANCH_LAYERS[item];
  if (y === undefined) return null;
  return ownsPickaxe(inventory, BRANCH_TOOLS[item]) ? y : null;
}

// A branch that starts on the surface must be allowed to dig all the way to its layer: the old
// fixed 64-step cap stopped a Y=70 → Y=-59 descent at Y=6 and switched to a horizontal tunnel.
export function branchDescendLimit(startY, targetY) {
  return Math.max(BRANCH_DESCEND_LIMIT, Math.ceil(startY - targetY) + 32);
}

const TIER_PICKAXE = /^(?:iron|diamond|netherite)_pickaxe$/;
// Inventory details are authoritative when the caller actually received them: two half-worn
// pickaxes are 471 uses together, not the 250 of the best stack. Callers that only have counts
// fall back to the count-based estimate themselves.
export const pickaxeDurabilityKnown = items => (items ?? []).some(item => TIER_PICKAXE.test(item.name));
export function ironTierPickaxeUses(items) {
  return (items ?? []).reduce((sum, item) => {
    if (!TIER_PICKAXE.test(item.name)) return sum;
    const max = data.itemsByName[item.name]?.maxDurability ?? 0;
    return sum + Math.max(0, max - (item.durability_used ?? 0));
  }, 0);
}

export function expeditionIronNeeds(inventory, ironInVerifiedFurnaces = 0) {
  const missing = Object.entries(IRON_EXPEDITION_RECIPES).filter(([item]) => !inventory[item]);
  const available = inventory.iron_ingot ?? 0;
  const craftable = missing.find(([item, ingots]) => ingots <= available && (sticks[item] ?? 0) <= (inventory.stick ?? 0))?.[0];
  const missingIron = Math.max(0, missing.reduce((sum, [, ingots]) => sum + ingots, 0) - available);
  const raw = (inventory.raw_iron ?? 0) + (inventory.iron_ore ?? 0);
  const nextIngotTarget = missing.find(([, ingots]) => ingots > available && ingots <= available + raw + ironInVerifiedFurnaces)?.[1];
  const stickTarget = missing.find(([item, ingots]) => ingots <= available && sticks[item] > (inventory.stick ?? 0));
  return { craftable, missingIron, oreToGather: Math.max(0, missingIron - raw - ironInVerifiedFurnaces),
    nextIngotTarget, stickTarget: stickTarget && sticks[stickTarget[0]] };
}

const woodUnits = name => log.test(name) ? 4 : Number(planks.test(name));
export const expeditionWood = inventory => Object.entries(inventory)
  .reduce((sum, [item, count]) => sum + woodUnits(item) * count, 0);
export const expeditionFood = inventory => Object.entries(foodWeights)
  .reduce((sum, [item, weight]) => sum + weight * (inventory[item] ?? 0), 0);
export const expeditionPickaxeUses = items => Math.max(0, ...items
  .filter(item => /^(?:stone|iron|diamond|netherite)_pickaxe$/.test(item.name))
  .map(item => (data.itemsByName[item.name]?.maxDurability ?? 0) - (item.durability_used ?? 0)));

export function expeditionReservations(inventory, work = {}) {
  const reserved = { ...work };
  let wood = IRON_EXPEDITION_SUPPLIES.repairWood;
  for (const [item, count] of Object.entries(inventory).sort(([first], [second]) => woodUnits(second) - woodUnits(first))) {
    const units = woodUnits(item);
    if (!units || wood <= 0) continue;
    const amount = Math.min(count, Math.ceil(wood / units));
    reserved[item] = Math.max(reserved[item] ?? 0, amount);
    wood -= units * amount;
  }
  for (const item of Object.keys(foodWeights)) {
    if (inventory[item]) reserved[item] = Math.max(reserved[item] ?? 0, inventory[item]);
  }
  return reserved;
}

export async function expeditionMealGoal(client, world, foodTarget, signal, availableAnimal = () => true) {
  const missing = foodTarget - expeditionFood(world.inventory);
  if (missing <= 0) return null;
  const needed = Math.ceil(missing);
  const available = Object.values(meals).find(([raw]) => world.inventory[raw] > 0);
  const entities = available ? [] : (await client.call('get_entities', {
    radius: 64, types: Object.keys(meals),
  }, { signal, timeoutMs: 2000 })).entities ?? [];
  const nearest = entities.filter(entity => meals[entity.name] && entity.pos && availableAnimal(entity.id))
    .sort((a, b) => distance(a.pos, world.status.pos) - distance(b.pos, world.status.pos))[0];
  const meal = available ?? meals[nearest?.name];
  if (!meal) return null;
  const [raw, cooked] = meal;
  return [cooked, (world.inventory[cooked] ?? 0) + (available ? Math.min(needed, world.inventory[raw]) : needed)];
}

export function expeditionStanding(status) {
  return Boolean(status?.pos && status.alive !== false && status.ready !== false && status.on_ground
    && !status.in_water && !status.in_vehicle && navigationIdle(status));
}

export async function outdoorIronStand(read, point) {
  if (!await knownDryStand(read, point)) return false;
  const column = await Promise.all(Array.from({ length: 7 }, (_, offset) => read(above(point, offset))));
  return column.every(block => safe(block) && block.name !== 'cave_air'
    && (standSurface(block) !== 1 || log.test(block.name) || block.name.endsWith('_leaves')));
}

// The reverse of a proven step: `from` must still be a supported stand one cardinal step away.
// A falling support (gravel/sand) is fine here: the branch is leaving it. The landing rule stays
// on `to` (knownDryStand below), so the step itself never lands on a falling block.
export async function canReturnIronStep(read, to, from) {
  const dy = from[1] - to[1];
  if (Math.abs(from[0] - to[0]) + Math.abs(from[2] - to[2]) !== 1 || Math.abs(dy) > 1) return false;
  if (!await knownSolidStand(read, from)) return false;
  return dy === 0 || isBodyClear(await read(above(dy > 0 ? to : from, 2)));
}

export async function proveIronStep({ from, to, read, inventory, protectedSupports, signal }) {
  if (to[1] !== from[1] - 1 || Math.abs(from[0] - to[0]) + Math.abs(from[2] - to[2]) !== 1) return null;
  const allowed = point => same(point, from) || same(point, to);
  const result = await searchApiRoute({ start: from, goal: to, read, inventory, rules: CAVE_DIG,
    maxNodes: 2, allowed, signal });
  if (result.status !== 'found' || result.route.length !== 1) return null;
  const edge = result.route[0];
  if (edge.mode !== 'walk' || edge.place) return null;
  const cuts = await Promise.all((edge.cuts ?? []).map(async pos => ({ pos, block: await read(pos) })));
  if (cuts.some(({ pos, block }) => protectedSupports.has(key(pos)) || !stableIronCut(block))) return null;
  const levels = await Promise.all([0, 1, 2, 3].map(offset => read(above(to, offset))));
  if (levels.some(block => !stableIronCut(block))) return null;
  const cleared = new Set(cuts.map(({ pos }) => key(pos)));
  const after = pos => cleared.has(key(pos)) ? { name: 'air' } : read(pos);
  if (!await knownDryStand(after, to) || !await canReturnIronStep(after, to, from)) return null;
  return { to, cuts, allowed };
}

export async function proveIronBranchStep({ from, to, read, inventory, protectedSupports, signal }) {
  if (to[1] !== from[1] || Math.abs(from[0] - to[0]) + Math.abs(from[2] - to[2]) !== 1) return null;
  const allowed = point => same(point, from) || same(point, to);
  const result = await searchApiRoute({ start: from, goal: to, read, inventory, rules: CAVE_DIG,
    maxNodes: 2, allowed, signal });
  if (result.status !== 'found' || result.route.length !== 1) return null;
  const edge = result.route[0];
  if (edge.mode !== 'walk' || edge.place) return null;
  const cuts = await Promise.all((edge.cuts ?? []).map(async pos => ({ pos, block: await read(pos) })));
  if (cuts.some(({ pos, block }) => protectedSupports.has(key(pos)) || !stableIronCut(block))) return null;
  if (!stableIronCut(await read(above(to, 2)))) return null;
  const cleared = new Set(cuts.map(({ pos }) => key(pos)));
  const after = pos => cleared.has(key(pos)) ? { name: 'air' } : read(pos);
  if (!isBodyClear(await after(to)) || !isBodyClear(await after(above(to, 1)))) return null;
  if (!await knownDryStand(after, to) || !await canReturnIronStep(after, to, from)) return null;
  return { to, cuts, allowed };
}

export function ironDirections(direction) {
  const first = CARDINAL.findIndex(([name]) => name === direction);
  return first < 0 ? CARDINAL : [0, 3, 1, 2].map(turn => CARDINAL[(first + turn) % CARDINAL.length]);
}

export async function nextIronCaveStep(trip, read, from) {
  const routeCells = new Set(trip.path.map(key));
  for (const point of await observedCaveSteps(read, from)) {
    if (routeCells.has(key(point)) || trip.visitedCave.has(key(point))) continue;
    const inside = (await Promise.all([read(point), read(above(point))])).some(block => block?.name === 'cave_air');
    if (!inside && (!trip.cavePath.length || point[1] > trip.cavePath[0][1])) continue;
    if ((await observedCaveSteps(read, point)).some(pos => same(pos, from))) return point;
  }
  return null;
}

export async function ironSideSite(trip, world, read, item, rejected = () => false) {
  const from = ironCell(world.status.pos);
  const reserved = new Set(trip.path.flatMap(point => [key(point), key(above(point)), key(ironSupport(point))]));
  const [, dxForward, dzForward] = ironDirections(trip.direction)[0];
  reserved.add(key([from[0] + dxForward, from[1], from[2] + dzForward]));
  let cut;
  for (const [, dx, dz] of CARDINAL) {
    const point = [from[0] + dx, from[1], from[2] + dz];
    if (reserved.has(key(point)) || rejected(point)) continue;
    const [block, base, overhead] = await Promise.all([read(point), read(ironSupport(point)), read(above(point))]);
    if (![block, base, overhead].every(safe) || standSurface(base) !== 1 || gravity.test(base.name)
      || gravity.test(overhead.name)) continue;
    if (isBodyClear(block)) return { pos: point };
    if (item !== 'torch' && !cut && !ironOre.test(block.name) && !coalOre.test(block.name) && !gravity.test(block.name)
      && await canClearNavigationBlock(read, point, 'mine', world.inventory)) cut = point;
  }
  return cut ? { cut } : null;
}

function emptyIronRoute() {
  return {
    entry: null, stairPath: [], cavePath: [], resumePath: [], visitedCave: new Set(), rejected: new Set(), changedEdges: new Set(),
    foodTarget: IRON_EXPEDITION_SUPPLIES.food, nextTorch: 8, lastBlocked: 0, groundJob: null,
    foodSearchStartedAt: null, foodCapped: false, lowFoodDescent: false,
    phase: 'supplies', direction: null, pending: null, returnReason: null,
  };
}

export function createIronExpedition() {
  const trip = {
    ...emptyIronRoute(),
    previousRoutes: new Map(), unreachableAnimals: new Map(),
    canUseEntrance(pos) {
      if (trip.previousRoutes.has(key(pos))) return false;
      return ![...trip.previousRoutes.values()].some(({ point, surfaceY }) =>
        pos[1] < surfaceY && Math.abs(pos[0] - point[0]) + Math.abs(pos[2] - point[2]) <= 2);
    },
    async recordEntrance(status, read) {
      if (!expeditionStanding(status) || status.dimension?.replace(/^minecraft:/, '') !== 'overworld') return false;
      const pos = ironCell(status.pos);
      if (!trip.canUseEntrance(pos) || !await outdoorIronStand(read, pos)) return false;
      trip.entry = { dimension: status.dimension, pos };
      trip.stairPath = [pos];
      return true;
    },
    atEntrance(status) {
      return trip.entry && expeditionStanding(status) && status.dimension === trip.entry.dimension
        && distance(status.pos, ironCenter(trip.entry.pos)) <= 0.45;
    },
    get path() { return [...trip.stairPath, ...trip.cavePath]; },
    get protectedSupports() { return new Set(trip.path.map(point => key(ironSupport(point)))); },
    resetRoute() {
      for (const point of trip.path) trip.previousRoutes.set(key(point), { point, surfaceY: trip.entry.pos[1] });
      Object.assign(trip, emptyIronRoute());
    },
    beginReturn(reason) {
      trip.phase = 'return';
      trip.returnReason = reason;
      trip.pending = null;
      if (reason === 'supplies' || reason === 'facility') {
        trip.resumePath = trip.path.slice();
        trip.foodTarget = Math.max(IRON_EXPEDITION_SUPPLIES.food, 2 * returnFood(trip.path.length - 1) + 2);
        trip.foodCapped = false;
        trip.foodSearchStartedAt = null;
        trip.lowFoodDescent = false;
      }
    },
  };
  return trip;
}

const EXPEDITION_DATA_KEYS = ['entry', 'stairPath', 'cavePath', 'resumePath', 'foodTarget', 'nextTorch',
  'lastBlocked', 'groundJob', 'foodSearchStartedAt', 'foodCapped', 'lowFoodDescent', 'phase', 'direction',
  'pending', 'returnReason', 'returned'];
const EXPEDITION_SET_KEYS = ['visitedCave', 'rejected', 'changedEdges'];
const EXPEDITION_MAP_KEYS = ['previousRoutes', 'unreachableAnimals'];

export function snapshotIronExpedition(trip) {
  const data = { schema: 1 };
  for (const key of EXPEDITION_DATA_KEYS) data[key] = structuredClone(trip[key] ?? null);
  for (const key of EXPEDITION_SET_KEYS) data[key] = [...trip[key]];
  for (const key of EXPEDITION_MAP_KEYS) data[key] = [...trip[key]];
  return data;
}

export function restoreIronExpedition(data) {
  if (data?.schema !== 1) throw new Error('invalid_expedition_snapshot');
  const trip = createIronExpedition();
  for (const key of EXPEDITION_DATA_KEYS) if (data[key] !== undefined) trip[key] = structuredClone(data[key]);
  for (const key of EXPEDITION_SET_KEYS) { trip[key].clear(); for (const value of data[key] ?? []) trip[key].add(value); }
  for (const key of EXPEDITION_MAP_KEYS) { trip[key].clear(); for (const [k, v] of data[key] ?? []) trip[key].set(k, v); }
  return trip;
}
