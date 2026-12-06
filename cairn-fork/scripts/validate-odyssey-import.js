#!/usr/bin/env node
// Odyssey import validator — implements docs/project/odyssey-skill-library-integration-2026-11-19.md §5.
// Organizer-owned design work. Read-only toward reference/odyssey and production code.
// Writes only: odyssey-import/validation-report.json and backfills (matchesMinecraftData /
// computed craft discrepancies) into the batch files themselves.
//
// Usage:
//   node cairn-fork/scripts/validate-odyssey-import.js --self-test
//   node cairn-fork/scripts/validate-odyssey-import.js [batch-file.json ...]
// Default (no args): validate every batch-*.json present in odyssey-import/.
// Exit code: 0 = all pass (discrepancies/needsReview allowed), 1 = any fail, 2 = usage/data error.

import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import minecraftData from 'minecraft-data';
import { loadRecipeData, RECIPE_GAME_VERSION } from '../src/competition/task-engine/recipe-data.js';
import {
  ACQUISITION_SOURCES, SMELTING_RULES, ITEM_CATALOG, UNSUPPORTED_WOOD_VARIANTS,
} from '../src/competition/task-engine/catalog.js';
import { validateProtocol } from '../src/competition/task-engine/protocol/index.js';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const CAIRN_ROOT = path.resolve(SCRIPT_DIR, '..');
const REPO_ROOT = path.resolve(CAIRN_ROOT, '..');
const ODYSSEY_ROOT = path.join(REPO_ROOT, 'reference', 'odyssey', 'MC-Comprehensive-Skill-Library');
const JSON_DIR = path.join(ODYSSEY_ROOT, 'json');
const IMPORT_DIR = path.join(CAIRN_ROOT, 'src', 'competition', 'task-engine', 'odyssey-import');
const CONTRACT_PATH = 'docs/project/odyssey-skill-library-integration-2026-11-19.md';
const CONTRACT_ABS = path.join(REPO_ROOT, CONTRACT_PATH);
const CATALOG_DIR = path.join(CAIRN_ROOT, 'src', 'competition', 'achievement-catalog');

const ODYSSEY_COMMIT = '260303c8c0c5afd86d8b50edffb5ffac0de01d4f';
const TABLE_NAMES = ['func.json', 'pre_item.json', 'pre_tool.json', 'pre_smelt.json', 'pre_collect.json', 'map_name.json'];
const FAMILIES = ['mine', 'craft', 'smelt', 'kill', 'collect_mine'];
const ALLOWED_CAPABILITIES = new Set(['resource:kill_collect', 'resource:collect_mine']);
// Contract §2.5: probabilistic block drops are collect_mine-style declared entries.
const PROBABILISTIC_COLLECT = new Set(['flint', 'wheat_seeds']);
// Capabilities whose production implementation already exists in this block.
// Mirrors the controller-registered capabilities: resource:collect_mine is
// implemented by the collect_mine skill/executor wiring (A block);
// resource:kill_collect is still unimplemented (B/C blocks), so its entries
// must keep declaring the capability. Implemented capabilities may leave
// dependsOnDeclaredCapabilities empty; unimplemented ones must still declare.
const IMPLEMENTED_CAPABILITIES = new Set(['resource:collect_mine']);
const FURNACE_TYPES = ['furnace', 'blast_furnace', 'smoker'];
const FOOD_SMELT_INPUTS = new Set(['beef', 'porkchop', 'chicken', 'mutton', 'rabbit', 'cod', 'salmon', 'potato', 'kelp']);
const TOOL_CLASSES = new Set(['pickaxe', 'shovel', 'axe', 'hoe', 'sword', 'shears', 'none']);
const CODE_LIKE = /\bfunction\s*\(|=>|\brequire\s*\(|\bimport\s+(?:[\w$]+\s+from|\{)|\bbot\./;
const FORBIDDEN_KEYS = new Set(['handler', 'script', 'executor', 'function', 'fn', 'eval', 'implementation', 'js']);

const ENTRY_KEYS = ['item', 'family', 'odysseyRef', 'sources', 'smelt', 'craftCrosscheck',
  'classExpansion', 'dependsOnDeclaredCapabilities', 'contentStatus', 'notes'];
const ODYSSEY_REF_KEYS = ['tables', 'keys', 'commit'];
const CROSSCHECK_KEYS = ['odysseyEntry', 'matchesMinecraftData', 'discrepancies'];
const SMELT_KEYS = ['inputSources', 'combineInputs', 'gatherMissingAs', 'fuel', 'fuels',
  'itemsPerFuelEstimate', 'furnaceTypes'];
const SOURCE_KEYS = ['block', 'requiredTool'];
const DISCREPANCY_KEYS = ['code', 'detail', 'suggestion'];
const ROUTE_KEYS = ['id', 'contentStatus', 'title', 'achievementIds', 'stageIds', 'stages', 'sources'];
const ROUTE_STAGE_KEYS = ['stageId', 'achievementId', 'order', 'target', 'intent'];
const SOURCE_DOC_KEYS = ['document', 'revision', 'license', 'adaptation'];

function readJson(absPath) {
  return JSON.parse(readFileSync(absPath, 'utf8'));
}

function stableJson(value) {
  if (value === undefined) return '"[undefined]"';
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function deepEqual(a, b) {
  return stableJson(a) === stableJson(b);
}

function sha256File(absPath) {
  return createHash('sha256').update(readFileSync(absPath)).digest('hex');
}

// ---------------------------------------------------------------------------
// Static data
// ---------------------------------------------------------------------------

const tables = {};
for (const name of TABLE_NAMES) {
  const abs = path.join(JSON_DIR, name);
  if (!existsSync(abs)) {
    console.error(`missing Odyssey table: ${abs}`);
    process.exit(2);
  }
  tables[name] = readJson(abs);
}
const [funcTable, preItemTable, preToolTable, preSmeltTable, preCollectTable, mapNameTable] =
  TABLE_NAMES.map(name => tables[name]);

const mcData = minecraftData(RECIPE_GAME_VERSION);
if (!mcData || mcData.version?.minecraftVersion !== RECIPE_GAME_VERSION) {
  console.error(`minecraft-data ${RECIPE_GAME_VERSION} unavailable`);
  process.exit(2);
}
const contractRevision = existsSync(CONTRACT_ABS) ? `sha256:${sha256File(CONTRACT_ABS)}` : null;
const achievements = readJson(path.join(CATALOG_DIR, 'achievements.json'));
const achievementIds = new Set(achievements.map(entry => entry.id));
const existingStages = readJson(path.join(CATALOG_DIR, 'stages.json'));
const existingRoutes = readJson(path.join(CATALOG_DIR, 'routes.json'));
const existingStageIds = new Set(existingStages.map(entry => entry.id));
const existingRouteIds = new Set(existingRoutes.routes.map(entry => entry.id));
const catalogItemSet = new Set(ITEM_CATALOG);

const recipeCache = new Map();
function recipesFor(product) {
  if (!recipeCache.has(product)) {
    recipeCache.set(product, loadRecipeData({ supportedItems: [product] }).recipesByProduct[product] ?? []);
  }
  return recipeCache.get(product);
}

function isBlock(name) {
  return typeof name === 'string' && Boolean(mcData.blocksByName[name]);
}

function isItem(name) {
  return typeof name === 'string' && Boolean(mcData.itemsByName[name]);
}

function woodPolicyAllows(name) {
  return !UNSUPPORTED_WOOD_VARIANTS.some(variant => name === variant || name.startsWith(`${variant}_`));
}

// Expand an Odyssey generic class (plank/log/...) into concrete 1.21.11 names.
// Real item names are concrete already: map_name entries for them are block->drop
// mappings (raw_gold -> ores), NOT class expansions, and must not be applied here.
// Returns { names, usedClass, missingInGameData } — missing names are kept for reporting.
function expandOdysseyName(name) {
  const concrete = isItem(name);
  const raw = concrete ? [name] : (mapNameTable[name] ?? [name]);
  const filtered = raw.filter(woodPolicyAllows);
  return {
    names: filtered,
    usedClass: !concrete && Boolean(mapNameTable[name]),
    missingInGameData: filtered.filter(candidate => !isBlock(candidate) && !isItem(candidate)),
    droppedByWoodPolicy: raw.filter(candidate => !woodPolicyAllows(candidate)),
  };
}

function harvestToolNames(block) {
  if (!Object.hasOwn(block, 'harvestTools') || !block.harvestTools) return null;
  const ids = Object.keys(block.harvestTools);
  if (!ids.length) return [];
  return ids.map(id => mcData.items[Number(id)]?.name).filter(Boolean);
}

// ---------------------------------------------------------------------------
// Result helpers
// ---------------------------------------------------------------------------

function makeResult(file, subject) {
  return { file, subject, status: 'pass', errors: [], discrepancies: [], needsReview: [] };
}
function fail(result, code, message, fieldPath = '$') {
  result.errors.push({ code, path: fieldPath, message });
  result.status = 'fail';
}
function discrepancy(result, code, detail, suggestion) {
  if (!result.discrepancies.some(entry => entry.code === code && entry.detail === detail)) {
    result.discrepancies.push({ code, detail, suggestion });
  }
}
function needsReview(result, code, detail) {
  if (!result.needsReview.some(entry => entry.code === code && entry.detail === detail)) {
    result.needsReview.push({ code, detail });
  }
}

function checkExactKeys(result, value, keys, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail(result, 'invalid_structure', `${label} must be an object`);
    return false;
  }
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) fail(result, 'unknown_field', `${label} has unknown field "${key}"`, `${label}.${key}`);
    if (FORBIDDEN_KEYS.has(key)) fail(result, 'code_field', `${label} forbids field "${key}"`, `${label}.${key}`);
  }
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) fail(result, 'missing_field', `${label} missing field "${key}"`, `${label}.${key}`);
  }
  return true;
}

