export const PROTOCOL_VERSION = '1.0.0';

export function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

const text = { type: 'string', minLength: 1, maxLength: 4096 };
const id = { type: 'string', minLength: 1, maxLength: 160, pattern: '^[a-zA-Z0-9_.:/@-]+$' };
const integer = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const positive = { ...integer, minimum: 1 };
const number = { type: 'number' };
const bool = { type: 'boolean' };
const enumeration = (...values) => ({ enum: values });
const array = (items, minItems = 0) => ({ type: 'array', items, minItems, maxItems: 4096 });
const ids = { ...array(id), uniqueItems: true };
const nullable = schema => ({ anyOf: [schema, { type: 'null' }] });
const object = (properties, optional = []) => ({ type: 'object', properties,
  required: Object.keys(properties).filter(key => !optional.includes(key)), additionalProperties: false });
const version = { const: PROTOCOL_VERSION };
const contentStatus = enumeration('unreviewed', 'declared', 'implemented', 'verified');
const source = object({ document: text, revision: text, license: nullable(text), adaptation: text });
const sources = array(source, 1);
const position = object({ dimension: id, coordinates: { ...array(number, 3), maxItems: 3 } });
const scope = object({ worldId: id, sessionId: id, runId: id });
const budget = object({ runDeadlineAt: integer, deadlineAt: integer, maxAttempts: integer, maxModelCalls: integer,
  attemptsUsed: integer, modelCallsUsed: integer });
