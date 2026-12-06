import { ACQUISITION_SOURCES, allocateSmeltingInputs, KILL_SOURCES, probabilisticDropBudget, RECIPES, SMELTING_RULES } from './catalog.js';
import { availableMethods, caveReadiness, distance, mainlineMethods, NETHER_ARMOR, ownsTool, parseGoal,
  stoneToolGate, QUICK_NETHER_KIT } from './plan-ledger.js';
import { loadRecipeData } from './recipe-data.js';
import { CARDINAL } from './smart-navigation.js';
import { canInteractFrom, knownDryStand, knownSolidStand, searchApiRoute } from './api-navigation.js';
import { isBodyClear, isWaterCell, standSurface } from './traversal-geometry.js';
import { COMMON_ORE_BLOCKS, RARE_ORE_BLOCKS, RARE_ORE_SIGHT_RADIUS, IRON_SIGHT_RADIUS, oreItemForBlock } from './iron-sightings.js';

// A remembered workstation stays usable when it is reasonably close: a table 38 blocks away is
// worth walking back to, but not one on the other side of the map.
export const NEARBY_TABLE_RADIUS = 48;
export const NEARBY_TABLE_MAX_DY = 16;

export function isNearbyCraftingTable(pos, point) {
  return Boolean(pos && point)
    && distance(pos, point) <= NEARBY_TABLE_RADIUS
    && Math.abs(pos[1] - point[1]) <= NEARBY_TABLE_MAX_DY;
}
// A workstation is only usable from a stand within a short vertical reach: the seed-1 table
// sat six blocks above the body and every approach failed. A table below the body is easier
// (drop down), so the downward allowance is wider. Horizontal distance is handled by
// isNearbyCraftingTable for tool-gate/deep-supply demands.
export const stationReach = (station, point) => Boolean(station && point)
  && station[1] - point[1] <= 2 && point[1] - station[1] <= 8;
// Night workstation view: a planning turn underground at night only knows the stations whose
// cells are roofed in its current dimension. The view is optional so daylight planning and the
// async snapshot keep using every remembered station.
export const nightWorkstationAllowed = (world, pos) =>
  world?.nightWorkstationPositions == null || world.nightWorkstationPositions.has(pos.join(','));

const counts = (inventory, item) => inventory[item] ?? 0;
const issue = (item, quantity) => `${item}:${Math.min(quantity, 64)}`;
const itemTarget = (item, quantity) => ({ kind: 'item', item, quantity, key: issue(item, quantity) });
const deduplicate = values => [...new Set(values)];
const mainlineRecipes = loadRecipeData({ supportedItems: [
  'shield', 'bucket', 'golden_boots', 'diamond_pickaxe', 'flint_and_steel', 'blaze_powder', 'ender_eye', 'oak_boat', 'spruce_boat',
  'birch_boat', 'jungle_boat', 'acacia_boat', 'dark_oak_boat', 'mangrove_boat', 'cherry_boat', 'pale_oak_boat',
  'torch', 'stick', 'coal', 'charcoal', 'iron_ingot', 'diamond',
] }).recipesByProduct;
const recipesFor = item => (RECIPES[item] ?? mainlineRecipes[item] ?? []).filter(recipe => recipe.status === 'ready');

function craftInput(item, amount, stock, depth = 3) {
  if (counts(stock, item) >= amount) {
    stock[item] -= amount;
    return true;
  }
  if (!depth) return false;
  for (const recipe of recipesFor(item)) {
    const trial = { ...stock };
    const runs = Math.ceil((amount - counts(trial, item)) / recipe.outputCount);
    if (Object.entries(recipe.inputs).every(([name, count]) => craftInput(name, count * runs, trial, depth - 1))) {
      trial[item] = counts(trial, item) + runs * recipe.outputCount - amount;
      Object.assign(stock, trial);
      return true;
    }
  }
  return false;
}

