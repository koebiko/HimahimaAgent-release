import {
  getAchievement,
  getRoute,
  getStage,
  metadata,
} from './index.js';
import {
  PROTOCOL_VERSION,
  validateProtocol,
} from '../task-engine/protocol/index.js';
import { deepFreeze } from '../task-engine/protocol/schemas.js';
import { SMELTING_RULES } from '../task-engine/catalog.js';
import { fromResourceId } from '../task-engine/bridge/ids.js';

// This is an execution profile for the one route whose methods exist in the
// current resource backend. The remaining catalog routes stay declared.
const IMPLEMENTED_ROUTE_ID = 'route:iron-resource-chain';
const RESOURCE_CAPABILITIES = Object.freeze([
  'resource:discover',
  'resource:navigate',
  'resource:deploy',
  'resource:collect',
  'resource:craft',
  'resource:smelt',
]);
const BACKEND_SOURCES = Object.freeze([
  Object.freeze({
    document: 'cairn-fork/src/competition/task-engine/executor.js',
    revision: 'resource-executor/1',
    license: null,
    adaptation: 'Actual leaf execution and public-effect verification backend for the implemented resource capabilities.',
  }),
  Object.freeze({
    document: 'cairn-fork/src/competition/task-engine/bridge/resource-backend.js',
    revision: 'resource-backend/1',
    license: null,
    adaptation: 'Registers the implemented resource leaves as M6 methods over the existing executor.',
  }),
]);
const ELIGIBILITY = new Set(['eligible', 'ineligible', 'unknown']);
const EVIDENCE_ID = /^[a-zA-Z0-9_.:/@-]{1,160}$/;

function executionError(code) {
  return Object.assign(new Error(code), { code });
}

function unknownEligibility() {
  return { eligibility: 'unknown', eligibilityEvidenceIds: [] };
}

function reliableEvidenceIds(value) {
  if (!Array.isArray(value) || value.length === 0 || value.length > 4096
    || value.some(id => typeof id !== 'string' || !EVIDENCE_ID.test(id))) return null;
  const ids = [...value];
  return new Set(ids).size === ids.length ? ids : null;
}

function externalEligibility(id, eligibilityByGoal) {
  let record;
  if (eligibilityByGoal instanceof Map) {
    record = eligibilityByGoal.get(id);
  } else if (eligibilityByGoal && typeof eligibilityByGoal === 'object'
    && !Array.isArray(eligibilityByGoal) && Object.hasOwn(eligibilityByGoal, id)) {
    record = eligibilityByGoal[id];
  }
  if (!record || typeof record !== 'object' || Array.isArray(record)
    || !ELIGIBILITY.has(record.eligibility)
    || record.eligibility === 'unknown') return unknownEligibility();

  // Both positive and negative qualification claims require inspectable
  // external evidence. A bare status or an empty evidence list is not enough.
  const evidenceIds = reliableEvidenceIds(record.eligibilityEvidenceIds);
  if (!evidenceIds) return unknownEligibility();
  return {
    eligibility: record.eligibility,
    eligibilityEvidenceIds: evidenceIds,
  };
}

function requirementsFor(target) {
  const item = fromResourceId(target.item);
  const smelting = SMELTING_RULES[item];
  if (!smelting) return { craftedThisRun: true };
  return {
    smeltedThisRun: {
      item,
      count: target.quantity,
      furnaceType: smelting.furnaceTypes[0],
    },
  };
}

function taskForAchievement({ id, route, eligibilityByGoal }) {
  const routeAchievement = route.achievementIds.includes(id);
  const stageRecord = route.stages.find(stage => stage.achievementId === id);
  const spec = getAchievement(id);
  if (!routeAchievement || !stageRecord || !spec) {
    throw executionError('unsupported_resource_achievement');
  }
  const stage = getStage(stageRecord.stageId);
  const routeRef = spec.routes.find(entry => entry.id === route.id);
  const stageIndex = route.stages.indexOf(stageRecord);
  const expectedStageIds = route.stages.slice(0, stageIndex + 1).map(entry => entry.stageId);
  if (!stage || !routeRef || JSON.stringify(routeRef.stageIds) !== JSON.stringify(expectedStageIds)
    || stage.achievementId !== id || stage.completion.kind !== 'item'
    || stage.completion.item !== stageRecord.target.item
    || stage.completion.quantity !== stageRecord.target.quantity) {
    throw executionError('invalid_resource_achievement_route');
  }

  const eligibility = externalEligibility(id, eligibilityByGoal);
  const target = {
    kind: stageRecord.target.kind,
    item: stageRecord.target.item,
    quantity: stageRecord.target.quantity,
    mode: 'total',
  };
  const goal = validateProtocol('AchievementSpec', {
    ...structuredClone(spec),
    contentStatus: 'implemented',
    ...eligibility,
    requiredCapabilities: [...RESOURCE_CAPABILITIES],
    sources: [
      ...structuredClone(spec.sources),
      ...structuredClone(BACKEND_SOURCES),
    ],
  });

  return {
    schemaVersion: PROTOCOL_VERSION,
    goal,
    target,
    requirements: requirementsFor(target),
    stageId: stage.id,
    route: {
      id: route.id,
      title: route.title,
      stageIds: [...routeRef.stageIds],
      target: structuredClone(target),
    },
    contentStatus: 'implemented',
    liveVerificationStatus: 'not_verified',
    backendSources: structuredClone(BACKEND_SOURCES),
    catalogVersion: metadata.catalogVersion,
  };
}

/** Build executable task contracts for the first implemented resource route.
 *
 * The returned goals retain each achievement's original completion condition.
 * A route target is execution guidance and never narrows the advancement
 * itself; in particular, obtain_armor still retains the original four-way
 * iron-armor condition even though this route chooses iron boots.
 */
export function buildResourceAchievementTasks(options = {}) {
  const { ids, eligibilityByGoal } = options ?? {};
  if (!Array.isArray(ids) || ids.length === 0
    || ids.some(id => typeof id !== 'string' || !id)) {
    throw executionError('invalid_achievement_ids');
  }
  if (new Set(ids).size !== ids.length) {
    throw executionError('duplicate_resource_achievement');
  }
  const route = getRoute(IMPLEMENTED_ROUTE_ID);
  if (!route || !Array.isArray(route.stages) || !Array.isArray(route.achievementIds)) {
    throw executionError('resource_route_unavailable');
  }

  return deepFreeze(ids.map(id => taskForAchievement({ id, route, eligibilityByGoal })));
}
