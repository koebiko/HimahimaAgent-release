import { validateProtocol, PROTOCOL_VERSION } from '../protocol/index.js';
import { deepFreeze } from '../protocol/schemas.js';
import { openEventStore } from '../persistence/index.js';
import { createLedger, applyLedger, validateLedger, queryLedger, evaluateCondition, reservationsBacked,
  equalScope, requireState } from '../ledger/index.js';

const copy = value => structuredClone(value);
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const wrap = fields => ({ schemaVersion: PROTOCOL_VERSION, ...fields });
const moduleIdPattern = /^[a-zA-Z0-9_.:/@-]{1,160}$/;
const validModuleId = value => typeof value === 'string' && moduleIdPattern.test(value)
  && !['__proto__', 'constructor', 'prototype'].includes(value);
const views = { pending: 'pendingNodeIds', waiting: 'waitingNodeIds', blocked: 'blockedNodeIds',
  completed: 'completedNodeIds', cancelled: 'cancelledNodeIds' };

function copyJson(value, path = 'module_state', ancestors = new Set(), depth = 0, count = { value: 0 }) {
  requireState(depth <= 32 && ++count.value <= 10000, 'module_state_too_large');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    requireState(Number.isFinite(value), 'module_state_not_json');
    return value;
  }
  requireState(value && typeof value === 'object' && !ancestors.has(value), 'module_state_not_json');
  ancestors.add(value);
  let result;
  if (Array.isArray(value)) {
    requireState(value.length <= 4096 && Reflect.ownKeys(value).length === value.length + 1,
      'module_state_not_json');
    result = [];
    for (let index = 0; index < value.length; index++) {
      requireState(Object.hasOwn(value, index), 'module_state_not_json');
      result.push(copyJson(value[index], `${path}[${index}]`, ancestors, depth + 1, count));
    }
  } else {
    requireState([Object.prototype, null].includes(Object.getPrototypeOf(value)), 'module_state_not_json');
    const keys = Reflect.ownKeys(value);
    requireState(keys.length <= 4096, 'module_state_too_large');
    result = {};
    for (const key of keys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      requireState(typeof key === 'string' && descriptor.enumerable && Object.hasOwn(descriptor, 'value'),
        'module_state_not_json');
      Object.defineProperty(result, key, { enumerable: true, configurable: true, writable: true,
        value: copyJson(descriptor.value, `${path}.${key}`, ancestors, depth + 1, count) });
    }
  }
  ancestors.delete(value);
  return result;
}

function applyModuleStateUpdates(state, updates, expectedEventSequence) {
  requireState(Array.isArray(updates) && updates.length <= 64, 'module_state_updates_invalid');
  const ids = updates.map(update => update?.moduleId);
  requireState(new Set(ids).size === ids.length, 'module_state_duplicate_module');
  const newModules = ids.filter(id => !Object.hasOwn(state.moduleStates, id));
  requireState(Object.keys(state.moduleStates).length + newModules.length <= 64, 'module_state_too_large');
  for (const update of updates) {
    const keys = update && Object.keys(update);
    requireState(update && [4, 5].includes(keys.length)
      && keys.every(key => ['moduleId', 'version', 'expectedEventSequence', 'expectedVersion', 'value'].includes(key))
      && ['moduleId', 'version', 'expectedEventSequence', 'value'].every(key => Object.hasOwn(update, key))
      && validModuleId(update.moduleId)
      && typeof update.version === 'string' && update.version.length > 0 && update.version.length <= 128
      && update.expectedEventSequence === expectedEventSequence, 'module_state_sequence_conflict');
    const current = Object.hasOwn(state.moduleStates, update.moduleId) ? state.moduleStates[update.moduleId] : null;
    if (current) requireState(current.version === update.version
      ? update.expectedVersion === undefined || update.expectedVersion === current.version
      : update.expectedVersion === current.version, 'module_state_version_mismatch');
    else requireState(update.expectedVersion === undefined, 'module_state_version_mismatch');
    const value = copyJson(update.value);
    requireState(Buffer.byteLength(JSON.stringify(value), 'utf8') <= 1024 * 1024, 'module_state_too_large');
    state.moduleStates[update.moduleId] = { version: update.version, eventSequence: state.run.eventSequence, value };
  }
}

function conditionSubjects(condition, currentOnly = false) {
  return condition.conditions ? condition.conditions.flatMap(child => conditionSubjects(child, currentOnly))
    : currentOnly && condition.kind === 'event' ? [] : [condition.item ?? condition.subject ?? condition.locationTag];
}

function observedRelevant(state, node, evidenceIds, afterSequence, at, currentOnly = false) {
  const subjects = new Set(conditionSubjects(node.completion, currentOnly));
  for (const dependencyId of node.dependencyIds) {
    conditionSubjects(state.nodes.find(entry => entry.id === dependencyId).completion, currentOnly).forEach(subject => subjects.add(subject));
  }
  const related = state.ledger.reservations.filter(entry => entry.ownerNodeId === node.id && entry.status !== 'released').map(entry => entry.factId);
  if (currentOnly && subjects.size === 0 && related.length === 0) return true;
  const facts = state.ledger.facts.filter(fact => subjects.has(fact.subject) || related.includes(fact.id)
    || (node.operationId !== null && fact.operationId === node.operationId));
  return facts.length > 0 && [...subjects].every(subject => facts.some(fact => fact.subject === subject
    && fact.knowledge === 'known' && (fact.expiresAt === null || fact.expiresAt > at)
    && fact.eventSequence > afterSequence && fact.evidenceIds.some(id => evidenceIds.includes(id))))
    && related.every(id => facts.some(fact => fact.id === id && fact.knowledge === 'known'
      && (fact.expiresAt === null || fact.expiresAt > at) && fact.eventSequence > afterSequence
      && fact.evidenceIds.some(evidenceId => evidenceIds.includes(evidenceId))));
}

