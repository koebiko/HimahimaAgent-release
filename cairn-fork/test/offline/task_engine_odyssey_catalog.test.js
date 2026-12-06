import test from 'node:test';
import assert from 'node:assert/strict';
import { ITEM_CATALOG, RECIPES, ACQUISITION_SOURCES, SMELTING_RULES,
  allocateSmeltingInputs } from '../../src/competition/task-engine/catalog.js';

// Locks the Odyssey import production wiring (contract:
// docs/project/odyssey-skill-library-integration-2026-11-19.md; source commit
// 260303c8c0c5afd86d8b50edffb5ffac0de01d4f, MIT). Recipe truth stays
// minecraft-data 1.21.11; these assertions guard the final-review decisions.

test('Odyssey mine family keeps verified 1.21.11 tool tiers and block names', () => {
  const ironTier = {
    diamond: ['diamond_ore', 'deepslate_diamond_ore'],
    emerald: ['emerald_ore', 'deepslate_emerald_ore'],
    redstone: ['redstone_ore', 'deepslate_redstone_ore'],
    raw_gold: ['gold_ore', 'deepslate_gold_ore'],
  };
  for (const [item, blocks] of Object.entries(ironTier)) {
    assert.deepEqual(ACQUISITION_SOURCES[item],
      blocks.map(block => ({ block, requiredTool: 'iron_pickaxe' })), `${item} needs iron pickaxe`);
  }
  const stoneTier = {
    lapis_lazuli: ['lapis_ore', 'deepslate_lapis_ore'],
    raw_copper: ['copper_ore', 'deepslate_copper_ore'],
  };
  for (const [item, blocks] of Object.entries(stoneTier)) {
    assert.deepEqual(ACQUISITION_SOURCES[item],
      blocks.map(block => ({ block, requiredTool: 'stone_pickaxe' })), `${item} needs stone pickaxe`);
  }
  for (const item of ['granite', 'diorite', 'andesite', 'sandstone']) {
    assert.deepEqual(ACQUISITION_SOURCES[item], [{ block: item, requiredTool: 'wooden_pickaxe' }]);
  }
  for (const item of ['sand', 'gravel']) {
    assert.deepEqual(ACQUISITION_SOURCES[item], [{ block: item, requiredTool: null }]);
  }
  assert.deepEqual(ACQUISITION_SOURCES.dirt, [
    { block: 'dirt', requiredTool: null },
    { block: 'grass_block', requiredTool: null },
  ]);
  assert.deepEqual(ACQUISITION_SOURCES.clay_ball, [{ block: 'clay', requiredTool: null }]);
});

test('Odyssey craft items are catalogued with ready minecraft-data recipes', () => {
  const craftItems = ['stone_sword', 'stone_axe', 'stone_shovel', 'stone_hoe',
    'iron_sword', 'iron_axe', 'iron_shovel', 'iron_hoe', 'iron_helmet', 'iron_chestplate', 'iron_leggings',
    'golden_sword', 'golden_axe', 'golden_shovel', 'golden_hoe', 'golden_pickaxe',
    'golden_helmet', 'golden_chestplate', 'golden_leggings', 'golden_boots',
    'diamond_sword', 'diamond_axe', 'diamond_shovel', 'diamond_hoe', 'diamond_pickaxe',
    'diamond_helmet', 'diamond_chestplate', 'diamond_leggings', 'diamond_boots',
    'stone_bricks', 'clay', 'polished_deepslate', 'deepslate_bricks'];
  for (const item of craftItems) {
    assert.ok(ITEM_CATALOG.includes(item), `${item} is catalogued`);
    assert.ok(RECIPES[item].some(recipe => recipe.status === 'ready'), `${item} has a ready recipe`);
  }
  // Final-review decision: minecraft-data truth is 4 polished_deepslate -> 4,
  // not the Odyssey 1.19.4 drift value of 1.
  const bricks = RECIPES.deepslate_bricks.filter(recipe => recipe.status === 'ready');
  assert.ok(bricks.some(recipe => recipe.inputs.polished_deepslate === 4 && recipe.outputCount === 4));
});

