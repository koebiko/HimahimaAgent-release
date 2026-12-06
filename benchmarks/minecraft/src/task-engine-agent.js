import { validateTaskGoal, validateTaskEngineLimits } from '../../../cairn-fork/src/competition/task-engine/contracts.js';
import { PROTOCOL_VERSION, validateProtocol } from '../../../cairn-fork/src/competition/task-engine/protocol/index.js';
import { getAchievement, metadata as catalogMetadata } from '../../../cairn-fork/src/competition/achievement-catalog/index.js';
import { createMainlineTask } from '../../../cairn-fork/src/competition/task-engine/mainline-operations.js';

const SUPPORTED_TASKS = new Set(['07_iron_pickaxe', '08_diamond', '13_workshop', 'iron_expedition',
  'underground_diamond', 'diamond_pickaxe', 'survival_mainline']);
const GOAL_FOR_TASK = Object.freeze({ '07_iron_pickaxe': 'obtain-iron-pickaxe', '08_diamond': 'obtain-diamond',
  '13_workshop': 'workshop-boots' });
const ACHIEVEMENT_FOR_TASK = Object.freeze({ '07_iron_pickaxe': 'minecraft:story/iron_tools',
  '08_diamond': 'minecraft:story/mine_diamond' });
const fail = code => Object.assign(new Error(code), { code });

export const TASK_ENGINE_CONTROLLER_VERSION = 'task-engine-agent-v2';

export function taskEngineWorkerExitFailure(summary) {
  const reason = summary?.reason ?? summary?.result?.reason;
  if (reason === 'model_error') return fail('model_error');
  if (summary?.taskEngineStatus === 'infra_error' && /^[a-z0-9_:.-]{1,120}$/i.test(reason || '')) return fail(reason);
  return null;
}

export function taskEngineDeadlineAt({ budgetMs, elapsedMs, now = Date.now() }) {
  if (![budgetMs, elapsedMs, now].every(Number.isFinite) || budgetMs < 0 || elapsedMs < 0) {
    throw fail('invalid_budget');
  }
  return Math.floor(now + Math.max(0, budgetMs - elapsedMs));
}

export function validateTaskEngineTask(task) {
  const taskId = typeof task === 'string' ? task : task?.id;
  if (!SUPPORTED_TASKS.has(taskId)) throw fail('task_engine_unsupported_task');
  return taskId;
}

function benchmarkAchievement(taskId, legacyGoal) {
  const catalogId = ACHIEVEMENT_FOR_TASK[taskId];
  const source = catalogId ? getAchievement(catalogId) : null;
  if (catalogId && !source) throw fail('task_engine_catalog_entry_missing');
  const sourceConstraint = taskId === '13_workshop' ? { facilityType: 'minecraft:blast_furnace',
    bindingId: 'binding:benchmark/13_workshop:blast_furnace', sameFacility: true, scope: 'run' } : null;
  const conditions = [
    { kind: 'item', item: `minecraft:${legacyGoal.output.item}`, quantity: legacyGoal.output.count, scope: 'current' },
  ];
  // 08_diamond asks for a mined/obtained diamond, not a crafted item: only add the crafted
  // condition when the legacy goal declares craftedThisRun.
  if (legacyGoal.requirements.craftedThisRun) conditions.push({ kind: 'event', eventType: 'crafted',
    subject: `minecraft:${legacyGoal.output.item}`, quantity: legacyGoal.output.count, scope: 'run',
    sourceConstraint: null });
  if (legacyGoal.requirements.smeltedThisRun) conditions.push({ kind: 'event',
    eventType: 'smelt_output_taken', subject: `minecraft:${legacyGoal.requirements.smeltedThisRun.item}`,
    quantity: legacyGoal.requirements.smeltedThisRun.count, scope: 'run', sourceConstraint });
  return validateProtocol('AchievementSpec', {
    schemaVersion: PROTOCOL_VERSION,
    ...(source ?? { id: 'benchmark:13_workshop', title: '13 workshop boots benchmark target',
      contentStatus: 'declared', sources: [{ document: 'benchmarks/minecraft/src/task-engine-agent.js',
        revision: 'task-engine-agent-v2', license: null,
        adaptation: 'Benchmark contract adapter; no claim of scored achievement qualification.' }],
      eligibility: 'unknown', eligibilityEvidenceIds: [], score: null, requiredCapabilities: [],
      routes: [{ id: 'route:benchmark/13_workshop', stageIds: ['stage:benchmark/13_workshop'] }] }),
    completion: { kind: 'all', conditions },
  });
}

/** IDs and legacy benchmark contracts stay at this adapter boundary. */
export function adaptBenchmarkTaskGoal(task, rawGoal) {
  const taskId = validateTaskEngineTask(task);
  if (taskId === 'iron_expedition' || taskId === 'underground_diamond' || taskId === 'diamond_pickaxe') return createMainlineTask(taskId);
  if (taskId === 'survival_mainline') return createMainlineTask();
  const legacyGoal = validateTaskGoal(rawGoal);
  if (legacyGoal.id !== GOAL_FOR_TASK[taskId]) throw fail('task_engine_goal_mismatch');
  const goal = benchmarkAchievement(taskId, legacyGoal);
  return {
    version: 'v2',
    external: true,
    goal,
    target: { item: `minecraft:${legacyGoal.output.item}`, quantity: legacyGoal.output.count, mode: 'total' },
    requirements: structuredClone(legacyGoal.requirements),
    legacyGoal,
    sourceConstraints: legacyGoal.requirements.smeltedThisRun ? [{ facilityType: 'minecraft:blast_furnace',
      bindingId: 'binding:benchmark/13_workshop:blast_furnace', sameFacility: true, scope: 'run' }] : [],
  };
}

