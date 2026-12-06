import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import minecraftData from 'minecraft-data';
import { recipeOutput, recipeRequirements } from '../../state/materials.js';

export const RECIPE_GAME_VERSION = '1.21.11';
const require = createRequire(import.meta.url);
const packageVersion = require('minecraft-data/package.json').version;

export class RecipeDataError extends Error {
  constructor(code) {
    super(code);
    this.name = 'RecipeDataError';
    this.code = code;
  }
}

function fail(code) {
  throw new RecipeDataError(code);
}

function stableJson(value) {
  if (value === undefined) return '"[undefined]"';
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function digest(value) {
  return createHash('sha256').update(stableJson(value)).digest('hex');
}

function itemForId(data, id) {
  if (!Number.isSafeInteger(id) || id < 0) return null;
  return data.items?.[id]?.name ?? data.itemsById?.[id]?.name ?? null;
}

function itemForIngredient(data, entry) {
  if (entry === null || entry === undefined) return null;
  if (typeof entry === 'number') {
    const name = itemForId(data, entry);
    if (!name) fail('unknown_recipe_item_id');
    return name;
  }
  if (Array.isArray(entry)) fail('ingredient_alternatives_unsupported');
  if (!entry || typeof entry !== 'object') fail('unsupported_ingredient_structure');
  const hasName = Object.hasOwn(entry, 'name');
  const idFields = ['id', 'type'].filter(field => Object.hasOwn(entry, field));
  const hasId = idFields.length > 0;
  let namedItem;
  let idItem;
  if (hasName) {
    if (typeof entry.name !== 'string') fail('unsupported_ingredient_structure');
    namedItem = entry.name.replace(/^minecraft:/, '');
    if (!data.itemsByName?.[namedItem]) fail('unknown_recipe_item_name');
  }
  if (hasId) {
    const idItems = idFields.map(field => itemForId(data, entry[field]));
    if (idItems.some(item => !item)) fail('unknown_recipe_item_id');
    if (idItems.some(item => item !== idItems[0])) fail('recipe_ingredient_id_type_mismatch');
    idItem = idItems[0];
  }
  if (!hasName && !hasId) fail('unsupported_ingredient_structure');
  if (namedItem && idItem && namedItem !== idItem) fail('recipe_ingredient_id_name_mismatch');
  const name = namedItem ?? idItem;
  if (entry.count !== undefined && (!Number.isSafeInteger(entry.count) || entry.count <= 0)) {
    fail('invalid_recipe_ingredient_count');
  }
  return name;
}

function expandIngredientAlternatives(recipe) {
  const variants = [structuredClone(recipe)];
  const locations = [];
  for (const [rowIndex, row] of (recipe.inShape ?? []).entries()) {
    for (const [columnIndex, cell] of row.entries()) {
      if (Array.isArray(cell)) locations.push({
        get: variant => variant.inShape[rowIndex][columnIndex],
        set: (variant, value) => { variant.inShape[rowIndex][columnIndex] = value; },
      });
    }
  }
  for (const [index, ingredient] of (recipe.ingredients ?? []).entries()) {
    if (Array.isArray(ingredient)) locations.push({
      get: variant => variant.ingredients[index],
      set: (variant, value) => { variant.ingredients[index] = value; },
    });
  }

  let expanded = variants;
  for (const location of locations) {
    const next = [];
    for (const variant of expanded) {
      const choices = location.get(variant);
      if (!choices.length) fail('empty_ingredient_alternatives');
      for (const choice of choices) {
        const copy = structuredClone(variant);
        location.set(copy, structuredClone(choice));
        next.push(copy);
      }
    }
    expanded = next;
  }
  return expanded;
}

const stoneToolMaterials = new Set(['cobblestone', 'cobbled_deepslate', 'blackstone']);

function expandRecipeMaterialMixes(recipes, data) {
  const groups = new Map();
  const expanded = [];
  for (const recipe of recipes) {
    if (!Array.isArray(recipe?.inShape)) {
      expanded.push(recipe);
      continue;
    }
    const shapeKey = recipe.inShape.map(row => row.map(cell => {
      if (cell === null || cell === undefined) return null;
      const name = typeof cell === 'number' ? itemForId(data, cell) : null;
      return stoneToolMaterials.has(name) ? '[stone-tool-material]' : cell;
    }));
    const key = stableJson({ result: recipe.result, shape: shapeKey });
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(recipe);
  }

  for (const group of groups.values()) {
    if (group.length < 2) {
      expanded.push(...group);
      continue;
    }
    const locations = [];
    for (const [rowIndex, row] of group[0].inShape.entries()) {
      for (const [columnIndex, cell] of row.entries()) {
        if (cell === null || cell === undefined) continue;
        const choices = [...new Set(group.map(recipe => recipe.inShape[rowIndex][columnIndex]))];
        if (choices.length > 1) locations.push({ rowIndex, columnIndex, choices });
      }
    }
    if (!locations.length || locations.some(location =>
      location.choices.some(id => !stoneToolMaterials.has(itemForId(data, id))))) {
      expanded.push(...group);
      continue;
    }

    let variants = [structuredClone(group[0])];
    for (const location of locations) {
      variants = variants.flatMap(variant => location.choices.map(choice => {
        const copy = structuredClone(variant);
        copy.inShape[location.rowIndex][location.columnIndex] = choice;
        return copy;
      }));
    }
    expanded.push(...variants);
  }
  return expanded;
}

function addStrippedLogRecipe(product, recipe, data) {
  const wood = product.endsWith('_planks') ? product.slice(0, -'_planks'.length) : null;
  if (!wood || !Array.isArray(recipe.ingredients) || recipe.ingredients.length !== 1) return [recipe];
  const input = recipe.ingredients[0];
  if (Array.isArray(input)) return [recipe];
  const inputName = typeof input === 'number' ? itemForId(data, input) : input?.name?.replace(/^minecraft:/, '');
  if (inputName !== `${wood}_log`) return [recipe];
  const strippedName = `stripped_${wood}_log`;
  const strippedItem = data.itemsByName?.[strippedName];
  if (!strippedItem) return [recipe];
  return [recipe, { ...structuredClone(recipe), ingredients: [strippedItem.id] }];
}

function trimOuterEmpty(shape, data) {
  let top = 0;
  let bottom = shape.length - 1;
  const emptyRow = row => row.every(entry => entry === null || entry === undefined);
  while (top <= bottom && emptyRow(shape[top])) top++;
  while (bottom >= top && emptyRow(shape[bottom])) bottom--;
  if (top > bottom) fail('empty_recipe_shape');
  let left = 0;
  let right = shape[0].length - 1;
  const emptyColumn = column => shape.slice(top, bottom + 1)
    .every(row => row[column] === null || row[column] === undefined);
  while (left <= right && emptyColumn(left)) left++;
  while (right >= left && emptyColumn(right)) right--;
  if (left > right) fail('empty_recipe_shape');
  const trimmedShape = shape.slice(top, bottom + 1)
    .map(row => row.slice(left, right + 1)
      .map(entry => entry === null || entry === undefined ? null : itemForIngredient(data, entry)));
  return { width: right - left + 1, height: bottom - top + 1, shape: trimmedShape };
}

function inspectLayout(recipe, data) {
  if (recipe.outShape !== undefined) fail('returned_container_unsupported');
  if (recipe.delta !== undefined) fail('delta_recipe_unsupported');
  const hasShape = Object.hasOwn(recipe, 'inShape');
  const hasIngredients = Object.hasOwn(recipe, 'ingredients');
  if (hasShape && hasIngredients) fail('ambiguous_recipe_layout');
  if (hasShape) {
    if (!Array.isArray(recipe.inShape) || !recipe.inShape.length
      || recipe.inShape.some(row => !Array.isArray(row))) {
      fail('unsupported_recipe_shape');
    }
    const rowWidth = recipe.inShape[0].length;
    if (!rowWidth || recipe.inShape.some(row => row.length !== rowWidth)) fail('unsupported_recipe_shape');
    let occupiedSlots = 0;
    for (const row of recipe.inShape) {
      for (const cell of row) {
        if (cell === null || cell === undefined) continue;
        itemForIngredient(data, cell);
        occupiedSlots++;
      }
    }
    if (!occupiedSlots) fail('empty_recipe_shape');
    const trimmed = trimOuterEmpty(recipe.inShape, data);
    return { layout: { kind: 'shaped', ...trimmed, occupiedSlots },
      facility: trimmed.width <= 2 && trimmed.height <= 2 ? 'inventory' : 'crafting_table' };
  }
  if (hasIngredients) {
    if (!Array.isArray(recipe.ingredients)) fail('unsupported_recipe_ingredients');
    if (!recipe.ingredients.length) fail('empty_recipe_ingredients');
    let occupiedSlots = 0;
    for (const ingredient of recipe.ingredients) {
      if (ingredient === null || ingredient === undefined) continue;
      itemForIngredient(data, ingredient);
      occupiedSlots++;
    }
    if (!occupiedSlots) fail('empty_recipe_ingredients');
    return { layout: { kind: 'shapeless', occupiedSlots },
      facility: occupiedSlots <= 4 ? 'inventory' : 'crafting_table' };
  }
  fail('unsupported_recipe_layout');
}

function sourceRecord(gameVersion) {
  return { provider: 'minecraft-data', gameVersion };
}

function unsupportedRecipe(product, recipe, gameVersion, reason) {
  const source = sourceRecord(gameVersion);
  const methodId = `craft:${product}:${digest({ product, source, recipe })}`;
  return { kind: 'craft', product, methodId, status: 'unsupported_recipe_format', reason, source };
}

function normalizeCandidate(product, recipe, data, supportedSet, gameVersion) {
  const source = sourceRecord(gameVersion);
  try {
    if (!recipe || typeof recipe !== 'object' || Array.isArray(recipe)) fail('unsupported_recipe_structure');
    const resultKeys = ['result', 'out', 'output'].filter(key => Object.hasOwn(recipe, key));
    if (resultKeys.length !== 1) fail('unsupported_recipe_result_structure');
    const rawResult = recipe[resultKeys[0]];
    if (!rawResult || typeof rawResult !== 'object' || Array.isArray(rawResult)
      || !Number.isSafeInteger(rawResult.id) || rawResult.id < 0
      || !Number.isSafeInteger(rawResult.count) || rawResult.count <= 0) {
      fail('invalid_recipe_result');
    }
    const actualOutputName = itemForId(data, rawResult.id);
    if (!actualOutputName) fail('unknown_recipe_output_id');
    const parsedOutput = recipeOutput(recipe, data);
    if (!parsedOutput?.name || parsedOutput.name !== product || parsedOutput.name !== actualOutputName
      || parsedOutput.count !== rawResult.count) fail('recipe_output_mismatch');

    const { layout, facility } = inspectLayout(recipe, data);
    const requirements = recipeRequirements(recipe, data);
    const inputs = {};
    for (const [item, count] of Object.entries(requirements || {})) {
      if (!data.itemsByName?.[item] || !Number.isSafeInteger(count) || count <= 0) {
        fail('invalid_recipe_requirements');
      }
      inputs[item] = count;
    }
    if (!Object.keys(inputs).length) fail('empty_recipe_requirements');
    const sortedInputs = Object.fromEntries(Object.entries(inputs).sort(([a], [b]) => a.localeCompare(b)));
    const unsupportedInputs = Object.keys(sortedInputs).filter(item => !supportedSet.has(item));
    const normalized = { kind: 'craft', product, outputCount: rawResult.count, inputs: sortedInputs,
      facility, layout, source };
    const methodId = `craft:${product}:${digest(normalized)}`;
    return { ...normalized, methodId,
      status: unsupportedInputs.length ? 'unsupported_inputs' : 'ready',
      ...(unsupportedInputs.length ? { unsupportedInputs, reason: 'unsupported_recipe_inputs' } : {}),
    };
  } catch (error) {
    const reason = error instanceof RecipeDataError ? error.code : 'unsupported_recipe_format';
    return unsupportedRecipe(product, recipe, gameVersion, reason);
  }
}

export function normalizeRecipeData(data, {
  supportedItems, gameVersion = RECIPE_GAME_VERSION, packageVersion: currentPackageVersion = packageVersion,
} = {}) {
  if (!data || typeof data !== 'object' || !data.version || !data.itemsByName || !data.recipes) {
    fail('recipe_data_unavailable');
  }
  if (!Array.isArray(supportedItems) || !supportedItems.length) fail('recipe_item_whitelist_required');
  if (data.version.minecraftVersion !== gameVersion) fail('recipe_data_version_mismatch');

  const itemIds = {};
  for (const name of supportedItems) {
    const item = data.itemsByName[name];
    if (!item || !Number.isSafeInteger(item.id)) fail('recipe_item_missing');
    itemIds[name] = item.id;
  }

  const supportedSet = new Set(supportedItems);
  const recipesByProduct = {};
  for (const product of [...supportedItems].sort()) {
    const rawRecipes = data.recipes[itemIds[product]] ?? [];
    if (!Array.isArray(rawRecipes)) {
      recipesByProduct[product] = [unsupportedRecipe(product, rawRecipes, gameVersion, 'unsupported_recipe_list')];
      continue;
    }
    const byMethodId = new Map();
    for (const recipe of expandRecipeMaterialMixes(rawRecipes, data)) {
      for (const sourcedRecipe of addStrippedLogRecipe(product, recipe, data)) {
        for (const variant of expandIngredientAlternatives(sourcedRecipe)) {
          const normalized = normalizeCandidate(product, variant, data, supportedSet, gameVersion);
          byMethodId.set(normalized.methodId, normalized);
        }
      }
    }
    recipesByProduct[product] = [...byMethodId.values()].sort((a, b) => a.methodId.localeCompare(b.methodId));
  }

  const normalizedEntries = Object.entries(recipesByProduct)
    .flatMap(([product, recipes]) => recipes.map(recipe => ({ product, ...recipe })))
    .sort((a, b) => a.product.localeCompare(b.product) || a.methodId.localeCompare(b.methodId));
  const metadata = {
    provider: 'minecraft-data',
    packageVersion: currentPackageVersion,
    requestedGameVersion: gameVersion,
    returnedGameVersion: data.version.minecraftVersion,
    returnedDataVersion: data.version.dataVersion,
    recipeDigest: digest(normalizedEntries),
  };
  return { recipesByProduct, metadata };
}

export function loadRecipeData({ supportedItems, gameVersion = RECIPE_GAME_VERSION, dataFactory = minecraftData } = {}) {
  let data;
  try { data = dataFactory(gameVersion); }
  catch { fail('recipe_data_unavailable'); }
  return normalizeRecipeData(data, { supportedItems, gameVersion });
}