test('Odyssey smelt rules are well-formed and keep executable furnace types', () => {
  const singleInput = {
    stone: 'cobblestone', smooth_stone: 'stone', smooth_sandstone: 'sandstone',
    glass: 'sand', brick: 'clay_ball', terracotta: 'clay',
    deepslate: 'cobbled_deepslate', cracked_stone_bricks: 'stone_bricks',
    cooked_beef: 'beef', cooked_porkchop: 'porkchop',
    cooked_chicken: 'chicken', cooked_mutton: 'mutton',
  };
  for (const [product, input] of Object.entries(singleInput)) {
    const rule = SMELTING_RULES[product];
    assert.ok(rule, `${product} has a smelting rule`);
    assert.deepEqual(rule.inputSources, [{ item: input, unitsPerOutput: 1 }]);
    assert.equal(rule.gatherMissingAs, input);
    assert.equal(rule.fuel, 'coal');
    assert.deepEqual(rule.fuels, ['coal', 'charcoal']);
    assert.equal(rule.itemsPerFuelEstimate, 8);
    // executeLeaf only supports furnace/blast_furnace; smoker stays declared.
    assert.deepEqual(rule.furnaceTypes, ['furnace'], `${product} keeps executable furnace types`);
    const allocation = allocateSmeltingInputs(product, 2, { [input]: 1 });
    assert.deepEqual(allocation.gather, { item: input, count: 1 });
  }
  for (const [product, inputs] of Object.entries({
    gold_ingot: ['raw_gold', 'gold_ore'], copper_ingot: ['raw_copper', 'copper_ore'],
  })) {
    const rule = SMELTING_RULES[product];
    assert.deepEqual(rule.inputSources, inputs.map(item => ({ item, unitsPerOutput: 1 })));
    assert.deepEqual(rule.furnaceTypes, ['furnace', 'blast_furnace']);
    assert.equal(rule.gatherMissingAs, inputs[0]);
  }
});

test('kill dependents stay declared-only; collect_mine probabilistic drops are wired', () => {
  // Raw meats have no acquisition method until the kill_collect capability gets
  // an executor (B/C block); they must not appear as gatherable sources.
  for (const meat of ['beef', 'porkchop', 'chicken', 'mutton']) {
    assert.equal(ACQUISITION_SOURCES[meat], undefined);
    assert.ok(!ITEM_CATALOG.includes(meat), `${meat} stays outside the craft catalog`);
  }
  for (const cooked of ['cooked_beef', 'cooked_porkchop', 'cooked_chicken', 'cooked_mutton']) {
    assert.ok(ITEM_CATALOG.includes(cooked), `${cooked} is an addressable goal`);
  }
  // collect_mine (A block): probabilistic drops are catalogued and wired to
  // their source blocks; the drop target differs from the mined block.
  assert.ok(ITEM_CATALOG.includes('flint'), 'flint is catalogued');
  assert.ok(ITEM_CATALOG.includes('wheat_seeds'), 'wheat_seeds is catalogued');
  assert.deepEqual(ACQUISITION_SOURCES.flint, [{ block: 'gravel', requiredTool: null }]);
  assert.deepEqual(ACQUISITION_SOURCES.wheat_seeds, [{ block: 'short_grass', requiredTool: null }]);
});

test('wooden_sword is catalogued with ready overworld-plank recipes', () => {
  assert.ok(ITEM_CATALOG.includes('wooden_sword'));
  const ready = RECIPES.wooden_sword.filter(recipe => recipe.status === 'ready');
  assert.ok(ready.length >= 9, `expected the nine overworld plank recipes, got ${ready.length}`);
  assert.ok(ready.every(recipe => recipe.inputs.stick === 1
    && Object.keys(recipe.inputs).some(name => /_planks$/.test(name))));
});