import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { PROTOCOL_VERSION, validateProtocol } from '../task-engine/protocol/index.js';
import { deepFreeze } from '../task-engine/protocol/schemas.js';

const root = dirname(fileURLToPath(import.meta.url));
const readJson = name => JSON.parse(readFileSync(join(root, name), 'utf8'));
const manifest = deepFreeze(readJson('manifest.json'));

if (manifest.protocolVersion !== PROTOCOL_VERSION) {
  throw new Error(`Achievement catalog protocol mismatch: ${manifest.protocolVersion} != ${PROTOCOL_VERSION}`);
}

const specs = readJson('achievements.json').map(spec => validateProtocol('AchievementSpec', spec));
function readOptionalJson(name, fallback) {
  try {
    return readJson(name);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return fallback;
  }
}

const rules = deepFreeze(readOptionalJson('rules-metadata.json', []));
const references = deepFreeze(readOptionalJson('criteria-references.json', {}));
const rawAdvancements = new Map(Object.entries(references).map(([id, reference]) => [
  id,
  deepFreeze(readJson(reference.path)),
]));
const stages = readJson('stages.json').map(stage => validateProtocol('StageSpec', stage));
const routeData = deepFreeze(readJson('routes.json'));
const coverage = deepFreeze(readJson('coverage.json'));

function indexUnique(records, getId, label) {
  const result = new Map();
  for (const record of records) {
    const id = getId(record);
    if (!id || result.has(id)) throw new Error(`Duplicate or missing ${label} id: ${id}`);
    result.set(id, record);
  }
  return result;
}

const specsById = indexUnique(specs, spec => spec.id, 'achievement');
const rulesById = indexUnique(rules, rule => rule.id, 'rule metadata');
const stagesById = indexUnique(stages, stage => stage.id, 'stage');
const routesById = indexUnique(routeData.routes, route => route.id, 'route');

if (specsById.size !== manifest.counts.achievements || stagesById.size !== manifest.counts.declaredStages
  || (manifest.counts.ruleEntries > 0 && rulesById.size !== manifest.counts.ruleEntries)
  || (manifest.counts.criteriaFiles > 0 && rawAdvancements.size !== manifest.counts.criteriaFiles)) {
  throw new Error('Achievement catalog files do not match manifest counts');
}

export const metadata = deepFreeze({ ...manifest, coverage });

/** Return a frozen M0 AchievementSpec, or null when the ID is not in the scored catalog. */
export function getAchievement(id) {
  return specsById.get(id) ?? null;
}

/** Return all frozen M0 AchievementSpecs in catalog order. */
export function listAchievements() {
  return [...specs];
}

/** Return the separate rules-side metadata record, or null for an unknown ID. */
export function getRuleMetadata(id) {
  const ruleId = typeof id === 'string' && id.startsWith('rule:')
    ? `minecraft:${id.slice('rule:'.length)}`
    : id;
  return rulesById.get(ruleId) ?? null;
}

/** Return the locally available rules-side records. */
export function listRuleMetadata() {
  return [...rules];
}

/** Return the unmodified vanilla advancement JSON parsed from the local server JAR. */
export function getRawAdvancement(id) {
  return rawAdvancements.get(id) ?? null;
}

/** Return the source path and SHA-256 for the vanilla advancement JSON. */
export function getCriteriaReference(id) {
  return Object.hasOwn(references, id) ? references[id] : null;
}

/** Return a frozen M0 StageSpec for one of the declared resource-route stages. */
export function getStage(id) {
  return stagesById.get(id) ?? null;
}

/** Return a frozen declared route record, or null when it is unknown. */
export function getRoute(id) {
  return routesById.get(id) ?? null;
}

export function getMainline() {
  return routeData.mainline;
}

/** Return the coverage ledger; all implementation and verification states are explicit. */
export function getCoverage() {
  return coverage;
}