const sourceConstraint = object({ facilityType: id, bindingId: id, sameFacility: bool, scope: enumeration('run', 'session') });
const condition = { $ref: '#/$defs/Condition' };
const conditions = array(condition, 1);
const resource = object({ item: id, quantity: positive });
const requirement = object({ item: id, quantity: positive, consumed: bool });
const errorCategory = enumeration('contract', 'capability', 'observation', 'game', 'code', 'infrastructure', 'safety', 'budget', 'cancelled');
const error = nullable(object({ code: id, category: errorCategory, message: text }));
const revisionFields = { planRevision: integer, factRevision: integer, eventSequence: integer };
const decisionKinds = enumeration('stage_plan', 'exception_replan', 'goal_reselect');
const definitions = {
  Condition: { anyOf: [
    object({ kind: enumeration('all', 'any'), conditions }),
    object({ kind: { const: 'item' }, item: id, quantity: positive, scope: { const: 'current' } }),
    object({ kind: { const: 'event' }, eventType: id, subject: id, quantity: positive,
      scope: enumeration('run', 'session', 'world'), sourceConstraint: nullable(sourceConstraint) }),
    object({ kind: { const: 'location' }, dimension: id, locationTag: id }),
  ] },
};
const specs = {
  AchievementSpec: object({ schemaVersion: version, id, title: text, contentStatus, sources,
    eligibility: enumeration('eligible', 'ineligible', 'unknown'), eligibilityEvidenceIds: ids,
    score: nullable(integer), completion: condition, requiredCapabilities: ids,
    routes: array(object({ id, stageIds: { ...ids, minItems: 1 } })) }),
  StageSpec: object({ schemaVersion: version, id, achievementId: id, templateId: id, contentStatus,
    completion: condition, exitCondition: nullable(condition), requiredCapabilities: ids,
    methodIds: ids, sourceConstraints: array(sourceConstraint), sources }),
  CapabilitySpec: object({ schemaVersion: version, id, version: text, contentStatus,
    goalKinds: { ...array(enumeration('item', 'event', 'location')), uniqueItems: true, minItems: 1 },
    evidenceKinds: ids, sources }),
  MethodSpec: object({ schemaVersion: version, id, version: text, contentStatus, skillId: id,
    requiredCapabilities: { ...ids, minItems: 1 }, preconditions: array(condition), inputs: array(requirement),
    outputs: array(resource), quantitySemantics: enumeration('executions', 'output_delta', 'inventory_target'),
    outputPerExecution: positive, sourceConstraints: array(sourceConstraint), sources }),
  TaskNode: object({ schemaVersion: version, id, stageId: id, parentId: nullable(id), dependencyIds: ids,
    instanceKey: text, completion: condition, methodId: nullable(id), candidateMethodIds: ids,
    status: enumeration('pending', 'running', 'waiting', 'blocked', 'completed', 'cancelled'),
    planRevision: integer, budget, waitingFor: nullable(condition), evidenceIds: ids,
    operationId: nullable(id), recovery: enumeration('none', 'reconcile_required'),
    attempts: array(object({ operationId: id, receiptId: nullable(id), methodId: id })), excludedCandidateIds: ids }),
  PlanExpansion: object({ schemaVersion: version, id, stageId: id, planRevision: integer,
    factRevision: integer, nodeIds: ids, rootNodeIds: ids, frontierNodeIds: ids,
    reservationIds: ids, status: enumeration('ready', 'partial', 'blocked', 'unsupported'), error, budget }),
  RunSnapshot: object({ schemaVersion: version, id, scope, ...revisionFields, achievementId: id, stageId: id,
    nodeIds: ids, activePath: ids, pendingNodeIds: ids, waitingNodeIds: ids, blockedNodeIds: ids,
    completedNodeIds: ids, cancelledNodeIds: ids, reconcileOperationIds: ids, budget,
    versions: object({ code: text, catalog: text, config: text, prompt: text, model: nullable(text) }) }),
  Evidence: object({ schemaVersion: version, id, scope, eventSequence: integer,
    origin: enumeration('public_api', 'skill_receipt', 'server_progress', 'competition_judge'),
    reference: text, observedAt: integer }),
  Fact: object({ schemaVersion: version, id, scope, eventSequence: integer,
    kind: enumeration('inventory', 'facility', 'in_process', 'event', 'location'),
    subject: id, eventType: id, knowledge: enumeration('known', 'unknown', 'stale'), quantity: nullable(integer),
    ownerId: nullable(id), location: nullable(position), facilityBindingId: nullable(id),
    operationId: nullable(id), evidenceIds: { ...ids, minItems: 1 }, observedAt: integer, expiresAt: nullable(integer) }, ['eventType']),
  Reservation: object({ schemaVersion: version, id, ownerNodeId: id, factId: id, quantity: positive,
    status: enumeration('active', 'converted', 'released'), operationId: nullable(id) }),
  FactSnapshot: object({ schemaVersion: version, id, scope, factRevision: integer, eventSequence: integer,
    factIds: ids, reservationIds: ids, evidenceIds: ids }),
  LedgerQuery: object({ schemaVersion: version, id, scope, factRevision: integer, ownerNodeId: id,
    subjects: { ...ids, minItems: 1 }, kinds: { ...array(enumeration('inventory', 'facility', 'in_process', 'event', 'location')), minItems: 1 },
    eventTypes: ids, includeStale: bool, subtractOtherReservations: { const: true } }),
  OperationIntent: object({ schemaVersion: version, id, scope, eventSequence: integer, nodeId: id,
    methodId: id, planRevision: integer, budget, requestedAt: integer }),
  ExecutionReceipt: object({ schemaVersion: version, id, scope, eventSequence: integer, operationId: id,
    nodeId: id, status: enumeration('success', 'partial', 'failed', 'unknown', 'unsupported', 'cancelled'),
    effectFactIds: ids, evidenceIds: ids, residualFactIds: ids, error,
    recovery: enumeration('none', 'retry_allowed', 'reconcile_required', 'terminal'),
    startedAt: integer, endedAt: integer }),
  AchievementConfirmation: object({ schemaVersion: version, id, achievementId: id, scope,
    local: enumeration('pending', 'completed'), server: enumeration('unknown', 'granted', 'not_granted'),
    competition: enumeration('unknown', 'scored', 'not_scored'), eligibility: enumeration('eligible', 'ineligible', 'unknown'),
    localEvidenceIds: ids, serverEvidenceIds: ids, competitionEvidenceIds: ids }),
  DecisionContext: object({ schemaVersion: version, id, kind: decisionKinds, trigger: id, promptVersion: text,
    scope, ...revisionFields, problemFingerprint: id, achievementId: id, stageId: nullable(id),
    completion: condition, evidenceIds: ids, budget,
    constraints: object({ sourceConstraints: array(sourceConstraint), safetyRules: { ...array(text), minItems: 1 },
      forbiddenCandidateIds: ids, unknownFactIds: ids, inProcessFactIds: ids, reservationIds: ids }),
    resources: array(object({ subject: id, knowledge: enumeration('known', 'unknown', 'stale'),
      availableQuantity: nullable(integer), inProcessQuantity: nullable(integer), reservedQuantity: nullable(integer),
      factIds: ids, evidenceIds: ids })),
    candidates: array(object({ id, kind: enumeration('route', 'observation', 'revision', 'goal'),
      targetId: id, summary: text, requiredCapabilities: ids,
      proposal: object({ completion: condition, exitCondition: nullable(condition),
        sourceConstraints: array(sourceConstraint), retainResources: array(resource), budget }),
      goal: nullable(object({ eligibility: enumeration('eligible', 'ineligible', 'unknown'), eligibilityEvidenceIds: ids,
        score: nullable(integer), local: enumeration('pending', 'completed'),
        server: enumeration('unknown', 'granted', 'not_granted'), competition: enumeration('unknown', 'scored', 'not_scored'),
        costEstimate: text, uncertainty: text })) }), 1),
    projection: object({ stage: nullable(object({ routeSummary: text })),
      exception: nullable(object({ activePath: ids, failure: text, attemptedCandidateIds: ids, forbiddenRetryConditions: array(text, 1) })),
      macro: nullable(object({ switchingCost: text, sharedResourceConflicts: array(text), remainingGoalIds: ids })) }),
    diagnostics: object({ retained: array(text), omitted: array(text), inputTokens: integer,
      tokenCounting: text, maxInputTokens: positive }) }),
  Decision: object({ schemaVersion: version, id, contextId: id, kind: decisionKinds, promptVersion: text,
    ...revisionFields, problemFingerprint: id, action: enumeration('select', 'observe', 'blocked', 'end'),
    candidateId: nullable(id), reason: text }),
};

export const PROTOCOL_SCHEMAS = deepFreeze(Object.fromEntries(Object.entries(specs).map(([name, schema]) => [name, {
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: `urn:mc-agent:task-engine:${PROTOCOL_VERSION}:${name}`,
  ...schema, $defs: definitions,
}])));
