#!/usr/bin/env node
// Generate TinyJev choice SFT samples from structured A-class facts.
//
// A-class sources are already authoritative (minecraft-data 1.21.11 + the local
// achievement catalog), so "cleaning" here means governing *what may become a
// training sample*: whitelist, recipe-variant collapse, answer uniqueness,
// distractor falsity, answer leakage, token budget, duplicate facts and split
// hygiene. Every rejection is counted with a stable reason code in stats.json.
//
// Usage:
//   node scripts/generate-tinyjev-fact-dataset.js
//   node scripts/generate-tinyjev-fact-dataset.js --out ../../datasets/tinyjev-fact-v1 --seed 7

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import minecraftData from 'minecraft-data';
import {
  ITEM_CATALOG, RECIPES, SMELTING_RULES, ACQUISITION_SOURCES, UNSUPPORTED_WOOD_VARIANTS,
  RECIPE_DATA_METADATA,
} from '../src/competition/task-engine/catalog.js';
import { loadRecipeData } from '../src/competition/task-engine/recipe-data.js';
import {
  listRuleMetadata, getRawAdvancement, getCriteriaReference, metadata as achievementMeta,
} from '../src/competition/achievement-catalog/index.js';

const GAME_VERSION = '1.21.11';
const SOFT_BUDGET = 512;
const HARD_BUDGET = 1024;
const SCRIPT_ROOT = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_ROOT, '..', '..');

const argv = process.argv.slice(2);
const flag = name => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : null;
};
const OUT_DIR = resolve(flag('out') ?? join(REPO_ROOT, 'datasets', 'tinyjev-fact-v1'));
const SEED = Number(flag('seed') ?? 20261118);
const MAX_PER_FAMILY = Number(flag('max-per-family') ?? 0);
const VALID_MOD = 10;

const data = minecraftData(GAME_VERSION);
const itemsByName = data.itemsByName;
const itemsById = data.items ?? {};

// Item scope. `catalog` stays inside the executor's 42-item whitelist (the scope
// the competition actually runs in). `all` widens the *dataset* to every item in
// minecraft-data; it deliberately does NOT touch ITEM_CATALOG, because that list
// also gates which task goals the resolver accepts as supported.
const ITEM_SCOPE = flag('item-scope') ?? 'catalog';
const SCOPED_ITEMS = ITEM_SCOPE === 'all' ? data.itemsArray.map(item => item.name) : ITEM_CATALOG;
const scopedRecipes = ITEM_SCOPE === 'all'
  ? loadRecipeData({ supportedItems: SCOPED_ITEMS }).recipesByProduct
  : RECIPES;

// Vanilla datapack mirror (misode/mcmeta 1.21.11-summary). minecraft-data only
// ships crafting_shaped / crafting_shapeless, so smelting, blasting, smoking,
// campfire_cooking, stonecutting and smithing have to come from here.
const VANILLA_DIR = resolve(SCRIPT_ROOT, '..', 'data', 'vanilla', GAME_VERSION);
const vanillaRecipeBytes = readFileSync(join(VANILLA_DIR, 'recipes.json'));
const vanillaRecipes = JSON.parse(vanillaRecipeBytes.toString('utf8'));
const fuelData = JSON.parse(readFileSync(join(VANILLA_DIR, 'fuel.json'), 'utf8'));

// Villager trades and brewing only became data-driven in 26.x (trades 26.1,
// brewing 26.3-snapshot 3), and 1.21.11 really has neither: unpacking the
// official 1.21.11 server jar shows no data/minecraft/villager_trade and no
// recipe/brewing. The mirror under data/reference is therefore CROSS-VERSION and
// every entry is filtered against the 1.21.11 item + potion registries before it
// may become a sample; 26.x-only content is dropped and counted, never guessed.
const REFERENCE_DIR = resolve(SCRIPT_ROOT, '..', 'data', 'reference', '26.3-snapshot-9');
const REFERENCE_VERSION = '26.3-snapshot-9';
const tradeReference = JSON.parse(readFileSync(join(REFERENCE_DIR, 'villager_trade.json'), 'utf8'));
const brewingReference = JSON.parse(readFileSync(join(REFERENCE_DIR, 'brewing.json'), 'utf8'));
const potionRegistry = new Set(
  JSON.parse(readFileSync(join(REFERENCE_DIR, 'potions-1.21.11.json'), 'utf8')).potions,
);

const FACILITY_BY_TYPE = {
  'minecraft:smelting': '熔炉',
  'minecraft:blasting': '高炉',
  'minecraft:smoking': '烟熏炉',
  'minecraft:campfire_cooking': '营火',
};
const COOKING_SECONDS = { 熔炉: 10, 高炉: 5, 烟熏炉: 5, 营火: 30 };

const bare = value => String(value).replace(/^minecraft:/, '');
const isTag = value => String(value).startsWith('#');
const ingredientLabel = value => (isTag(value) ? `任意 ${bare(value)} 标签物品` : bare(value));

// ---------- deterministic helpers ----------

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hash(value, length = 12) {
  return createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex').slice(0, length);
}

function shuffle(list, rng) {
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

// Conservative upper bound for the TinyJev native encoder: CJK ~1.6 tokens per
// character, ascii ~0.3 tokens per character. The exact count is re-measured on
// the GPU host with tools/model-latency.py before any training run.
function estimateTokens(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (/[\u3000-\u303f\u4e00-\u9fff\uff01-\uff60]/.test(ch)) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk * 1.6 + other / 3.2) + 12;
}

const stats = {
  generatedAt: new Date().toISOString(),
  seed: SEED,
  budget: { soft: SOFT_BUDGET, hard: HARD_BUDGET, estimator: 'cjk*1.6 + ascii/3.2 + 12 (over-estimate)' },
  familyCap: MAX_PER_FAMILY,
  sources: {
    minecraftData: {
      gameVersion: GAME_VERSION,
      packageVersion: RECIPE_DATA_METADATA.packageVersion,
      recipeDigest: RECIPE_DATA_METADATA.recipeDigest,
    },
    achievementCatalog: {
      catalogVersion: achievementMeta.catalogVersion,
      gameVersion: achievementMeta.gameVersion,
      achievements: achievementMeta.counts.achievements,
      criteriaFiles: achievementMeta.counts.criteriaFiles,
    },
    itemWhitelist: ITEM_CATALOG.length,
    itemScope: { mode: ITEM_SCOPE, scopedItems: SCOPED_ITEMS.length },
    vanillaDatapack: {
      gameVersion: GAME_VERSION,
      source: 'misode/mcmeta 1.21.11-summary data/recipe',
      recipeDigest: createHash('sha256').update(vanillaRecipeBytes).digest('hex'),
      recipes: Object.keys(vanillaRecipes).length,
      fuelTable: 'minecraft.wiki 燃料效率表（data/vanilla/<version>/fuel.json）',
    },
    crossVersionReference: {
      referenceVersion: REFERENCE_VERSION,
      source: `data/reference/${REFERENCE_VERSION}（26.3-snapshot-9 server jar 内 data/minecraft/villager_trade 与 recipe/brewing）`,
      note: '1.21.11 的这两类数据是服务端代码常量（已拆 1.21.11 官方 server jar 确认不存在数据文件）；每条按 1.21.11 物品表与药水注册表过滤，26.x 独有内容计入 skipped，不做猜测',
      trades: Object.keys(tradeReference).length,
      brewing: Object.keys(brewingReference).length,
      potionRegistry: potionRegistry.size,
    },
  },
  recipeVariants: {},
  families: {},
  attempts: {},
  rejects: {},
  skipped: {},
  tokens: { samples: [] },
  duplicates: 0,
  leakage: 0,
  leakageByFamily: {},
  output: {},
};

const bucket = (map, key, by = 1) => {
  map[key] = (map[key] ?? 0) + by;
};

function reject(reason) {
  bucket(stats.rejects, reason);
}

function skip(reason) {
  bucket(stats.skipped, reason);
}

// ---------- sample assembly with the cleaning gates ----------

const accepted = [];
const seenFingerprints = new Set();

function normalize(text) {
  return String(text).toLowerCase().replace(/[\s_\-（）：:，,。.、]/g, '');
}