function checkSafeNumbers(result, value, label = '$') {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) fail(result, 'unsafe_number', `${label} must be a safe integer, got ${value}`, label);
    return;
  }
  if (typeof value === 'string') {
    if (CODE_LIKE.test(value)) fail(result, 'code_like_content', `${label} contains code-like content`, label);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((child, index) => checkSafeNumbers(result, child, `${label}[${index}]`));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) fail(result, 'code_field', `${label} forbids field "${key}"`, `${label}.${key}`);
      checkSafeNumbers(result, child, `${label}.${key}`);
    }
  }
}

function checkDiscrepancyList(result, list, label) {
  if (!Array.isArray(list)) {
    fail(result, 'invalid_structure', `${label} must be an array`, label);
    return;
  }
  list.forEach((entry, index) => {
    const where = `${label}[${index}]`;
    if (!checkExactKeys(result, entry, DISCREPANCY_KEYS, where)) return;
    for (const key of DISCREPANCY_KEYS) {
      if (typeof entry[key] !== 'string' || !entry[key].trim()) {
        fail(result, 'invalid_discrepancy', `${where}.${key} must be a non-empty string`, `${where}.${key}`);
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Item entry checks (batch-1 / batch-2, contract §3.1 + §5)
// ---------------------------------------------------------------------------

function checkItemEntry(entry, file) {
  const result = makeResult(file, entry && typeof entry === 'object' ? String(entry.item ?? '?') : '?');
  if (!checkExactKeys(result, entry, ENTRY_KEYS, '$')) return result;
  checkSafeNumbers(result, entry);

  const { item, family, odysseyRef, sources, smelt, craftCrosscheck, classExpansion,
    dependsOnDeclaredCapabilities, contentStatus, notes } = entry;

  if (typeof item !== 'string' || !item.trim() || item.includes(':')) {
    fail(result, 'invalid_item', 'item must be a bare minecraft name without namespace', '$.item');
    return result;
  }
  result.subject = item;
  if (!FAMILIES.includes(family)) fail(result, 'invalid_family', `family must be one of ${FAMILIES.join('/')}`, '$.family');
  if (contentStatus !== 'declared') fail(result, 'content_status_not_declared', 'contentStatus must be "declared"', '$.contentStatus');
  if (typeof notes !== 'string') fail(result, 'invalid_notes', 'notes must be a string', '$.notes');
  if (!Array.isArray(classExpansion) || classExpansion.some(name => typeof name !== 'string')) {
    fail(result, 'invalid_class_expansion', 'classExpansion must be an array of strings', '$.classExpansion');
  }
  if (!Array.isArray(dependsOnDeclaredCapabilities)) {
    fail(result, 'invalid_capabilities', 'dependsOnDeclaredCapabilities must be an array', '$.dependsOnDeclaredCapabilities');
  }

  // odysseyRef integrity (§5.2)
  if (checkExactKeys(result, odysseyRef, ODYSSEY_REF_KEYS, '$.odysseyRef')) {
    if (odysseyRef.commit !== ODYSSEY_COMMIT) {
      fail(result, 'wrong_commit', `odysseyRef.commit must be ${ODYSSEY_COMMIT}`, '$.odysseyRef.commit');
    }
    const refTables = Array.isArray(odysseyRef.tables) ? odysseyRef.tables : [];
    const refKeys = Array.isArray(odysseyRef.keys) ? odysseyRef.keys : [];
    if (!refTables.length || refTables.some(name => !TABLE_NAMES.includes(name))) {
      fail(result, 'invalid_ref_tables', 'odysseyRef.tables must be non-empty subset of the six tables', '$.odysseyRef.tables');
    }
    if (new Set(refTables).size !== refTables.length) fail(result, 'duplicate_ref_tables', 'odysseyRef.tables has duplicates', '$.odysseyRef.tables');
    if (!refKeys.length || refKeys.some(key => typeof key !== 'string' || !key.trim())) {
      fail(result, 'invalid_ref_keys', 'odysseyRef.keys must be non-empty strings', '$.odysseyRef.keys');
    }
    for (const key of refKeys) {
      if (!refTables.some(name => Object.hasOwn(tables[name] ?? {}, key))) {
        fail(result, 'ref_key_not_found', `key "${key}" exists in none of the referenced tables`, '$.odysseyRef.keys');
      }
    }
    for (const name of refTables) {
      if (TABLE_NAMES.includes(name) && !refKeys.some(key => Object.hasOwn(tables[name], key))) {
        fail(result, 'ref_table_unused', `referenced table ${name} contains none of the keys`, '$.odysseyRef.tables');
      }
    }
    const requireTable = (name, condition, why) => {
      if (condition && !refTables.includes(name)) {
        fail(result, 'odyssey_ref_missing_table', `odysseyRef.tables must include ${name} (${why})`, '$.odysseyRef.tables');
      }
    };
    requireTable('func.json', Object.hasOwn(funcTable, item), 'family source');
    requireTable('pre_item.json', family === 'craft', 'craft crosscheck source');
    requireTable('pre_smelt.json', family === 'smelt', 'smelt input source');
    requireTable('pre_tool.json', family === 'mine' && Object.hasOwn(preToolTable, item), 'tool prerequisite source');
    requireTable('map_name.json', Object.hasOwn(mapNameTable, item), 'class/drop expansion source');
    const killDerived = family === 'smelt' && hasEntityCollectSource(preSmeltTable[item]);
    requireTable('pre_collect.json', family === 'kill' || PROBABILISTIC_COLLECT.has(item) || killDerived, 'collect/kill source');
  }

  if (!isItem(item)) fail(result, 'item_not_in_game_data', `item "${item}" does not exist in minecraft-data ${RECIPE_GAME_VERSION}`, '$.item');

  // family vs func.json (§5.2). cobbled_deepslate-style gaps: mine derivable from map_name block mapping.
  const funcValue = funcTable[item];
  // collect_mine is the v2 capability family; func.json records the v1 action
  // label ("mine") for probabilistic drops. The two are not a mismatch: accept
  // family collect_mine for PROBABILISTIC_COLLECT items whose func value is mine.
  const collectMineV2 = PROBABILISTIC_COLLECT.has(item) && family === 'collect_mine';
  if (funcValue !== undefined) {
    if (family !== funcValue) {
      if (collectMineV2 && funcValue === 'mine') {
        discrepancy(result, 'family_collect_mine',
          `Odyssey func.json value "${funcValue}" maps to v2 capability family "collect_mine" for probabilistic drop "${item}".`,
          'Keep the collect_mine family; func.json "mine" is the v1 action label, not a family mismatch.');
      } else {
        fail(result, 'family_mismatch', `family "${family}" != func.json value "${funcValue}"`, '$.family');
      }
    }
  } else {
    const mapped = mapNameTable[item];
    const derivable = family === 'mine' && Array.isArray(mapped) && mapped.length > 0 && mapped.every(isBlock);
    if (!derivable) {
      fail(result, 'family_mismatch', `item missing in func.json and family "${family}" not derivable from map_name block mapping`, '$.family');
    } else {
      discrepancy(result, 'missing_in_func_json',
        `Odyssey func.json has no entry for "${item}"; family "mine" derived from map_name.json block mapping ${JSON.stringify(mapped)}.`,
        'Keep the derived mine family; record the Odyssey coverage gap. Do not invent a func.json value.');
    }
  }

  // craftCrosscheck structure
  if (checkExactKeys(result, craftCrosscheck, CROSSCHECK_KEYS, '$.craftCrosscheck')) {
    checkDiscrepancyList(result, craftCrosscheck.discrepancies, '$.craftCrosscheck.discrepancies');
    if (craftCrosscheck.matchesMinecraftData !== null && typeof craftCrosscheck.matchesMinecraftData !== 'boolean') {
      fail(result, 'invalid_crosscheck_flag', 'matchesMinecraftData must be null or boolean (validator backfills)', '$.craftCrosscheck.matchesMinecraftData');
    }
  }

  // capabilities (§5.5)
  const caps = Array.isArray(dependsOnDeclaredCapabilities) ? dependsOnDeclaredCapabilities : [];
  for (const cap of caps) {
    if (!ALLOWED_CAPABILITIES.has(cap)) fail(result, 'unknown_capability', `capability "${cap}" is not an allowed declared capability`, '$.dependsOnDeclaredCapabilities');
  }
  const killDerived = family === 'smelt' && hasEntityCollectSource(preSmeltTable[item]);
  const requiredCap = family === 'kill' ? 'resource:kill_collect'
    : PROBABILISTIC_COLLECT.has(item) ? 'resource:collect_mine'
    : killDerived ? 'resource:kill_collect' : null;
  // Implemented capabilities may omit the declaration; unimplemented ones must
  // still declare the capability they depend on (kill_collect until B/C block).
  const implementedCap = Boolean(requiredCap && IMPLEMENTED_CAPABILITIES.has(requiredCap));
  if (requiredCap && !implementedCap && !caps.includes(requiredCap)) {
    fail(result, 'missing_capability_declaration', `entry requires declared capability "${requiredCap}"`, '$.dependsOnDeclaredCapabilities');
  }
  if (!requiredCap && caps.length) {
    fail(result, 'unexpected_capability_declaration', 'only kill/collect_mine/kill-derived-smelt entries may declare capabilities', '$.dependsOnDeclaredCapabilities');
  }
  if (requiredCap && (typeof notes !== 'string' || !notes.trim())) {
    fail(result, 'missing_source_notes', 'kill/collect entries must describe the mob/block source in notes', '$.notes');
  }

  // sources / classExpansion per family
  const declaredCollect = family === 'kill' || PROBABILISTIC_COLLECT.has(item);
  if (!Array.isArray(sources)) {
    fail(result, 'invalid_sources', 'sources must be an array', '$.sources');
  } else if (family === 'mine' && !declaredCollect) {
    checkMineSources(result, entry);
  } else {
    if (sources.length) fail(result, 'sources_must_be_empty', `family "${family}" (or declared collect) must have sources: []`, '$.sources');
    if (Array.isArray(classExpansion) && classExpansion.length) {
      fail(result, 'class_expansion_must_be_empty', 'non-mine entries must have classExpansion: []', '$.classExpansion');
    }
  }

  // smelt must be null outside smelt family
  if (family !== 'smelt' && smelt !== null) {
    fail(result, 'smelt_must_be_null', 'smelt must be null for non-smelt families', '$.smelt');
  }
  if (family === 'craft' && craftCrosscheck && craftCrosscheck.odysseyEntry !== null && !Array.isArray(craftCrosscheck.odysseyEntry)) {
    fail(result, 'invalid_crosscheck_entry', 'craftCrosscheck.odysseyEntry must transcribe pre_item.json as an array', '$.craftCrosscheck.odysseyEntry');
  }
  if (family !== 'craft' && craftCrosscheck && craftCrosscheck.odysseyEntry !== null) {
    fail(result, 'crosscheck_entry_must_be_null', 'craftCrosscheck.odysseyEntry must be null for non-craft families', '$.craftCrosscheck.odysseyEntry');
  }

  if (family === 'craft') checkCraftCrosscheck(result, entry);
  if (family === 'smelt') checkSmeltRule(result, entry);
  checkExistingCatalogCrosscheck(result, entry);
  return result;
}

function hasEntityCollectSource(inputName) {
  if (typeof inputName !== 'string') return false;
  const sources = preCollectTable[inputName];
  return Array.isArray(sources) && sources.some(source => !isBlock(source));
}

function checkMineSources(result, entry) {
  const { item, sources, classExpansion, odysseyRef } = entry;
  if (!sources.length) {
    fail(result, 'empty_mine_sources', 'mine family requires at least one concrete source block', '$.sources');
    return;
  }
  const seenBlocks = new Set();
  for (const [index, source] of sources.entries()) {
    const where = `$.sources[${index}]`;
    if (!checkExactKeys(result, source, SOURCE_KEYS, where)) continue;
    const { block, requiredTool } = source;
    if (typeof block !== 'string' || !isBlock(block)) {
      fail(result, 'block_not_in_game_data',
        `source block "${block}" is not a concrete minecraft-data ${RECIPE_GAME_VERSION} block (generic class or renamed/missing block)`, `${where}.block`);
      continue;
    }
    if (seenBlocks.has(block)) fail(result, 'duplicate_source_block', `duplicate source block "${block}"`, where);
    seenBlocks.add(block);
    if (requiredTool !== null && !isItem(requiredTool)) {
      fail(result, 'tool_not_in_game_data', `requiredTool "${requiredTool}" is not an item nor null`, `${where}.requiredTool`);
      continue;
    }
    const harvest = harvestToolNames(mcData.blocksByName[block]);
    if (harvest === null) {
      needsReview(result, 'harvest_tools_unavailable',
        `minecraft-data has no harvestTools for block "${block}"; tool requirement could not be verified against game data.`);
    } else if (harvest.length === 0) {
      if (requiredTool !== null) {
        fail(result, 'tool_not_required', `block "${block}" requires no tool but requiredTool="${requiredTool}"`, `${where}.requiredTool`);
      }
    } else {
      if (requiredTool === null) {
        fail(result, 'missing_required_tool', `block "${block}" requires a tool (one of ${harvest.join(', ')}) but requiredTool is null`, `${where}.requiredTool`);
      } else if (!harvest.includes(requiredTool)) {
        fail(result, 'insufficient_tool_tier', `requiredTool "${requiredTool}" cannot harvest "${block}" (allowed: ${harvest.join(', ')})`, `${where}.requiredTool`);
      }
    }
    // Odyssey pre_tool comparison (record, do not fail: Odyssey is 1.19.4).
    const odysseyTool = preToolTable[item];
    if (typeof odysseyTool === 'string' && !TOOL_CLASSES.has(odysseyTool)) {
      if (requiredTool !== odysseyTool) {
        discrepancy(result, 'required_tool_differs_from_odyssey',
          `pre_tool.json recommends "${odysseyTool}" for "${item}" but source "${block}" uses requiredTool=${JSON.stringify(requiredTool)}.`,
          'Keep the minecraft-data-verified tool; record the Odyssey difference.');
      }
      if (harvest && harvest.length && !harvest.includes(odysseyTool)) {
        discrepancy(result, 'odyssey_tool_outdated',
          `Odyssey pre_tool "${odysseyTool}" cannot harvest "${block}" in ${RECIPE_GAME_VERSION} (allowed: ${harvest.join(', ')}).`,
          'Use the 1.21.11 harvestTools tier; keep the Odyssey value only as a recorded reference.');
      }
    } else if (typeof odysseyTool === 'string' && TOOL_CLASSES.has(odysseyTool) && requiredTool !== null) {
      discrepancy(result, 'odyssey_tool_class_specific_choice',
        `pre_tool.json gives tool class "${odysseyTool}" for "${item}"; entry chose specific tool "${requiredTool}" for block "${block}".`,
        'Tool classes are speed hints, not requirements; prefer requiredTool=null unless harvestTools demands a tool.');
    }
  }
  // classExpansion must equal the concrete source block set.
  if (Array.isArray(classExpansion)) {
    const expansionSet = new Set(classExpansion);
    const sameSet = expansionSet.size === seenBlocks.size && [...expansionSet].every(name => seenBlocks.has(name));
    if (!sameSet) {
      fail(result, 'class_expansion_mismatch',
        `classExpansion ${JSON.stringify(classExpansion)} must equal the source block set ${JSON.stringify([...seenBlocks])}`, '$.classExpansion');
    }
  }
  // map_name expansion drift (renames / missing blocks in 1.21.11).
  const mapped = mapNameTable[item];
  if (Array.isArray(mapped)) {
    const missing = mapped.filter(name => !isBlock(name));
    if (missing.length) {
      discrepancy(result, 'odyssey_block_missing_in_1_21_11',
        `map_name.json expands "${item}" to ${JSON.stringify(mapped)}; not blocks in ${RECIPE_GAME_VERSION}: ${JSON.stringify(missing)}.`,
        'Use the current 1.21.11 block names in sources (e.g. lapis_lazuli_ore -> lapis_ore); record the rename, never silently substitute without this record.');
    }
    const expected = new Set(mapped.filter(isBlock));
    if (expected.size && (expected.size !== seenBlocks.size || [...expected].some(name => !seenBlocks.has(name)))) {
      discrepancy(result, 'expansion_differs_from_map_name',
        `sources ${JSON.stringify([...seenBlocks])} differ from map_name.json expansion filtered to existing blocks ${JSON.stringify([...expected])}.`,
        'Align sources with the map_name drop/class expansion unless game data justifies otherwise; record the reason.');
    }
  }
}

function parseOdysseyCraftEntry(result, entry) {
  const raw = entry.craftCrosscheck.odysseyEntry;
  if (!Array.isArray(raw) || raw.length !== 3 || !Array.isArray(raw[0])) {
    fail(result, 'invalid_odyssey_craft_entry', 'odysseyEntry must be [[materials], outputCount, needsTable]', '$.craftCrosscheck.odysseyEntry');
    return null;
  }
  const [materials, outputCount, needsTable] = raw;
  if (!Number.isSafeInteger(outputCount) || outputCount <= 0 || typeof needsTable !== 'boolean') {
    fail(result, 'invalid_odyssey_craft_entry', 'odysseyEntry outputCount must be a positive safe integer and needsTable a boolean', '$.craftCrosscheck.odysseyEntry');
    return null;
  }
  const parsed = [];
  for (const [index, material] of materials.entries()) {
    const match = typeof material === 'string' ? material.trim().match(/^(\d+)\s+(.+)$/) : null;
    if (!match) {
      fail(result, 'invalid_odyssey_material', `material "${material}" must be "N name"`, `$.craftCrosscheck.odysseyEntry[0][${index}]`);
      return null;
    }
    const count = Number(match[1]);
    const name = match[2].trim();
    if (!Number.isSafeInteger(count) || count <= 0) {
      fail(result, 'unsafe_number', `material count ${count} must be a positive safe integer`, `$.craftCrosscheck.odysseyEntry[0][${index}]`);
      return null;
    }
    if (!isItem(name) && !mapNameTable[name]) {
      fail(result, 'odyssey_material_unknown', `material "${name}" is neither a 1.21.11 item nor a map_name class`, `$.craftCrosscheck.odysseyEntry[0][${index}]`);
      return null;
    }
    parsed.push({ count, name });
  }
  return { materials: parsed, outputCount, needsTable };
}

function checkCraftCrosscheck(result, entry) {
  const { item, craftCrosscheck } = entry;
  const original = preItemTable[item];
  if (original === undefined) {
    fail(result, 'craft_entry_missing_in_odyssey', `pre_item.json has no entry for craft item "${item}"`, '$.craftCrosscheck.odysseyEntry');
    return;
  }
  if (!deepEqual(craftCrosscheck.odysseyEntry, original)) {
    fail(result, 'crosscheck_transcription_mismatch',
      `odysseyEntry must transcribe pre_item.json["${item}"] verbatim: expected ${JSON.stringify(original)}`, '$.craftCrosscheck.odysseyEntry');
    return;
  }
  const parsed = parseOdysseyCraftEntry(result, entry);
  if (!parsed) return;

  // Expand generic classes into concrete candidate combinations (wood policy applied).
  let combinations = [{}];
  for (const material of parsed.materials) {
    const expansion = expandOdysseyName(material.name);
    const candidates = expansion.names.filter(isItem);
    if (!candidates.length) {
      fail(result, 'odyssey_material_unknown', `material "${material.name}" expands to no known 1.21.11 item`, '$.craftCrosscheck.odysseyEntry');
      return;
    }
    const next = [];
    for (const combo of combinations) {
      for (const candidate of candidates) {
        const merged = { ...combo };
        merged[candidate] = (merged[candidate] ?? 0) + material.count;
        next.push(merged);
        if (next.length > 4096) {
          fail(result, 'expansion_overflow', 'class expansion exceeds 4096 combinations', '$.craftCrosscheck.odysseyEntry');
          return;
        }
      }
    }
    combinations = next;
  }

  const mcRecipes = recipesFor(item).filter(recipe => recipe.inputs && recipe.outputCount);
  if (!mcRecipes.length) {
    craftCrosscheck.matchesMinecraftData = false;
    discrepancy(result, 'no_parsable_minecraft_data_recipe',
      `minecraft-data ${RECIPE_GAME_VERSION} exposes no parsable crafting recipe for "${item}".`,
      'Keep the entry declared; investigate recipe format support separately. Do not copy Odyssey materials as truth.');
    return;
  }
  const expectedFacility = parsed.needsTable ? 'crafting_table' : 'inventory';
  let matched = false;
  let materialMatch = null;
  for (const recipe of mcRecipes) {
    for (const combo of combinations) {
      if (stableJson(combo) === stableJson(recipe.inputs)) {
        materialMatch = recipe;
        if (recipe.outputCount === parsed.outputCount && recipe.facility === expectedFacility) matched = true;
      }
    }
  }
  const previous = craftCrosscheck.matchesMinecraftData;
  craftCrosscheck.matchesMinecraftData = matched;
  if (previous !== matched) result.backfill = true;
  if (!matched) {
    const odysseySummary = {
      materials: Object.fromEntries(parsed.materials.map(material => [material.name, material.count])),
      outputCount: parsed.outputCount, needsTable: parsed.needsTable,
    };
    const reference = materialMatch ?? mcRecipes[0];
    const detail = `Odyssey pre_item ${JSON.stringify(odysseySummary)} does not fully match minecraft-data ${RECIPE_GAME_VERSION} `
      + `(closest recipe: inputs=${JSON.stringify(reference.inputs)}, outputCount=${reference.outputCount}, facility=${reference.facility}). `
      + `materialsMatch=${Boolean(materialMatch)}.`;
    discrepancy(result, 'craft_recipe_mismatch', detail,
      'minecraft-data 1.21.11 is the recipe truth; keep the Odyssey transcription as reference only and record the drift (version 1.19.4 vs 1.21.11).');
    appendEntryDiscrepancy(entry, 'craft_recipe_mismatch', detail,
      'minecraft-data 1.21.11 is the recipe truth; Odyssey value kept as reference only.');
  }
}

function appendEntryDiscrepancy(entry, code, detail, suggestion) {
  const list = entry.craftCrosscheck.discrepancies;
  if (!Array.isArray(list)) return;
  if (!list.some(existing => existing && existing.code === code && existing.detail === detail)) {
    list.push({ code, detail, suggestion });
    entryBackfillDirty = true;
  }
}
let entryBackfillDirty = false;

function checkSmeltRule(result, entry) {
  const { item, smelt } = entry;
  const odysseyInput = preSmeltTable[item];
  if (odysseyInput === undefined) {
    fail(result, 'smelt_entry_missing_in_odyssey', `pre_smelt.json has no entry for "${item}"`, '$.smelt');
    return;
  }
  if (!checkExactKeys(result, smelt, SMELT_KEYS, '$.smelt')) return;
  const { inputSources, combineInputs, gatherMissingAs, fuel, fuels, itemsPerFuelEstimate, furnaceTypes } = smelt;
  if (!Array.isArray(inputSources) || !inputSources.length) {
    fail(result, 'invalid_smelt_inputs', 'inputSources must be a non-empty array', '$.smelt.inputSources');
    return;
  }
  const inputNames = new Set();
  for (const [index, source] of inputSources.entries()) {
    const where = `$.smelt.inputSources[${index}]`;
    if (!source || typeof source !== 'object' || Array.isArray(source)
      || Object.keys(source).sort().join(',') !== 'item,unitsPerOutput') {
      fail(result, 'invalid_smelt_input', 'inputSources entries must be {item, unitsPerOutput}', where);
      continue;
    }
    if (!isItem(source.item)) fail(result, 'smelt_input_not_in_game_data', `input item "${source.item}" not in ${RECIPE_GAME_VERSION}`, `${where}.item`);
    if (!Number.isSafeInteger(source.unitsPerOutput) || source.unitsPerOutput <= 0) {
      fail(result, 'unsafe_number', 'unitsPerOutput must be a positive safe integer', `${where}.unitsPerOutput`);
    }
    if (inputNames.has(source.item)) fail(result, 'duplicate_smelt_input', `duplicate input "${source.item}"`, where);
    inputNames.add(source.item);
  }
  if (typeof combineInputs !== 'boolean') fail(result, 'invalid_smelt_rule', 'combineInputs must be boolean', '$.smelt.combineInputs');
  if (typeof gatherMissingAs !== 'string' || !inputNames.has(gatherMissingAs)) {
    fail(result, 'invalid_smelt_rule', 'gatherMissingAs must be one of the inputSources items', '$.smelt.gatherMissingAs');
  }
  if (!Array.isArray(fuels) || !fuels.length || fuels.some(name => !isItem(name))) {
    fail(result, 'invalid_smelt_fuels', 'fuels must be a non-empty array of existing items', '$.smelt.fuels');
  }
  if (typeof fuel !== 'string' || !Array.isArray(fuels) || !fuels.includes(fuel)) {
    fail(result, 'invalid_smelt_fuel', 'fuel must be a member of fuels', '$.smelt.fuel');
  }
  if (!Number.isSafeInteger(itemsPerFuelEstimate) || itemsPerFuelEstimate <= 0) {
    fail(result, 'unsafe_number', 'itemsPerFuelEstimate must be a positive safe integer', '$.smelt.itemsPerFuelEstimate');
  }
  if (!Array.isArray(furnaceTypes) || !furnaceTypes.length || furnaceTypes.some(type => !FURNACE_TYPES.includes(type))) {
    fail(result, 'invalid_furnace_types', `furnaceTypes must be a non-empty subset of ${FURNACE_TYPES.join('/')}`, '$.smelt.furnaceTypes');
  }
  needsReview(result, 'smelt_rule_pending_verification',
    `smelt rule for "${item}" is a recommended value pending 1.21.11 verification (fuels/furnaceTypes/itemsPerFuelEstimate).`);

  // Odyssey input coverage (class expansion + wood policy).
  // Existing catalog rules are compared once, in checkExistingCatalogCrosscheck.
  const expansion = expandOdysseyName(odysseyInput);
  const odysseyInputs = expansion.names.filter(isItem);
  const uncovered = odysseyInputs.filter(name => !inputNames.has(name));
  const existingRule = SMELTING_RULES[item];
  if (!existingRule) {
    if (uncovered.length) {
      discrepancy(result, 'smelt_input_not_covered',
        `pre_smelt.json input "${odysseyInput}" expands to ${JSON.stringify(odysseyInputs)}; inputSources misses ${JSON.stringify(uncovered)}.`,
        'Cover the Odyssey input (after wood-policy filtering) or record why an input is excluded.');
    }
    const extra = [...inputNames].filter(name => !odysseyInputs.includes(name));
    if (extra.length) {
      discrepancy(result, 'smelt_inputs_extended_beyond_odyssey',
        `inputSources adds ${JSON.stringify(extra)} beyond Odyssey pre_smelt input "${odysseyInput}" (expanded ${JSON.stringify(odysseyInputs)}).`,
        'Extensions are allowed for 1.21.11 truth (e.g. ore variants, new woods); keep this record as the justification.');
    }
  }
  // Furnace-type plausibility hints (soft).
  if (Array.isArray(furnaceTypes)) {
    const hasOreInput = [...inputNames].some(name => name.endsWith('_ore') || name.startsWith('raw_'));
    const hasFoodInput = [...inputNames].some(name => FOOD_SMELT_INPUTS.has(name));
    if (hasOreInput && !furnaceTypes.includes('blast_furnace')) {
      discrepancy(result, 'blast_furnace_expected', `ore/raw-metal inputs usually accept blast_furnace in 1.21.11; furnaceTypes=${JSON.stringify(furnaceTypes)}.`, 'Verify against 1.21.11 and add blast_furnace if confirmed.');
    }
    if (hasFoodInput && !furnaceTypes.includes('smoker')) {
      discrepancy(result, 'smoker_expected', `food inputs usually accept smoker in 1.21.11; furnaceTypes=${JSON.stringify(furnaceTypes)}.`, 'Verify against 1.21.11 and add smoker if confirmed.');
    }
  }
}

function checkExistingCatalogCrosscheck(result, entry) {
  const { item, family, sources, smelt } = entry;
  if (!catalogItemSet.has(item)) return;
  needsReview(result, 'existing_catalog_item', `"${item}" already exists in the production catalog; this entry is crosscheck-only.`);
  const catalogSources = ACQUISITION_SOURCES[item];
  if (catalogSources && family === 'mine' && Array.isArray(sources)) {
    const normalize = list => [...list].map(source => `${source.block}|${source.requiredTool ?? 'null'}`).sort();
    if (stableJson(normalize(sources)) !== stableJson(normalize(catalogSources))) {
      discrepancy(result, 'differs_from_existing_catalog_sources',
        `sources differ from production ACQUISITION_SOURCES["${item}"]=${JSON.stringify(catalogSources)}.`,
        'Crosscheck-only item: align with the production sources or record the justification.');
    }
  }
  if (SMELTING_RULES[item] && family === 'smelt' && smelt && !deepEqual(smelt, SMELTING_RULES[item])) {
    discrepancy(result, 'differs_from_existing_catalog_rule',
      `smelt rule differs from production SMELTING_RULES["${item}"]=${JSON.stringify(SMELTING_RULES[item])}.`,
      'Crosscheck-only item: align with the production rule or record the justification.');
  }
}

// ---------------------------------------------------------------------------
// Routes / stages checks (batch-3, contract §3.2 + §5.6)
// ---------------------------------------------------------------------------

function checkSourceDocuments(result, sources, label) {
  if (!Array.isArray(sources) || !sources.length) {
    fail(result, 'missing_sources', `${label} requires sources`, label);
    return;
  }
  let hasOdyssey = false;
  let hasContract = false;
  for (const [index, source] of sources.entries()) {
    const where = `${label}[${index}]`;
    if (!checkExactKeys(result, source, SOURCE_DOC_KEYS, where)) continue;
    if (typeof source.document !== 'string' || !source.document.trim()) {
      fail(result, 'invalid_source_document', 'document must be a non-empty string', `${where}.document`);
      continue;
    }
    if (typeof source.adaptation !== 'string' || !source.adaptation.trim()) {
      fail(result, 'invalid_source_adaptation', 'adaptation must be a non-empty string', `${where}.adaptation`);
    }
    if (source.document.startsWith('reference/odyssey/MC-Comprehensive-Skill-Library/json/')) {
      const table = source.document.slice('reference/odyssey/MC-Comprehensive-Skill-Library/json/'.length);
      if (!TABLE_NAMES.includes(table)) {
        fail(result, 'unknown_odyssey_source_table', `source table "${table}" is not one of the six tables`, `${where}.document`);
      }
      if (source.revision !== `git:${ODYSSEY_COMMIT}`) {
        fail(result, 'wrong_odyssey_revision', `Odyssey source revision must be git:${ODYSSEY_COMMIT}`, `${where}.revision`);
      }
      if (source.license !== 'MIT') fail(result, 'wrong_odyssey_license', 'Odyssey source license must be MIT', `${where}.license`);
      hasOdyssey = true;
    }
    if (source.document === CONTRACT_PATH) {
      if (contractRevision && source.revision !== contractRevision) {
        fail(result, 'wrong_contract_revision', `contract source revision must be ${contractRevision}`, `${where}.revision`);
      }
      hasContract = true;
    }
  }
  if (!hasOdyssey) fail(result, 'missing_odyssey_source', `${label} needs >=1 source pointing at an Odyssey json table`, label);
  if (!hasContract) fail(result, 'missing_contract_source', `${label} needs >=1 source pointing at ${CONTRACT_PATH}`, label);
}

function checkStageSpec(result, stage, label) {
  try {
    validateProtocol('StageSpec', stage);
  } catch (error) {
    fail(result, 'stage_protocol_invalid', `validateProtocol('StageSpec') rejected: ${error.message}${error.path ? ` at ${error.path}` : ''}`, label);
    return false;
  }
  if (stage.contentStatus !== 'declared') fail(result, 'content_status_not_declared', 'stage contentStatus must be declared', `${label}.contentStatus`);
  if (stage.templateId !== 'template:resource-item-target') {
    fail(result, 'wrong_template', 'templateId must be template:resource-item-target', `${label}.templateId`);
  }
  if (stage.methodIds.length) fail(result, 'method_ids_not_empty', 'methodIds must stay empty (M6 resolves at runtime)', `${label}.methodIds`);
  if (!achievementIds.has(stage.achievementId)) {
    fail(result, 'unknown_achievement_id', `achievementId "${stage.achievementId}" not among the 99 achievements.json entries`, `${label}.achievementId`);
  }
  const completion = stage.completion;
  if (!completion || completion.kind !== 'item' || completion.scope !== 'current') {
    fail(result, 'invalid_completion', 'completion must be kind=item with scope=current', `${label}.completion`);
  } else {
    const bare = completion.item.replace(/^minecraft:/, '');
    if (!isItem(bare)) fail(result, 'completion_item_unknown', `completion item "${completion.item}" not in ${RECIPE_GAME_VERSION}`, `${label}.completion.item`);
    if (!Number.isSafeInteger(completion.quantity) || completion.quantity <= 0) {
      fail(result, 'unsafe_number', 'completion.quantity must be a positive safe integer', `${label}.completion.quantity`);
    }
  }
  checkSourceDocuments(result, stage.sources, `${label}.sources`);
  return true;
}

function checkBatch3(data, file) {
  const results = [];
  const top = makeResult(file, 'batch-3-routes');
  if (!data || typeof data !== 'object' || Array.isArray(data)
    || Object.keys(data).sort().join(',') !== 'batch,routes,stages') {
    fail(top, 'invalid_structure', 'batch-3 must be {batch, routes, stages}');
    return [top];
  }
  if (data.batch !== 'batch-3-routes') fail(top, 'wrong_batch_id', 'batch must be "batch-3-routes"');
  const { routes, stages } = data;
  if (!Array.isArray(routes) || routes.length !== 2) fail(top, 'invalid_routes', 'batch-3 must declare exactly 2 routes');
  if (!Array.isArray(stages) || !stages.length) fail(top, 'invalid_stages', 'stages must be a non-empty array');
  results.push(top);

  const stageById = new Map();
  for (const [index, stage] of (Array.isArray(stages) ? stages : []).entries()) {
    const result = makeResult(file, stage?.id ?? `stages[${index}]`);
    checkSafeNumbers(result, stage, '$');
    if (stage && typeof stage.id === 'string') {
      if (stageById.has(stage.id)) fail(result, 'duplicate_stage_id', `duplicate stage id "${stage.id}"`);
      if (existingStageIds.has(stage.id)) {
        // Post-wiring: the id legitimately exists in production; it must match
        // the batch entry exactly (idempotent import), otherwise it is a drift.
        const wired = existingStages.find(entry => entry.id === stage.id);
        if (!deepEqual(wired, stage)) fail(result, 'stage_wiring_mismatch', `stage id "${stage.id}" exists in production stages.json but differs from the batch entry`);
      }
      stageById.set(stage.id, stage);
    }
    checkStageSpec(result, stage, '$');
    results.push(result);
  }

  const routeIds = new Set();
  for (const [index, route] of (Array.isArray(routes) ? routes : []).entries()) {
    const result = makeResult(file, route?.id ?? `routes[${index}]`);
    checkSafeNumbers(result, route, '$');
    if (!checkExactKeys(result, route, ROUTE_KEYS, '$')) { results.push(result); continue; }
    if (typeof route.id !== 'string' || !/^route:[a-z0-9-]+$/.test(route.id)) {
      fail(result, 'invalid_route_id', 'route id must match route:<kebab-case>', '$.id');
    }
    if (routeIds.has(route.id)) fail(result, 'duplicate_route_id', `duplicate route id "${route.id}"`);
    if (existingRouteIds.has(route.id)) {
      const wired = existingRoutes.routes.find(entry => entry.id === route.id);
      if (!deepEqual(wired, route)) fail(result, 'route_wiring_mismatch', `route id "${route.id}" exists in production routes.json but differs from the batch entry`);
    }
    routeIds.add(route.id);
    if (route.contentStatus !== 'declared') fail(result, 'content_status_not_declared', 'route contentStatus must be declared', '$.contentStatus');
    if (typeof route.title !== 'string' || !route.title.trim()) fail(result, 'invalid_title', 'title must be non-empty', '$.title');
    if (!Array.isArray(route.achievementIds) || !route.achievementIds.length) {
      fail(result, 'invalid_achievement_ids', 'achievementIds must be non-empty', '$.achievementIds');
    } else {
      for (const achievementId of route.achievementIds) {
        if (!achievementIds.has(achievementId)) fail(result, 'unknown_achievement_id', `achievementId "${achievementId}" not in achievements.json`, '$.achievementIds');
      }
    }
    const embedded = Array.isArray(route.stages) ? route.stages : [];
    if (!embedded.length) fail(result, 'invalid_route_stages', 'route.stages must be non-empty', '$.stages');
    if (!Array.isArray(route.stageIds) || stableJson(route.stageIds) !== stableJson(embedded.map(stage => stage.stageId))) {
      fail(result, 'stage_ids_mismatch', 'stageIds must equal the embedded stages stageId list in order', '$.stageIds');
    }
    embedded.forEach((stageRef, stageIndex) => {
      const where = `$.stages[${stageIndex}]`;
      if (!checkExactKeys(result, stageRef, ROUTE_STAGE_KEYS, where)) return;
      const full = stageById.get(stageRef.stageId);
      if (!full) {
        fail(result, 'stage_not_declared', `route references stage "${stageRef.stageId}" missing from top-level stages`, `${where}.stageId`);
        return;
      }
      if (stageRef.achievementId !== full.achievementId) {
        fail(result, 'stage_achievement_mismatch', 'embedded achievementId must equal the StageSpec achievementId', `${where}.achievementId`);
      }
      if (!Array.isArray(route.achievementIds) || !route.achievementIds.includes(stageRef.achievementId)) {
        fail(result, 'achievement_not_in_route', 'stage achievementId must be listed in route.achievementIds', `${where}.achievementId`);
      }
      if (stageRef.order !== stageIndex + 1) fail(result, 'invalid_order', 'order must be 1..n in sequence', `${where}.order`);
      const target = stageRef.target;
      if (!target || typeof target !== 'object' || target.kind !== 'item'
        || typeof target.item !== 'string' || !Number.isSafeInteger(target.quantity) || target.quantity <= 0) {
        fail(result, 'invalid_target', 'target must be {kind:"item", item, quantity>0}', `${where}.target`);
      } else {
        if (!isItem(target.item.replace(/^minecraft:/, ''))) fail(result, 'target_item_unknown', `target item "${target.item}" not in ${RECIPE_GAME_VERSION}`, `${where}.target.item`);
        if (full.completion && (full.completion.item !== target.item || full.completion.quantity !== target.quantity)) {
          fail(result, 'target_completion_mismatch', 'embedded target must equal the StageSpec completion item/quantity', `${where}.target`);
        }
      }
      if (typeof stageRef.intent !== 'string' || !stageRef.intent.trim()) {
        fail(result, 'invalid_intent', 'intent must be non-empty and preserve the vanilla criterion', `${where}.intent`);
      }
    });
    checkSourceDocuments(result, route.sources, '$.sources');
    results.push(result);
  }
  return results;
}

// ---------------------------------------------------------------------------
// Batch loading / report
// ---------------------------------------------------------------------------

function checkItemBatch(data, file) {
  const results = [];
  const top = makeResult(file, String(data?.batch ?? path.basename(file)));
  const expectedBatch = path.basename(file, '.json');
  if (!data || typeof data !== 'object' || Array.isArray(data)
    || Object.keys(data).sort().join(',') !== 'batch,entries') {
    fail(top, 'invalid_structure', 'item batch must be {batch, entries}');
    return { results: [top], entries: [] };
  }
  if (data.batch !== expectedBatch) fail(top, 'wrong_batch_id', `batch must be "${expectedBatch}"`);
  if (!Array.isArray(data.entries) || !data.entries.length) fail(top, 'invalid_entries', 'entries must be a non-empty array');
  results.push(top);
  const seen = new Set();
  for (const entry of (Array.isArray(data.entries) ? data.entries : [])) {
    if (entry && typeof entry.item === 'string') {
      if (seen.has(entry.item)) {
        const result = makeResult(file, entry.item);
        fail(result, 'duplicate_item', `duplicate item "${entry.item}" within batch`);
        results.push(result);
        continue;
      }
      seen.add(entry.item);
    }
    results.push(checkItemEntry(entry, file));
  }
  return { results, entries: Array.isArray(data.entries) ? data.entries : [] };
}

function validateFiles(files, { write = true } = {}) {
  const allResults = [];
  const loaded = [];
  const seenItems = new Map();
  for (const file of files) {
    let data;
    try {
      data = readJson(file);
    } catch (error) {
      const result = makeResult(path.basename(file), 'parse');
      fail(result, 'parse_error', `cannot parse batch file: ${error.message}`);
      allResults.push(result);
      continue;
    }
    const base = path.basename(file);
    let results;
    let entries = [];
    if (base === 'batch-3-routes.json') {
      results = checkBatch3(data, base);
    } else {
      ({ results, entries } = checkItemBatch(data, file));
      for (const entry of entries) {
        if (!entry || typeof entry.item !== 'string') continue;
        if (seenItems.has(entry.item) && seenItems.get(entry.item) !== base) {
          const result = makeResult(base, entry.item);
          fail(result, 'cross_batch_duplicate', `item "${entry.item}" already declared in ${seenItems.get(entry.item)}`);
          results.push(result);
        } else {
          seenItems.set(entry.item, base);
        }
      }
    }
    allResults.push(...results);
    const dirty = results.some(result => result.backfill) || entryBackfillDirty;
    entryBackfillDirty = false;
    if (write && dirty) {
      writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);
    }
    loaded.push({ file: base, data, results });
  }
  const summary = {
    subjects: allResults.length,
    passed: allResults.filter(result => result.status === 'pass').length,
    failed: allResults.filter(result => result.status === 'fail').length,
    discrepancies: allResults.reduce((count, result) => count + result.discrepancies.length, 0),
    needsReview: allResults.reduce((count, result) => count + result.needsReview.length, 0),
  };
  const report = {
    generatedAt: new Date().toISOString(),
    gameVersion: RECIPE_GAME_VERSION,
    odysseyCommit: ODYSSEY_COMMIT,
    contract: { document: CONTRACT_PATH, revision: contractRevision },
    files: files.map(file => path.basename(file)),
    summary,
    results: allResults.map(({ backfill, ...rest }) => rest),
  };
  if (write) {
    if (!existsSync(IMPORT_DIR)) {
      console.error(`missing import directory: ${IMPORT_DIR}`);
      process.exit(2);
    }
    writeFileSync(path.join(IMPORT_DIR, 'validation-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  }
  return { report, summary };
}

// ---------------------------------------------------------------------------
// Self-test (contract §3.1 diamond sample + craft/route probes + negative probes)
// ---------------------------------------------------------------------------

const DIAMOND_SAMPLE = {
  item: 'diamond',
  family: 'mine',
  odysseyRef: { tables: ['func.json', 'pre_tool.json', 'map_name.json'], keys: ['diamond'], commit: ODYSSEY_COMMIT },
  sources: [
    { block: 'diamond_ore', requiredTool: 'iron_pickaxe' },
    { block: 'deepslate_diamond_ore', requiredTool: 'iron_pickaxe' },
  ],
  smelt: null,
  craftCrosscheck: { odysseyEntry: null, matchesMinecraftData: null, discrepancies: [] },
  classExpansion: ['diamond_ore', 'deepslate_diamond_ore'],
  dependsOnDeclaredCapabilities: [],
  contentStatus: 'declared',
  notes: '',
};

const STICK_SAMPLE = {
  item: 'stick',
  family: 'craft',
  odysseyRef: { tables: ['func.json', 'pre_item.json'], keys: ['stick'], commit: ODYSSEY_COMMIT },
  sources: [],
  smelt: null,
  craftCrosscheck: { odysseyEntry: [['2 plank'], 4, false], matchesMinecraftData: null, discrepancies: [] },
  classExpansion: [],
  dependsOnDeclaredCapabilities: [],
  contentStatus: 'declared',
  notes: 'Existing catalog item; crosscheck only.',
};

function sampleStage() {
  return {
    schemaVersion: '1.0.0',
    id: 'stage:story/mine_diamond',
    achievementId: 'minecraft:story/mine_diamond',
    templateId: 'template:resource-item-target',
    contentStatus: 'declared',
    completion: { kind: 'item', item: 'minecraft:diamond', quantity: 1, scope: 'current' },
    exitCondition: null,
    requiredCapabilities: [],
    methodIds: [],
    sourceConstraints: [],
    sources: [
      {
        document: 'reference/odyssey/MC-Comprehensive-Skill-Library/json/pre_tool.json',
        revision: `git:${ODYSSEY_COMMIT}`,
        license: 'MIT',
        adaptation: 'Diamond mining tool prerequisite (iron_pickaxe) converted to a declared stage target.',
      },
      {
        document: CONTRACT_PATH,
        revision: contractRevision,
        license: null,
        adaptation: 'Conversion contract for the Odyssey import batches.',
      },
    ],
  };
}

function sampleRoute() {
  return {
    id: 'route:diamond-resource-chain',
    contentStatus: 'declared',
    title: 'Diamond resource progression',
    achievementIds: ['minecraft:story/mine_diamond'],
    stageIds: ['stage:story/mine_diamond'],
    stages: [{
      stageId: 'stage:story/mine_diamond',
      achievementId: 'minecraft:story/mine_diamond',
      order: 1,
      target: { kind: 'item', item: 'minecraft:diamond', quantity: 1 },
      intent: 'Obtain a diamond; the advancement original inventory criterion remains authoritative.',
    }],
    sources: [
      {
        document: 'reference/odyssey/MC-Comprehensive-Skill-Library/json/func.json',
        revision: `git:${ODYSSEY_COMMIT}`,
        license: 'MIT',
        adaptation: 'func.json routes diamond to the mine family; converted to a declared route.',
      },
      {
        document: CONTRACT_PATH,
        revision: contractRevision,
        license: null,
        adaptation: 'Conversion contract for the Odyssey import batches.',
      },
    ],
  };
}

function selfTest() {
  const assertions = [];
  const expect = (name, condition, detail = '') => {
    assertions.push({ name, ok: Boolean(condition), detail });
  };

  const diamond = structuredClone(DIAMOND_SAMPLE);
  const diamondResult = checkItemEntry(diamond, 'self-test');
  expect('diamond sample passes', diamondResult.status === 'pass', JSON.stringify(diamondResult.errors));

  const stick = structuredClone(STICK_SAMPLE);
  const stickResult = checkItemEntry(stick, 'self-test');
  expect('stick craft sample passes', stickResult.status === 'pass', JSON.stringify(stickResult.errors));
  expect('stick crosscheck backfilled true', stick.craftCrosscheck.matchesMinecraftData === true);

  const stage = sampleStage();
  const stageResult = makeResult('self-test', stage.id);
  checkStageSpec(stageResult, stage, '$');
  expect('sample StageSpec passes protocol', stageResult.status === 'pass', JSON.stringify(stageResult.errors));

  // Positive probe uses the real batch-3 file: after production wiring its
  // routes/stages exist in the catalog and must match byte-for-byte.
  const realRouteBatch = readJson(path.join(IMPORT_DIR, 'batch-3-routes.json'));
  const routeResults = checkBatch3(realRouteBatch, 'batch-3-routes.json');
  const routeErrors = routeResults.flatMap(result => result.errors);
  expect('real batch-3 routes/stages pass (wired idempotent)', routeErrors.length === 0, JSON.stringify(routeErrors));

  // Negative probe: a drifted copy of a wired stage must fail the match check.
  const driftedBatch = structuredClone(realRouteBatch);
  driftedBatch.stages[0].completion.quantity += 1;
  const driftedResults = checkBatch3(driftedBatch, 'batch-3-routes.json');
  const driftedErrors = driftedResults.flatMap(result => result.errors);
  expect('negative probe fails: wired stage drift',
    driftedErrors.some(error => error.code === 'stage_wiring_mismatch'), JSON.stringify(driftedErrors));

  const negatives = [
    ['insufficient tool tier', mutate => { mutate.sources[0].requiredTool = 'wooden_pickaxe'; }, 'insufficient_tool_tier'],
    ['family mismatch', mutate => { mutate.family = 'craft'; }, 'family_mismatch'],
    ['generic class block', mutate => { mutate.sources[0].block = 'diamond_ore_class'; mutate.classExpansion = ['diamond_ore_class', 'deepslate_diamond_ore']; }, 'block_not_in_game_data'],
    ['renamed block rejected', mutate => { mutate.sources[0].block = 'lapis_lazuli_ore'; }, 'block_not_in_game_data'],
    ['contentStatus not declared', mutate => { mutate.contentStatus = 'implemented'; }, 'content_status_not_declared'],
    ['unsafe number', mutate => { mutate.craftCrosscheck.odysseyEntry = null; mutate.sources[0].count = 1.5; }, 'unsafe_number'],
    ['code-like content', mutate => { mutate.notes = 'call bot.mine()'; }, 'code_like_content'],
    ['wrong commit', mutate => { mutate.odysseyRef.commit = 'deadbeef'; }, 'wrong_commit'],
  ];
  for (const [name, mutate, expectedCode] of negatives) {
    const probe = structuredClone(DIAMOND_SAMPLE);
    mutate(probe);
    const probeResult = checkItemEntry(probe, 'self-test');
    expect(`negative probe fails: ${name}`,
      probeResult.status === 'fail' && probeResult.errors.some(error => error.code === expectedCode),
      JSON.stringify(probeResult.errors));
  }

  const killProbe = {
    item: 'beef', family: 'kill',
    odysseyRef: { tables: ['func.json', 'pre_collect.json'], keys: ['beef'], commit: ODYSSEY_COMMIT },
    sources: [], smelt: null,
    craftCrosscheck: { odysseyEntry: null, matchesMinecraftData: null, discrepancies: [] },
    classExpansion: [], dependsOnDeclaredCapabilities: [], contentStatus: 'declared', notes: '',
  };
  const killResult = checkItemEntry(killProbe, 'self-test');
  expect('kill without capability fails', killResult.errors.some(error => error.code === 'missing_capability_declaration'), JSON.stringify(killResult.errors));
  killProbe.dependsOnDeclaredCapabilities = ['resource:kill_collect'];
  killProbe.notes = 'Dropped by cow (pre_collect.json).';
  const killResult2 = checkItemEntry(killProbe, 'self-test');
  expect('kill with capability passes', killResult2.status === 'pass', JSON.stringify(killResult2.errors));

  // collect_mine (implemented in A block): entry may declare no capability;
  // func.json v1 label "mine" maps to v2 family collect_mine as a recorded
  // discrepancy, not a mismatch.
  const collectMineProbe = {
    item: 'flint', family: 'collect_mine',
    odysseyRef: { tables: ['func.json', 'pre_collect.json'], keys: ['flint'], commit: ODYSSEY_COMMIT },
    sources: [], smelt: null,
    craftCrosscheck: { odysseyEntry: null, matchesMinecraftData: null, discrepancies: [] },
    classExpansion: [], dependsOnDeclaredCapabilities: [], contentStatus: 'declared',
    notes: 'Probabilistic drop from gravel at 10%; collect_mine capability implemented.',
  };
  const cmResult = checkItemEntry(collectMineProbe, 'self-test');
  expect('collect_mine implemented entry passes without declared capability',
    cmResult.status === 'pass', JSON.stringify(cmResult.errors));
  expect('collect_mine func.json "mine" recorded as v2 family discrepancy',
    cmResult.discrepancies.some(entry => entry.code === 'family_collect_mine'),
    JSON.stringify(cmResult.discrepancies));
  const cmProbeMissingNotes = structuredClone(collectMineProbe);
  cmProbeMissingNotes.notes = '';
  const cmResultMissingNotes = checkItemEntry(cmProbeMissingNotes, 'self-test');
  expect('collect_mine entry still requires source notes',
    cmResultMissingNotes.errors.some(error => error.code === 'missing_source_notes'),
    JSON.stringify(cmResultMissingNotes.errors));

  const failed = assertions.filter(assertion => !assertion.ok);
  for (const assertion of assertions) {
    console.log(`${assertion.ok ? 'PASS' : 'FAIL'}  ${assertion.name}${assertion.ok ? '' : `  ${assertion.detail}`}`);
  }
  console.log(`self-test: ${assertions.length - failed.length}/${assertions.length} assertions passed`);
  process.exit(failed.length ? 1 : 0);
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
if (args.includes('--self-test')) {
  selfTest();
} else {
  const dryRun = args.includes('--dry-run');
  const fileArgs = args.filter(arg => !arg.startsWith('--'));
  let files;
  if (fileArgs.length) {
    files = fileArgs.map(arg => path.resolve(arg));
  } else {
    if (!existsSync(IMPORT_DIR)) {
      console.error(`missing import directory: ${IMPORT_DIR}`);
      process.exit(2);
    }
    files = readdirSync(IMPORT_DIR)
      .filter(name => /^batch-\d.*\.json$/.test(name))
      .sort()
      .map(name => path.join(IMPORT_DIR, name));
    if (!files.length) {
      console.error('no batch files found to validate');
      process.exit(2);
    }
  }
  const { report, summary } = validateFiles(files, { write: !dryRun });
  if (dryRun) {
    for (const result of report.results) {
      if (result.status === 'fail' || result.discrepancies.length || result.needsReview.length) {
        console.log(`\n[${result.status}] ${result.file} :: ${result.subject}`);
        for (const error of result.errors) console.log(`  ERROR ${error.code} @ ${error.path}: ${error.message}`);
        for (const entry of result.discrepancies) console.log(`  DISCREPANCY ${entry.code}: ${entry.detail}`);
        for (const entry of result.needsReview) console.log(`  NEEDS-REVIEW ${entry.code}: ${entry.detail}`);
      }
    }
  }
  console.log(`\nvalidated ${summary.subjects} subjects: ${summary.passed} pass, ${summary.failed} fail, `
    + `${summary.discrepancies} discrepancies, ${summary.needsReview} needsReview`);
  if (!dryRun) console.log(`report: ${path.join(IMPORT_DIR, 'validation-report.json')}`);
  process.exit(summary.failed ? 1 : 0);
}