import test from 'node:test';
import assert from 'node:assert/strict';
import minecraftData from 'minecraft-data';
import { ITEM_CATALOG, RECIPES, ACQUISITION_SOURCES, SMELTING_RULES,
  allocateSmeltingInputs } from '../../src/competition/task-engine/catalog.js';
import { normalizeRecipeData } from '../../src/competition/task-engine/recipe-data.js';
import { createLegacyMethodRegistry } from '../../src/competition/task-engine/registry/legacy-backend.js';

const overworldWood = ['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove', 'cherry', 'pale_oak'];

test('catalog supports every overworld log, stripped log, and matching planks recipe from minecraft-data', () => {
  for (const wood of overworldWood) {
    for (const item of [`${wood}_log`, `stripped_${wood}_log`, `${wood}_planks`]) {
      assert.ok(ITEM_CATALOG.includes(item), `${item} is catalogued`);
    }
    for (const log of [`${wood}_log`, `stripped_${wood}_log`]) {
      assert.ok(RECIPES[`${wood}_planks`].some(recipe => recipe.status === 'ready'
        && recipe.inputs[log] === 1 && Object.keys(recipe.inputs).length === 1),
      `${wood}_planks can be crafted from ${log}`);
    }
  }
});

test('stone pickaxe recipe alternatives remain distinct legal material choices', () => {
  for (const material of ['cobblestone', 'cobbled_deepslate', 'blackstone']) {
    assert.ok(ITEM_CATALOG.includes(material), `${material} is catalogued`);
    assert.ok(RECIPES.stone_pickaxe.some(recipe => recipe.status === 'ready'
      && recipe.inputs[material] === 3 && recipe.inputs.stick === 2
      && Object.keys(recipe.inputs).length === 2), `${material} recipe is represented`);
  }
  assert.deepEqual(ACQUISITION_SOURCES.cobbled_deepslate, [
    { block: 'cobbled_deepslate', requiredTool: 'wooden_pickaxe' },
    { block: 'deepslate', requiredTool: 'wooden_pickaxe' },
  ]);
  assert.deepEqual(ACQUISITION_SOURCES.blackstone, [
    { block: 'blackstone', requiredTool: 'wooden_pickaxe' },
  ]);
  assert.ok(RECIPES.stone_pickaxe.some(recipe => recipe.status === 'ready'
    && recipe.inputs.cobblestone === 1 && recipe.inputs.cobbled_deepslate === 1
    && recipe.inputs.blackstone === 1 && recipe.inputs.stick === 2),
  'each stone tool slot can use a different supported material');
  assert.ok(RECIPES.furnace.some(recipe => recipe.status === 'ready'
    && recipe.inputs.cobblestone === 1 && recipe.inputs.cobbled_deepslate === 1
    && recipe.inputs.blackstone === 6),
  'stone materials can also be mixed across furnace slots');
});

test('charcoal has a real log smelting dependency and all log variants have mapped sources', () => {
  assert.ok(SMELTING_RULES.charcoal, 'charcoal can be produced by smelting a log');
  assert.ok(SMELTING_RULES.charcoal.inputSources.some(source => source.item === 'oak_log'));
  assert.deepEqual(SMELTING_RULES.charcoal.fuels, overworldWood.map(wood => `${wood}_planks`));
  assert.equal(SMELTING_RULES.charcoal.fuel, 'oak_planks');
  assert.equal(SMELTING_RULES.charcoal.itemsPerFuelEstimate, 1);
  assert.deepEqual(SMELTING_RULES.charcoal.furnaceTypes, ['furnace']);
  assert.deepEqual(SMELTING_RULES.iron_ingot.fuels, ['coal', 'charcoal']);
  for (const wood of overworldWood) {
    for (const log of [`${wood}_log`, `stripped_${wood}_log`]) {
      assert.deepEqual(ACQUISITION_SOURCES[log], [{ block: log, requiredTool: null }],
        `${log} has an acquisition source`);
    }
  }
});

test('array ingredients normalize into separate alternatives instead of requiring every choice', () => {
  const base = minecraftData('1.21.11');
  const data = { ...base, recipes: { ...base.recipes } };
  const product = data.itemsByName.oak_planks;
  const oak = data.itemsByName.oak_log;
  const strippedOak = data.itemsByName.stripped_oak_log;
  data.recipes[product.id] = [{ ingredients: [[oak.id, strippedOak.id]],
    result: { id: product.id, count: 4 } }];
  const normalized = normalizeRecipeData(data, { supportedItems: ['oak_planks', 'oak_log', 'stripped_oak_log'] });
  assert.deepEqual(normalized.recipesByProduct.oak_planks
    .filter(recipe => recipe.status === 'ready').map(recipe => recipe.inputs).sort((a, b) => Object.keys(a)[0].localeCompare(Object.keys(b)[0])),
  [{ oak_log: 1 }, { stripped_oak_log: 1 }]);
});

test('smelting rules use the configured coal fuel and input allocation keeps its legacy result shape', () => {
  assert.equal(SMELTING_RULES.iron_ingot.fuel, 'coal');
  assert.equal(SMELTING_RULES.charcoal.fuel, 'oak_planks');
  const allocation = allocateSmeltingInputs('iron_ingot', 3, { raw_iron: 1, iron_ore: 1 });
  assert.deepEqual(Object.keys(allocation).sort(), ['gather', 'inputRequirements']);
  assert.deepEqual(allocation.gather, { item: 'raw_iron', count: 1 });
});

test('the legacy registry can smelt with charcoal already in inventory', () => {
  const facilities = [{ type: 'furnace', verified: true, bindingId: 'test-furnace',
    sourceEventId: 'observed-furnace', pos: [0, 64, 0], dimension: 'overworld' }];
  const registry = createLegacyMethodRegistry({ facilities, client: { call: async () => ({}) }, readFacts: async () => ({}) });
  const result = registry.resolve({ target: { item: 'iron_ingot', quantity: 1, mode: 'total' },
    inventory: { raw_iron: 1, charcoal: 1, wooden_pickaxe: 1 }, facilities });
  assert.equal(result.status, 'ready', result.reason);
  assert.equal(result.steps.length, 1);
  assert.ok(result.steps[0].inputs.some(input => input.item === 'charcoal'));
});