function assemble(spec) {
  const { family, state, instructions, options, answerText, proof, source, stateDependent, entity = null, splitKey = null } = spec;
  bucket(stats.attempts, family);

  // Gate 1: option hygiene. Exactly one true option, no duplicated wording.
  const texts = options.map(option => option.text);
  if (new Set(texts).size !== texts.length) {
    reject('duplicate_option_text');
    return null;
  }
  if (!answerText || !texts.includes(answerText)) {
    reject('answer_not_in_options');
    return null;
  }
  // A 2-option question is a coin flip and does not match the 3/4/6/10 menu
  // sizes the harness plans to serve.
  if (options.length < 3) {
    reject(`too_few_options:${family}`);
    return null;
  }

  // Gate 2: answer leakage. The answer must not be readable straight out of the
  // state or the instruction line; otherwise the model learns to copy, not reason.
  const haystack = `${JSON.stringify(state)}${instructions}`;
  if (normalize(answerText).length >= 4 && normalize(haystack).includes(normalize(answerText))) {
    stats.leakage += 1;
    bucket(stats.leakageByFamily, family);
    reject('answer_leakage');
    return null;
  }

  // Gate 2.5: family balance. Widening the item scope multiplies the arithmetic
  // families linearly, so an uncapped run would be two thirds add-and-subtract.
  if (MAX_PER_FAMILY > 0 && (stats.families[family] ?? 0) >= MAX_PER_FAMILY) {
    reject(`family_cap:${family}`);
    return null;
  }

  // Gate 3: token budget (soft 512, hard 1024).
  const criteria = Object.fromEntries(options.map(option => [option.id, option.text]));
  const payload = { state, questions: { knowledge: { type: 'choice', instructions, criteria } } };
  const tokens = estimateTokens(payload);
  let budget = 'soft';
  if (tokens > HARD_BUDGET) {
    reject('token_budget_exceeded');
    return null;
  }
  if (tokens > SOFT_BUDGET) budget = 'hard';
  stats.tokens.samples.push(tokens);

  // Gate 4: duplicate facts. One unique fact keeps one representative sample.
  const fingerprint = hash([family, normalize(JSON.stringify(proof?.facts ?? proof))].join('|'), 16);
  if (seenFingerprints.has(fingerprint)) {
    stats.duplicates += 1;
    reject('duplicate_fact');
    return null;
  }
  seenFingerprints.add(fingerprint);


  // Gate 5: split by entity, never by row order.
  const split = hash(splitKey ?? entity ?? fingerprint, 8);
  const bucketName = parseInt(split.slice(0, 4), 16) % VALID_MOD === 0 ? 'valid' : 'train';

  const sample = {
    id: `${family}:${hash(fingerprint, 10)}`,
    state,
    questions: { knowledge: { type: 'choice', instructions, criteria } },
    answer: options.find(option => option.text === answerText).id,
    meta: {
      family,
      source,
      split: bucketName,
      entity,
      stateDependent,
      tokenEstimate: tokens,
      budget,
      fingerprint,
      answerText,
      proof,
      license: 'MIT (minecraft-data) / game-data notice (achievement criteria)',
    },
  };
  accepted.push(sample);
  bucket(stats.families, family);
  return sample;
}

function makeOptions(rng, correctText, distractorTexts) {
  const unique = new Set([correctText]);
  const distractors = [];
  for (const text of distractorTexts) {
    if (!text || unique.has(text)) continue;
    unique.add(text);
    distractors.push(text);
  }
  if (!distractors.length) return null;
  const entries = [{ text: correctText, correct: true }, ...distractors.map(text => ({ text, correct: false }))];
  return shuffle(entries, rng).map((entry, index) => ({ id: String.fromCharCode(97 + index), ...entry }));
}

// ---------- recipe cleaning: collapse alternative variants ----------

function fmtCounts(inputs) {
  return Object.entries(inputs)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, count]) => `${count} ${name}`)
    .join(' + ');
}

const recipeProducts = [];
let rawReadyVariants = 0;
let collapsedVariants = 0;

const WOOD_SPECIES = ['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove', 'cherry', 'pale_oak'];

// Wood species are interchangeable in these recipes: recipe-data expanded each
// alternative into its own method id. Training one sample per species teaches
// nothing the executor can act on, so they collapse to one representative.
function canonicalItem(name) {
  if (name.endsWith('_planks') && WOOD_SPECIES.some(species => name === `${species}_planks`)) return 'ANY_PLANKS';
  if (name.endsWith('_log') && name.startsWith('stripped_')) return 'ANY_STRIPPED_LOG';
  if (name.endsWith('_log') && WOOD_SPECIES.some(species => name === `${species}_log`)) return 'ANY_LOG';
  return name;
}

function canonicalInputs(inputs) {
  return Object.fromEntries(Object.entries(inputs).map(([name, count]) => [canonicalItem(name), count]));
}

// A near-miss substitution: the wrong wood species (the executor cannot swap it
// silently, the product would differ) or a neighbouring item in the same chain.
function alternativeItem(name) {
  const species = WOOD_SPECIES.find(candidate => name === `${candidate}_log`
    || name === `${candidate}_planks` || name === `stripped_${candidate}_log`);
  if (species) {
    const other = WOOD_SPECIES.find(candidate => candidate !== species);
    if (name.endsWith('_planks')) return `${other}_planks`;
    if (name.startsWith('stripped_')) return `stripped_${other}_log`;
    return `${other}_log`;
  }
  const pool = ['cobblestone', 'stick', 'coal', 'raw_iron', 'furnace', 'crafting_table'];
  return pool.find(candidate => candidate !== name) ?? 'cobblestone';
}

for (const [product, recipes] of Object.entries(scopedRecipes)) {
  const ready = recipes.filter(recipe => recipe.status === 'ready');
  rawReadyVariants += ready.length;
  if (!ready.length) continue;
  const classes = new Map();
  for (const recipe of ready) {
    const signature = JSON.stringify({
      inputs: canonicalInputs(recipe.inputs),
      outputCount: recipe.outputCount,
      facility: recipe.facility,
    });
    if (!classes.has(signature)) classes.set(signature, { representative: recipe, equivalents: [] });
    classes.get(signature).equivalents.push(recipe.methodId);
  }
  const variants = [...classes.values()].map(entry => ({ ...entry.representative, equivalentVariants: entry.equivalents.length }));
  collapsedVariants += variants.length;
  recipeProducts.push({ product, variants, rawVariants: ready.length });
}

stats.recipeVariants = {
  products: recipeProducts.length,
  rawReadyVariants,
  afterCollapse: collapsedVariants,
  collapsedAway: rawReadyVariants - collapsedVariants,
  equivalenceClasses: collapsedVariants,
};

const smeltingProducts = Object.keys(SMELTING_RULES);

const sourceBlocks = Object.entries(ACQUISITION_SOURCES)
  .map(([item, sources]) => ({ item, blocks: sources.map(source => source.block) }));

// ---------- A-1 crafting material list ----------

function familyRecipeMaterials(rng) {
  for (const { product, variants } of recipeProducts) {
    for (const variant of variants) {
      const inputs = variant.inputs;
      const state = { task: { item: product, required: 1, have: 0 } };
      const correct = fmtCounts(inputs);

      const entries = Object.entries(inputs).sort(([a], [b]) => a.localeCompare(b));
      const firstKey = entries[0][0];
      const dropped = { ...inputs };
      delete dropped[firstKey];

      const distractors = [
        Object.keys(dropped).length ? fmtCounts(dropped) : `${inputs[firstKey] + 1} ${firstKey}`,
        fmtCounts({ ...inputs, [firstKey]: inputs[firstKey] + 1 }),
        fmtCounts({ ...inputs, [firstKey]: inputs[firstKey] + 2 }),
        inputs[firstKey] > 1 ? fmtCounts({ ...inputs, [firstKey]: inputs[firstKey] - 1 }) : null,
        `${inputs[firstKey]} ${alternativeItem(firstKey)}`,
      ].filter(Boolean);

      const options = makeOptions(rng, correct, distractors);
      if (!options) { reject('no_distractor'); continue; }

      assemble({
        family: 'recipe_materials',
        state,
        instructions: `按配方数据，制作 1 个 ${product} 精确消耗的材料是下列哪一项？`,
        options,
        answerText: correct,
        proof: { facts: { product, inputs, outputCount: variant.outputCount, methodId: variant.methodId } },
        source: `minecraft-data:${GAME_VERSION}/recipes`,
        stateDependent: false,
        entity: product,
      });
    }
  }
}

// ---------- A-2 per-ingredient exact count ----------

function familyIngredientCount(rng) {
  for (const { product, variants } of recipeProducts) {
    for (const variant of variants) {
      for (const [input, count] of Object.entries(variant.inputs)) {
        const state = { task: { item: product, required: 1, have: 0 } };
        const correct = `${count} 个 ${input}`;
        const options = makeOptions(rng, correct, [
          `${count + 1} 个 ${input}`,
          `${count + 2} 个 ${input}`,
          `0 个 ${input}`,
        ]);
        if (!options) { reject('no_distractor'); continue; }
        assemble({
          family: 'ingredient_count',
          state,
          instructions: `按配方数据，制作 1 个 ${product} 精确需要多少个 ${input}？`,
          options,
          answerText: correct,
          proof: { facts: { product, input, count, methodId: variant.methodId } },
          source: `minecraft-data:${GAME_VERSION}/recipes`,
          stateDependent: false,
          entity: `${product}@${input}`,
        });
      }
    }
  }
}

// ---------- A-3 minimum facility ----------

function familyFacility(rng) {
  for (const { product, variants } of recipeProducts) {
    const facilities = new Set(variants.map(variant => variant.facility));
    if (facilities.size > 1) { skip('ambiguous_facility'); continue; }
    const [facility] = [...facilities];
    const state = { task: { item: product, required: 1, have: 0 } };
    const correct = facility === 'inventory' ? '随身 2×2 合成栏即可' : '必须在工作台 3×3 合成';
    const wrong = facility === 'inventory' ? '必须在工作台 3×3 合成' : '随身 2×2 合成栏即可';
    const options = makeOptions(rng, correct, [wrong, '必须使用熔炉熔炼得到', '必须使用高炉冶炼']);
    if (!options) { reject('no_distractor'); continue; }
    assemble({
      family: 'facility',
      state,
      instructions: `制作 ${product} 所需的最低设施是下列哪一项？`,
      options,
      answerText: correct,
      proof: { facts: { product, facility, layouts: variants.map(variant => variant.layout) } },
      source: `minecraft-data:${GAME_VERSION}/recipes`,
      stateDependent: false,
      entity: `${product}:facility`,
    });
  }
}