export function toolPreparation(world) {
  const { missing, tools } = stoneToolGate(world.inventory, world.items, { pickaxeOnly: world.kitGoal === true });
  const dimension = world.status.dimension?.replace(/^minecraft:/, '');
  const abroad = dimension === 'the_nether' || dimension === 'the_end';
  const stock = Object.fromEntries(Object.entries(world.inventory).map(([name, quantity]) =>
    [name, Math.max(0, quantity - (abroad ? world.reservations?.[name] ?? 0 : 0))]));
  const remaining = { ...stock };
  const materials = {};
  let craftable;
  // Dusk/night without any melee weapon: arm immediately. Crafting a sword out of carried stock
  // (or one log) must not wait behind the full stone tool batch.
  const tod = world.status?.time_of_day;
  const duskOrNight = typeof tod === 'number' && tod >= 10500 && tod < 23000;
  if (duskOrNight && !abroad && !tools.sword && !tools.axe) {
    if (craftInput('stone_sword', 1, { ...stock })) {
      return { missing, materials: { cobblestone: 2, stick: 1 }, target: 'stone_sword:1' };
    }
    if (craftInput('wooden_sword', 1, { ...stock })) {
      return { missing, materials: {}, target: 'wooden_sword:1' };
    }
    // No sword materials at hand: gather one log first; the sword recipe chain takes it from there.
    return { missing, materials: {}, target: 'oak_log:1' };
  }
  for (const item of missing) {
    const recipes = recipesFor(item);
    if (abroad) {
      if (craftInput(item, 1, { ...stock })) craftable ??= issue(item, 1);
      continue;
    }
    const ready = recipes.find(recipe => Object.entries(recipe.inputs)
      .every(([name, units]) => counts(remaining, name) >= units));
    if (!craftable && recipes.some(recipe => Object.entries(recipe.inputs)
      .every(([name, units]) => counts(stock, name) >= units))) craftable = issue(item, 1);
    const best = ready ?? recipes.find(recipe => Object.entries(recipe.inputs)
      .every(([name, units]) => name === 'stick' || counts(remaining, name) >= units))
      ?? recipes.find(recipe => Object.keys(recipe.inputs).every(name => name === 'stick' || name === 'cobblestone'));
    for (const [name, units] of Object.entries(best.inputs)) {
      materials[name] = counts(materials, name) + units;
      remaining[name] = counts(remaining, name) - units;
    }
  }
  // Stick reserve: a stone pickaxe costs 3 cobblestone + 2 sticks, so a body sitting on a
  // cobblestone pile must convert its wood to sticks *before* the last pickaxe breaks. Seed 2
  // spent 54 minutes with 279 cobblestone, 1 stick and no wood left to make another.
  const woodUnits = Object.entries(stock).reduce((sum, [name, count]) =>
    sum + (/_planks$/.test(name) ? count : /_(?:log|stem)$/.test(name) ? count * 4 : 0), 0);
  if (!abroad && missing.length && counts(stock, 'cobblestone') >= 3 && woodUnits >= 2
    && counts(stock, 'stick') < Math.max(materials.stick ?? 0, 2)) {
    const producible = Math.max(0, ...recipesFor('stick').map(recipe => recipe.outputCount
      * Math.min(...Object.entries(recipe.inputs).map(([name, units]) => Math.floor(counts(stock, name) / units)))));
    if (producible > 0) {
      return { missing, materials: { ...materials, stick: Math.max(materials.stick ?? 0, 4) },
        target: issue('stick', Math.min(4, counts(stock, 'stick') + producible)) };
    }
  }
  if (!missing.length || abroad) return { missing, materials, target: craftable ?? null };
  const deficit = Object.entries(materials).find(([name, units]) => name !== 'stick' && counts(stock, name) < units);
  let target = craftable;
  const sticks = counts(stock, 'stick');
  if (!target && sticks < materials.stick) {
    const producible = Math.max(0, ...recipesFor('stick').map(recipe => recipe.outputCount
      * Math.min(...Object.entries(recipe.inputs).map(([name, units]) => Math.floor(counts(stock, name) / units)))));
    if (producible > 0) target = issue('stick', Math.min(materials.stick, sticks + producible));
  }
  if (!target && deficit) target = tools.pickaxe ? issue(...deficit) : 'wooden_pickaxe:1';
  target ??= issue('stick', materials.stick);
  return { missing, materials, target };
}
export function preparationNeedsSurface(world, ledger, target = null) {
  const { missing, materials } = toolPreparation(world);
  // The deep-supply target is not part of the stone kit: a spare iron pickaxe needs 2 sticks
  // (and a table unless one is carried), so a complete stone kit alone must not hide it.
  const deepGoal = target ? parseGoal(target) : null;
  const deepItem = deepGoal?.kind === 'item' ? deepGoal.item : null;
  const deepCraft = ['iron_pickaxe', 'stick', 'crafting_table'].includes(deepItem);
  // A deep-supply wood target names one species to top the 8-unit reserve up to. With a
  // complete stone kit `missing` is empty, so without this check a Y=22 body that still needs
  // two logs never takes the surface gate and freezes at the first wood shortfall.
  const deepLog = Boolean(deepItem && /^(?:stripped_)?[a-z_]+_(?:log|stem)$/.test(deepItem));
  if (!missing.length && !deepCraft && !deepLog) return false;
  const stock = world.inventory ?? {};
  if (deepLog && counts(stock, deepItem) < (deepGoal.quantity ?? 1)) return true;
  const dimension = world.status?.dimension;
  const pos = world.status?.pos;
  const tableReady = (stock.crafting_table ?? 0) > 0
    || (Boolean(dimension && pos) && (ledger?.landmarks?.get(`${dimension}:crafting_table`) ?? [])
      .some(point => !ledger.blockedAnchor(dimension, 'crafting_table', point)
        && nightWorkstationAllowed(world, point)
        && isNearbyCraftingTable(pos, point)));
  // Sticks, planks and the table itself are 2x2 recipes: they never need a placed table, so a
  // missing table must not send a stick demand to the surface (seed 2 held 3 planks and still
  // demanded oak_log for 27 minutes of night holds).
  const inventoryCraft = deepCraft && (deepItem === 'stick' || deepItem === 'crafting_table'
    || /_planks$/.test(deepItem ?? ''));
  let planksNeeded = tableReady || inventoryCraft ? 0 : 4;
  for (const [name, units] of Object.entries(materials)) {
    if (name === 'stick') planksNeeded += Math.ceil(Math.max(0, units - counts(stock, 'stick')) / 4) * 2;
    else if (/_planks$/.test(name)) planksNeeded += Math.max(0, units - counts(stock, name));
  }
  if (deepCraft) {
    const sticks = counts(stock, 'stick');
    const tables = counts(stock, 'crafting_table');
    if (deepItem === 'iron_pickaxe') {
      // Sticks come in batches of four from two planks: one missing stick still costs the
      // two-plank batch, matching the actual recipe expansion. A missing table is already
      // charged by the initial `tableReady` term above.
      planksNeeded += sticks >= 2 ? 0 : 2;
    } else if (deepItem === 'stick') {
      planksNeeded += Math.ceil(Math.max(0, 2 - sticks) / 4) * 2;
    } else if (deepItem === 'crafting_table' && !tables) {
      planksNeeded += 4;
    }
  }
  const supply = Object.entries(stock).reduce((sum, [name, count]) =>
    sum + (/_planks$/.test(name) ? count : /_log$/.test(name) ? count * 4 : 0), 0);
  return planksNeeded > supply;
}
export function reconciledCraft(item, before, after) {
  const gain = counts(after, item) - counts(before, item);
  const recipes = recipesFor(item);
  if (gain > 0 && recipes.some(recipe => gain % recipe.outputCount === 0
    && Object.entries(recipe.inputs).every(([name, quantity]) =>
      counts(before, name) - counts(after, name) >= quantity * (gain / recipe.outputCount)))) return gain;
  if (!gain && recipes.length && recipes.every(recipe =>
    Object.keys(recipe.inputs).every(name => counts(before, name) === counts(after, name)))) return 0;
  return null;
}
const landmarks = {
  nether_portal: 'nether_portal', nether_bricks: 'fortress', spawner: 'spawner',
  end_portal_frame: 'stronghold', end_portal: 'end_portal', lava: 'lava_pool', warped_nylium: 'warped_forest',
  cave_air: 'cave_entrance',
};
const mobs = { ...Object.fromEntries(Object.entries(KILL_SOURCES).map(([item, source]) => [item, source.mob])),
  blaze_rod: 'blaze', ender_pearl: 'enderman' };
const woodFor = item => item.replace(/^stripped_/, '').replace(/_(?:planks|log)$/, '');
const gear = { iron_helmet: 'head', iron_chestplate: 'torso', iron_leggings: 'legs', iron_boots: 'feet',
  diamond_helmet: 'head', diamond_chestplate: 'torso', diamond_leggings: 'legs', diamond_boots: 'feet',
  golden_boots: 'feet', shield: 'off-hand' };
const COOKED_MEATS = new Set(['cooked_beef', 'cooked_porkchop', 'cooked_chicken', 'cooked_mutton']);
const OVERWORLD_PLANKS = ['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove', 'cherry', 'pale_oak']
  .map(wood => `${wood}_planks`);
const woodFuelPattern = /_(?:planks|log)$/;

function missingItems(inventory, ...targets) {
  return targets.filter(target => {
    const [item, quantity] = target.split(':');
    return counts(inventory, item) < Number(quantity);
  });
}

function materialRequirements(choices) {
  const variants = [...new Map(choices.map(choice => [JSON.stringify([...choice].sort()), choice])).values()];
  const needs = variants[0]?.filter(key => variants.every(choice => choice.includes(key))) ?? [];
  const alternatives = variants.map(choice => choice.filter(key => !needs.includes(key)));
  return { needs, alternatives: alternatives.some(choice => !choice.length) ? [] : alternatives };
}

function inspectRecipe(item, quantity, inventory) {
  const recipes = recipesFor(item);
  const choices = recipes.map(recipe => {
    const executions = Math.ceil(quantity / recipe.outputCount);
    const missing = Object.entries(recipe.inputs).flatMap(([name, units]) =>
      counts(inventory, name) < units * executions ? [issue(name, units * executions)] : []);
    return { recipe, missing, quantity };
  });
  const ready = choices.find(entry => !entry.missing.length)
    ?? choices.find(entry => entry.missing.length === 1 && inspectReady(entry.missing[0], inventory));
  if (ready) return ready;
  const { needs, alternatives } = materialRequirements(choices.map(entry => entry.missing));
  return { missing: needs, alternatives };
}

function inspectReady(key, inventory) {
  const [item, quantity] = key.split(':');
  return recipesFor(item).some(recipe =>
    Object.entries(recipe.inputs).every(([name, units]) =>
      counts(inventory, name) >= units * Math.ceil(Number(quantity) / recipe.outputCount)));
}