const allNodes = state => [...state.nodes, ...state.archivedStages.flatMap(stage => stage.nodes)];
const ownerNodeIds = state => [...new Set([...allNodes(state).map(node => node.id),
  ...state.reservationOwnerRefs.map(reference => reference.nodeId)])];

function ancestors(state, node, nodes = state.nodes) {
  const result = [];
  let current = node;
  while (current) {
    requireState(!result.includes(current), 'parent_cycle');
    result.push(current);
    current = current.parentId === null ? null : nodes.find(entry => entry.id === current.parentId);
  }
  return result;
}

function validateGraph(state, nodes = state.nodes, stageId = state.run.stageId,
  planRevision = state.run.planRevision, budget = state.run.budget) {
  const ids = nodes.map(node => node.id);
  requireState(new Set(ids).size === ids.length && new Set(nodes.map(node => node.instanceKey)).size === ids.length,
    'node_identity_collision');
  const visited = new Set();
  const visiting = new Set();
  const visit = node => {
    requireState(!visiting.has(node.id), 'dependency_cycle');
    if (visited.has(node.id)) return;
    visiting.add(node.id);
    for (const id of node.dependencyIds) {
      const dependency = nodes.find(entry => entry.id === id);
      requireState(dependency, 'dependency_missing'); visit(dependency);
    }
    visiting.delete(node.id); visited.add(node.id);
  };
  for (const node of nodes) {
    validateProtocol('TaskNode', node);
    requireState(node.stageId === stageId && node.planRevision <= planRevision, 'node_revision_stage');
    requireState(node.parentId === null || ids.includes(node.parentId), 'parent_missing');
    const chain = ancestors(state, node, nodes);
    const parentBudget = chain[1]?.budget ?? budget;
    requireState(node.budget.runDeadlineAt === budget.runDeadlineAt
      && node.budget.deadlineAt <= parentBudget.deadlineAt
      && node.budget.maxAttempts <= parentBudget.maxAttempts && node.budget.maxModelCalls <= parentBudget.maxModelCalls
      && node.budget.attemptsUsed <= parentBudget.attemptsUsed
      && node.budget.modelCallsUsed <= parentBudget.modelCallsUsed, 'node_budget_inheritance');
    requireState(node.evidenceIds.every(id => state.ledger.evidence.some(entry => entry.id === id)), 'node_evidence_missing');
    visit(node);
  }
}

function refresh(state, at) {
  for (const node of state.nodes) {
    if (['cancelled', 'running'].includes(node.status) || node.recovery === 'reconcile_required') continue;
    const result = evaluateCondition(state.ledger, node.completion, node.id, at);
    if (result.satisfied) {
      node.status = 'completed'; node.evidenceIds = result.evidenceIds; node.waitingFor = null;
    } else if (node.status === 'completed') {
      node.status = 'pending'; node.evidenceIds = [];
    } else if (node.status === 'waiting' && evaluateCondition(state.ledger, node.waitingFor, node.id, at).satisfied) {
      node.status = 'pending'; node.waitingFor = null;
    }
  }
  state.run.nodeIds = state.nodes.map(node => node.id);
  for (const [status, key] of Object.entries(views)) state.run[key] = state.nodes.filter(node => node.status === status).map(node => node.id);
  state.run.reconcileOperationIds = state.nodes.filter(node => node.recovery === 'reconcile_required').map(node => node.operationId);
  const active = state.nodes.find(node => node.status === 'running' || node.recovery === 'reconcile_required');
  state.run.activePath = active ? ancestors(state, active).reverse().map(node => node.id) : [];
  state.run.factRevision = state.ledger.snapshot.factRevision;
}