// ---------- A-4 smelting facilities + yield ----------

function familySmelting(rng) {
  for (const product of smeltingProducts) {
    const rule = SMELTING_RULES[product];
    const furnaceOnly = rule.furnaceTypes.length === 1;
    const correct = furnaceOnly ? '只能用普通熔炉 furnace' : 'furnace 或 blast_furnace 均可（高炉更快）';
    const distractors = furnaceOnly
      ? ['只能用高炉 blast_furnace', '随身 2×2 合成栏即可', '必须使用锻造台']
      : ['只能用普通熔炉 furnace', '只能用高炉 blast_furnace', '随身 2×2 合成栏即可'];
    const options = makeOptions(rng, correct, distractors);
    if (!options) { reject('no_distractor'); continue; }
    assemble({
      family: 'smelting_facility',
      state: { task: { item: product, required: 1, have: 0 } },
      instructions: `冶炼 ${product} 可用的设施是下列哪一项？`,
      options,
      answerText: correct,
      proof: { facts: { product, furnaceTypes: rule.furnaceTypes, fuels: rule.fuels, inputSources: rule.inputSources.map(source => source.item) } },
      source: `task-engine/catalog.js SMELTING_RULES + minecraft-data:${GAME_VERSION}`,
      stateDependent: false,
      entity: `${product}:smelting`,
    });

    if (rule.itemsPerFuelEstimate > 0) {
      const fuel = rule.fuels[0];
      const correctYield = `约 ${rule.itemsPerFuelEstimate} 个 ${product}`;
      const optionsYield = makeOptions(rng, correctYield, [
        `约 ${rule.itemsPerFuelEstimate + 1} 个 ${product}`,
        `约 ${rule.itemsPerFuelEstimate + 2} 个 ${product}`,
        `约 ${rule.itemsPerFuelEstimate + 3} 个 ${product}`,
        `约 ${rule.itemsPerFuelEstimate * 2} 个 ${product}`,
      ]);
      if (optionsYield) {
        assemble({
          family: 'smelting_yield',
          state: { task: { item: product, required: 1, have: 0 } },
          instructions: `本链路估算中，1 个 ${fuel} 大约可以冶炼出多少个 ${product}？`,
          options: optionsYield,
          answerText: correctYield,
          proof: { facts: { product, fuel, itemsPerFuelEstimate: rule.itemsPerFuelEstimate } },
          source: `task-engine/catalog.js SMELTING_RULES.itemsPerFuelEstimate`,
          stateDependent: false,
          entity: `${product}:yield`,
        });
      }
    }
  }
}

// ---------- A-5 tool applicability (verified from harvestTools) ----------

const PICKAXES = ['wooden_pickaxe', 'stone_pickaxe', 'iron_pickaxe', 'diamond_pickaxe', 'golden_pickaxe', 'netherite_pickaxe'];
const OTHER_TOOLS = ['iron_axe', 'stone_shovel', 'iron_hoe', 'shears'];

function harvestToolNames(block) {
  const blockData = data.blocksByName[block];
  if (!blockData?.harvestTools) return null;
  const ids = Object.keys(blockData.harvestTools).map(Number);
  const names = ids.map(id => itemsById[id]?.name).filter(Boolean);
  return { names, ids, material: blockData.material };
}

function familyToolApplicability(rng) {
  for (const { blocks } of sourceBlocks) {
    for (const block of blocks) {
      const info = harvestToolNames(block);
      if (!info) { skip('block_needs_no_tool'); continue; }
      if (!info.names.length) { skip('harvest_tools_missing'); continue; }

      const usable = PICKAXES.filter(name => info.names.includes(name));
      const unusable = PICKAXES.filter(name => !info.names.includes(name));
      if (!usable.length) { skip('no_usable_tool'); continue; }

      // Option text stays a bare tool name: a "可以：axe" style label would put a
      // truth claim inside a false option.
      const correct = usable[0];
      const distractors = [
        ...unusable,
        ...OTHER_TOOLS.filter(tool => itemsByName[tool] && !info.names.includes(tool)),
      ];
      const options = makeOptions(rng, correct, distractors);
      if (!options) { reject('no_distractor'); continue; }
      assemble({
        family: 'tool_applicability',
        state: { task: { item: block, required: 1, have: 0 } },
        instructions: `采集方块 ${block} 时，下列哪种工具能让它正常掉落？`,
        options,
        answerText: correct,
        proof: { facts: { block, harvestTools: info.names, blockMaterial: info.material, verifiedIds: info.ids } },
        source: `minecraft-data:${GAME_VERSION}/blocks.harvestTools`,
        stateDependent: false,
        entity: block,
      });
    }
  }
}

// ---------- A-6 block drops ----------

function familyDrops(rng) {
  for (const { blocks } of sourceBlocks) {
    for (const block of blocks) {
      const blockData = data.blocksByName[block];
      const dropNames = (blockData?.drops ?? []).map(id => itemsById[id]?.name).filter(Boolean);
      if (!dropNames.length) { skip('drops_missing'); continue; }
      if (dropNames.length > 1) { skip('ambiguous_drops'); continue; }
      const correct = `掉落 ${dropNames[0]}`;
      const pool = ['iron_ingot', 'iron_ore', 'raw_iron', 'iron_nugget', 'cobblestone', 'diamond', 'coal'];
      const distractors = pool.filter(name => name !== dropNames[0]).map(name => `掉落 ${name}`).slice(0, 3);
      const options = makeOptions(rng, correct, distractors);
      if (!options) { reject('no_distractor'); continue; }
      assemble({
        family: 'block_drops',
        state: { task: { item: block, required: 1, have: 0 } },
        instructions: `用正确工具采集 ${block} 后，实际掉落物是下列哪一项？`,
        options,
        answerText: correct,
        proof: { facts: { block, drops: dropNames, dropIds: blockData.drops } },
        source: `minecraft-data:${GAME_VERSION}/blocks.drops`,
        stateDependent: false,
        entity: `${block}:drops`,
      });
    }
  }
}

// ---------- A-7 direct material vs indirect ----------

const CHAIN_POOL = [
  'cobblestone', 'coal', 'charcoal', 'raw_iron', 'iron_ore', 'iron_ingot', 'stick',
  'oak_log', 'oak_planks', 'crafting_table', 'furnace', 'wooden_pickaxe', 'stone_pickaxe', 'iron_pickaxe', 'iron_boots',
];

function familyDirectInput(rng) {
  for (const { product, variants } of recipeProducts) {
    const variant = variants[0];
    // Every input of every variant is a valid direct material; none of them may
    // appear as a distractor or the question would have two true options.
    const productInputs = new Set(variants.flatMap(entry => Object.keys(entry.inputs)));
    const pool = CHAIN_POOL.filter(name => !productInputs.has(name) && name !== product && itemsByName[name]);
    for (const input of [...productInputs].sort()) {
      const options = makeOptions(rng, `直接材料：${input}`,
        pool.slice(0, 3).map(name => `直接材料：${name}`));
      if (!options) { reject('no_distractor'); continue; }
      assemble({
        family: 'direct_material',
        state: { task: { item: product, required: 1, have: 0 } },
        instructions: `制作 ${product} 的配方里直接列出的材料是下列哪一项？`,
        options,
        answerText: `直接材料：${input}`,
        proof: { facts: { product, asked: input, inputs: variant.inputs, methodId: variant.methodId } },
        source: `minecraft-data:${GAME_VERSION}/recipes`,
        stateDependent: false,
        entity: `${product}@${input}:direct`,
      });
    }
  }
}

// ---------- A-8 output-count aware arithmetic ----------

function familyArithmetic(rng) {
  for (const { product, variants } of recipeProducts) {
    const variant = variants[0];
    const entries = Object.entries(variant.inputs).sort(([a], [b]) => a.localeCompare(b));
    for (const [input, perCraft] of entries) {
      for (const wanted of [1, 2, 3, 5, 8, 16]) {
        const crafts = Math.ceil(wanted / variant.outputCount);
        const total = crafts * perCraft;
        const correct = `${total} 个 ${input}`;
        const distractors = [
          `${total + 1} 个 ${input}`,
          `${total + 2} 个 ${input}`,
          `${total + 3} 个 ${input}`,
          `${wanted * perCraft} 个 ${input}`,
          `${total * 2} 个 ${input}`,
        ];
        const options = makeOptions(rng, correct, distractors);
        if (!options) { reject('no_distractor'); continue; }
        assemble({
          family: 'craft_arithmetic',
          state: { task: { item: product, required: wanted, have: 0 } },
          instructions: `要得到 ${wanted} 个 ${product}，精确至少需要多少个 ${input}？`,
          options,
          answerText: correct,
          proof: { facts: { product, wanted, outputCount: variant.outputCount, perCraft, input, total } },
          source: `minecraft-data:${GAME_VERSION}/recipes`,
          stateDependent: false,
          entity: `${product}@${input}:arith${wanted}`,
        });
      }
    }
  }
}

// ---------- A-9 capability boundary ----------