function furnaceWork(goal, world, ledger, constraints) {
  const { item } = goal;
  const { status, inventory } = world;
  const rule = SMELTING_RULES[item];
  const amount = Math.max(1, goal.quantity - counts(inventory, item), constraints?.count ?? 0);
  const input = allocateSmeltingInputs(item, amount, inventory);
  const type = constraints?.type ?? 'furnace';
  const stations = [...ledger.facilities.values()].filter(station => station.dimension === status.dimension && station.type === type
    && nightWorkstationAllowed(world, station.pos)
    && (!world.ironUnderground || world.ironFacilityAllowed(station.pos)));
  const burning = stations.find(station => station.output === item && station.state !== 'idle');
  if (burning) return { station: burning.checkAt <= world.at ? { op: 'check_furnace', ...burning } : null,
    waiting: true, needs: [], held: input.inputRequirements };
  // An idle empty furnace is only worth a round trip when it is close and known reachable: a
  // distant or repeatedly unreachable one is replaced in place. Furnaces holding inputs or
  // outputs always keep their tracking and are never skipped.
  const emptyIdle = station => station.state === 'idle' && !(station.stock?.length);
  // The cooldown is keyed by the recorded facility type so a table at the same block is a
  // different facility.
  const usableIdle = stations.filter(station => station.state === 'idle'
    && (!emptyIdle(station)
      || !ledger.blockedAnchor?.(station.dimension ?? status.dimension, station.type ?? type, station.pos)))
    .toSorted((left, right) => distance(status.pos, left.pos) - distance(status.pos, right.pos));
  const nearestEmpty = usableIdle.find(emptyIdle);
  const rebuildInPlace = counts(inventory, type) > 0 || counts(inventory, 'cobblestone') >= 8;
  const idleStations = nearestEmpty && rebuildInPlace && distance(status.pos, nearestEmpty.pos) > 24
    ? usableIdle.filter(station => !emptyIdle(station)) : usableIdle;
  const idle = idleStations[0];
  if (goal.source === 'iron_expedition' && !idleStations.length) {
    const other = stations.find(station => station.state !== 'idle');
    if (other) return { station: other.checkAt <= world.at ? { op: 'check_furnace', ...other } : null,
      waiting: true, needs: [], held: input.inputRequirements };
  }
  if (input.gather) {
    const alternatives = rule.inputSources.flatMap(({ item: inputItem }) =>
      ACQUISITION_SOURCES[inputItem] || mobs[inputItem] || recipesFor(inputItem).length
        ? [issue(inputItem, counts(inventory, inputItem) + input.gather.count)] : []);
    if (!alternatives.length) alternatives.push(issue(input.gather.item, input.gather.count));
    const choices = alternatives.map(key => [key]);
    if (!idle) choices.push([issue(type, 1)]);
    return { ...materialRequirements(choices), held: input.inputRequirements };
  }
  const [ingredient, required] = Object.entries(input.inputRequirements)[0];
  const station = idle;
  const priorFuel = goal.source === 'iron_expedition' ? station?.fuelStock : null;
  const meatSurfaceFallback = COOKED_MEATS.has(item) && goal.source === 'iron_expedition';
  const reserveFor = name => {
    if (!goal.source || goal.source !== 'iron_expedition') return 0;
    if (meatSurfaceFallback && !world.ironUnderground && woodFuelPattern.test(name)) return 0;
    return world.ironSupplyReservations?.[name] ?? 0;
  };
  const primaryFuels = rule.fuels.map(name => ({
    name,
    perUnit: rule.itemsPerFuelEstimate,
    quantity: Math.min(required, rule.itemsPerFuelEstimate * (Math.max(0, counts(inventory, name)
      - (input.inputRequirements[name] ?? 0) - reserveFor(name))
      + (priorFuel?.name === name ? priorFuel.count : 0))),
  }));
  let fuel = primaryFuels.sort((left, right) => right.quantity - left.quantity)[0];
  if ((!fuel || fuel.quantity <= 0) && COOKED_MEATS.has(item)) {
    const woodNames = Object.keys(inventory)
      .filter(name => woodFuelPattern.test(name) && counts(inventory, name) > 0)
      .sort((a, b) => Number(b.endsWith('_planks')) - Number(a.endsWith('_planks')));
    const totalWoodUnits = Object.entries(inventory).reduce((sum, [name, count]) =>
      sum + (/_planks$/.test(name) ? count : /_log$/.test(name) ? count * 4 : 0), 0);
    const woodFuels = woodNames.map(name => {
      const stock = Math.max(0, counts(inventory, name) - (input.inputRequirements[name] ?? 0) - reserveFor(name));
      const usable = /_log$/.test(name) && meatSurfaceFallback && !world.ironUnderground
        ? Math.min(stock, Math.max(0, Math.floor((totalWoodUnits - 1) / 4)))
        : stock;
      return {
        name,
        perUnit: 1,
        quantity: Math.min(required, usable + (priorFuel?.name === name ? priorFuel.count : 0)),
      };
    });
    const bestWood = woodFuels.sort((left, right) => right.quantity - left.quantity)[0];
    if (bestWood && bestWood.quantity > 0) fuel = bestWood;
  }
  // Iron without coal/charcoal: spare planks (or logs) are a legitimate furnace fuel, 1.5 items
  // per unit. Two planks stay reserved for the pickaxe sticks, else the agent trades a coal hunt
  // for "ingots but no sticks" (the 17.6 min death in the 40 m night run).
  if ((!fuel || fuel.quantity <= 0) && item === 'iron_ingot') {
    let reserve = counts(inventory, 'stick') >= 2 ? 0 : 2;
    const woodFuels = [];
    const plankNames = Object.keys(inventory).filter(name => /_planks$/.test(name) && counts(inventory, name) > 0)
      .sort((a, b) => counts(inventory, b) - counts(inventory, a));
    const logNames = Object.keys(inventory).filter(name => /_log$/.test(name) && counts(inventory, name) > 0)
      .sort((a, b) => counts(inventory, b) - counts(inventory, a));
    for (const name of plankNames) {
      const stock = counts(inventory, name);
      const usable = Math.max(0, stock - reserve) + (priorFuel?.name === name ? priorFuel.count : 0);
      reserve = Math.max(0, reserve - stock);
      if (usable > 0) woodFuels.push({ name, perUnit: 1.5, quantity: Math.min(required, Math.floor(usable * 1.5)) });
    }
    for (const name of logNames) {
      // One log covers the remaining stick reserve (it crafts four planks).
      let usable = counts(inventory, name);
      if (reserve > 0) { usable -= 1; reserve = 0; }
      usable += priorFuel?.name === name ? priorFuel.count : 0;
      if (usable > 0) woodFuels.push({ name, perUnit: 1.5, quantity: Math.min(required, Math.floor(usable * 1.5)) });
    }
    const bestWood = woodFuels.sort((left, right) => right.quantity - left.quantity)[0];
    if (bestWood && bestWood.quantity >= required) fuel = bestWood;
  }
  if (!fuel || fuel.quantity <= 0) {
    const fuelChoices = meatSurfaceFallback && !world.ironUnderground
      ? [...OVERWORLD_PLANKS, ...rule.fuels]
      : rule.fuels;
    const choices = fuelChoices.map(name => [issue(name,
      (input.inputRequirements[name] ?? 0) + reserveFor(name) + (woodFuelPattern.test(name) ? Math.max(1, Math.min(required, 4)) : 1))]);
    // Build the station before sourcing fuel: a missing furnace must not send the agent on a
    // coal hunt with its last pickaxe while a craftable furnace is one wood step away.
    if (!idle) choices.unshift([issue(type, 1)]);
    return { ...materialRequirements(choices), held: input.inputRequirements };
  }
  const fuelCount = Math.ceil(fuel.quantity / fuel.perUnit);
  if (!station) return { station: inventory[type] > 0 ? { op: 'place', item: type } : null,
    needs: [issue(type, 1)], held: { ...input.inputRequirements, [fuel.name]: fuelCount } };
  return { needs: [], station: { ...station, op: 'load_furnace', input: ingredient,
    quantity: fuel.quantity, fuel: fuel.name, fuelCount, output: item } };
}