function validateState(state) {
  requireState(state.format === 2, 'runtime_version_mismatch');
  requireState(Array.isArray(state.archivedStages) && Array.isArray(state.reservationOwnerRefs)
    && Array.isArray(state.transitionHistory) && typeof state.paused === 'boolean'
    && state.moduleStates && typeof state.moduleStates === 'object' && !Array.isArray(state.moduleStates)
    && Object.keys(state.moduleStates).length <= 64,
  'runtime_state_invalid');
  validateProtocol('RunSnapshot', state.run);
  validateLedger(state.ledger);
  requireState(equalScope(state.run.scope, state.ledger.snapshot.scope)
    && state.run.eventSequence === state.ledger.snapshot.eventSequence
    && state.run.factRevision === state.ledger.snapshot.factRevision, 'snapshot_sequence_mismatch');
  validateGraph(state);
  const stageIds = new Set();
  for (const stage of state.archivedStages) {
    requireState(typeof stage.achievementId === 'string' && stage.achievementId.length > 0
      && typeof stage.stageId === 'string' && stage.stageId.length > 0
      && Number.isSafeInteger(stage.planRevision) && stage.planRevision >= 0
      && Number.isSafeInteger(stage.archivedAtSequence) && stage.archivedAtSequence <= state.run.eventSequence
      && Array.isArray(stage.nodes) && ['completed', 'blocked', 'cancelled', 'superseded'].includes(stage.reason),
    'archive_invalid');
    validateProtocol('RunSnapshot', { ...state.run, achievementId: stage.achievementId, stageId: stage.stageId,
      planRevision: stage.planRevision, nodeIds: stage.nodes.map(node => node.id), activePath: [], pendingNodeIds: [],
      waitingNodeIds: [], blockedNodeIds: [], completedNodeIds: [], cancelledNodeIds: [], reconcileOperationIds: [],
      budget: stage.budget });
    requireState(stage.budget.runDeadlineAt === state.run.budget.runDeadlineAt, 'archive_deadline_changed');
    validateGraph(state, stage.nodes, stage.stageId, stage.planRevision, stage.budget);
    stageIds.add(`${stage.achievementId}\u0000${stage.stageId}`);
  }
  const nodes = allNodes(state);
  requireState(new Set(nodes.map(node => node.id)).size === nodes.length, 'node_identity_collision');
  const nodeIds = new Set(nodes.map(node => node.id));
  const reservationOwnerRefIds = state.reservationOwnerRefs.map(reference => reference.nodeId);
  requireState(new Set(reservationOwnerRefIds).size === reservationOwnerRefIds.length
    && reservationOwnerRefIds.every(id => !nodeIds.has(id)), 'reservation_owner_reference_collision');
  for (const reference of state.reservationOwnerRefs) {
    requireState(typeof reference.nodeId === 'string' && reference.nodeId.length > 0
      && typeof reference.achievementId === 'string' && reference.achievementId.length > 0
      && typeof reference.stageId === 'string' && reference.stageId.length > 0
      && (reference.achievementId === state.run.achievementId && reference.stageId === state.run.stageId
        || stageIds.has(`${reference.achievementId}\u0000${reference.stageId}`)), 'reservation_owner_reference_invalid');
  }
  const allowedOwners = new Set(ownerNodeIds(state));
  for (const reservation of state.ledger.reservations) requireState(allowedOwners.has(reservation.ownerNodeId), 'reservation_owner_missing');
  for (const fact of state.ledger.facts) if (fact.kind === 'in_process' && fact.ownerId !== null) {
    requireState(allowedOwners.has(fact.ownerId), 'wip_owner_missing');
  }
  requireState(same(state.run.nodeIds, state.nodes.map(node => node.id)), 'snapshot_membership');
  for (const [status, key] of Object.entries(views)) requireState(same(state.run[key],
    state.nodes.filter(node => node.status === status).map(node => node.id)), 'snapshot_membership');
  for (const [type, records] of [['OperationIntent', state.operations], ['ExecutionReceipt', state.receipts]]) {
    requireState(new Set(records.map(record => record.id)).size === records.length, 'duplicate_record');
    for (const record of records) {
      validateProtocol(type, record);
      requireState(equalScope(record.scope, state.run.scope) && record.eventSequence <= state.run.eventSequence
        && nodeIds.has(record.nodeId), 'operation_scope_sequence');
    }
  }
  requireState(state.modelRequests.every(request => nodeIds.has(request.nodeId)
    && request.eventSequence <= state.run.eventSequence), 'model_request_reference_missing');
  requireState(state.reconciliations.every(entry => state.operations.some(operation => operation.id === entry.operationId)
    && entry.evidenceIds.every(id => state.ledger.evidence.some(evidence => evidence.id === id))), 'reconciliation_reference_missing');
  requireState(state.transitionHistory.every(entry => Number.isSafeInteger(entry.eventSequence)
    && entry.eventSequence <= state.run.eventSequence && entry.archivedAtSequence === entry.eventSequence),
  'transition_history_invalid');
  let moduleStateBytes = 0;
  for (const [moduleId, module] of Object.entries(state.moduleStates)) {
    requireState(validModuleId(moduleId) && module && typeof module === 'object' && !Array.isArray(module)
      && Object.keys(module).length === 3 && typeof module.version === 'string' && module.version.length > 0
      && module.version.length <= 128 && Number.isSafeInteger(module.eventSequence) && module.eventSequence >= 0
      && module.eventSequence <= state.run.eventSequence, 'module_state_invalid');
    const value = copyJson(module.value);
    const bytes = Buffer.byteLength(JSON.stringify(value), 'utf8');
    requireState(bytes <= 1024 * 1024, 'module_state_too_large');
    moduleStateBytes += bytes;
  }
  requireState(moduleStateBytes <= 4 * 1024 * 1024, 'module_state_too_large');
}

function migrateFormatOne(state) {
  requireState(state?.format === 1, 'runtime_version_mismatch');
  requireState(!['archivedStages', 'reservationOwnerRefs', 'transitionHistory', 'moduleStates', 'paused']
    .some(key => Object.hasOwn(state, key)), 'runtime_v1_shape_unsupported');
  const migrated = { ...copy(state), format: 2, archivedStages: [], reservationOwnerRefs: [],
    transitionHistory: [], moduleStates: {}, paused: false };
  validateState(migrated);
  return migrated;
}