function familyCapability(rng) {
  for (const variant of UNSUPPORTED_WOOD_VARIANTS) {
    const correct = '不支持：该木种不在计划白名单内';
    const options = makeOptions(rng, correct, [
      '支持：可以直接用于木板配方',
      '支持：但只能制作木棍',
      '支持：需要先与橡木木板混合',
    ]);
    if (!options) continue;
    assemble({
      family: 'capability_boundary',
      state: { task: { item: `${variant}_planks`, required: 1, have: 0 } },
      instructions: `本计划执行器处理木料配方时，对 ${variant} 木种的处理是下列哪一项？`,
      options,
      answerText: correct,
      proof: { facts: { variant, whitelist: 'UNSUPPORTED_WOOD_VARIANTS' } },
      source: 'task-engine/catalog.js UNSUPPORTED_WOOD_VARIANTS',
      stateDependent: false,
      entity: `variant:${variant}`,
    });
  }

  for (const [product, recipes] of Object.entries(RECIPES)) {
    const unsupported = recipes.filter(recipe => recipe.status === 'unsupported_inputs');
    if (!unsupported.length) continue;
    const recipe = unsupported[0];
    const missing = recipe.unsupportedInputs ?? [];
    const correct = `不能：缺少受支持输入 ${missing.join('、')}`;
    const options = makeOptions(rng, correct, [
      '能：白名单物品可以完全替代这些输入',
      '能：只要工作台 3×3 在场即可制作',
      '不能：该物品完全没有配方',
    ]);
    if (!options) continue;
    assemble({
      family: 'capability_boundary',
      state: { task: { item: product, required: 1, have: 0 } },
      instructions: `在本计划内制作 ${product} 时，下列判断哪一项正确？`,
      options,
      answerText: correct,
      proof: { facts: { product, unsupportedInputs: missing, reason: recipe.reason } },
      source: 'task-engine/recipe-data.js status=unsupported_inputs',
      stateDependent: false,
      entity: `${product}:unsupported`,
    });
  }
}

// ---------- A-10 state-grounded inventory judgement ----------

function familyStateGrounded(rng) {
  for (const { product, variants } of recipeProducts) {
    const variant = variants[0];
    const entries = Object.entries(variant.inputs).sort(([a], [b]) => a.localeCompare(b));

    // Only the focus input varies; every other input is stocked at exactly its
    // requirement. That keeps exactly one shortfall in the state, so a single
    // option can be true and no second option is accidentally also true.
    for (const [focusInput, needCount] of entries) {
      const haves = [...new Set([0, needCount - 1, needCount, needCount + 1, needCount * 2])]
        .filter(value => value >= 0);

      for (const have of haves) {
        const resources = entries.map(([name, count]) => ({
          subject: name,
          availableQuantity: name === focusInput ? have : count,
        }));
        const state = {
          task: { item: product, required: 1, have: 0 },
          resources,
        };
        const shortage = Math.max(0, needCount - have);
        const stocked = shortage === 0;
        const correct = stocked
          ? `材料已齐，可以立即制作 ${product}`
          : `还缺 ${shortage} 个 ${focusInput}`;
        const distractors = stocked
          ? [`还缺 1 个 ${focusInput}`, `还缺 2 个 ${focusInput}`, `需要先制作 blast_furnace 才能处理 ${focusInput}`]
          : [`材料已齐，可以立即制作 ${product}`, `还缺 ${shortage + 1} 个 ${focusInput}`, `还缺 ${shortage + 2} 个 ${focusInput}`];
        const options = makeOptions(rng, correct, distractors);
        if (!options) { reject('no_distractor'); continue; }
        assemble({
          family: 'state_grounded_materials',
          state,
          instructions: `根据当前状态，关于制作 ${product} 的判断下列哪一项正确？`,
          options,
          answerText: correct,
          proof: { facts: { product, inputs: variant.inputs, focusInput, have, shortage, stocked } },
          source: `minecraft-data:${GAME_VERSION}/recipes + constructed inventory`,
          stateDependent: true,
          entity: `${product}:grounded:${focusInput}:${have}`,
        });
      }
    }
  }
}

// ---------- Advancement families ----------

const rules = listRuleMetadata();
const achievements = rules.map(rule => ({
  rule,
  raw: getRawAdvancement(rule.id),
  reference: getCriteriaReference(rule.id),
}));

// Advancement facts are knowledge about a scored goal, not a task to perform;
// keeping the id out of `task.item` avoids teaching the model that an
// advancement id can be an item.
function advancementState(rule) {
  return { topic: { kind: 'advancement', id: rule.id } };
}

function familyAchievementScore(rng) {
  for (const { rule } of achievements) {
    if (rule.points <= 0) { skip('achievement_non_scoring'); continue; }
    const correct = `${rule.points} 分`;
    const pool = [10, 15, 20, 30, 45, 60, 80, 100, 120, 320].filter(value => value !== rule.points);
    const options = makeOptions(rng, correct, [pool[0], pool[3], pool[5]].map(value => `${value} 分`));
    if (!options) continue;
    assemble({
      family: 'advancement_score',
      state: advancementState(rule),
      instructions: `赛事计分表中，进度 ${rule.title}（${rule.id}）的分值是下列哪一项？`,
      options,
      answerText: correct,
      proof: { facts: { id: rule.id, points: rule.points, classification: rule.classification, difficulty: rule.difficulty } },
      source: 'achievement-catalog/rules-metadata.json',
      stateDependent: false,
      entity: rule.id,
    });
  }
}

function familyAchievementClass(rng) {
  const map = { direct: '直接计分', conditional: '条件计分', non_scoring: '不计分', nonScoring: '不计分' };
  for (const { rule } of achievements) {
    const correct = map[rule.classification] ?? `其他（${rule.classification}）`;
    const options = makeOptions(rng, correct, ['直接计分', '条件计分', '不计分']);
    if (!options) continue;
    assemble({
      family: 'advancement_classification',
      state: advancementState(rule),
      instructions: `进度 ${rule.title}（${rule.id}）在赛事计分表中的计分类别是下列哪一项？`,
      options,
      answerText: correct,
      proof: { facts: { id: rule.id, classification: rule.classification, points: rule.points, qualification: rule.qualification?.text ?? null } },
      source: 'achievement-catalog/rules-metadata.json',
      stateDependent: false,
      entity: `${rule.id}:class`,
    });
  }
}

function criterionItems(criterion) {
  if (criterion?.trigger !== 'minecraft:inventory_changed') return null;
  const items = criterion.conditions?.items;
  if (!Array.isArray(items)) return null;
  const names = items.flatMap(entry => {
    if (typeof entry?.items === 'string') return [entry.items.replace(/^minecraft:/, '')];
    if (Array.isArray(entry?.items)) return entry.items.map(id => String(id).replace(/^minecraft:/, ''));
    return [];
  }).filter(id => itemsByName[id]);
  return names.length ? names : null;
}

function familyAchievementInventory(rng) {
  for (const { rule, raw } of achievements) {
    if (!raw?.criteria) { skip('criteria_missing'); continue; }
    const sets = Object.values(raw.criteria).map(criterionItems);
    if (sets.some(set => !set || !set.length)) { skip('criteria_not_inventory_items'); continue; }
    const unique = [...new Set(sets.flat())];
    if (unique.length < 2) { skip('criteria_single_item'); continue; }

    const correct = `背包中同时拥有 ${unique.join('、')} 各一件`;
    const options = makeOptions(rng, correct, [
      `背包中只需拥有 ${unique.slice(0, unique.length - 1).join('、')} 中任意一件`,
      `背包中拥有 ${unique[0]} 即可`,
      '必须在工作台合成后才能判定',
    ]);
    if (!options) continue;
    assemble({
      family: 'advancement_inventory_set',
      state: advancementState(rule),
      instructions: `完成进度 ${rule.title}（${rule.id}）时，背包必须满足下列哪一项？`,
      options,
      answerText: correct,
      proof: { facts: { id: rule.id, criteriaItems: unique, requirementGroups: raw.requirements } },
      source: 'achievement-catalog/criteria + rules-metadata',
      stateDependent: false,
      entity: `${rule.id}:inventory`,
    });
  }
}

function familyObtainVsCraft(rng) {
  for (const { rule, raw } of achievements) {
    if (!raw?.criteria) continue;
    const criteria = Object.values(raw.criteria);
    if (!criteria.length || criteria.some(criterion => criterion.trigger !== 'minecraft:inventory_changed')) continue;
    const correct = '背包中出现该物品即判定完成，不要求本局亲自制作';
    const options = makeOptions(rng, correct, [
      '必须本局亲自合成或熔炼该物品',
      '必须在获得后立刻装备才算完成',
      '必须由本局玩家挖掘掉落物才算完成',
    ]);
    if (!options) continue;
    assemble({
      family: 'advancement_obtain_semantics',
      state: advancementState(rule),
      instructions: `进度 ${rule.title}（${rule.id}）的判定方式，下列哪一项正确？`,
      options,
      answerText: correct,
      proof: { facts: { id: rule.id, triggers: criteria.map(criterion => criterion.trigger) } },
      source: 'achievement-catalog/criteria (inventory_changed trigger)',
      stateDependent: false,
      entity: `${rule.id}:obtain`,
    });
  }
}