export function inspectWork(goal, world, ledger, { smeltRequirement, depth = 0 } = {}) {
  if (!goal) return { needs: [] };
  const { status, inventory } = world;
  if (goal.kind === 'kit') {
    if (goal.key === 'kit:nether' && !goal.method) return { needs: [] };
    const quick = goal.key === 'kit:nether' && goal.method === 'explore';
    const armor = quick && (NETHER_ARMOR.find(item => counts(inventory, item) && world.equipped.has(item))
      ?? NETHER_ARMOR.find(item => counts(inventory, item)));
    const items = quick ? { ...QUICK_NETHER_KIT, ...(armor ? { [armor]: 1 } : {}) } : goal.items;
    const missing = Object.entries(items).filter(([item, quantity]) => counts(inventory, item) < quantity);
    const unequipped = Object.keys(items).find(item => gear[item] && counts(inventory, item)
      && !world.equipped.has(item));
    return { needs: missing.map(([item, quantity]) => issue(item, quantity)),
      alternatives: quick && !armor ? NETHER_ARMOR.map(item => [issue(item, 1)]) : [],
      station: unequipped ? { op: 'equip', item: unequipped, slot: gear[unequipped] } : null };
  }
  if (goal.kind === 'milestone' || goal.kind === 'dimension') {
    const target = goal.dimension === 'the_end' ? 'end_portal'
      : goal.dimension ? 'nether_portal'
        : /fortress/.test(goal.achievementId) ? 'fortress' : 'stronghold';
    const nearby = ledger.landmarks.get(`${status.dimension}:${target}`) ?? [];
    const portal = goal.dimension && goal.dimension !== 'the_end' && !nearby.length;
    const branch = mainlineMethods(goal, world)?.[goal.method];
    const needs = portal && branch ? missingItems(inventory, 'flint_and_steel:1',
      ...(branch === 'cast' ? ['water_bucket:1', 'lava_bucket:1'] : branch === 'obsidian' ? ['obsidian:14'] : [])) : [];
    if (!nearby.length && /follow_ender_eye$/.test(goal.achievementId ?? '') && (inventory.ender_eye ?? 0) <= 12) {
      needs.push('ender_eye:14');
    }
    return { needs, landmark: nearby[0] && { type: target, pos: nearby[0], op: 'visit' } };
  }
  const { item } = goal;
  const quantity = Math.max(1, goal.quantity - counts(inventory, item));
  if (smeltRequirement?.remaining > 0 && item !== smeltRequirement.item && depth === 0) {
    return furnaceWork(itemTarget(smeltRequirement.item, counts(inventory, smeltRequirement.item) + smeltRequirement.remaining),
      world, ledger, { type: 'blast_furnace', count: smeltRequirement.remaining });
  }
  const sources = item === 'obsidian' ? [{ block: 'obsidian', requiredTool: 'diamond_pickaxe' }]
    : ACQUISITION_SOURCES[item] ?? [];
  const accessibleSources = sources.filter(source => ownsTool(inventory, source.requiredTool));
  const recipe = inspectRecipe(item, quantity, inventory);
  const liquid = { water_bucket: 'water', lava_bucket: 'lava' }[item];
  const work = { needs: [], alternatives: [], blocks: deduplicate(accessibleSources.map(source => source.block)), mob: mobs[item] };
  if (goal.method === 'cave_mine' && inventory.shield > 0 && !world.equipped.has('shield')) {
    work.station = { op: 'equip', item: 'shield', slot: gear.shield };
  }
  if (liquid) {
    if (inventory.bucket > 0) work.blocks.push(liquid);
    else {
      const bucket = inspectWork(itemTarget('bucket', 1), world, ledger, { depth: 1 });
      work.station = bucket.station;
      work.needs.push(...bucket.needs, 'bucket:1');
    }
    return work;
  }
  // Casting obsidian needs a still lava source and a water bucket; scan lava alongside the
  // natural obsidian blocks so the mainline can pour instead of hunting a vein.
  if (item === 'obsidian' && accessibleSources.length) {
    work.blocks = deduplicate([...work.blocks, 'lava']);
    if ((inventory.water_bucket ?? 0) <= 0) {
      const water = inspectWork(itemTarget('water_bucket', 1), world, ledger, { depth: depth + 1 });
      work.needs.push(...water.needs, 'water_bucket:1');
      work.station ??= water.station;
    }
  }
  if (item === 'ender_pearl' && goal.method !== 'hunt') work.mob = undefined;
  if (item === 'ender_pearl' && status.dimension === 'the_nether') work.plannerGoals = ['dimension:overworld'];
  const pearlBranch = item === 'ender_pearl' && mainlineMethods(goal, world)[goal.method];
  if (pearlBranch === 'piglin barter') {
    work.needs.push(...missingItems(inventory, 'golden_boots:1', 'gold_ingot:8'));
    if (inventory.golden_boots && !world.equipped.has('golden_boots')) {
      work.station = { op: 'equip', item: 'golden_boots', slot: gear.golden_boots };
    }
  }
  if (pearlBranch === 'villager trade') {
    work.needs.push(...missingItems(inventory, 'emerald:5'));
  }
  if (recipe.recipe && !recipe.missing.length) {
    work.held = Object.fromEntries(Object.entries(recipe.recipe.inputs).map(([name, units]) =>
      [name, units * Math.ceil(quantity / recipe.recipe.outputCount)]));
    const rebuildNearby = goal.source === 'iron_expedition' && (inventory.crafting_table > 0
      || inspectReady('crafting_table:1', inventory)
      || recipesFor('crafting_table').some(table => Object.entries(table.inputs)
        .every(([name, count]) => inspectReady(issue(name, count), inventory))));
    const pos = recipe.recipe.facility !== 'inventory' && (ledger.landmarks.get(`${status.dimension}:crafting_table`) ?? [])
      .filter(point => !ledger.blockedAnchor(status.dimension, 'crafting_table', point)
        && nightWorkstationAllowed(world, point)
        && (!(world.ironUnderground || rebuildNearby) || world.ironFacilityAllowed(point))
        && stationReach(point, status.pos)
        && (goal.source !== 'tool_gate' && !goal.deepSupply || isNearbyCraftingTable(status.pos, point)))
      .toSorted((a, b) => distance(status.pos, a) - distance(status.pos, b))[0];
    if (recipe.recipe.facility === 'inventory' || pos) {
      work.station = { op: 'craft', item, quantity, ...(pos ? { pos } : {}) };
    } else if (inventory.crafting_table > 0) {
      work.station = { op: 'place', item: 'crafting_table' };
    } else if (depth === 0) {
      const table = inspectWork({ ...itemTarget('crafting_table', 1), source: goal.source }, world, ledger, { depth: 1 });
      work.station = table.station;
      work.needs.push(...table.needs);
      work.alternatives.push(...table.alternatives ?? []);
    }
  } else if (SMELTING_RULES[item] && !work.blocks.length && !work.mob) {
    return furnaceWork(goal, world, ledger);
  } else if (recipe.recipe && recipe.missing.length === 1 && depth === 0) {
    const [input, amount] = recipe.missing[0].split(':');
    const prerequisite = inspectWork({ ...itemTarget(input, Number(amount)), source: goal.source }, world, ledger, { depth: 1 });
    if (prerequisite.station) work.station = prerequisite.station;
    else {
      work.needs.push(...prerequisite.needs);
      work.alternatives.push(...prerequisite.alternatives ?? []);
    }
  } else {
    work.needs.push(...recipe.missing);
    work.alternatives.push(...recipe.alternatives ?? []);
  }
  if (!accessibleSources.length) {
    work.needs.push(...sources.flatMap(({ requiredTool }) => requiredTool ? [issue(requiredTool, 1)] : []));
  }
  work.needs = deduplicate(work.needs);
  return work;
}

