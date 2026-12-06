import { PROTOCOL_VERSION, PROTOCOL_SCHEMAS, deepFreeze } from './schemas.js';

export { PROTOCOL_VERSION, PROTOCOL_SCHEMAS };

export const PROTOCOL_ERRORS = deepFreeze({
  invalid_schema: 'contract', invalid_wire_value: 'contract', incompatible_schema: 'contract',
  unknown_schema: 'contract', invalid_semantics: 'contract', duplicate_registration: 'contract',
  invalid_registration_type: 'contract', unsupported_capability: 'capability',
  content_not_implemented: 'capability', unknown_fact: 'observation', game_blocked: 'game',
  code_error: 'code', infrastructure_error: 'infrastructure', unsafe: 'safety',
  deadline: 'budget', cancelled: 'cancelled', context_budget_exceeded: 'budget',
  invalid_candidate: 'contract', stale_decision: 'contract',
});

export class ProtocolError extends Error {
  constructor(code, path = '$') {
    super(`${code}: ${path}`);
    this.name = 'ProtocolError';
    this.code = code;
    this.category = PROTOCOL_ERRORS[code];
    this.path = path;
  }
}

function wireCopy(value, path = '$', ancestors = new Set(), depth = 0, size = { nodes: 0 }) {
  if (depth > 64 || ++size.nodes > 100000) throw new ProtocolError('invalid_wire_value', path);
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (!value || typeof value !== 'object' || ancestors.has(value)) throw new ProtocolError('invalid_wire_value', path);
  const isArray = Array.isArray(value);
  if (!isArray && ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw new ProtocolError('invalid_wire_value', path);
  }
  ancestors.add(value);
  const result = isArray ? [] : {};
  const keys = Reflect.ownKeys(value).filter(key => !(isArray && key === 'length'));
  if (isArray && (keys.length !== value.length || value.length > 4096)) throw new ProtocolError('invalid_wire_value', path);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== 'string' || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')
      || (isArray && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= value.length))) {
      throw new ProtocolError('invalid_wire_value', path);
    }
    Object.defineProperty(result, key, { enumerable: true, configurable: true, writable: true,
      value: wireCopy(descriptor.value, `${path}.${key}`, ancestors, depth + 1, size) });
  }
  ancestors.delete(value);
  return result;
}

function matches(schema, value, root) {
  if (schema.$ref) return matches(root.$defs[schema.$ref.split('/').at(-1)], value, root);
  if (schema.anyOf) return schema.anyOf.some(branch => matches(branch, value, root));
  if (Object.hasOwn(schema, 'const') && value !== schema.const) return false;
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (schema.type === 'null') return value === null;
  if (schema.type === 'boolean') return typeof value === 'boolean';
  if (schema.type === 'string') return typeof value === 'string' && value.length >= (schema.minLength ?? 0)
    && value.length <= (schema.maxLength ?? Infinity) && (!schema.pattern || new RegExp(schema.pattern).test(value));
  if (schema.type === 'number' || schema.type === 'integer') return typeof value === 'number' && Number.isFinite(value)
    && (schema.type !== 'integer' || Number.isSafeInteger(value))
    && value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity);
  if (schema.type === 'array') return Array.isArray(value) && value.length >= (schema.minItems ?? 0)
    && value.length <= (schema.maxItems ?? Infinity) && value.every(entry => matches(schema.items, entry, root))
    && (!schema.uniqueItems || new Set(value.map(entry => JSON.stringify(entry))).size === value.length);
  if (schema.type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value)
    && schema.required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => Object.hasOwn(schema.properties, key) && matches(schema.properties[key], value[key], root));
  return true;
}

const ensure = (condition, path) => {
  if (!condition) throw new ProtocolError('invalid_semantics', path);
};
const uniqueIds = entries => new Set(entries.map(entry => entry.id)).size === entries.length;

function validateBudget(budget, path) {
  ensure(budget.deadlineAt <= budget.runDeadlineAt, `${path}.deadlineAt`);
  ensure(budget.attemptsUsed <= budget.maxAttempts, `${path}.attemptsUsed`);
  ensure(budget.modelCallsUsed <= budget.maxModelCalls, `${path}.modelCallsUsed`);
}