export function openTaskRuntime({ directory, scope, versions, achievementId, stageId, budget, now = Date.now }) {
  const store = openEventStore(directory);
  let state;
  let closed = false;
  const commit = (type, update, changes = {}, afterChanges = null) => {
    requireState(!closed, 'runtime_closed');
    const next = copy(state);
    const at = now();
    next.run.eventSequence++;
    update(next, at);
    applyLedger(next.ledger, changes, { sequence: next.run.eventSequence, at,
      nodeIds: ownerNodeIds(next), operations: next.operations });
    if (afterChanges) afterChanges(next, at);
    if (next.recoveryRequired) {
      const evidenceIds = next.ledger.evidence.filter(entry => entry.origin === 'public_api'
        && entry.eventSequence > next.recoveryAfterSequence).map(entry => entry.id);
      if (next.nodes.filter(node => node.status !== 'cancelled').every(node =>
        observedRelevant(next, node, evidenceIds, next.recoveryAfterSequence, at, true))) next.recoveryRequired = false;
    }
    refresh(next, at);
    validateState(next);
    store.append(next, type);
    state = next;
    return deepFreeze(copy(next));
  };
  try {
    state = store.load();
    if (!state) {
      requireState(scope && versions && achievementId && stageId && budget, 'runtime_initial_options_required');
      state = { format: 2, run: wrap({ id: 'run:snapshot', scope: copy(scope), planRevision: 0, factRevision: 0,
        eventSequence: 0, achievementId, stageId, nodeIds: [], activePath: [], pendingNodeIds: [], waitingNodeIds: [],
        blockedNodeIds: [], completedNodeIds: [], cancelledNodeIds: [], reconcileOperationIds: [], budget: copy(budget), versions: copy(versions) }),
      ledger: createLedger(scope), nodes: [], operations: [], receipts: [], modelRequests: [], reconciliations: [],
      archivedStages: [], reservationOwnerRefs: [], transitionHistory: [], moduleStates: {}, paused: false,
      stopped: false, recoveryRequired: false };
      requireState(budget.attemptsUsed === 0 && budget.modelCallsUsed === 0, 'initial_budget_consumed');
      validateState(state); store.append(state, 'created');
    } else {
      const needsMigration = state.format === 1;
      if (needsMigration) state = migrateFormatOne(state);
      else requireState(state.format === 2, 'runtime_version_mismatch');
      if (scope !== undefined) requireState(equalScope(state.run.scope, scope), 'restore_scope_mismatch');
      if (versions !== undefined) requireState(same(state.run.versions, versions), 'restore_version_mismatch');
      if (achievementId !== undefined || stageId !== undefined) requireState(
        achievementId === state.run.achievementId && stageId === state.run.stageId, 'restore_goal_mismatch');
      if (budget !== undefined) requireState(same(budget, state.run.budget), 'restore_budget_mismatch');
      validateState(state);
      if (needsMigration) commit('runtime_format_migrated', () => {});
      commit('recovery_started', next => {
        next.recoveryRequired = true;
        next.recoveryAfterSequence = next.run.eventSequence;
        for (const node of next.nodes) if (node.status === 'running') {
          node.status = 'blocked'; node.recovery = 'reconcile_required';
        }
      });
    }
  } catch (error) { store.close(); throw error; }

  const productionAttempt = node => !/^resource:(discover|navigate):/.test(node.methodId ?? '');
  const gate = (next, node, at, model = false) => {
    requireState(!next.stopped, 'cancelled');
    requireState(!next.paused, 'run_paused');
    requireState(!next.nodes.some(entry => entry.recovery === 'reconcile_required'), 'reconcile_required');
    requireState(!next.recoveryRequired, 'refresh_required');
    requireState(!next.nodes.some(entry => entry.status === 'running'), 'operation_in_flight');
    requireState(reservationsBacked(next.ledger, node.id, at), 'reservation_unbacked');
    for (const allocation of [next.run.budget, ...ancestors(next, node).map(entry => entry.budget)]) {
      requireState(at < allocation.deadlineAt && at < allocation.runDeadlineAt, 'deadline');
      requireState(model ? allocation.modelCallsUsed < allocation.maxModelCalls : !productionAttempt(node) || allocation.attemptsUsed < allocation.maxAttempts,
        'budget_exhausted');
    }
  };
  const getNode = (next, id) => {
    const node = next.nodes.find(entry => entry.id === id);
    requireState(node, 'node_missing'); return node;
  };
  return Object.freeze({
    snapshot() { return deepFreeze(copy(state)); },
    progress() {
      const projected = copy(state); refresh(projected, now());
      return deepFreeze({ ...copy(projected.run), paused: projected.paused, recoveryRequired: projected.recoveryRequired,
        readyNodeIds: projected.paused || projected.stopped || projected.recoveryRequired || projected.run.reconcileOperationIds.length
          || projected.nodes.some(node => node.status === 'running') || now() >= projected.run.budget.deadlineAt ? []
          : projected.nodes.filter(node => node.status === 'pending' && node.methodId !== null
            && !node.excludedCandidateIds.includes(node.methodId) && now() < node.budget.deadlineAt
            && (!productionAttempt(node) || node.budget.attemptsUsed < node.budget.maxAttempts
              && projected.run.budget.attemptsUsed < projected.run.budget.maxAttempts)
            && reservationsBacked(projected.ledger, node.id, now())
            && node.dependencyIds.every(id => evaluateCondition(projected.ledger, getNode(projected, id).completion, node.id, now()).satisfied))
            .map(node => node.id) });
    },
    transition(input) {
      const { achievementId, stageId, expectedPlanRevision, reason, budget: proposedBudget,
        reservationDispositions, moduleStateUpdates = [] } = input ?? {};
      const changes = { reservations: [] };
      return commit('stage_transition', (next, at) => {
        requireState(!next.stopped, 'cancelled');
        requireState(Number.isSafeInteger(expectedPlanRevision)
          && expectedPlanRevision === next.run.planRevision, 'plan_revision_conflict');
        requireState(['completed', 'blocked', 'cancelled', 'superseded'].includes(reason), 'transition_reason_invalid');
        requireState(typeof achievementId === 'string' && achievementId.length > 0
          && typeof stageId === 'string' && stageId.length > 0
          && (achievementId !== next.run.achievementId || stageId !== next.run.stageId), 'transition_identity_invalid');
        requireState(!next.archivedStages.some(stage => stage.achievementId === achievementId && stage.stageId === stageId),
          'archived_stage_reactivation_unsupported');
        requireState(!next.recoveryRequired, 'refresh_required');
        const graph = allNodes(next);
        requireState(!graph.some(node => node.status === 'running'), 'operation_in_flight');
        requireState(!graph.some(node => node.recovery === 'reconcile_required'), 'reconcile_required');
        requireState(!next.operations.some(operation => !next.receipts.some(receipt => receipt.operationId === operation.id)
          && !next.reconciliations.some(entry => entry.operationId === operation.id)), 'operation_in_flight');
        refresh(next, at);
        if (reason === 'completed') requireState(next.nodes.length > 0
          && next.nodes.every(node => node.status === 'completed'), 'transition_stage_incomplete');
        if (reason === 'blocked') requireState(next.nodes.some(node => node.status === 'blocked'), 'transition_stage_not_blocked');
        if (reason === 'cancelled') for (const node of next.nodes) {
          if (!['completed', 'cancelled'].includes(node.status)) node.status = 'cancelled';
        }

        requireState(proposedBudget && proposedBudget.runDeadlineAt === next.run.budget.runDeadlineAt,
          'run_deadline_changed');
        requireState(proposedBudget.maxAttempts <= next.run.budget.maxAttempts
          && proposedBudget.maxModelCalls <= next.run.budget.maxModelCalls, 'run_budget_increased');
        const nextBudget = { ...copy(proposedBudget), attemptsUsed: next.run.budget.attemptsUsed,
          modelCallsUsed: next.run.budget.modelCallsUsed };
        const nextPlanRevision = next.run.planRevision + 1;
        requireState(Number.isSafeInteger(nextPlanRevision), 'plan_revision_invalid');
        validateProtocol('RunSnapshot', { ...next.run, achievementId, stageId, planRevision: nextPlanRevision,
          nodeIds: [], activePath: [], pendingNodeIds: [], waitingNodeIds: [], blockedNodeIds: [],
          completedNodeIds: [], cancelledNodeIds: [], reconcileOperationIds: [], budget: nextBudget });

        requireState(Array.isArray(reservationDispositions), 'reservation_dispositions_required');
        const openReservations = next.ledger.reservations.filter(entry => entry.status !== 'released');
        const dispositionIds = reservationDispositions.map(entry => entry?.reservationId);
        requireState(dispositionIds.length === openReservations.length
          && new Set(dispositionIds).size === dispositionIds.length
          && openReservations.every(entry => dispositionIds.includes(entry.id)), 'reservation_dispositions_incomplete');
        const decisions = [];
        for (const entry of openReservations) {
          const decision = reservationDispositions.find(value => value.reservationId === entry.id);
          requireState(decision && ['retain', 'release', 'transfer'].includes(decision.disposition),
            'reservation_disposition_invalid');
          if (decision.disposition === 'retain') {
            requireState(Object.keys(decision).length === 2, 'reservation_disposition_invalid');
            decisions.push({ reservationId: entry.id, disposition: 'retain' });
            continue;
          }
          if (decision.disposition === 'release') {
            requireState(Object.keys(decision).length === 2, 'reservation_disposition_invalid');
            if (entry.status === 'converted') requireState(!next.ledger.facts.some(fact => fact.kind === 'in_process'
              && fact.operationId === entry.operationId && (fact.knowledge !== 'known' || fact.quantity > 0)),
            'reservation_wip_unresolved');
            changes.reservations.push({ ...copy(entry), status: 'released' });
            decisions.push({ reservationId: entry.id, disposition: 'release' });
            continue;
          }
          requireState(Object.keys(decision).length === 3 && entry.status === 'active', 'reservation_transfer_invalid');
          const replacement = copy(validateProtocol('Reservation', decision.replacement));
          requireState(replacement.id !== entry.id && !next.ledger.reservations.some(value => value.id === replacement.id)
            && replacement.factId === entry.factId && replacement.quantity <= entry.quantity
            && replacement.status === 'active' && replacement.operationId === null,
          'reservation_transfer_invalid');
          const existingOwner = allNodes(next).find(node => node.id === replacement.ownerNodeId);
          requireState(!existingOwner, 'reservation_transfer_owner_exists');
          const ownerReference = next.reservationOwnerRefs.find(reference => reference.nodeId === replacement.ownerNodeId);
          if (ownerReference) requireState(ownerReference.achievementId === achievementId && ownerReference.stageId === stageId,
            'reservation_transfer_owner_stage');
          else next.reservationOwnerRefs.push({ nodeId: replacement.ownerNodeId, achievementId, stageId });
          changes.reservations.push({ ...copy(entry), status: 'released' }, replacement);
          decisions.push({ reservationId: entry.id, disposition: 'transfer', replacementId: replacement.id,
            ownerNodeId: replacement.ownerNodeId });
        }

        const archivedAtSequence = next.run.eventSequence;
        next.archivedStages.push({ achievementId: next.run.achievementId, stageId: next.run.stageId,
          planRevision: next.run.planRevision, budget: copy(next.run.budget), nodes: copy(next.nodes),
          archivedAtSequence, reason });
        next.nodes = [];
        next.run.achievementId = achievementId;
        next.run.stageId = stageId;
        next.run.planRevision = nextPlanRevision;
        next.run.budget = nextBudget;
        next.transitionHistory.push({ fromAchievementId: next.archivedStages.at(-1).achievementId,
          fromStageId: next.archivedStages.at(-1).stageId, achievementId, stageId, reason,
          expectedPlanRevision, planRevision: nextPlanRevision, eventSequence: archivedAtSequence,
          archivedAtSequence, budget: copy(nextBudget), reservationDispositions: decisions });
        applyModuleStateUpdates(next, moduleStateUpdates, next.run.eventSequence - 1);
      }, changes);
    },
    commitModuleState(input) {
      return commit('module_state_updated', next => {
        applyModuleStateUpdates(next, [input], next.run.eventSequence - 1);
      });
    },
    pause() {
      requireState(!state.stopped, 'cancelled');
      requireState(!state.paused, 'run_already_paused');
      return commit('run_paused', next => { next.paused = true; });
    },
    resume() {
      requireState(!state.stopped, 'cancelled');
      requireState(state.paused, 'run_not_paused');
      return commit('run_resumed', next => { next.paused = false; });
    },
    query(input) { return queryLedger(state.ledger, input, now()); },
    expand({ expansion: input, nodes, reservations = [] }) {
      const expansion = validateProtocol('PlanExpansion', input);
      return commit('plan_expanded', next => {
        requireState(!next.nodes.some(node => node.status === 'running' || node.recovery === 'reconcile_required'), 'plan_operation_in_flight');
        requireState(expansion.stageId === next.run.stageId && expansion.planRevision === next.run.planRevision + 1
          && expansion.factRevision === next.run.factRevision && same(expansion.budget, next.run.budget), 'plan_revision_budget');
        requireState(same(expansion.nodeIds, nodes.map(node => node.id))
          && same(expansion.reservationIds, reservations.map(entry => entry.id)), 'expansion_membership');
        next.run.planRevision = expansion.planRevision;
        for (const inputNode of nodes) {
          const node = copy(validateProtocol('TaskNode', inputNode));
          requireState(node.planRevision === expansion.planRevision, 'node_revision_stage');
          const archived = next.archivedStages.flatMap(stage => stage.nodes);
          requireState(!archived.some(entry => entry.id === node.id), 'node_identity_collision');
          const declaredOwner = next.reservationOwnerRefs.find(reference => reference.nodeId === node.id);
          if (declaredOwner) requireState(declaredOwner.achievementId === next.run.achievementId
            && declaredOwner.stageId === next.run.stageId, 'reservation_owner_reference_invalid');
          const index = next.nodes.findIndex(entry => entry.id === node.id);
          const identity = next.nodes.find(entry => entry.instanceKey === node.instanceKey);
          requireState(!identity || identity.id === node.id, 'node_identity_collision');
          if (index >= 0) {
            const previous = next.nodes[index];
            requireState(previous.instanceKey === node.instanceKey && same(previous.completion, node.completion)
              && previous.parentId === node.parentId, 'node_identity_changed');
            requireState(node.budget.deadlineAt <= previous.budget.deadlineAt
              && node.budget.maxAttempts <= previous.budget.maxAttempts && node.budget.maxModelCalls <= previous.budget.maxModelCalls,
            'node_budget_increased');
            Object.assign(node, { status: previous.status, attempts: previous.attempts, evidenceIds: previous.evidenceIds,
              operationId: previous.operationId, recovery: previous.recovery, waitingFor: previous.waitingFor,
              excludedCandidateIds: [...new Set([...previous.excludedCandidateIds, ...node.excludedCandidateIds])],
              budget: { ...node.budget, attemptsUsed: previous.budget.attemptsUsed, modelCallsUsed: previous.budget.modelCallsUsed } });
            next.nodes[index] = node;
          } else {
            requireState(['pending', 'blocked'].includes(node.status) && node.attempts.length === 0
              && node.operationId === null && node.evidenceIds.length === 0
              && node.budget.attemptsUsed === 0 && node.budget.modelCallsUsed === 0, 'new_node_has_progress');
            next.nodes.push(node);
          }
          if (declaredOwner) next.reservationOwnerRefs = next.reservationOwnerRefs
            .filter(reference => reference.nodeId !== node.id);
        }
        requireState(expansion.rootNodeIds.every(id => getNode(next, id).parentId === null), 'expansion_root');
      }, { reservations });
    },
    observe(changes) {
      return commit('facts_observed', () => {}, changes);
    },
    reserve(reservations) { return commit('resources_reserved', () => {}, { reservations }); },
    begin(input, moduleStateUpdates = []) {
      const operation = copy(validateProtocol('OperationIntent', input));
      return commit('operation_intent', (next, at) => {
        const node = getNode(next, operation.nodeId);
        gate(next, node, at);
        refresh(next, at);
        requireState(node.status === 'pending' && node.methodId !== null && !node.excludedCandidateIds.includes(node.methodId), 'node_not_ready');
        requireState(node.dependencyIds.every(id => evaluateCondition(next.ledger, getNode(next, id).completion, node.id, at).satisfied), 'dependency_unsatisfied');
        requireState(equalScope(operation.scope, next.run.scope) && operation.eventSequence === next.run.eventSequence
          && operation.planRevision === next.run.planRevision && operation.methodId === node.methodId
          && same(operation.budget, node.budget) && operation.requestedAt <= at, 'operation_scope_sequence_budget');
        requireState(!next.operations.some(entry => entry.id === operation.id), 'duplicate_operation');
        if (productionAttempt(node)) {
          next.run.budget.attemptsUsed++;
          for (const ancestor of ancestors(next, node)) ancestor.budget.attemptsUsed++;
        }
        node.status = 'running'; node.operationId = operation.id;
        node.attempts.push({ operationId: operation.id, receiptId: null, methodId: operation.methodId });
        next.operations.push(operation);
        applyModuleStateUpdates(next, moduleStateUpdates, next.run.eventSequence - 1);
      });
    },
    receive(input, changes = {}, moduleStateUpdates = []) {
      const receipt = copy(validateProtocol('ExecutionReceipt', input));
      const duplicate = state.receipts.find(entry => entry.id === receipt.id);
      if (duplicate) { requireState(same(duplicate, receipt), 'receipt_identity_changed'); return deepFreeze(copy(state)); }
      return commit('operation_receipt', (next, at) => {
        const node = getNode(next, receipt.nodeId);
        const operation = next.operations.find(entry => entry.id === receipt.operationId);
        requireState(operation?.nodeId === node.id && node.operationId === operation.id
          && !next.receipts.some(entry => entry.operationId === operation.id), 'receipt_operation_mismatch');
        requireState(equalScope(receipt.scope, next.run.scope) && receipt.eventSequence === next.run.eventSequence
          && receipt.startedAt >= operation.requestedAt && receipt.endedAt <= at, 'receipt_scope_sequence');
        const factIds = [...next.ledger.facts, ...(changes.facts ?? [])].map(entry => entry.id);
        const evidenceIds = [...next.ledger.evidence, ...(changes.evidence ?? [])].map(entry => entry.id);
        requireState([...receipt.effectFactIds, ...receipt.residualFactIds].every(id => factIds.includes(id))
          && receipt.evidenceIds.every(id => evidenceIds.includes(id)), 'receipt_evidence_missing');
        next.receipts.push(receipt);
        node.attempts.find(entry => entry.operationId === operation.id).receiptId = receipt.id;
        node.recovery = receipt.recovery === 'reconcile_required' ? 'reconcile_required' : 'none';
        node.status = node.recovery === 'reconcile_required' || receipt.recovery === 'terminal' ? 'blocked'
          : receipt.status === 'cancelled' ? 'cancelled' : 'pending';
        applyModuleStateUpdates(next, moduleStateUpdates, next.run.eventSequence - 1);
      }, changes);
    },
    reconcile({ operationId, outcome, evidenceIds, changes = {}, moduleStateUpdates = [], lostReason = null }) {
      let signature;
      try { signature = JSON.stringify({ outcome, evidenceIds, changes, moduleStateUpdates,
        ...(outcome === 'lost' ? { lostReason } : {}) }); }
      catch { requireState(false, 'module_state_not_json'); }
      const existing = state.reconciliations.find(entry => entry.operationId === operationId);
      if (existing) {
        requireState(existing.signature ? existing.signature === signature
          : existing.outcome === outcome && same(existing.evidenceIds, evidenceIds)
            && Object.keys(changes).length === 0 && moduleStateUpdates.length === 0, 'reconciliation_identity_changed');
        return deepFreeze(copy(state));
      }
      return commit('operation_reconciled', (next, at) => {
        const operation = next.operations.find(entry => entry.id === operationId);
        requireState(operation, 'operation_missing');
        const node = getNode(next, operation.nodeId);
        requireState(node.recovery === 'reconcile_required' && node.operationId === operationId, 'reconciliation_not_required');
        // 'lost' is the terminal reconciliation outcome (kill-collect-mine-design
        // -2026-11-19.md §3): bounded reconciliation exhausted, effect unknown.
        requireState(['completed', 'no_effect', 'blocked', 'lost'].includes(outcome), 'reconciliation_outcome');
        if (outcome === 'lost') requireState(typeof lostReason === 'string' && lostReason.length > 0,
          'reconciliation_lost_reason');
      }, changes, (next, at) => {
        const operation = next.operations.find(entry => entry.id === operationId);
        const node = getNode(next, operation.nodeId);
        const receipt = next.receipts.find(entry => entry.operationId === operationId);
        const afterSequence = receipt?.eventSequence ?? operation.eventSequence;
        if (outcome === 'lost') {
          // A lost close asserts NO effect knowledge: its evidence is the durable
          // audit trail (re-observation records, or the last committed public
          // evidence when observation itself is unavailable, e.g. agent death).
          // The freshness/origin requirements below are effect-proof rules and
          // cannot apply to a terminal unknown; requiring them would make lost
          // closes impossible in exactly the cases they exist for.
          requireState(Array.isArray(evidenceIds) && evidenceIds.length > 0 && evidenceIds.every(id =>
            next.ledger.evidence.some(entry => entry.id === id)), 'reconciliation_evidence_required');
        } else {
          requireState(Array.isArray(evidenceIds) && evidenceIds.length > 0 && evidenceIds.every(id => next.ledger.evidence.some(entry =>
            entry.id === id && entry.origin === 'public_api' && entry.eventSequence > afterSequence
              && entry.observedAt >= (receipt?.endedAt ?? operation.requestedAt) && entry.observedAt <= at)),
          'reconciliation_evidence_required');
        }
        const newOperationFacts = next.ledger.facts.filter(fact => fact.kind === 'event'
          && fact.operationId === operationId && fact.eventSequence === next.run.eventSequence
          && fact.evidenceIds.every(id => evidenceIds.includes(id)));
        if (outcome === 'completed' && node.completion.kind === 'event') {
          const completion = newOperationFacts.find(fact => fact.eventType === node.completion.eventType
            && fact.subject === node.completion.subject && fact.quantity >= node.completion.quantity);
          requireState(completion, 'reconciliation_completion_fact_required');
        }
        if (outcome === 'blocked' && node.completion.kind === 'event') {
          requireState(newOperationFacts.some(fact => fact.eventType === 'operation_blocked'
            && fact.subject === node.completion.subject), 'reconciliation_blocked_fact_required');
        }
        if (outcome === 'completed') {
          requireState(evaluateCondition(next.ledger, node.completion, node.id, at).satisfied, 'completion_unverified');
        }
        if (outcome === 'no_effect' && node.completion.kind === 'event') {
          requireState(!next.ledger.facts.some(fact => fact.kind === 'event'
            && fact.operationId === operationId && fact.eventType === node.completion.eventType
            && fact.subject === node.completion.subject && fact.quantity > 0), 'reconciliation_no_effect_conflicts');
          requireState(newOperationFacts.some(fact => fact.eventType === 'operation_no_effect'
            && fact.subject === node.completion.subject), 'reconciliation_no_effect_fact_required');
        }
        if (outcome === 'no_effect') {
          requireState(!next.ledger.facts.some(fact => fact.kind === 'in_process'
            && fact.operationId === operationId && (fact.knowledge !== 'known' || fact.quantity > 0)), 'processing_not_reconciled');
        }
        requireState(outcome === 'lost' || observedRelevant(next, node, evidenceIds, afterSequence, at),
          'reconciliation_evidence_unrelated');
        applyModuleStateUpdates(next, moduleStateUpdates, next.run.eventSequence - 1);
        next.reconciliations.push({ operationId, outcome, evidenceIds: copy(evidenceIds), eventSequence: next.run.eventSequence, signature,
          ...(outcome === 'lost' ? { lostReason } : {}) });
        // lost → pending: the attempt failed terminally but replan is allowed
        // (retry_allowed); no effect fact is written and no source is excluded.
        node.recovery = 'none'; node.status = outcome === 'blocked' ? 'blocked' : 'pending';
      });
    },
    setNodeState({ nodeId, status, waitingFor = null, excludedCandidateIds = [] }) {
      return commit('node_state', next => {
        const node = getNode(next, nodeId);
        requireState(node.status !== 'running' && node.recovery === 'none', 'reconcile_required');
        requireState(['pending', 'waiting', 'blocked', 'cancelled'].includes(status), 'invalid_node_transition');
        node.status = status; node.waitingFor = waitingFor;
        node.excludedCandidateIds = [...new Set([...node.excludedCandidateIds, ...excludedCandidateIds])];
      });
    },
    consumeModelRequest({ id, nodeId, problemFingerprint }) {
      return commit('model_request', (next, at) => {
        const node = getNode(next, nodeId); gate(next, node, at, true);
        requireState(typeof id === 'string' && id.length > 0 && typeof problemFingerprint === 'string'
          && problemFingerprint.length > 0, 'model_request_invalid');
        requireState(!next.modelRequests.some(entry => entry.id === id || entry.problemFingerprint === problemFingerprint), 'duplicate_model_request');
        next.run.budget.modelCallsUsed++;
        for (const ancestor of ancestors(next, node)) ancestor.budget.modelCallsUsed++;
        next.modelRequests.push({ id, nodeId, problemFingerprint, eventSequence: next.run.eventSequence });
      });
    },
    stop() {
      return commit('run_stopped', next => {
        next.stopped = true;
        for (const node of next.nodes) {
          if (node.status === 'running') { node.status = 'blocked'; node.recovery = 'reconcile_required'; }
          else if (!['completed', 'blocked'].includes(node.status)) node.status = 'cancelled';
        }
      });
    },
    checkpoint() { requireState(!closed, 'runtime_closed'); store.checkpoint(state); },
    close() { if (!closed) { store.close(); closed = true; } },
  });
}

export function restoreTaskRuntime({ directory, scope, versions, now = Date.now }) {
  requireState(directory && scope && versions, 'restore_identity_required');
  return openTaskRuntime({ directory, scope, versions, now });
}