function familyRequirementArity(rng) {
  for (const { rule, raw } of achievements) {
    const groups = raw?.requirements;
    if (!Array.isArray(groups) || groups.length !== 1) continue;
    const members = groups[0];
    if (!Array.isArray(members) || members.length < 2) continue;
    const correct = `必须同时满足 ${members.length} 条判据`;
    const options = makeOptions(rng, correct, [
      '满足其中任意 1 条判据即可',
      `必须同时满足 ${members.length - 1} 条判据`,
      `必须依次满足 ${members.length} 条判据，顺序不能错`,
    ]);
    if (!options) continue;
    assemble({
      family: 'advancement_requirement_arity',
      state: advancementState(rule),
      instructions: `进度 ${rule.title}（${rule.id}）的 requirements 要求下列哪一项？`,
      options,
      answerText: correct,
      proof: { facts: { id: rule.id, requirements: groups } },
      source: 'achievement-catalog/criteria.requirements',
      stateDependent: false,
      entity: `${rule.id}:arity`,
    });
  }
}

// numeric predicates: exactly one per achievement keeps the answer unambiguous
const NUMERIC_LABELS = {
  horizontal: '水平距离',
  distance: '距离',
  y: 'Y 坐标',
  level: '等级',
  levels: '等级',
  signal_strength: '红石信号强度',
  durability: '剩余耐久',
  count: '数量',
  experience: '经验值',
};

function collectNumeric(node, path, out) {
  if (!node || typeof node !== 'object') return out;
  if (typeof node.min === 'number' || typeof node.max === 'number') {
    out.push({
      label: [...path].reverse().find(key => NUMERIC_LABELS[key]) ?? path.at(-1),
      kind: node.min !== undefined ? 'min' : 'max',
      value: node.min ?? node.max,
    });
    return out;
  }
  for (const [key, value] of Object.entries(node)) {
    if (typeof value === 'number' && NUMERIC_LABELS[key]) {
      out.push({ label: key, kind: 'exact', value });
      continue;
    }
    collectNumeric(value, [...path, key], out);
  }
  return out;
}

function familyAdvancementNumeric(rng) {
  for (const { rule, raw } of achievements) {
    if (!raw?.criteria) continue;
    const numeric = collectNumeric(Object.values(raw.criteria), [], []);
    if (numeric.length !== 1) continue;
    const [predicate] = numeric;
    const label = NUMERIC_LABELS[predicate.label] ?? String(predicate.label);
    const unit = label.includes('距离') || label.includes('坐标') ? ' 格' : '';
    const prefix = predicate.kind === 'min' ? '至少' : predicate.kind === 'max' ? '至多' : '必须等于';
    const render = value => `${prefix} ${value}${unit}`;
    const correct = render(predicate.value);
    const base = predicate.value;
    const distractors = predicate.kind === 'exact'
      ? [render(Math.max(1, base - 5)), render(base + 5), '没有数值门槛']
      : [render(Math.max(1, base - 10)), render(base + 10), '没有数值门槛'];
    const options = makeOptions(rng, correct, distractors);
    if (!options) continue;
    assemble({
      family: 'advancement_numeric_condition',
      state: advancementState(rule),
      instructions: `进度 ${rule.title}（${rule.id}）的数值门槛中，关于「${label}」的要求是下列哪一项？`,
      options,
      answerText: correct,
      proof: { facts: { id: rule.id, label, kind: predicate.kind, value: predicate.value } },
      source: 'achievement-catalog/criteria + rules-metadata',
      stateDependent: false,
      entity: `${rule.id}:numeric`,
    });
  }
}

// ---------- A-7 item property families (active when --item-scope=all) ----------

// A silk/no-silk pair written as two 0.5 entries is an either-or encoding, not a
// probability: within its own mode each branch is guaranteed. Treating 0.5 as a
// real dropChance produces "50% iron ore / 50% raw iron" nonsense.
function dropsByMode(entry) {
  const drops = entry?.drops ?? [];
  const pair = drops.length === 2
    && drops.every(drop => Math.abs((drop.dropChance ?? 0) - 0.5) < 1e-9)
    && drops.some(drop => drop.silkTouch) && drops.some(drop => !drop.silkTouch);
  return drops.map(drop => ({
    item: drop.item,
    mode: drop.silkTouch ? 'silk' : 'normal',
    guaranteed: pair || (drop.dropChance ?? 0) >= 0.999,
    chance: drop.dropChance ?? 1,
  }));
}

function foreignItemPool(blocked, rng, size = 4) {
  const pool = ['cobblestone', 'coal', 'raw_iron', 'stick', 'oak_planks', 'iron_ingot',
    'diamond', 'dirt', 'gravel', 'sand', 'wooden_pickaxe', 'iron_boots'];
  return shuffle(pool.filter(name => !blocked.has(name) && itemsByName[name]), rng).slice(0, size);
}

function familyItemDurability(rng) {
  const durable = data.itemsArray.filter(item => (item.maxDurability ?? 0) > 0);
  const values = [...new Set(durable.map(item => item.maxDurability))];
  for (const item of durable) {
    const correct = `${item.maxDurability} 点耐久`;
    const others = shuffle(values.filter(value => value !== item.maxDurability), rng).slice(0, 3);
    const options = makeOptions(rng, correct, others.map(value => `${value} 点耐久`));
    if (!options) { skip('durability_pool_too_small'); continue; }
    assemble({
      family: 'item_durability',
      state: { task: { item: item.name, required: 1, have: 0 } },
      instructions: `${item.name} 的最大耐久是多少？`,
      options,
      answerText: correct,
      proof: { facts: { item: item.name, maxDurability: item.maxDurability } },
      source: `minecraft-data:${GAME_VERSION}/items.maxDurability`,
      stateDependent: false,
      entity: `${item.name}:durability`,
    });
  }
}

function repairLabels(item) {
  const raw = item.repairWith ?? [];
  const canonical = [...new Set(raw.map(canonicalItem))];
  if (canonical.length === 1 && canonical[0] === 'ANY_PLANKS') return ['ANY_PLANKS'];
  return canonical.sort();
}

function familyItemRepair(rng) {
  const repairable = data.itemsArray.filter(item => (item.repairWith ?? []).length > 0);
  const labels = new Map();
  for (const item of repairable) labels.set(item.name, repairLabels(item));
  const allLabels = [...new Set([...labels.values()].map(list => list.join(' / ')))];

  for (const item of repairable) {
    const own = labels.get(item.name).join(' / ');
    const correct = `用 ${own} 修复`;
    const others = shuffle(allLabels.filter(label => label !== own), rng).slice(0, 3);
    const options = makeOptions(rng, correct, others.map(label => `用 ${label} 修复`));
    if (!options) { skip('repair_pool_too_small'); continue; }
    assemble({
      family: 'item_repair_material',
      state: { task: { item: item.name, required: 1, have: 0 } },
      instructions: `${item.name} 损坏后应当用哪种材料修复？`,
      options,
      answerText: correct,
      proof: { facts: { item: item.name, repairWith: labels.get(item.name) } },
      source: `minecraft-data:${GAME_VERSION}/items.repairWith`,
      stateDependent: false,
      entity: `${item.name}:repair`,
    });
  }
}

function familyFoodPoints(rng) {
  const values = [...new Set(data.foodsArray.map(food => food.foodPoints))];
  for (const food of data.foodsArray) {
    const correct = `${food.foodPoints} 点饥饿值`;
    const others = shuffle(values.filter(value => value !== food.foodPoints), rng).slice(0, 3);
    const options = makeOptions(rng, correct, others.map(value => `${value} 点饥饿值`));
    if (!options) { skip('food_pool_too_small'); continue; }
    assemble({
      family: 'food_hunger_restore',
      state: { task: { item: food.name, required: 1, have: 0 } },
      instructions: `吃掉 1 个 ${food.name} 恢复多少点饥饿值？`,
      options,
      answerText: correct,
      proof: { facts: { item: food.name, foodPoints: food.foodPoints } },
      source: `minecraft-data:${GAME_VERSION}/foods.foodPoints`,
      stateDependent: false,
      entity: `${food.name}:food`,
    });
  }
}

function familyEnchantMaxLevel(rng) {
  const values = [1, 2, 3, 4, 5];
  for (const enchantment of data.enchantmentsArray) {
    const correct = `${enchantment.maxLevel} 级`;
    const others = values.filter(value => value !== enchantment.maxLevel).slice(0, 3);
    const options = makeOptions(rng, correct, others.map(value => `${value} 级`));
    if (!options) continue;
    assemble({
      family: 'enchant_max_level',
      state: { topic: { kind: 'enchantment', id: enchantment.name } },
      instructions: `附魔 ${enchantment.name} 的最高等级是？`,
      options,
      answerText: correct,
      proof: { facts: { enchantment: enchantment.name, maxLevel: enchantment.maxLevel, category: enchantment.category } },
      source: `minecraft-data:${GAME_VERSION}/enchantments.maxLevel`,
      stateDependent: false,
      entity: `${enchantment.name}:enchant`,
    });
  }
}