function validateSemantics(type, value) {
  if (value.budget) validateBudget(value.budget, '$.budget');
  if (type === 'AchievementSpec') {
    ensure(uniqueIds(value.routes), '$.routes');
    ensure(value.eligibility === 'unknown' || value.eligibilityEvidenceIds.length > 0, '$.eligibilityEvidenceIds');
  }
  if (type === 'TaskNode') {
    ensure(!value.dependencyIds.includes(value.id) && value.parentId !== value.id, '$.dependencyIds');
    ensure(value.methodId === null || value.candidateMethodIds.includes(value.methodId), '$.methodId');
    ensure(value.status !== 'waiting' || value.waitingFor !== null, '$.waitingFor');
    ensure(value.status !== 'completed' || value.evidenceIds.length > 0, '$.evidenceIds');
    ensure(value.status !== 'running' || (value.operationId !== null && value.methodId !== null), '$.operationId');
    ensure(value.recovery !== 'reconcile_required' || value.operationId !== null, '$.recovery');
  }
  if (type === 'Fact') {
    ensure((value.kind === 'event') === Object.hasOwn(value, 'eventType'), '$.eventType');
    ensure(value.knowledge !== 'unknown' || value.quantity === null, '$.quantity');
    ensure(!['inventory', 'in_process', 'event'].includes(value.kind) || value.knowledge !== 'known'
      || value.quantity !== null, '$.quantity');
    ensure(value.kind !== 'in_process' || (value.operationId !== null && value.ownerId !== null
      && value.facilityBindingId !== null), '$.operationId');
    ensure(value.expiresAt === null || value.expiresAt >= value.observedAt, '$.expiresAt');
  }
  if (type === 'ExecutionReceipt') {
    ensure(value.endedAt >= value.startedAt, '$.endedAt');
    ensure(value.status !== 'unknown' || value.recovery === 'reconcile_required', '$.recovery');
    ensure(!['success', 'partial'].includes(value.status) || value.evidenceIds.length > 0, '$.evidenceIds');
    ensure(value.status !== 'success' || value.error === null, '$.error');
    ensure(!['failed', 'unsupported'].includes(value.status) || value.error !== null, '$.error');
  }
  if (type === 'PlanExpansion') {
    ensure([...value.rootNodeIds, ...value.frontierNodeIds].every(id => value.nodeIds.includes(id)), '$.nodeIds');
    ensure(!['blocked', 'unsupported'].includes(value.status) || value.error !== null, '$.error');
  }
  if (type === 'RunSnapshot') {
    const views = ['pendingNodeIds', 'waitingNodeIds', 'blockedNodeIds', 'completedNodeIds', 'cancelledNodeIds'];
    const grouped = views.flatMap(key => value[key]);
    ensure(new Set(grouped).size === grouped.length, '$.nodeIds');
    ensure([...grouped, ...value.activePath].every(id => value.nodeIds.includes(id)), '$.nodeIds');
  }
  if (type === 'AchievementConfirmation') {
    ensure(value.local !== 'completed' || value.localEvidenceIds.length > 0, '$.localEvidenceIds');
    ensure(value.server === 'unknown' || value.serverEvidenceIds.length > 0, '$.serverEvidenceIds');
    ensure(value.competition === 'unknown' || value.competitionEvidenceIds.length > 0, '$.competitionEvidenceIds');
    ensure(value.competition !== 'scored' || value.eligibility === 'eligible', '$.eligibility');
  }
  if (type === 'DecisionContext') {
    const projectionKey = { stage_plan: 'stage', exception_replan: 'exception', goal_reselect: 'macro' }[value.kind];
    ensure(Object.entries(value.projection).every(([key, entry]) => (key === projectionKey) === (entry !== null)), '$.projection');
    const kinds = { stage_plan: ['route', 'observation'], exception_replan: ['revision', 'observation'], goal_reselect: ['goal'] }[value.kind];
    ensure(uniqueIds(value.candidates) && value.candidates.every(candidate => kinds.includes(candidate.kind)
      && !value.constraints.forbiddenCandidateIds.includes(candidate.id)), '$.candidates');
    for (const candidate of value.candidates) {
      validateBudget(candidate.proposal.budget, '$.candidates.proposal.budget');
      const proposed = candidate.proposal.budget;
      ensure(proposed.runDeadlineAt === value.budget.runDeadlineAt && proposed.deadlineAt <= value.budget.deadlineAt
        && proposed.attemptsUsed <= value.budget.attemptsUsed && proposed.modelCallsUsed <= value.budget.modelCallsUsed
        && proposed.maxAttempts - proposed.attemptsUsed <= value.budget.maxAttempts - value.budget.attemptsUsed
        && proposed.maxModelCalls - proposed.modelCallsUsed <= value.budget.maxModelCalls - value.budget.modelCallsUsed,
      '$.candidates.proposal.budget');
      ensure((candidate.kind === 'goal') === (candidate.goal !== null), '$.candidates.goal');
      if (candidate.goal) ensure(candidate.goal.eligibility === 'eligible'
        && candidate.goal.eligibilityEvidenceIds.length > 0 && candidate.goal.competition !== 'scored', '$.candidates.goal');
    }
    for (const resource of value.resources) {
      ensure(resource.knowledge !== 'unknown' || [resource.availableQuantity, resource.inProcessQuantity,
        resource.reservedQuantity].every(quantity => quantity === null), '$.resources');
    }
    if (value.diagnostics.inputTokens > value.diagnostics.maxInputTokens) throw new ProtocolError('context_budget_exceeded');
  }
  if (type === 'Decision') {
    ensure(['select', 'observe'].includes(value.action) === (value.candidateId !== null), '$.candidateId');
    ensure(value.action !== 'end' || value.kind === 'goal_reselect', '$.action');
    ensure(value.action !== 'observe' || value.kind !== 'goal_reselect', '$.action');
  }
}

