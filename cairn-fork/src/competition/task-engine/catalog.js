// Fixed Minecraft rules for the first delivery. Task ids, world positions,
// seeds, and runtime routes deliberately do not belong in this catalog.
import { loadRecipeData } from './recipe-data.js';

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

export const ITEM_CATALOG = deepFreeze([
  'oak_log', 'stripped_oak_log', 'oak_planks',
  'spruce_log', 'stripped_spruce_log', 'spruce_planks',
  'birch_log', 'stripped_birch_log', 'birch_planks',
  'jungle_log', 'stripped_jungle_log', 'jungle_planks',
  'acacia_log', 'stripped_acacia_log', 'acacia_planks',
  'dark_oak_log', 'stripped_dark_oak_log', 'dark_oak_planks',
  'mangrove_log', 'stripped_mangrove_log', 'mangrove_planks',
  'cherry_log', 'stripped_cherry_log', 'cherry_planks',
  'pale_oak_log', 'stripped_pale_oak_log', 'pale_oak_planks',
  'stick', 'crafting_table', 'wooden_pickaxe', 'wooden_sword',
  'cobblestone', 'cobbled_deepslate', 'blackstone', 'stone_pickaxe', 'coal', 'charcoal', 'raw_iron', 'iron_ore', 'furnace',
  'iron_ingot', 'iron_pickaxe', 'iron_boots',
  // Odyssey import (commit 260303c8, MIT; see odyssey-import/manifest.json and
  // docs/project/odyssey-skill-library-integration-2026-11-19.md). Recipes stay
  // minecraft-data 1.21.11 derived; Odyssey tables only selected coverage.
  'diamond', 'emerald', 'redstone', 'lapis_lazuli', 'raw_gold', 'gold_ingot', 'raw_copper', 'copper_ingot',
  'granite', 'diorite', 'andesite', 'sandstone', 'smooth_sandstone', 'stone', 'smooth_stone',
  'stone_bricks', 'cracked_stone_bricks', 'deepslate', 'polished_deepslate', 'deepslate_bricks',
  'sand', 'gravel', 'dirt', 'glass', 'clay_ball', 'clay', 'brick', 'terracotta',
  'stone_sword', 'stone_axe', 'stone_shovel', 'stone_hoe',
  'iron_sword', 'iron_axe', 'iron_shovel', 'iron_hoe', 'iron_helmet', 'iron_chestplate', 'iron_leggings',
  'golden_sword', 'golden_axe', 'golden_shovel', 'golden_hoe', 'golden_pickaxe',
  'golden_helmet', 'golden_chestplate', 'golden_leggings', 'golden_boots',
  'diamond_sword', 'diamond_axe', 'diamond_shovel', 'diamond_hoe', 'diamond_pickaxe',
  'diamond_helmet', 'diamond_chestplate', 'diamond_leggings', 'diamond_boots',
  // Cooked meats are addressable goals; their raw-meat inputs depend on the
  // declared resource:kill_collect capability and resolve fails closed until
  // that executor exists. polished_deepslate is the verified minecraft-data
  // intermediate required by the deepslate_bricks recipe.
  'cooked_beef', 'cooked_porkchop', 'cooked_chicken', 'cooked_mutton',
  // Raw meats are NOT catalogued (locked decision odyssey-import discrepancies
  // #4): they remain kill-method intermediates resolved through KILL_SOURCES,
  // never top-level gatherable goals.
  // collect_mine probabilistic block drops (design contract kill-collect-mine
  // §1.2.1): the mined block differs from the goal item.
  'flint', 'wheat_seeds',
  // Foraged food: apple is a probabilistic leaf drop; berries/melon are deterministic.
  'apple', 'sweet_berries', 'melon_slice',
]);

// Nether fungi and bamboo are outside the ordinary overworld wood catalog.
export const UNSUPPORTED_WOOD_VARIANTS = deepFreeze([
  'crimson', 'warped', 'bamboo',
]);

const recipeData = loadRecipeData({ supportedItems: ITEM_CATALOG });
export const RECIPES = deepFreeze(recipeData.recipesByProduct);
export const RECIPE_DATA_METADATA = deepFreeze(recipeData.metadata);