export function materialWork(goal, work, world, ledger, { includeNeeds = false } = {}) {
  const pending = new Map();
  function visit(choices, depth, cost, ancestors) {
    const targets = new Map();
    for (const choice of choices ?? []) {
      const missing = choice.reduce((sum, key) => {
        const target = parseGoal(key);
        return sum + (target?.kind === 'item' ? Math.max(0, target.quantity - counts(world.inventory, target.item)) : 0);
      }, 0);
      for (const key of choice) targets.set(key, Math.min(targets.get(key) ?? Infinity, cost + missing));
    }
    for (const [key, priority] of targets) {
      const target = parseGoal(key);
      if (target?.kind !== 'item' || ancestors.has(target.item)
        || counts(world.inventory, target.item) >= target.quantity
        || (pending.get(key)?.cost ?? Infinity) <= priority) continue;
      target.method = 'surface_gather';
      if (goal.source === 'tool_gate' || goal.source === 'iron_expedition') target.source = goal.source;
      const next = inspectWork(target, world, ledger);
      pending.set(key, { goal: target, work: next, cost: priority });
      if (depth > 0 && !next.station && !next.waiting) {
        visit(next.alternatives, depth - 1, priority, new Set([...ancestors, target.item]));
        visit(next.needs.map(need => [need]), depth - 1, priority, new Set([...ancestors, target.item]));
      }
    }
  }
  visit(work.alternatives, 4, 0, new Set([goal.item]));
  if (includeNeeds) visit(work.needs.map(need => [need]), 4, 0, new Set([goal.item]));
  return [...pending.values()];
}

export function pickupName(entity) {
  return entity.name === 'item' ? entity.item?.replace(/x\d+$/, '') : undefined;
}

export function recordLandmarks(ledger, world, blocks) {
  const { status } = world;
  for (const block of blocks) {
    const type = ['crafting_table', 'furnace', 'blast_furnace'].includes(block.name) ? block.name : landmarks[block.name];
    if (!type) continue;
    const key = `${status.dimension}:${type}`;
    const entries = ledger.landmarks.get(key) ?? [];
    if (type === 'cave_entrance') {
      const cluster = entries.find(entry => entry.samples.some(pos => distance(pos, block.pos) <= 5));
      if (!cluster) entries.push({ id: `${status.dimension}:${block.pos.join(',')}`, samples: [block.pos] });
      else if (!cluster.samples.some(pos => distance(pos, block.pos) < 2)) {
        cluster.samples.push(block.pos);
        cluster.samples.sort((a, b) => distance(a, status.pos) - distance(b, status.pos));
        cluster.samples.length = Math.min(cluster.samples.length, 8);
      }
      entries.sort((a, b) => distance(a.samples[0], status.pos) - distance(b.samples[0], status.pos));
      ledger.landmarks.set(key, entries.slice(0, 16));
      continue;
    }
    if (!entries.some(pos => pos.join(',') === block.pos.join(','))) {
      entries.push(block.pos);
      entries.sort((left, right) => distance(status.pos, left) - distance(status.pos, right));
      ledger.landmarks.set(key, entries.slice(0, 16));
    }
    if (['furnace', 'blast_furnace'].includes(type)) {
      const id = `${status.dimension}:${block.pos.join(',')}`;
      if (!ledger.facilities.has(id)) ledger.facilities.set(id, { id, type, dimension: status.dimension,
        pos: block.pos, state: 'idle' });
    }
  }
}

export async function scanWork(client, goal, world, work, { signal, deep = false, materials = [], caves = false,
  ore = false, rareOre = false, copperNeeded = false } = {}) {
  const { status } = world;
  const woods = new Set(work.needs.map(key => key.split(':')[0])
    .filter(item => /_(?:planks|log)$/.test(item)).map(woodFor));
  const nearbyWood = Object.keys(ACQUISITION_SOURCES)
    .filter(block => block.endsWith('_log') && !block.startsWith('stripped_') && woods.has(woodFor(block)));
  const types = deduplicate([...work.blocks ?? [], 'crafting_table', 'furnace', 'blast_furnace',
    ...nearbyWood, ...materials.flatMap(entry => entry.work.blocks ?? []),
    ...(deep ? Object.keys(landmarks).filter(name => name !== 'cave_air') : [])]);
  const tradeMob = goal.item === 'ender_pearl' && { the_nether: 'piglin', overworld: 'villager' }[status.dimension];
  const entityTypes = deduplicate(['item', 'creeper', ...(work.mob ? [work.mob] : []), ...(deep ? ['hostile'] : []),
    ...materials.flatMap(entry => entry.work.mob ? [entry.work.mob] : []), ...(tradeMob ? [tradeMob] : [])]);
  // Success and failure are distinct states: a timed-out ore query must not look like an empty
  // scan, otherwise the controller advances its grid cursor and never retries this patch.
  const query = (enabled, types, radius, limit) => enabled
    ? client.call('find_blocks', { types, radius, limit }, { signal, timeoutMs: 4000 })
      .then(result => ({ ok: true, blocks: result.blocks ?? [] }), () => ({ ok: false, blocks: [] }))
    : Promise.resolve({ ok: false, blocks: [] });
  const commonTypes = copperNeeded
    ? [...COMMON_ORE_BLOCKS, 'copper_ore', 'deepslate_copper_ore'] : COMMON_ORE_BLOCKS;
  const [blocks, entities, caveBlocks, commonOre, rareBlocks] = await Promise.all([
    client.call('find_blocks', { types, radius: 48, limit: 64 }, { signal, timeoutMs: 2500 }),
    client.call('get_entities', { radius: 64, types: entityTypes }, { signal, timeoutMs: 2000 }),
    caves ? client.call('find_blocks', { types: ['cave_air'], radius: 24, limit: 48 }, { signal, timeoutMs: 1800 })
      .catch(() => null) : null,
    query(ore, commonTypes, IRON_SIGHT_RADIUS, 128),
    query(rareOre, RARE_ORE_BLOCKS, RARE_ORE_SIGHT_RADIUS, 128),
  ]);
  let found = blocks.blocks ?? [];
  // A surface scan with no hit for any wanted resource gets one bounded wide look; caves keep
  // the tight radius so the ordinary turn does not turn into a world sweep.
  if (!deep && (work.blocks?.length ?? 0) && !found.some(block => work.blocks.includes(block.name))
    && status.pos[1] >= 56) {
    const wide = await client.call('find_blocks', { types: work.blocks, radius: 80, limit: 32 },
      { signal, timeoutMs: 3500 }).then(result => result.blocks ?? [], () => []);
    if (wide.length) found = [...found, ...wide];
  }
  return { blocks: found.filter(block => block.name !== 'cave_air'),
    caves: (caveBlocks?.blocks ?? []).filter(block => block.name === 'cave_air'),
    ore: commonOre.blocks, oreOk: ore && commonOre.ok,
    rareOre: rareBlocks.blocks, rareOreOk: rareOre && rareBlocks.ok,
    entities: entities.entities ?? [], pos: status.pos, dimension: status.dimension, key: goal.key };
}