export function validateTaskEngineConfig(config, task) {
  const taskId = validateTaskEngineTask(task);
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw fail('task_engine_config_missing');
  if (!['v1', 'v2'].includes(config.taskEngineVersion)) throw fail('task_engine_version_required');
  const mainline = taskId === 'iron_expedition' || taskId === 'underground_diamond'
    || taskId === 'diamond_pickaxe' || taskId === 'survival_mainline';
  if (mainline && (config.taskEngineVersion !== 'v2' || config.localSkillController !== 'tinyjev')) {
    throw fail('iron_expedition_requires_v2_tinyjev');
  }
  if (!mainline && (!config.taskEngineGoals || typeof config.taskEngineGoals !== 'object' || Array.isArray(config.taskEngineGoals)
    || !Object.hasOwn(config.taskEngineGoals, taskId))) throw fail(`task_engine_goal_missing:${taskId}`);
  if (!config.taskEngineLimits || typeof config.taskEngineLimits !== 'object' || Array.isArray(config.taskEngineLimits)) {
    throw fail('task_engine_limits_missing');
  }
  const maxModelCalls = config.maxModelCalls;
  if (!Number.isSafeInteger(maxModelCalls) || maxModelCalls < 0) {
    throw fail('task_engine_model_call_cap_required');
  }
  const modelBilling = config.modelBilling ?? 'provider';
  if (!['provider', 'local'].includes(modelBilling)) throw fail('invalid_model_billing');
  const jevActionPolicy = config.jevActionPolicy ?? 'legacy';
  if (!['legacy', 'observe', 'active'].includes(jevActionPolicy)
    || (jevActionPolicy !== 'legacy' && (config.taskEngineVersion !== 'v2' || config.localSkillController !== 'tinyjev'))) {
    throw fail('invalid_jev_action_policy');
  }
  const legacyGoal = mainline ? undefined : validateTaskGoal(config.taskEngineGoals[taskId]);
  if (!mainline && legacyGoal.id !== GOAL_FOR_TASK[taskId]) throw fail('task_engine_goal_mismatch');
  const taskEngineLimits = validateTaskEngineLimits({ ...config.taskEngineLimits,
    maxReplansPerProblem: Number.MAX_SAFE_INTEGER, maxReplansPerTask: Number.MAX_SAFE_INTEGER });
  if (config.taskEngineVersion === 'v1') {
    return { taskEngineVersion: 'v1', taskEngineGoal: legacyGoal, taskEngineLimits, maxModelCalls, modelBilling, jevActionPolicy };
  }
  const maxAttempts = config.taskEngineRunBudget?.maxAttempts;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw fail('task_engine_run_budget_required');
  return { taskEngineVersion: 'v2', taskEngineGoal: adaptBenchmarkTaskGoal(taskId, legacyGoal), taskEngineLimits,
    taskEngineRunBudget: { maxAttempts }, maxModelCalls, modelBilling, jevActionPolicy,
    catalogVersion: catalogMetadata.catalogVersion };
}

/** Explicit v1 compatibility entry. There is no implicit v2-to-v1 fallback. */
export async function runTaskEngineAgent({ client, goal, limits, signal, deadlineAt, trace, tracePath,
  requestReplan } = {}) {
  const normalizedGoal = validateTaskGoal(goal);
  const normalizedLimits = validateTaskEngineLimits(limits);
  const { runTaskEngine } = await import('../../../cairn-fork/src/competition/task-engine/engine.js');
  const result = await runTaskEngine({ client, goal: normalizedGoal, limits: normalizedLimits,
    signal, deadlineAt, trace, tracePath, requestReplan });
  return { ...result, limits: normalizedLimits, controllerVersion: 'task-engine-agent-v1' };
}

export async function runTaskEngineV2Agent(options = {}) {
  const { client, task, directory, scope, versions, budget, limits, signal, now, trace,
    model, countMessages, tokenizerId, contextPolicy, resourceRoutes, maxRouteSteps } = options;
  if (task?.version !== 'v2' || !task.goal || (!task.target && !(options.jev && (task.mainline || task.stages?.length)))) {
    throw fail('task_engine_v2_descriptor_required');
  }
  const normalizedLimits = validateTaskEngineLimits(limits);
  if (options.jev) {
    const { runAsyncAchievementController } = await import('../../../cairn-fork/src/competition/task-engine/async-controller.js');
    const result = await runAsyncAchievementController(options);
    return { ...result, limits: normalizedLimits, controllerVersion: 'task-engine-async-4b-jev' };
  }
  const { runAchievementController } = await import('../../../cairn-fork/src/competition/task-engine/controller.js');
  const result = await runAchievementController({ client, task, directory, scope, versions, budget,
    limits: normalizedLimits, signal, now, trace, model, countMessages, tokenizerId, contextPolicy,
    resourceRoutes, maxRouteSteps });
  return { ...result, limits: normalizedLimits, controllerVersion: TASK_ENGINE_CONTROLLER_VERSION };
}

export async function runTaskEngineMainline({ stage, ...options } = {}) {
  if (!options.jev) throw fail('task_engine_mainline_requires_tinyjev');
  return runTaskEngineV2Agent({ ...options, task: createMainlineTask(stage), limits: options.limits ?? {} });
}