// Tool requirements are non-consuming prerequisites, separate from recipes.
export const ACQUISITION_SOURCES = deepFreeze({
  oak_log: [{ block: 'oak_log', requiredTool: null }],
  stripped_oak_log: [{ block: 'stripped_oak_log', requiredTool: null }],
  spruce_log: [{ block: 'spruce_log', requiredTool: null }],
  stripped_spruce_log: [{ block: 'stripped_spruce_log', requiredTool: null }],
  birch_log: [{ block: 'birch_log', requiredTool: null }],
  stripped_birch_log: [{ block: 'stripped_birch_log', requiredTool: null }],
  jungle_log: [{ block: 'jungle_log', requiredTool: null }],
  stripped_jungle_log: [{ block: 'stripped_jungle_log', requiredTool: null }],
  acacia_log: [{ block: 'acacia_log', requiredTool: null }],
  stripped_acacia_log: [{ block: 'stripped_acacia_log', requiredTool: null }],
  dark_oak_log: [{ block: 'dark_oak_log', requiredTool: null }],
  stripped_dark_oak_log: [{ block: 'stripped_dark_oak_log', requiredTool: null }],
  mangrove_log: [{ block: 'mangrove_log', requiredTool: null }],
  stripped_mangrove_log: [{ block: 'stripped_mangrove_log', requiredTool: null }],
  cherry_log: [{ block: 'cherry_log', requiredTool: null }],
  stripped_cherry_log: [{ block: 'stripped_cherry_log', requiredTool: null }],
  pale_oak_log: [{ block: 'pale_oak_log', requiredTool: null }],
  stripped_pale_oak_log: [{ block: 'stripped_pale_oak_log', requiredTool: null }],
  cobblestone: [{ block: 'stone', requiredTool: 'wooden_pickaxe' }],
  netherrack: [{ block: 'netherrack', requiredTool: 'wooden_pickaxe' }],
  cobbled_deepslate: [
    { block: 'cobbled_deepslate', requiredTool: 'wooden_pickaxe' },
    // Odyssey map_name drop mapping: mining deepslate without Silk Touch drops
    // cobbled_deepslate. Both sources are legal in 1.21.11 (final-review decision).
    { block: 'deepslate', requiredTool: 'wooden_pickaxe' },
  ],
  blackstone: [{ block: 'blackstone', requiredTool: 'wooden_pickaxe' }],
  coal: [
    { block: 'coal_ore', requiredTool: 'wooden_pickaxe' },
    { block: 'deepslate_coal_ore', requiredTool: 'wooden_pickaxe' },
  ],
  raw_iron: [
    { block: 'iron_ore', requiredTool: 'stone_pickaxe' },
    { block: 'deepslate_iron_ore', requiredTool: 'stone_pickaxe' },
  ],
  // Odyssey import mine family (pre_tool.json + map_name.json, commit 260303c8).
  // Tool tiers verified against minecraft-data 1.21.11 harvestTools; block names
  // follow 1.21.11 (lapis_ore, not the 1.19.4 lapis_lazuli_ore).
  diamond: [
    { block: 'diamond_ore', requiredTool: 'iron_pickaxe' },
    { block: 'deepslate_diamond_ore', requiredTool: 'iron_pickaxe' },
  ],
  emerald: [
    { block: 'emerald_ore', requiredTool: 'iron_pickaxe' },
    { block: 'deepslate_emerald_ore', requiredTool: 'iron_pickaxe' },
  ],
  redstone: [
    { block: 'redstone_ore', requiredTool: 'iron_pickaxe' },
    { block: 'deepslate_redstone_ore', requiredTool: 'iron_pickaxe' },
  ],
  lapis_lazuli: [
    { block: 'lapis_ore', requiredTool: 'stone_pickaxe' },
    { block: 'deepslate_lapis_ore', requiredTool: 'stone_pickaxe' },
  ],
  raw_gold: [
    { block: 'gold_ore', requiredTool: 'iron_pickaxe' },
    { block: 'deepslate_gold_ore', requiredTool: 'iron_pickaxe' },
  ],
  raw_copper: [
    { block: 'copper_ore', requiredTool: 'stone_pickaxe' },
    { block: 'deepslate_copper_ore', requiredTool: 'stone_pickaxe' },
  ],
  granite: [{ block: 'granite', requiredTool: 'wooden_pickaxe' }],
  diorite: [{ block: 'diorite', requiredTool: 'wooden_pickaxe' }],
  andesite: [{ block: 'andesite', requiredTool: 'wooden_pickaxe' }],
  sandstone: [{ block: 'sandstone', requiredTool: 'wooden_pickaxe' }],
  // shovel is a speed hint only in pre_tool.json; these blocks have no
  // harvestTools requirement in 1.21.11.
  sand: [{ block: 'sand', requiredTool: null }],
  gravel: [{ block: 'gravel', requiredTool: null }],
  dirt: [
    { block: 'dirt', requiredTool: null },
    { block: 'grass_block', requiredTool: null },
  ],
  clay_ball: [{ block: 'clay', requiredTool: null }],
  // Probabilistic collect_mine drops: block !== item. The block always breaks
  // and drops its own block item; the goal item appears only on a loot roll.
  //   flint ← gravel: 10% (1/10)
  //   wheat_seeds ← short_grass: ~12.5% (1/8)
  // Rates come from Odyssey pre_collect.json (flint←gravel, wheat_seeds←grass)
  // crosschecked against vanilla 1.21.11 loot tables; minecraft-data drops
  // arrays are loot-table derived and left empty, so the rates are recorded here.
  // Note: Odyssey pre_collect names the source "grass"; in 1.21.11 that plant
  // block is short_grass (mcData id 130) — grass_block drops dirt, not seeds.
  flint: [{ block: 'gravel', requiredTool: null }],
  wheat_seeds: [{ block: 'short_grass', requiredTool: null }],
  // apple ← oak/dark_oak leaves: 0.5% (1/200) without shears or Silk Touch.
  apple: [
    { block: 'oak_leaves', requiredTool: null },
    { block: 'dark_oak_leaves', requiredTool: null },
  ],
  // sweet_berries ← mature bush (age >= 2 drops 1-3 berries; candidates filter age).
  sweet_berries: [{ block: 'sweet_berry_bush', requiredTool: null }],
  // melon_slice ← melon block: 3-7 slices, jungle biome.
  melon_slice: [{ block: 'melon', requiredTool: null }],
});