function familyEnchantProperty(rng) {
  for (const enchantment of data.enchantmentsArray) {
    const kind = enchantment.curse ? 'curse' : enchantment.treasureOnly ? 'treasure' : 'table';
    const correct = { curse: '诅咒类附魔', treasure: '仅宝藏/战利品可获得', table: '附魔台可正常获得' }[kind];
    const others = ['诅咒类附魔', '仅宝藏/战利品可获得', '附魔台可正常获得', '不属于附魔']
      .filter(text => text !== correct).slice(0, 3);
    const options = makeOptions(rng, correct, others);
    if (!options) continue;
    assemble({
      family: 'enchant_acquisition_class',
      state: { topic: { kind: 'enchantment', id: enchantment.name } },
      instructions: `附魔 ${enchantment.name} 属于哪一类获取方式？`,
      options,
      answerText: correct,
      proof: { facts: { enchantment: enchantment.name, curse: enchantment.curse, treasureOnly: enchantment.treasureOnly, tradeable: enchantment.tradeable } },
      source: `minecraft-data:${GAME_VERSION}/enchantments.curse+treasureOnly`,
      stateDependent: false,
      entity: `${enchantment.name}:class`,
    });
  }
}

function familyEffectPolarity(rng) {
  const options3 = ['增益效果', '负面效果', '不属于状态效果'];
  for (const effect of data.effectsArray) {
    const correct = effect.type === 'good' ? '增益效果' : '负面效果';
    const options = makeOptions(rng, correct, options3.filter(text => text !== correct));
    if (!options) continue;
    assemble({
      family: 'effect_polarity',
      state: { topic: { kind: 'effect', id: effect.name } },
      instructions: `状态效果 ${effect.name} 是增益还是负面？`,
      options,
      answerText: correct,
      proof: { facts: { effect: effect.name, type: effect.type } },
      source: `minecraft-data:${GAME_VERSION}/effects.type`,
      stateDependent: false,
      entity: `${effect.name}:effect`,
    });
  }
}

function familyBlockDropMode(rng) {
  for (const entry of Object.values(data.blockLoot)) {
    const drops = dropsByMode(entry);
    for (const mode of ['normal', 'silk']) {
      const inMode = drops.filter(drop => drop.mode === mode);
      if (inMode.length !== 1 || !inMode[0].guaranteed) { skip(`drop_mode_${mode}_not_single`); continue; }
      const dropName = inMode[0].item;
      const blocked = new Set(drops.map(drop => drop.item));
      const correct = `掉落 ${dropName}`;
      const distractors = foreignItemPool(blocked, rng).map(name => `掉落 ${name}`);
      const options = makeOptions(rng, correct, distractors);
      if (!options) { skip('drop_distractor_pool_too_small'); continue; }
      const modeText = mode === 'silk' ? '使用精准采集' : '不使用精准采集';
      assemble({
        family: 'block_drop_mode',
        state: { task: { item: entry.block, required: 1, have: 0 } },
        instructions: `${modeText}采集方块 ${entry.block}，它的掉落物是下列哪一项？`,
        options,
        answerText: correct,
        proof: { facts: { block: entry.block, mode, drop: dropName, rawChance: inMode[0].chance } },
        source: `minecraft-data:${GAME_VERSION}/blockLoot`,
        stateDependent: false,
        entity: `${entry.block}:drop:${mode}`,
        splitKey: entry.block,
      });
    }
  }
}

function familyEntityDrop(rng) {
  for (const entry of Object.values(data.entityLoot)) {
    const drops = entry.drops ?? [];
    const guaranteed = drops.filter(drop => (drop.dropChance ?? 0) >= 0.999);
    if (drops.length === 1 && guaranteed.length === 1) {
      const dropName = guaranteed[0].item;
      const correct = `必然掉落 ${dropName}`;
      const distractors = foreignItemPool(new Set([dropName]), rng).map(name => `必然掉落 ${name}`);
      const options = makeOptions(rng, correct, distractors);
      if (!options) continue;
      assemble({
        family: 'entity_drop_guaranteed',
        state: { task: { item: `kill:${entry.entity}`, required: 1, have: 0 } },
        instructions: `击杀 ${entry.entity} 后，必然获得的掉落物是下列哪一项？`,
        options,
        answerText: correct,
        proof: { facts: { entity: entry.entity, drops } },
        source: `minecraft-data:${GAME_VERSION}/entityLoot`,
        stateDependent: false,
        entity: `${entry.entity}:drop`,
      });
      continue;
    }
    const single = drops.length === 1 ? drops[0] : null;
    if (single && (single.dropChance ?? 0) < 0.999) {
      const playerKill = single.playerKill ? '（且必须由玩家击杀）' : '';
      const correct = '概率掉落，不是必然';
      const options = makeOptions(rng, correct, ['必然掉落', '完全不会掉落']);
      if (!options) continue;
      assemble({
        family: 'entity_drop_conditional',
        state: { task: { item: `kill:${entry.entity}`, required: 1, have: 0 } },
        instructions: `击杀 ${entry.entity} 掉落 ${single.item}${playerKill}，该掉落属于下列哪种情况？`,
        options,
        answerText: correct,
        proof: { facts: { entity: entry.entity, item: single.item, dropChance: single.dropChance, playerKill: Boolean(single.playerKill) } },
        source: `minecraft-data:${GAME_VERSION}/entityLoot`,
        stateDependent: false,
        entity: `${entry.entity}:drop:probability`,
      });
    }
  }
}

// ---------- A-8 vanilla cooking / stonecutting / smithing / fuel ----------

function resultLabel(result) {
  const count = result?.count ?? 1;
  return count > 1 ? `得到 ${count} 个 ${bare(result.id)}` : `得到 ${bare(result.id)}`;
}

function familyVanillaCooking(rng) {
  for (const [type, facility] of Object.entries(FACILITY_BY_TYPE)) {
    const entries = Object.entries(vanillaRecipes).filter(([, recipe]) => recipe.type === type);
    const resultPool = [...new Set(entries.map(([, recipe]) => recipe.result?.id).filter(Boolean).map(bare))];
    for (const [recipeName, recipe] of entries) {
      const { ingredient, result } = recipe;
      if (typeof ingredient !== 'string' || !result?.id) { skip('cooking_shape_unsupported'); continue; }
      const correct = resultLabel(result);
      const blocked = new Set([bare(result.id), bare(ingredient)]);
      const distractors = shuffle(resultPool.filter(name => !blocked.has(name)), rng)
        .slice(0, 3).map(name => `得到 ${name}`);
      if (distractors.length < 2) { skip('cooking_distractor_pool_too_small'); continue; }
      const options = makeOptions(rng, correct, distractors);
      if (!options) { skip('cooking_options_failed'); continue; }
      assemble({
        family: 'cooking_recipe',
        state: { task: { item: bare(ingredient), required: 1, have: 0 } },
        instructions: `在${facility}中处理 1 个 ${ingredientLabel(ingredient)}，得到的产物是下列哪一项？`,
        options,
        answerText: correct,
        proof: { facts: { recipe: recipeName, type, facility, ingredient, result: result.id, count: result.count ?? 1, cookingtime: recipe.cookingtime ?? null, experience: recipe.experience ?? null } },
        source: `vanilla-datapack:${GAME_VERSION}/recipe`,
        stateDependent: false,
        entity: `${recipeName}:cooking`,
        splitKey: bare(result.id),
      });
    }
  }
}

// An ingredient that only ever appears under one cooking facility is a clean
// "which station" fact; ingredients shared by smelting and blasting are skipped
// instead of guessing which one the player meant.
function familyCookingFacility(rng) {
  const byIngredient = new Map();
  for (const [type, facility] of Object.entries(FACILITY_BY_TYPE)) {
    for (const [recipeName, recipe] of Object.entries(vanillaRecipes)) {
      if (recipe.type !== type || typeof recipe.ingredient !== 'string') continue;
      const key = bare(recipe.ingredient);
      if (!byIngredient.has(key)) byIngredient.set(key, []);
      byIngredient.get(key).push({ facility, recipeName });
    }
  }
  for (const [ingredient, uses] of byIngredient) {
    const facilities = [...new Set(uses.map(use => use.facility))];
    if (facilities.length !== 1) continue;
    const [facility] = facilities;
    const correct = `在${facility}中处理`;
    const options = makeOptions(rng, correct, Object.keys(COOKING_SECONDS)
      .filter(candidate => candidate !== facility).map(candidate => `在${candidate}中处理`));
    if (!options) continue;
    assemble({
      family: 'cooking_facility',
      state: { task: { item: ingredient, required: 1, have: 0 } },
      instructions: `原料 ${ingredient} 只能在哪一种设施上加工？`,
      options,
      answerText: correct,
      proof: { facts: { ingredient, facility, secondsPerItem: COOKING_SECONDS[facility], recipes: uses.map(use => use.recipeName) } },
      source: `vanilla-datapack:${GAME_VERSION}/recipe`,
      stateDependent: false,
      entity: `${ingredient}:facility`,
    });
  }
}

function familyStonecutting(rng) {
  const entries = Object.entries(vanillaRecipes).filter(([, recipe]) => recipe.type === 'minecraft:stonecutting');
  const resultPool = [...new Set(entries.map(([, recipe]) => recipe.result?.id).filter(Boolean).map(bare))];
  for (const [recipeName, recipe] of entries) {
    const { ingredient, result } = recipe;
    if (typeof ingredient !== 'string' || !result?.id) { skip('stonecutting_shape_unsupported'); continue; }
    const correct = resultLabel(result);
    const blocked = new Set([bare(result.id), bare(ingredient)]);
    const distractors = shuffle(resultPool.filter(name => !blocked.has(name)), rng)
      .slice(0, 3).map(name => `得到 ${name}`);
    if (distractors.length < 2) { skip('stonecutting_distractor_pool_too_small'); continue; }
    const options = makeOptions(rng, correct, distractors);
    if (!options) continue;
    assemble({
      family: 'stonecutting_recipe',
      state: { task: { item: bare(ingredient), required: 1, have: 0 } },
      instructions: `在切石机中用 1 个 ${ingredientLabel(ingredient)} 切割，得到的产物是下列哪一项？`,
      options,
      answerText: correct,
      proof: { facts: { recipe: recipeName, ingredient, result: result.id, count: result.count ?? 1 } },
      source: `vanilla-datapack:${GAME_VERSION}/recipe`,
      stateDependent: false,
      entity: `${recipeName}:stonecutting`,
      splitKey: bare(result.id),
    });
  }
}

