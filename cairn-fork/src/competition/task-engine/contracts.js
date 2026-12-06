import { createHash } from 'node:crypto';

export const TASK_ENGINE_STATUSES = Object.freeze([
  'success', 'blocked', 'unsupported', 'deadline', 'infra_error',
]);

export const TASK_ENGINE_ERROR_CATEGORIES = Object.freeze([
  'contract', 'unknown_fact', 'unsupported_capability', 'unresolved_route',
  'execution', 'survival', 'deadline', 'infrastructure', 'cancelled',
]);

export const DEFAULT_TASK_ENGINE_LIMITS = Object.freeze({
  maxDependencyDepth: 16,
  maxLocalAttemptsPerProblem: 2,
  maxReplansPerProblem: Number.MAX_SAFE_INTEGER,
  maxReplansPerTask: Number.MAX_SAFE_INTEGER,
  modelRequestTimeoutMs: 30000,
});

const MAX_TASK_ENGINE_LIMITS = Object.freeze({
  maxDependencyDepth: 16,
  maxLocalAttemptsPerProblem: 2,
  maxReplansPerProblem: Number.MAX_SAFE_INTEGER,
  maxReplansPerTask: Number.MAX_SAFE_INTEGER,
  modelRequestTimeoutMs: 30000,
});

const GOALS = Object.freeze({
  'obtain-iron-pickaxe': Object.freeze({
    output: Object.freeze({ item: 'iron_pickaxe', count: 1 }),
    requirements: Object.freeze({ craftedThisRun: true }),
  }),
  'workshop-boots': Object.freeze({
    output: Object.freeze({ item: 'iron_boots', count: 1 }),
    requirements: Object.freeze({
      craftedThisRun: true,
      smeltedThisRun: Object.freeze({ item: 'iron_ingot', count: 4, furnaceType: 'blast_furnace' }),
    }),
  }),
  'obtain-diamond': Object.freeze({
    output: Object.freeze({ item: 'diamond', count: 1 }),
    requirements: Object.freeze({}),
  }),
});

export class TaskEngineContractError extends Error {
  constructor(code) {
    super(code);
    this.name = 'TaskEngineContractError';
    this.code = code;
    this.category = 'contract';
  }
}

function record(value, code) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new TaskEngineContractError(code);
  }
  return value;
}

function ownDataKeys(value, code) {
  record(value, code);
  const keys = Reflect.ownKeys(value);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) {
      throw new TaskEngineContractError(code);
    }
  }
  return keys;
}

function exactKeys(value, expected, code) {
  const keys = ownDataKeys(value, code);
  if (keys.length !== expected.length || keys.some(key => !expected.includes(key))) {
    throw new TaskEngineContractError(code);
  }
}

function positiveCount(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

export function validateTaskGoal(goal) {
  exactKeys(goal, ['id', 'output', 'requirements'], 'invalid_goal');
  if (typeof goal.id !== 'string' || !Object.hasOwn(GOALS, goal.id)) {
    throw new TaskEngineContractError('unsupported_goal');
  }
  const expected = GOALS[goal.id];
  exactKeys(goal.output, ['item', 'count'], 'invalid_goal_output');
  if (typeof goal.output.item !== 'string' || !positiveCount(goal.output.count)) {
    throw new TaskEngineContractError('invalid_goal_output');
  }
  exactKeys(goal.requirements, goal.id === 'workshop-boots'
    ? ['craftedThisRun', 'smeltedThisRun'] : goal.id === 'obtain-diamond' ? [] : ['craftedThisRun'],
  'invalid_goal_requirements');
  if (goal.id !== 'obtain-diamond' && goal.requirements.craftedThisRun !== true) {
    throw new TaskEngineContractError('invalid_goal_requirements');
  }
  if (goal.id === 'workshop-boots') {
    exactKeys(goal.requirements.smeltedThisRun, ['item', 'count', 'furnaceType'], 'invalid_smelt_requirement');
    const smelted = goal.requirements.smeltedThisRun;
    if (smelted.item !== 'iron_ingot' || !positiveCount(smelted.count)
      || smelted.furnaceType !== 'blast_furnace') {
      throw new TaskEngineContractError('invalid_smelt_requirement');
    }
  }
  if (goal.output.item !== expected.output.item || goal.output.count !== expected.output.count) {
    throw new TaskEngineContractError('goal_contract_mismatch');
  }
  if (goal.id === 'workshop-boots'
    && (goal.requirements.smeltedThisRun.item !== expected.requirements.smeltedThisRun.item
      || goal.requirements.smeltedThisRun.count !== expected.requirements.smeltedThisRun.count
      || goal.requirements.smeltedThisRun.furnaceType !== expected.requirements.smeltedThisRun.furnaceType)) {
    throw new TaskEngineContractError('goal_contract_mismatch');
  }

  return deepFreeze(goal.id === 'workshop-boots'
    ? { id: goal.id, output: { ...expected.output }, requirements: {
      craftedThisRun: true, smeltedThisRun: { ...expected.requirements.smeltedThisRun },
    } }
    : goal.id === 'obtain-diamond' ? { id: goal.id, output: { ...expected.output }, requirements: {} }
      : { id: goal.id, output: { ...expected.output }, requirements: { craftedThisRun: true } });
}

export function validateTaskEngineLimits(limits = {}) {
  record(limits, 'invalid_limits');
  const keys = ownDataKeys(limits, 'invalid_limits');
  if (keys.some(key => !Object.hasOwn(DEFAULT_TASK_ENGINE_LIMITS, key))) {
    throw new TaskEngineContractError('invalid_limits');
  }
  const validated = { ...DEFAULT_TASK_ENGINE_LIMITS, ...limits };
  for (const [key, value] of Object.entries(validated)) {
    const minimum = key === 'maxReplansPerProblem' || key === 'maxReplansPerTask' ? 0 : 1;
    if (!Number.isSafeInteger(value) || value < minimum || value > MAX_TASK_ENGINE_LIMITS[key]) {
      throw new TaskEngineContractError('invalid_limits');
    }
  }
  return validated;
}

export function validateDeadlineAt(deadlineAt) {
  if (typeof deadlineAt !== 'number' || !Number.isFinite(deadlineAt) || deadlineAt < 0) {
    throw new TaskEngineContractError('invalid_deadline');
  }
  return deadlineAt;
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function goalFingerprint(goal) {
  const canonicalGoal = validateTaskGoal(goal);
  return createHash('sha256').update(stableJson(canonicalGoal)).digest('hex');
}