const groundCell = ([x, y, z]) => [Math.floor(x), Math.round(y), Math.floor(z)];
const centered = ([x, y, z]) => [x + 0.5, y, z + 0.5];
const raised = ([x, y, z], dy) => [x, y + dy, z];
const contains = (points, pos) => points.some(point => distance(point, pos) < 0.1);
const TREE_MATERIAL = /(?:^|_)(?:leaves|log|wood|stem|hyphae)$/;
const FALLING_MATERIAL = /(?:^|_)(?:sand|gravel|concrete_powder|anvil)$/;
const materialName = block => String(block?.name ?? '').replace(/^minecraft:/, '');
export const treeMaterial = block => TREE_MATERIAL.test(materialName(block));

// Emulate MOTION_BLOCKING_NO_LEAVES with a bounded probe: the tree canopy is transparent, so the
// surface is the first full support with two clear cells above it. Aquifers and tree columns are
// skipped, which keeps a tree trunk column from claiming a stand inside the trunk.
export async function surfaceGroundStand(read, x, z, { startY = 320, depth = 40 } = {}) {
  const feetX = Math.floor(x), feetZ = Math.floor(z);
  for (let offset = 0; offset <= depth; offset++) {
    const y = startY - offset;
    const support = await read([feetX, y, feetZ]);
    if (!support || isBodyClear(support) || isWaterCell(support) || treeMaterial(support)) continue;
    if (standSurface(support) !== 1 || FALLING_MATERIAL.test(materialName(support))) continue;
    const feet = await read([feetX, y + 1, feetZ]);
    if (!isBodyClear(feet)) continue;
    const head = await read([feetX, y + 2, feetZ]);
    if (!isBodyClear(head)) continue;
    return [feetX, y + 1, feetZ];
  }
  return null;
}

// A roof is any non-tree blocker above the feet: leaves, logs, air and water never count, so a
// canopy (and a tall hall) is open while a cave floor is roofed.
export async function columnRoofed(read, pos, { depth = 12 } = {}) {
  const x = Math.floor(pos[0]), z = Math.floor(pos[2]);
  const startY = Math.round(pos[1]) + 1;
  for (let offset = 0; offset <= depth; offset++) {
    const block = await read([x, startY + offset, z]);
    if (!block || isBodyClear(block) || isWaterCell(block) || treeMaterial(block)) continue;
    return true;
  }
  return false;
}
export const CAVE_WALK = Object.freeze({ maxNodes: 40, maxRouteSteps: 8 });
export const CAVE_DIG = Object.freeze({ ...CAVE_WALK, edit: 'mine', descend: true, maxNodes: 100 });

export function caveReader(client, signal, limit, { sectionCache = null, allowOccluded = false } = {}) {
  const blocks = new Map();
  const read = pos => {
    signal?.throwIfAborted();
    const key = pos.join(',');
    if (!blocks.has(key)) {
      if (blocks.size >= limit) return Promise.resolve(null);
      blocks.set(key, sectionCache
        ? Promise.resolve(sectionCache.read(pos, { signal, allowOccluded })).catch(() => null)
        : client.call('get_block', { pos }, { signal, timeoutMs: 900 }).catch(() => null));
    }
    return blocks.get(key);
  };
  return { read, reads: () => blocks.size };
}

async function observedSteps(read, start, stand) {
  const [x, y, z] = start;
  const edges = CARDINAL.flatMap(([, dx, dz]) => [0, -1, 1].map(dy => [x + dx, y + dy, z + dz]));
  const confirmed = await Promise.all(edges.map(async point => {
    if (!await stand(read, point)) return false;
    const dy = point[1] - y;
    return dy === 0 || isBodyClear(await read(raised(dy > 0 ? start : point, 2)));
  }));
  return edges.filter((_, index) => confirmed[index]);
}

export const observedCaveSteps = (read, start) => observedSteps(read, start, knownDryStand);
// The escape set: a gravel/sand stand is walkable, so a pocket walled in by falling blocks still
// has nearby solid stands to climb out to. Route planning itself keeps using observedCaveSteps.
export const observedSolidSteps = (read, start) => observedSteps(read, start, knownSolidStand);

export async function surveyCave(world, ledger, read, signal) {
  const start = groundCell(world.status.pos);
  if (!await knownSolidStand(read, start)) return null;
  const clusters = ledger.landmarks.get(`${world.status.dimension}:cave_entrance`) ?? [];
  const visited = new Map([[start.join(','), [start]]]);
  const open = [start];
  for (let index = 0; index < open.length && index < 14; index++) {
    const current = open[index];
    const path = visited.get(current.join(','));
    if (path.length >= 8) continue;
    for (const point of await observedCaveSteps(read, current)) {
      if (visited.has(point.join(','))) continue;
      visited.set(point.join(','), [...path, point]);
      open.push(point);
    }
  }
  let chamber;
  for (const cluster of clusters) {
    const previous = ledger.caveHistory.get(cluster.id);
    if (previous && previous.state !== 'paused_for_tools') continue;
    for (const sample of cluster.samples) {
      if (distance(sample, start) > 10) continue;
      for (let dy = 0; dy >= -4; dy--) {
        const bottom = raised(sample, dy);
        if (!(await read(bottom))?.name?.endsWith('cave_air')) break;
        if (contains([start], bottom) || !await knownDryStand(read, bottom)) continue;
        const route = visited.get(bottom.join(','));
        if (route) return { id: cluster.id, type: 'opening', pos: centered(bottom), route: route.map(centered),
          resume: previous?.resume };
        if (chamber || start[1] - bottom[1] < 2 || start[1] - bottom[1] > 6) continue;
        const roof = await read([bottom[0], start[1] - 1, bottom[2]]);
        if (!roof || isBodyClear(roof)) continue;
        const steps = await observedCaveSteps(read, bottom);
        const interior = await Promise.all(steps.map(point => read(point)));
        if (interior.filter(block => block?.name === 'cave_air').length < 2) continue;
        const proof = await searchApiRoute({ start, goal: bottom, read, inventory: world.inventory, signal,
          rules: CAVE_DIG, maxNodes: CAVE_DIG.maxNodes, allowed: point => point[1] >= bottom[1] && point[1] <= start[1] });
        if (proof.status === 'found' && proof.route.some(step => step.cuts?.length)) {
          chamber = { id: cluster.id, type: 'chamber', pos: centered(bottom), resume: previous?.resume };
        }
      }
    }
  }
  return chamber;
}

export async function caveFrontier(world, read, visited) {
  const start = groundCell(world.status.pos);
  if (!await knownSolidStand(read, start)) return [];
  const points = await observedCaveSteps(read, start);
  const frontier = [];
  for (const point of points.map(centered).filter(point => !contains(visited, point))) {
    const feet = await read(groundCell(point));
    const head = await read(raised(groundCell(point), 1));
    frontier.push({ pos: point, inside: feet?.name === 'cave_air' || head?.name === 'cave_air' });
  }
  return frontier;
}