function familySmithing(rng) {
  const entries = Object.entries(vanillaRecipes).filter(([, recipe]) => recipe.type === 'minecraft:smithing_transform');
  const resultPool = [...new Set(entries.map(([, recipe]) => recipe.result?.id).filter(Boolean).map(bare))];
  for (const [recipeName, recipe] of entries) {
    const { base, addition, template, result } = recipe;
    if (typeof base !== 'string' || typeof addition !== 'string' || typeof template !== 'string' || !result?.id) {
      skip('smithing_shape_unsupported');
      continue;
    }
    const correct = resultLabel(result);
    const distractors = shuffle(resultPool.filter(name => name !== bare(result.id)), rng)
      .slice(0, 3).map(name => `得到 ${name}`);
    if (distractors.length < 2) { skip('smithing_distractor_pool_too_small'); continue; }
    const options = makeOptions(rng, correct, distractors);
    if (!options) continue;
    assemble({
      family: 'smithing_recipe',
      state: { task: { item: bare(result.id), required: 1, have: 0 } },
      instructions: `用 ${bare(template)}、以 ${bare(base)} 为基础、加入 ${ingredientLabel(addition)}，锻造得到的产物是下列哪一项？`,
      options,
      answerText: correct,
      proof: { facts: { recipe: recipeName, base, addition, template, result: result.id } },
      source: `vanilla-datapack:${GAME_VERSION}/recipe`,
      stateDependent: false,
      entity: `${recipeName}:smithing`,
      splitKey: bare(result.id),
    });
  }
}

// Dyeing (crafting_transmute) recolours a whole tag of items at once, so the
// question names the family ("任意一个潜影盒") instead of pretending the input is
// a specific item. smithing_trim is deliberately NOT turned into samples: its
// pattern name is a substring of the template item id, so the answer would be
// readable straight off the question text.
const TRANSMUTE_GROUP_LABEL = { bundle_dye: '收纳袋', shulker_box_dye: '潜影盒' };

function familyDyeTransmute(rng) {
  const entries = Object.entries(vanillaRecipes).filter(([, recipe]) => recipe.type === 'minecraft:crafting_transmute');
  const resultPool = [...new Set(entries.map(([, recipe]) => recipe.result?.id).filter(Boolean).map(bare))];
  for (const [recipeName, recipe] of entries) {
    const { material, result, group } = recipe;
    const label = TRANSMUTE_GROUP_LABEL[group];
    if (typeof material !== 'string' || !result?.id || !label) { skip('transmute_shape_unsupported'); continue; }
    const correct = resultLabel(result);
    const distractors = shuffle(resultPool.filter(name => name !== bare(result.id)), rng)
      .slice(0, 3).map(name => `得到 ${name}`);
    if (distractors.length < 2) { skip('transmute_distractor_pool_too_small'); continue; }
    const options = makeOptions(rng, correct, distractors);
    if (!options) continue;
    assemble({
      family: 'dye_transmute',
      state: { task: { item: bare(material), required: 1, have: 0 } },
      instructions: `把 1 个 ${ingredientLabel(material)} 与任意一个${label}一起放进合成格，得到的产物是下列哪一项？`,
      options,
      answerText: correct,
      proof: { facts: { recipe: recipeName, group, material, inputTag: recipe.input ?? null, result: result.id } },
      source: `vanilla-datapack:${GAME_VERSION}/recipe`,
      stateDependent: false,
      entity: `${recipeName}:transmute`,
      splitKey: bare(result.id),
    });
  }
}

// Fuel values are hardcoded in the server, so this table is wiki-derived (see
// data/vanilla/<version>/fuel.json). Only integer items-per-unit fuels are used,
// because "1.5 items" has no unique answer for a full-craft question.
function familyFuel(rng) {
  const specs = Object.entries(fuelData.fuels);
  const itemPool = [...new Set(specs.map(([, spec]) => spec.itemsPerUnit))];
  const tickPool = [...new Set(specs.map(([, spec]) => spec.burnTicks))];
  for (const [fuel, spec] of specs) {
    const correctItems = `${spec.itemsPerUnit} 件`;
    const itemOptions = makeOptions(rng, correctItems, itemPool
      .filter(value => value !== spec.itemsPerUnit).map(value => `${value} 件`));
    if (itemOptions) {
      assemble({
        family: 'fuel_items_per_unit',
        state: { task: { item: fuel, required: 1, have: 0 } },
        instructions: `在熔炉中把 1 个 ${fuel} 当燃料，最多能完整烧炼多少件物品（每件 ${fuelData.tickPerItem} 刻）？`,
        options: itemOptions,
        answerText: correctItems,
        proof: { facts: { fuel, burnTicks: spec.burnTicks, itemsPerUnit: spec.itemsPerUnit, tickPerItem: fuelData.tickPerItem } },
        source: 'minecraft.wiki 熔炉·燃料效率表',
        stateDependent: false,
        entity: `${fuel}:fuel_items`,
      });
    }
    const correctTicks = `${spec.burnTicks} 刻`;
    const tickOptions = makeOptions(rng, correctTicks, tickPool
      .filter(value => value !== spec.burnTicks).slice(0, 3).map(value => `${value} 刻`));
    if (tickOptions) {
      assemble({
        family: 'fuel_burn_ticks',
        state: { task: { item: fuel, required: 1, have: 0 } },
        instructions: `1 个 ${fuel} 作为燃料可以燃烧多少游戏刻？`,
        options: tickOptions,
        answerText: correctTicks,
        proof: { facts: { fuel, burnTicks: spec.burnTicks } },
        source: 'minecraft.wiki 熔炉·燃料效率表',
        stateDependent: false,
        entity: `${fuel}:fuel_ticks`,
      });
    }
  }
}

// ---------- A-9 cross-version reference: villager trades / brewing ----------

const basePotion = value => bare(value).replace(/^(long_|strong_)/, '');
const potionLabel = value => `${bare(value)} 药水`;

const TRADE_PROFESSION_LABEL = {
  armorer: '盔甲匠', butcher: '屠夫', cartographer: '制图师', cleric: '牧师',
  farmer: '农夫', fisherman: '渔夫', fletcher: '制箭师', leatherworker: '皮匠',
  librarian: '图书管理员', mason: '石匠', shepherd: '牧羊人', smith: '铁匠',
  toolsmith: '工具匠', weaponsmith: '武器匠', wandering_trader: '流浪商人',
};
const TRADE_LEVEL_LABEL = { 1: '新手', 2: '学徒', 3: '老手', 4: '专家', 5: '大师' };

function familyTrade(rng) {
  const rows = [];
  for (const [path, trade] of Object.entries(tradeReference)) {
    const segments = path.split('/');
    const levelSegment = segments[4];
    rows.push({
      path,
      profession: segments[3],
      level: /^[1-5]$/.test(levelSegment) ? Number(levelSegment) : null,
      trade,
    });
  }
  const givesByProfession = new Map();
  const allGives = new Set();
  for (const row of rows) {
    const id = row.trade?.gives?.id;
    if (!id) continue;
    const name = bare(id);
    allGives.add(name);
    if (!givesByProfession.has(row.profession)) givesByProfession.set(row.profession, new Set());
    givesByProfession.get(row.profession).add(name);
  }
  const stockPool = [...new Set(rows.map(row => row.trade?.max_uses).filter(size => Number.isFinite(size)))];

  for (const { path, profession, level, trade } of rows) {
    const { wants, gives } = trade ?? {};
    if (!wants?.id || !gives?.id) { skip('trade_shape_unsupported'); continue; }
    // Modifier-driven offers pick an enchant at sell time; conditional ones depend
    // on a merchant predicate; two-cost ones need both inputs in the question.
    if (trade.given_item_modifier) { skip('trade_modifier_unsupported'); continue; }
    if (trade.additional_wants) { skip('trade_multi_cost_unsupported'); continue; }
    if (trade.merchant_predicate) { skip('trade_conditional_unsupported'); continue; }
    const wantsId = bare(wants.id);
    const givesId = bare(gives.id);
    if (!itemsByName[wantsId] || !itemsByName[givesId]) { skip('trade_item_not_in_1_21_11'); continue; }
    const wantsCount = wants.count ?? 1;
    const givesCount = gives.count ?? 1;
    const who = `${TRADE_PROFESSION_LABEL[profession] ?? profession}${level ? `（${TRADE_LEVEL_LABEL[level]}）` : ''}`;
    const correct = givesCount > 1 ? `得到 ${givesCount} 个 ${givesId}` : `得到 ${givesId}`;
    let pool = [...(givesByProfession.get(profession) ?? [])].filter(name => name !== givesId);
    if (pool.length < 3) pool = [...allGives].filter(name => name !== givesId);
    const distractors = shuffle(pool, rng).slice(0, 3).map(name => `得到 ${name}`);
    if (distractors.length < 2) { skip('trade_distractor_pool_too_small'); continue; }
    const options = makeOptions(rng, correct, distractors);
    if (!options) continue;
    assemble({
      family: 'trade_offer',
      state: { task: { item: wantsId, required: wantsCount, have: 0 } },
      instructions: `${who}的交易：付出 ${wantsCount} 个 ${wantsId}，换到的是下列哪一项？`,
      options,
      answerText: correct,
      proof: {
        facts: {
          profession,
          level,
          wants: { id: wants.id, count: wantsCount },
          gives: { id: gives.id, count: givesCount },
          maxUses: trade.max_uses ?? null,
          xp: trade.xp ?? null,
          priceMultiplier: trade.reputation_discount ?? null,
        },
      },
      source: `reference:${REFERENCE_VERSION}/villager_trade (filtered vs ${GAME_VERSION})`,
      stateDependent: false,
      entity: `trade:${path}`,
      splitKey: givesId,
    });

    if (!Number.isFinite(trade.max_uses)) continue;
    const correctStock = `${trade.max_uses} 次`;
    const stockOptions = makeOptions(rng, correctStock, stockPool
      .filter(value => value !== trade.max_uses).slice(0, 3).map(value => `${value} 次`));
    if (!stockOptions) continue;
    assemble({
      family: 'trade_stock',
      state: { task: { item: wantsId, required: wantsCount, have: 0 } },
      instructions: `${who}用 ${wantsCount} 个 ${wantsId} 换 ${givesCount} 个 ${givesId} 的这条交易，最多能成交几次？`,
      options: stockOptions,
      answerText: correctStock,
      proof: { facts: { profession, level, wants: wants.id, gives: gives.id, maxUses: trade.max_uses } },
      source: `reference:${REFERENCE_VERSION}/villager_trade (filtered vs ${GAME_VERSION})`,
      stateDependent: false,
      entity: `trade_stock:${path}`,
    });
  }
}