// Per-item probabilistic drop rate used to size the per-node retry budget in
// the controller (Math.ceil(1 / rate) * 3; design contract §1.2.4).
export const DROP_PROBABILITIES = deepFreeze({
  flint: 0.10,
  wheat_seeds: 0.125,
  apple: 0.005,
});

// Contract §1.2.4: a probabilistic collect_mine leaf gets at most
// Math.ceil(1 / dropProbability) * PROBABILISTIC_DROP_BUDGET_MULTIPLIER attempts
// per goal before the node is failed (budget) and the planner replans.
// flint (10%) → ceil(10) * 3 = 30; wheat_seeds (12.5%) → ceil(8) * 3 = 24.
// Deterministic collect items return null: their existing retry policy is unchanged.
export const PROBABILISTIC_DROP_BUDGET_MULTIPLIER = 3;
export function probabilisticDropBudget(item) {
  const probability = DROP_PROBABILITIES[item];
  return probability ? Math.ceil(1 / probability) * PROBABILISTIC_DROP_BUDGET_MULTIPLIER : null;
}

// Contract §2.2: passive overworld mob → conservative-minimum raw-meat drop,
// crosschecked against vanilla 1.21.11 loot tables and Odyssey pre_collect.json
// (beef←cow, porkchop←pig, chicken←chicken, mutton←sheep). The first kill
// guarantees >=1 drop; extra random drops are declared at the conservative
// minimum (outputPerExecution=1). These are NOT ACQUISITION_SOURCES entries:
// adding them would generate block-collect methods instead of kill methods.
export const KILL_SOURCES = deepFreeze({
  beef: { mob: 'cow' },
  porkchop: { mob: 'pig' },
  chicken: { mob: 'chicken' },
  mutton: { mob: 'sheep' },
});

// Odyssey import smelt family (pre_smelt.json, commit 260303c8, MIT). Input/output
// pairs crosschecked against vanilla 1.21.11; coal/charcoal each smelt 8 items.
// Cooked meats keep furnace only: executeLeaf supports furnace/blast_furnace and
// smoker execution is not implemented yet (final-review decision; raw-meat inputs
// additionally depend on the declared resource:kill_collect capability).
const coalSmeltRule = (inputs, furnaceTypes = ['furnace']) => ({
  inputSources: inputs.map(item => ({ item, unitsPerOutput: 1 })),
  combineInputs: true,
  gatherMissingAs: inputs[0],
  fuel: 'coal',
  fuels: ['coal', 'charcoal'],
  itemsPerFuelEstimate: 8,
  furnaceTypes,
});