// A gather target is a block, not a place to stand. When the local route search cannot reach the
// block directly, approach a known stand that can interact with it and retry from there.
// Candidates are distance-sorted first and validated lazily so the bounded reader is not spent
// on all 26 neighbours.
export async function gatherAccessStands(block, { read, playerPos, range = 3.2, limit = 6,
  maxRise = 2, maxDrop = 6 } = {}) {
  if (!block || !read || !playerPos) return [];
  const [x, y, z] = block.map(Math.floor);
  const stands = [];
  for (const dx of [-1, 0, 1]) {
    for (const dy of [-1, 0, 1]) {
      for (const dz of [-1, 0, 1]) {
        if (!dx && !dy && !dz) continue;
        stands.push([x + dx, y + dy, z + dz]);
      }
    }
  }
  stands.sort((left, right) => distance(playerPos, centered(left)) - distance(playerPos, centered(right)));
  const result = [];
  for (const stand of stands) {
    // A canopy target is only reachable from a stand within a short climb; a trunk target below
    // the canopy may still be in reach from a stand several blocks down. Filter before the reads
    // so a far-below target cannot spend the whole access budget on invalid stands.
    if (stand[1] - playerPos[1] > maxRise || playerPos[1] - stand[1] > maxDrop) continue;
    if (!await knownDryStand(read, stand)) continue;
    if (!await canInteractFrom(read, stand, [x, y, z], range)) continue;
    result.push(stand);
    if (result.length >= limit) break;
  }
  return result;
}

// A hand craft is an inventory recipe (sticks, planks): it has no world anchor to cool down and
// must never be permanently blacklisted by one failed attempt.
export const isHandCraft = candidate => candidate?.kind === 'station'
  && candidate.op === 'craft' && !candidate.pos;

export function taskCandidates(goal, world, work, scan, ledger, opportunisticNeeds = null) {
  const { status } = world;
  const { dimension, pos } = status;
  const result = [];
  const create = (kind, details, label) => ({ kind, ...details, label,
    id: `${kind}:${details.op ?? ''}:${details.name ?? details.item ?? details.type ?? ''}:${details.pos ?? ''}:${details.entityId ?? ''}`,
    distance: details.pos ? distance(pos, details.pos) : 0 });
  const pick = scan?.entities.find(entity => pickupName(entity) === goal.item && distance(pos, entity.pos) <= 16);
  if (pick) result.push(create('pickup', { pos: pick.pos, item: goal.item }, `Collect dropped ${goal.item}`));
  if (work.station) {
    const stationLabel = work.station.op === 'check_furnace'
      ? `Check ${work.station.type} to collect ${work.station.output ?? goal.item}`
      : `${work.station.op} ${work.station.item ?? work.station.type}`;
    result.push(create('station', work.station, stationLabel));
  }
  const hunt = !work.waitForShelter && scan?.entities.filter(entity => entity.name === work.mob) || [];
  for (const entity of hunt.slice(0, 2)) {
    result.push(create('hunt', { pos: entity.pos, name: entity.name, entityId: entity.id, health: entity.health,
      sheltered: work.shelterReady && entity.name === 'enderman' },
      `Fight ${entity.name} at ${entity.pos}${Number.isFinite(entity.health) ? ` (${entity.health} health)` : ''}`));
  }
  const tier = ['wooden_pickaxe', 'stone_pickaxe', 'iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe']
    .findLastIndex(tool => world.inventory[tool] > 0);
  const clusters = new Set();
  // Within one cluster the lowest log wins; the relative height term is clamped so a low log in
  // another cluster cannot outbid a nearby canopy target on height alone.
  const blockScore = block => distance(pos, block.pos)
    + (/_log$/.test(block.name) ? Math.max(0, block.pos[1] - (pos[1] + 1.5)) * 1.5
      + Math.min(8, Math.max(-8, block.pos[1] - pos[1])) * 0.25 : 0);
  const probabilistic = probabilisticDropBudget(goal.item) != null;
  // The multi-ore radar (`scan.ore`) feeds the fishbone branch's persisted sightings. It must
  // not become a gather candidate: a sighting 30 blocks away would send the body walking to the
  // ore before the branch starts, and a pickup displacement then loses the tunnel.
  const seenBlocks = new Set();
  const observedBlocks = (scan?.blocks ?? []).filter(block => {
    if (!block?.pos || !Array.isArray(block.pos)) return false;
    const key = `${block.name}:${block.pos.join(',')}`;
    if (seenBlocks.has(key)) return false;
    seenBlocks.add(key);
    return true;
  });
  // A branch that blocked an ore sighting must also hide the same ore from the ordinary gather
  // menu: the scan cache would otherwise offer it again in the same turn.
  const blockedSightings = new Set((ledger.oreSightings?.() ?? [])
    .filter(entry => (entry.blockedUntil ?? 0) > (world.at ?? Date.now()))
    .map(entry => entry.key));
  const blocks = observedBlocks.filter(block => work.blocks?.includes(block.name) && !['water', 'lava'].includes(block.name)
    && !blockedSightings.has(`${dimension}:${block.pos.join(',')}`)
    && (block.name !== 'sweet_berry_bush' || (block.properties?.age ?? 0) >= 2))
    .sort((left, right) => blockScore(left) - blockScore(right));
  for (const block of blocks) {
    const cluster = `${block.name}:${block.pos.map(value => Math.floor(value / 16)).join(',')}`;
    const candidate = create('gather', { ...block, tier },
      `Gather ${block.name} at ${block.pos}, height difference ${Math.round(block.pos[1] - pos[1])}`);
    if ((!['tool_gate', 'iron_expedition'].includes(goal.source) && !probabilistic && clusters.has(cluster)) || ledger.attempted.has(candidate.id)
      || ledger.blockedCluster(dimension, block.name, block.pos, { tier, dist: candidate.distance })) continue;
    if (goal.method === 'surface_gather' && pos[1] - block.pos[1] > 8) continue;
    clusters.add(cluster);
    result.push(candidate);
  }
  // Underground bonus ore: a short detour on the way to the active demand, with its own product
  // goal so execute() verifies the actual drop (`materialGoal`) instead of the primary item.
  if (pos[1] < 56 && opportunisticNeeds) {
    // The dedicated ore radar is not part of the gather menu, but its near hits are legitimate
    // detours: merge them here so a same-level ore revealed by the radar is not lost.
    const opportunisticBlocks = [...observedBlocks, ...(scan?.ore ?? [])]
      .filter((block, index, all) => block?.pos && all.findIndex(entry =>
        entry?.name === block.name && entry.pos.join(',') === block.pos.join(',')) === index);
    for (const block of opportunisticBlocks) {
      const item = oreItemForBlock(block.name);
      if (!item || !(opportunisticNeeds[item] > 0) || ['water', 'lava'].includes(block.name)) continue;
      const range = ['diamond', 'raw_iron', 'coal'].includes(item) ? 5
        : ['lapis_lazuli', 'redstone', 'raw_gold'].includes(item) ? 3.2 : 0;
      const blockDistance = distance(pos, block.pos);
      if (!range || blockDistance > range) continue;
      if (blockedSightings.has(`${dimension}:${block.pos.join(',')}`)) continue;
      if (ledger.blockedCluster(dimension, block.name, block.pos, { tier, dist: blockDistance })) continue;
      const quantity = (world.inventory[item] ?? 0) + 1;
      const candidate = create('gather', { ...block, tier, opportunistic: true,
        materialGoal: { kind: 'item', item, quantity, key: issue(item, quantity) } },
      `Opportunistic ${block.name} at ${block.pos}`);
      if (ledger.attempted.has(candidate.id) || result.some(entry => entry.id === candidate.id)) continue;
      result.push(candidate);
    }
  }
  if (work.landmark) result.push(create('landmark', work.landmark, `Visit ${work.landmark.type}`));
  if (work.mainline) result.push(create('landmark', work.mainline, work.mainline.label));
  // A station is a place the demand still names, and its own cooldown is the anchor of its
  // actual facility type: blocking a crafting table at a block must not hide the furnace there.
  const stationType = candidate => candidate.op === 'craft' ? 'crafting_table'
    : candidate.op === 'place' ? (candidate.item ?? candidate.type ?? 'crafting_table')
      : candidate.type ?? 'furnace';
  return result.filter(candidate => candidate.kind === 'station' && candidate.pos
    ? !ledger.blockedAnchor(dimension, stationType(candidate), candidate.pos)
      && (candidate.op !== 'craft' || stationReach(candidate.pos, pos))
    : isHandCraft(candidate) || !ledger.attempted.has(candidate.id));
}