// Only drinkable -> drinkable conversions are used, so the option space stays
// "which potion" instead of mixing potion kinds with splash/lingering. Potion ids
// must exist in the 1.21.11 registry (extracted from the client language file).
function familyBrewing(rng) {
  const rows = [];
  for (const [path, recipe] of Object.entries(brewingReference)) {
    if (bare(recipe.input?.item ?? '') !== 'potion') continue;
    if (bare(recipe.output?.id ?? '') !== 'potion') continue;
    rows.push({
      path,
      base: recipe.input?.potion_contents?.potions,
      result: recipe.output?.components?.['minecraft:potion_contents']?.potion,
      reagent: recipe.reagent?.item,
    });
  }
  const potionPool = [...new Set(rows.map(row => bare(row.result)))];
  for (const row of rows) {
    if (!row.base || !row.result || !row.reagent) { skip('brewing_shape_unsupported'); continue; }
    if (isTag(row.reagent)) { skip('brewing_reagent_is_tag'); continue; }
    const reagent = bare(row.reagent);
    if (!itemsByName[reagent]) { skip('brewing_reagent_not_in_1_21_11'); continue; }
    if (!potionRegistry.has(basePotion(row.base)) || !potionRegistry.has(basePotion(row.result))) {
      skip('brewing_potion_not_in_1_21_11');
      continue;
    }
    const correct = `得到 ${potionLabel(row.result)}`;
    const distractors = shuffle(potionPool.filter(name => name !== bare(row.result)), rng)
      .slice(0, 3).map(name => `得到 ${potionLabel(name)}`);
    if (distractors.length < 2) { skip('brewing_distractor_pool_too_small'); continue; }
    const options = makeOptions(rng, correct, distractors);
    if (!options) continue;
    assemble({
      family: 'brewing_recipe',
      state: { task: { item: reagent, required: 1, have: 0 } },
      instructions: `在酿造台里把 1 个 ${reagent} 加到 ${potionLabel(row.base)}中，得到的药水是下列哪一种？`,
      options,
      answerText: correct,
      proof: { facts: { recipe: row.path, basePotion: row.base, reagent: row.reagent, result: row.result } },
      source: `reference:${REFERENCE_VERSION}/brewing (filtered vs ${GAME_VERSION})`,
      stateDependent: false,
      entity: `brewing:${row.path}`,
      splitKey: bare(row.result),
    });
  }
}

// ---------- run ----------

const rng = mulberry32(SEED);
const families = [
  familyRecipeMaterials,
  familyIngredientCount,
  familyFacility,
  familySmelting,
  familyToolApplicability,
  // blocks[].drops merges the silk and normal branches, so in the all-item scope
  // block_drop_mode (built on blockLoot, mode-aware) supersedes this family.
  ...(ITEM_SCOPE === 'all' ? [] : [familyDrops]),
  familyDirectInput,
  familyArithmetic,
  familyCapability,
  familyStateGrounded,
  familyAchievementScore,
  familyAchievementClass,
  familyAchievementInventory,
  familyObtainVsCraft,
  familyRequirementArity,
  familyAdvancementNumeric,
  familyItemDurability,
  familyItemRepair,
  familyFoodPoints,
  familyEnchantMaxLevel,
  familyEnchantProperty,
  familyEffectPolarity,
  familyBlockDropMode,
  familyEntityDrop,
  familyVanillaCooking,
  familyCookingFacility,
  familyStonecutting,
  familySmithing,
  familyDyeTransmute,
  familyFuel,
  familyTrade,
  familyBrewing,
];

const familyErrors = {};
for (const family of families) {
  try {
    family(rng);
  } catch (error) {
    familyErrors[family.name] = error.message;
    reject(`generator_error:${family.name}`);
  }
}

// Split hygiene: every family needs at least one valid sample. When the entity
// split strands a small family, promote one deterministic member instead of
// leaking the same entity into both splits.
const byFamilySplit = new Map();
for (const sample of accepted) {
  const key = sample.meta.family;
  if (!byFamilySplit.has(key)) byFamilySplit.set(key, { train: 0, valid: 0 });
  byFamilySplit.get(key)[sample.meta.split] += 1;
}
for (const [family, counts] of byFamilySplit) {
  if (counts.valid === 0 && counts.train > 1) {
    const candidate = accepted.find(sample => sample.meta.family === family && sample.meta.split === 'train');
    candidate.meta.split = 'valid';
    candidate.meta.splitPromoted = true;
    counts.train -= 1;
    counts.valid += 1;
  }
}

// ---------- stats + write ----------

const tokens = stats.tokens.samples.slice().sort((a, b) => a - b);
const percentile = p => (tokens.length ? tokens[Math.min(tokens.length - 1, Math.floor(p * (tokens.length - 1)))] : 0);
delete stats.tokens.samples;
stats.tokens.distribution = {
  count: tokens.length,
  p50: percentile(0.5),
  p90: percentile(0.9),
  p99: percentile(0.99),
  max: tokens.at(-1) ?? 0,
  overSoft: tokens.filter(value => value > SOFT_BUDGET).length,
};
stats.split = Object.fromEntries([...byFamilySplit].map(([family, counts]) => [family, counts]));
stats.familyErrors = familyErrors;
stats.total = accepted.length;
stats.rejectRate = Number(((stats.duplicates + 0) / Math.max(1, accepted.length + stats.duplicates)).toFixed(4));

mkdirSync(OUT_DIR, { recursive: true });
for (const split of ['train', 'valid']) {
  const rows = accepted.filter(sample => sample.meta.split === split);
  const file = join(OUT_DIR, `${split}.jsonl`);
  const body = rows.map(row => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : '');
  writeFileSync(file, body, 'utf8');
  stats.output[split] = { file, rows: rows.length, bytes: Buffer.byteLength(body) };

  // Render the same sample for a plain causal-LM SFT run: the prompt mirrors
  // tools/model-latency.py encode_causal (state excerpt + question + answer key),
  // so this file is usable even if the tinyjev package exposes no train API.
  const causalFile = join(OUT_DIR, `causal-${split}.jsonl`);
  const causalRows = rows.map(sample => {
    const prompt = `Minecraft state excerpt:\n${JSON.stringify(sample.state)}`
      + `\nQuestion and options:\n${JSON.stringify(sample.questions)}\nAnswer:`;
    return {
      id: sample.id,
      split,
      family: sample.meta.family,
      prompt,
      completion: sample.answer,
      text: `${prompt} ${sample.answer}`,
      tokensEstimate: estimateTokens(`${prompt} ${sample.answer}`),
    };
  });
  const causalBody = causalRows.map(row => JSON.stringify(row)).join('\n') + (causalRows.length ? '\n' : '');
  writeFileSync(causalFile, causalBody, 'utf8');
  stats.output[`causal_${split}`] = { file: causalFile, rows: causalRows.length, bytes: Buffer.byteLength(causalBody) };
}
writeFileSync(join(OUT_DIR, 'stats.json'), JSON.stringify(stats, null, 2), 'utf8');

console.log(JSON.stringify({
  out: OUT_DIR,
  total: stats.total,
  train: stats.output.train?.rows ?? 0,
  valid: stats.output.valid?.rows ?? 0,
  recipeVariants: stats.recipeVariants,
  families: stats.families,
  rejects: stats.rejects,
  skipped: stats.skipped,
  tokens: stats.tokens.distribution,
  errors: familyErrors,
}, null, 2));