export function validateProtocol(type, input) {
  if (!Object.hasOwn(PROTOCOL_SCHEMAS, type)) throw new ProtocolError('unknown_schema');
  const value = wireCopy(input);
  if (value && Object.hasOwn(value, 'schemaVersion') && value.schemaVersion !== PROTOCOL_VERSION) {
    throw new ProtocolError('incompatible_schema', '$.schemaVersion');
  }
  const schema = PROTOCOL_SCHEMAS[type];
  if (!matches(schema, value, schema)) throw new ProtocolError('invalid_schema');
  validateSemantics(type, value);
  return deepFreeze(value);
}

export function validateDecisionForContext(input, request) {
  const decision = validateProtocol('Decision', input);
  const context = validateProtocol('DecisionContext', request);
  for (const key of ['kind', 'promptVersion', 'planRevision', 'factRevision', 'eventSequence', 'problemFingerprint']) {
    if (decision[key] !== context[key]) throw new ProtocolError('stale_decision', `$.${key}`);
  }
  if (decision.contextId !== context.id) throw new ProtocolError('stale_decision', '$.contextId');
  if (decision.candidateId !== null) {
    const candidate = context.candidates.find(entry => entry.id === decision.candidateId);
    if (!candidate || (decision.action === 'observe') !== (candidate.kind === 'observation')) {
      throw new ProtocolError('invalid_candidate', '$.candidateId');
    }
  }
  return decision;
}

const REGISTRATION_TYPES = ['AchievementSpec', 'StageSpec', 'MethodSpec', 'CapabilitySpec'];
const executable = entry => ['implemented', 'verified'].includes(entry.contentStatus);

export function createProtocolRegistry() {
  const tables = new Map(REGISTRATION_TYPES.map(type => [type, new Map()]));
  const tableFor = type => {
    if (!tables.has(type)) throw new ProtocolError('invalid_registration_type');
    return tables.get(type);
  };
  return Object.freeze({
    register(type, input) {
      const table = tableFor(type);
      const entry = validateProtocol(type, input);
      if (table.has(entry.id)) throw new ProtocolError('duplicate_registration', entry.id);
      table.set(entry.id, entry);
      return entry;
    },
    get(type, id) { return tableFor(type).get(id) ?? null; },
    checkSupport(input) {
      const entry = wireCopy(input);
      const type = Object.hasOwn(entry, 'skillId') ? 'MethodSpec'
        : Object.hasOwn(entry, 'templateId') ? 'StageSpec' : 'AchievementSpec';
      const spec = validateProtocol(type, entry);
      const missingCapabilities = spec.requiredCapabilities.filter(id => {
        const capability = tables.get('CapabilitySpec').get(id);
        return !capability || !executable(capability);
      });
      const status = executable(spec) && missingCapabilities.length === 0 ? 'supported' : 'unsupported';
      return deepFreeze({ status, code: status === 'supported' ? null
        : missingCapabilities.length ? 'unsupported_capability' : 'content_not_implemented', missingCapabilities });
    },
  });
}