const EXPLORE_DIRS = [
  ['north', 0, -1], ['east', 1, 0], ['south', 0, 1], ['west', -1, 0],
  ['northeast', 1, -1], ['southeast', 1, 1], ['southwest', -1, 1], ['northwest', -1, -1],
];

export function makeAnchor(goal, world, ledger, origin = world.status.pos, surfaceY = null) {
  const branch = mainlineMethods(goal, world)?.[goal.method];
  const method = branch && goal.method !== 'hunt' ? 'explore' : goal.method;
  if (!method || method === 'surface_gather') return null;
  const { dimension } = world.status;
  if (method === 'cave_mine') {
    const frontier = (ledger.landmarks.get(`${dimension}:cave_entrance`) ?? []).flatMap(entry => entry.samples)
      .find(pos => distance(pos, world.status.pos) > 4 && !ledger.blockedAnchor(dimension, method, pos)
        && !ledger.trail.some(key => key.endsWith(`:${pos.map(Math.floor).join(',')}`)));
    if (frontier) return frontier;
  }
  const [x, currentY, z] = origin.map(Math.floor);
  const layer = { diamond: -54, raw_iron: 32, coal: 32 }[goal.item] ?? Math.min(currentY - 4, 58);
  const y = method === 'underground_mine' ? Math.min(currentY, layer)
    : method === 'explore' && Number.isFinite(surfaceY) ? surfaceY : currentY;
  const seen = pos => ledger.visited.get(`${dimension}:${Math.floor(pos[0] / 16)},${Math.floor(pos[2] / 16)}`) ?? 0;
  const preference = name => goal.hint?.toLowerCase().includes(name) ? -1 : 0;
  if (method === 'explore' || method === 'hunt') {
    for (const [cardinalSpan, diagSpan] of [[24, 17], [10, 7]]) {
      const candidates = EXPLORE_DIRS.map(([name, dx, dz]) => {
        const step = dx && dz ? diagSpan : cardinalSpan;
        return { name, pos: [x + dx * step + 0.5, y, z + dz * step + 0.5] };
      }).filter(({ pos }) => !ledger.blockedAnchor(dimension, goal.method, pos))
        .sort((left, right) => seen(left.pos) - seen(right.pos) || preference(left.name) - preference(right.name));
      if (candidates.length) return candidates[0].pos;
    }
    return null;
  }
  const span = 16;
  const directions = CARDINAL.map(([name, dx, dz]) => ({
    name, pos: [x + dx * span + 0.5, y, z + dz * span + 0.5],
  }));
  return directions.filter(({ pos }) => !ledger.blockedAnchor(dimension, goal.method, pos))
    .sort((left, right) => seen(left.pos) - seen(right.pos) || preference(left.name) - preference(right.name))[0]?.pos ?? null;
}

export function plannerWork(goal, work, world) {
  const branches = mainlineMethods(goal, world);
  const active = `${goal.key} [${availableMethods(goal, world).map(method =>
    branches && !work.landmark ? `${method} = ${branches[method]}` : method).join(', ')}]`;
  const alternativeKeys = [...new Set((work.alternatives ?? []).flat())];
  const prerequisites = [...new Set([...work.needs, ...work.plannerGoals ?? [], ...alternativeKeys])].flatMap(key => {
    const candidate = parseGoal(key);
    return candidate ? [`${key} [${availableMethods(candidate, world).join(', ')}]`] : [];
  });
  const cave = caveReadiness(goal, world);
  const caveStatus = cave && `cave_mine: ${cave.missing.length ? `missing ${cave.missing.join(', ')}` : 'combat kit ready'}; ${
    cave.entrance ? `cave opening ${Math.round(cave.entrance.distance)}m away, connection ${cave.entrance.access}`
      : 'no observed cave opening; explore to find one'}.`;
  return [`Current goal and methods: ${active}.`, caveStatus, prerequisites.length
    ? `Prerequisite options: ${prerequisites.join('; ')}.` : null,
  work.alternatives?.length && 'Interchangeable ingredients are selected by the executor from inventory and nearby sources.',
  work.plannerGoals?.length && 'Village trade requires explicitly pushing dimension:overworld first.'];
}

// Straight-line sight is sufficient only for nearby gathering. A nearby
// cluster behind terrain remains available to Jev as a navigation attempt.
export async function verifyGatherReachability(client, world, choices, signal) {
  const eye = world.status.pos.map((value, axis) => value + (axis === 1 ? 1.62 : 0));
  const cell = pos => pos.map(Math.floor).join(',');
  const cache = new Map();
  return Promise.all(choices.map(async candidate => {
    if (candidate.kind !== 'gather') return candidate;
    const center = candidate.pos.map(value => value + 0.5);
    const separation = distance(eye, center);
    const target = cell(candidate.pos);
    const ray = new Map();
    const steps = Math.ceil(separation / 0.2);
    if (separation <= 4.2 && candidate.distance <= 3.2) {
      for (let step = 1; step < steps; step++) {
        const pos = eye.map((value, axis) => Math.floor(value + (center[axis] - value) * step / steps));
        const key = cell(pos);
        if (key !== target && key !== cell(eye)) ray.set(key, pos);
      }
      const clear = await Promise.all([...ray.entries()].map(([key, pos]) => {
        if (!cache.has(key)) cache.set(key, client.call('get_block', { pos }, { signal, timeoutMs: 750 }).catch(() => null));
        return cache.get(key);
      }));
      if (clear.every(isBodyClear)) return { ...candidate, reachability: 'confirmed' };
    }
    return { ...candidate, reachability: 'unconfirmed' };
  }));
}

export function orderPrerequisites(needs, blocks) {
  const available = new Set(blocks.map(block => woodFor(block.name)));
  const observed = key => available.has(woodFor(key.split(':')[0]));
  return [...needs].sort((left, right) => Number(observed(right)) - Number(observed(left)));
}

export function readyBoat(world, ledger) {
  const boats = Object.keys(mainlineRecipes).filter(item => item.endsWith('_boat'));
  if (boats.some(item => world.inventory[item] > 0)) return null;
  for (const item of boats) {
    const candidate = inspectWork(itemTarget(item, 1), world, ledger);
    if (candidate.station?.op === 'craft') return candidate.station;
  }
  return null;
}