export const SMELTING_RULES = deepFreeze({
  charcoal: {
    inputSources: [
      { item: 'oak_log', unitsPerOutput: 1 },
      { item: 'spruce_log', unitsPerOutput: 1 },
      { item: 'birch_log', unitsPerOutput: 1 },
      { item: 'jungle_log', unitsPerOutput: 1 },
      { item: 'acacia_log', unitsPerOutput: 1 },
      { item: 'dark_oak_log', unitsPerOutput: 1 },
      { item: 'mangrove_log', unitsPerOutput: 1 },
      { item: 'cherry_log', unitsPerOutput: 1 },
      { item: 'pale_oak_log', unitsPerOutput: 1 },
    ],
    combineInputs: true,
    gatherMissingAs: 'oak_log',
    fuel: 'oak_planks',
    fuels: [
      'oak_planks', 'spruce_planks', 'birch_planks', 'jungle_planks', 'acacia_planks',
      'dark_oak_planks', 'mangrove_planks', 'cherry_planks', 'pale_oak_planks',
    ],
    itemsPerFuelEstimate: 1,
    furnaceTypes: ['furnace'],
  },
  iron_ingot: {
    inputSources: [
      { item: 'raw_iron', unitsPerOutput: 1 },
      { item: 'iron_ore', unitsPerOutput: 1 },
    ],
    combineInputs: true,
    gatherMissingAs: 'raw_iron',
    fuel: 'coal',
    fuels: ['coal', 'charcoal'],
    itemsPerFuelEstimate: 8,
    furnaceTypes: ['furnace', 'blast_furnace'],
  },
  gold_ingot: coalSmeltRule(['raw_gold', 'gold_ore'], ['furnace', 'blast_furnace']),
  copper_ingot: coalSmeltRule(['raw_copper', 'copper_ore'], ['furnace', 'blast_furnace']),
  stone: coalSmeltRule(['cobblestone']),
  smooth_stone: coalSmeltRule(['stone']),
  smooth_sandstone: coalSmeltRule(['sandstone']),
  glass: coalSmeltRule(['sand']),
  brick: coalSmeltRule(['clay_ball']),
  terracotta: coalSmeltRule(['clay']),
  deepslate: coalSmeltRule(['cobbled_deepslate']),
  cracked_stone_bricks: coalSmeltRule(['stone_bricks']),
  cooked_beef: coalSmeltRule(['beef']),
  cooked_porkchop: coalSmeltRule(['porkchop']),
  cooked_chicken: coalSmeltRule(['chicken']),
  cooked_mutton: coalSmeltRule(['mutton']),
});

export function allocateSmeltingInputs(product, outputCount, inventory = {}) {
  const rule = SMELTING_RULES[product];
  if (!rule) throw new Error('unsupported_smelting_method');
  if (!Number.isSafeInteger(outputCount) || outputCount <= 0) {
    throw new Error('invalid_smelting_output_count');
  }
  if (!inventory || typeof inventory !== 'object' || Array.isArray(inventory)) {
    throw new Error('invalid_smelting_inventory');
  }

  const unitsPerOutput = rule.inputSources[0]?.unitsPerOutput;
  if (!Number.isSafeInteger(unitsPerOutput) || unitsPerOutput <= 0
    || new Set(rule.inputSources.map(source => source.item)).size !== rule.inputSources.length
    || !rule.inputSources.every(source => source.unitsPerOutput === unitsPerOutput)
    || typeof rule.gatherMissingAs !== 'string') {
    throw new Error('unsupported_smelting_rule');
  }
  const requiredUnits = outputCount * unitsPerOutput;
  if (!Number.isSafeInteger(requiredUnits) || requiredUnits <= 0) {
    throw new Error('invalid_smelting_output_count');
  }

  const availableBySource = rule.inputSources.map(source => {
    const available = Object.hasOwn(inventory, source.item) ? inventory[source.item] : 0;
    if (!Number.isSafeInteger(available) || available < 0) {
      throw new Error('invalid_smelting_inventory');
    }
    return available;
  });

  let remaining = requiredUnits;
  const inputRequirements = {};
  for (const [index, source] of rule.inputSources.entries()) {
    const available = availableBySource[index];
    const used = Math.min(remaining, available);
    if (used > 0) inputRequirements[source.item] = used;
    remaining -= used;
    if (remaining === 0) break;
  }

  const gather = remaining > 0 ? { item: rule.gatherMissingAs, count: remaining } : null;
  if (gather) {
    inputRequirements[gather.item] = (inputRequirements[gather.item] ?? 0) + gather.count;
  }
  return { inputRequirements, gather };
}
