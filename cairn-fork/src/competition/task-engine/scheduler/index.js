import { createHash } from 'node:crypto';
import { ProtocolError, validateProtocol } from '../protocol/index.js';

const SNAPSHOT_VERSION = 'task-engine-goal-scheduler/1';
const ELIGIBILITY = new Set(['eligible', 'ineligible', 'unknown']);
const CONTENT_STATUS = new Set(['unreviewed', 'declared', 'implemented', 'verified']);
const EXECUTABLE_CONTENT = new Set(['implemented', 'verified']);
const TRIGGER_EVENTS = new Set(['risk_changed', 'resources_changed', 'opportunity', 'observation_updated']);
const VOLATILE_SEMANTIC_KEYS = new Set(['at', 'createdAt', 'updatedAt', 'timestamp', 'observedAt',
  'id', 'eventId', 'eventSequence', 'evidenceId', 'evidenceIds', 'sequence', 'requestId']);

function fail(code, path = '$') {
  const error = new Error(`${code}: ${path}`);
  error.code = code;
  throw error;
}

function clone(value) {
  return value === undefined ? undefined : structuredClone(value);
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).filter(key => !VOLATILE_SEMANTIC_KEYS.has(key))
      .sort().map(key => [key, stable(value[key])]));
  }
  return value;
}

function hash(value) {
  return createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
}

function safeInteger(value, path, minimum = 0) {
  if (!Number.isSafeInteger(value) || value < minimum) throw new ProtocolError('invalid_semantics', path);
  return value;
}

function identifier(value, path) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_.:/@-]{1,160}$/.test(value)) {
    throw new ProtocolError('invalid_semantics', path);
  }
  return value;
}

function listOfIds(value, path) {
  if (!Array.isArray(value) || new Set(value).size !== value.length) {
    throw new ProtocolError('invalid_semantics', path);
  }
  return value.map((entry, index) => identifier(entry, `${path}[${index}]`));
}

function nonEmptyText(value, path) {
  if (typeof value !== 'string' || !value.trim()) throw new ProtocolError('invalid_semantics', path);
  return value;
}

function unwrapAchievement(input, path) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ProtocolError('invalid_semantics', path);
  }
  const spec = input.spec ?? input;
  const ruleMetadata = input.spec ? (input.ruleMetadata ?? {}) : {};
  if (!ruleMetadata || typeof ruleMetadata !== 'object' || Array.isArray(ruleMetadata)) {
    throw new ProtocolError('invalid_semantics', `${path}.ruleMetadata`);
  }
  return { spec: validateProtocol('AchievementSpec', spec), ruleMetadata: clone(ruleMetadata) };
}

function metadataFromCatalog(catalog, id, path) {
  if (typeof catalog?.getRuleMetadata !== 'function') return {};
  const metadata = catalog.getRuleMetadata(id);
  if (metadata && typeof metadata.then === 'function') throw new ProtocolError('invalid_semantics', `${path}.async_catalog`);
  if (metadata === null || metadata === undefined) return {};
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new ProtocolError('invalid_semantics', `${path}.ruleMetadata`);
  }
  return clone(metadata);
}

function readExecutionView(executionViews, id) {
  if (executionViews instanceof Map) return executionViews.get(id) ?? null;
  if (Array.isArray(executionViews)) return executionViews.find(view => view?.id === id) ?? null;
  if (executionViews && typeof executionViews === 'object') return executionViews[id] ?? null;
  if (executionViews === undefined) return null;
  throw new ProtocolError('invalid_semantics', '$.executionViews');
}

function normalizeGoals({ goals, catalog, goalIds, executionViews }) {
  let inputs = goals;
  if (inputs === undefined) {
    if (!catalog || typeof catalog.getAchievement !== 'function' || !Array.isArray(goalIds) || goalIds.length === 0) {
      throw new ProtocolError('invalid_semantics', '$.goals');
    }
    inputs = goalIds.map((rawId, index) => {
      const id = identifier(rawId, `$.goalIds[${index}]`);
      const result = catalog.getAchievement(id);
      if (result && typeof result.then === 'function') throw new ProtocolError('invalid_semantics', '$.catalog.async_getAchievement');
      if (!result) fail('goal_missing', `$.catalog.${id}`);
      return { result, catalogMetadata: metadataFromCatalog(catalog, id, `$.catalog.${id}`), id };
    });
  } else {
    if (!Array.isArray(inputs) || inputs.length === 0) throw new ProtocolError('invalid_semantics', '$.goals');
    inputs = inputs.map((result, index) => ({ result,
      catalogMetadata: {}, id: result?.spec?.id ?? result?.id ?? `goal-${index}` }));
  }

  const normalized = inputs.map(({ result, catalogMetadata, id }, index) => {
    const path = `$.goals[${index}]`;
    const { spec, ruleMetadata } = unwrapAchievement(result, path);
    if (spec.id !== id) throw new ProtocolError('invalid_semantics', `${path}.id_mismatch`);
    const view = readExecutionView(executionViews, spec.id);
    if (view !== null && (!view || typeof view !== 'object' || Array.isArray(view))) {
      throw new ProtocolError('invalid_semantics', `$.executionViews.${spec.id}`);
    }
    const effective = {
      contentStatus: view?.contentStatus ?? spec.contentStatus,
      eligibility: view?.eligibility ?? spec.eligibility,
      eligibilityEvidenceIds: view?.eligibilityEvidenceIds ?? spec.eligibilityEvidenceIds,
      requiredCapabilities: view?.requiredCapabilities ?? spec.requiredCapabilities,
      resourceConflicts: view?.resourceConflicts === undefined ? [] : view.resourceConflicts,
      resourceConflictsVerified: view?.resourceConflictsVerified === undefined
        ? false : view.resourceConflictsVerified,
    };
    if (!CONTENT_STATUS.has(effective.contentStatus) || !ELIGIBILITY.has(effective.eligibility)) {
      throw new ProtocolError('invalid_semantics', `$.executionViews.${spec.id}`);
    }
    if (typeof effective.resourceConflictsVerified !== 'boolean'
      || (effective.resourceConflictsVerified && view?.resourceConflicts === undefined)) {
      throw new ProtocolError('invalid_semantics', `$.executionViews.${spec.id}.resourceConflictsVerified`);
    }
    const eligibilityEvidenceIds = listOfIds(effective.eligibilityEvidenceIds,
      `$.executionViews.${spec.id}.eligibilityEvidenceIds`);
    if (effective.eligibility === 'eligible' && eligibilityEvidenceIds.length === 0) {
      effective.eligibility = 'unknown';
    }
    const requiredCapabilities = listOfIds(effective.requiredCapabilities,
      `$.executionViews.${spec.id}.requiredCapabilities`);
    const resourceConflicts = listOfIds(effective.resourceConflicts, `$.executionViews.${spec.id}.resourceConflicts`);
    const metadata = { ...ruleMetadata, ...catalogMetadata, ...(view?.ruleMetadata ?? {}) };
    const investmentLimitMs = metadata.investmentLimitMs === undefined
      ? null : safeInteger(metadata.investmentLimitMs, `$.goals[${index}].ruleMetadata.investmentLimitMs`);
    const macroGroup = metadata.macroGroup === undefined || metadata.macroGroup === null
      ? null : nonEmptyText(metadata.macroGroup, `$.goals[${index}].ruleMetadata.macroGroup`);
    return { id: spec.id, spec: clone(spec), ruleMetadata: clone(metadata), contentStatus: effective.contentStatus,
      eligibility: effective.eligibility, eligibilityEvidenceIds, requiredCapabilities, resourceConflicts,
      resourceConflictsVerified: effective.resourceConflictsVerified, investmentLimitMs, macroGroup };
  });
  const ids = normalized.map(goal => goal.id);
  if (new Set(ids).size !== ids.length) throw new ProtocolError('invalid_semantics', '$.goals.duplicate_id');
  return normalized;
}

function cloneBlocked(blockedByGoal) {
  return Object.fromEntries(Object.entries(blockedByGoal ?? {}).map(([id, entry]) => [id, clone(entry)]));
}

function semanticBlock(goalId, reason, semanticEvidence) {
  const evidence = stable(semanticEvidence ?? null);
  return { fingerprint: hash({ goalId, reason, semanticEvidence: evidence }), semanticEvidence: evidence, reason };
}

function snapshotEqual(left, right) {
  return JSON.stringify(stable(left)) === JSON.stringify(stable(right));
}

export function createGoalScheduler(options = {}) {
  const { catalog, goalIds, executionViews, now = Date.now, snapshot: restored } = options;
  if (typeof now !== 'function') throw new ProtocolError('invalid_semantics', '$.now');
  let goals;
  let state;

  if (restored !== undefined) {
    if (!restored || restored.schemaVersion !== SNAPSHOT_VERSION) fail('scheduler_snapshot_version');
    const savedExecutionViews = restored.eligibilityByGoal;
    const suppliedGoals = options.goals === undefined && options.goalIds === undefined
      ? null : normalizeGoals({ goals: options.goals, catalog, goalIds,
        executionViews: executionViews ?? savedExecutionViews });
    goals = suppliedGoals ?? normalizeGoals({ goals: restored.goals, executionViews: savedExecutionViews });
    const persistedGoals = normalizeGoals({ goals: restored.goals, executionViews: savedExecutionViews });
    if (!snapshotEqual(goals, persistedGoals)) fail('restore_goal_mismatch');
    for (const [option, value, code] of [['runDeadlineAt', restored.runDeadlineAt, 'restore_deadline_mismatch'],
      ['maxInvestmentMs', restored.maxInvestmentMs, 'restore_investment_limit_mismatch']]) {
      if (options[option] !== undefined && options[option] !== value) fail(code);
    }
    if (options.capabilities !== undefined && !snapshotEqual(listOfIds(options.capabilities, '$.capabilities'), restored.capabilities)) {
      fail('restore_capabilities_mismatch');
    }
    state = {
      schemaVersion: SNAPSHOT_VERSION,
      runDeadlineAt: safeInteger(restored.runDeadlineAt, '$.snapshot.runDeadlineAt'),
      maxInvestmentMs: safeInteger(restored.maxInvestmentMs, '$.snapshot.maxInvestmentMs'),
      investmentUsedMs: safeInteger(restored.investmentUsedMs, '$.snapshot.investmentUsedMs'),
      investmentByGoalMs: clone(restored.investmentByGoalMs),
      capabilities: listOfIds(restored.capabilities, '$.snapshot.capabilities'),
      eligibilityByGoal: clone(restored.eligibilityByGoal),
      completedGoalIds: listOfIds(restored.completedGoalIds, '$.snapshot.completedGoalIds'),
      blockedByGoal: cloneBlocked(restored.blockedByGoal),
      cursor: safeInteger(restored.cursor, '$.snapshot.cursor'),
      currentGoalId: restored.currentGoalId ?? null,
      macroRequest: clone(restored.macroRequest ?? null),
      revision: safeInteger(restored.revision, '$.snapshot.revision'),
    };
    if (state.eligibilityByGoal && typeof state.eligibilityByGoal === 'object'
      && !Array.isArray(state.eligibilityByGoal)) {
      for (const view of Object.values(state.eligibilityByGoal)) {
        if (view && typeof view === 'object' && !Array.isArray(view)
          && view.resourceConflictsVerified === undefined) view.resourceConflictsVerified = false;
      }
    }
    validateRestoredState(goals, state);
    for (const view of Object.values(state.eligibilityByGoal)) view.resourceConflictsVerified = false;
    state.currentGoalId = null;
    state.macroRequest = null;
  } else {
    goals = normalizeGoals({ goals: options.goals, catalog, goalIds, executionViews });
    state = {
      schemaVersion: SNAPSHOT_VERSION,
      runDeadlineAt: safeInteger(options.runDeadlineAt, '$.runDeadlineAt'),
      maxInvestmentMs: safeInteger(options.maxInvestmentMs, '$.maxInvestmentMs'),
      investmentUsedMs: 0,
      investmentByGoalMs: Object.fromEntries(goals.map(goal => [goal.id, 0])),
      capabilities: listOfIds(options.capabilities ?? [], '$.capabilities'),
      eligibilityByGoal: Object.fromEntries(goals.map(goal => [goal.id, {
        contentStatus: goal.contentStatus,
        eligibility: goal.eligibility,
        eligibilityEvidenceIds: [...goal.eligibilityEvidenceIds],
        requiredCapabilities: [...goal.requiredCapabilities],
        resourceConflicts: [...goal.resourceConflicts],
        resourceConflictsVerified: goal.resourceConflictsVerified,
      }])),
      completedGoalIds: listOfIds(options.completedGoalIds ?? [], '$.completedGoalIds'),
      blockedByGoal: {},
      cursor: 0,
      currentGoalId: null,
      macroRequest: null,
      revision: 0,
    };
    validateRestoredState(goals, state);
  }

  const goalIndex = new Map(goals.map((goal, index) => [goal.id, index]));
  const getGoal = id => {
    const index = goalIndex.get(id);
    if (index === undefined) fail('goal_missing', `$.goalId.${id}`);
    return goals[index];
  };
  const clock = () => safeInteger(now(), '$.now');
  const goalView = id => state.eligibilityByGoal[id];
  const qualifies = goal => {
    const view = goalView(goal.id);
    return view.eligibility === 'eligible' && view.eligibilityEvidenceIds.length > 0
      && EXECUTABLE_CONTENT.has(view.contentStatus)
      && view.requiredCapabilities.every(id => state.capabilities.includes(id)) && view.resourceConflicts.length === 0
      && view.resourceConflictsVerified === true
      && Number.isSafeInteger(goal.spec.score) && goal.spec.score > 0
      && !state.completedGoalIds.includes(goal.id) && !state.blockedByGoal[goal.id]
      && state.investmentUsedMs < state.maxInvestmentMs
      && (goal.investmentLimitMs === null || state.investmentByGoalMs[goal.id] < goal.investmentLimitMs);
  };
  const runStoppedReason = at => at >= state.runDeadlineAt ? 'run_deadline'
    : state.investmentUsedMs >= state.maxInvestmentMs ? 'investment_cap' : null;
  const availableFromCursor = () => goals.map((goal, index) => ({ goal, index }))
    .filter(({ goal, index }) => index >= state.cursor && qualifies(goal));
  const remainingInvestmentMs = goal => Math.max(0, Math.min(state.maxInvestmentMs - state.investmentUsedMs,
    goal.investmentLimitMs === null ? Number.MAX_SAFE_INTEGER
      : goal.investmentLimitMs - state.investmentByGoalMs[goal.id]));
  const macroCandidatesFor = candidates => {
    const first = candidates[0];
    if (!first || first.goal.macroGroup === null) return first ? [first] : [];
    const tied = [];
    for (const candidate of candidates) {
      if (candidate.goal.macroGroup !== first.goal.macroGroup) break;
      tied.push(candidate);
    }
    return tied;
  };
  const macroDescription = ({ goal, index }) => ({ id: goal.id,
    score: goal.spec.score,
    requiredCapabilities: [...goalView(goal.id).requiredCapabilities],
    resourceConflicts: [...goalView(goal.id).resourceConflicts],
    remainingInvestmentMs: remainingInvestmentMs(goal),
    sequenceIndex: index,
  });
  const macroFingerprint = candidates => hash({ revision: state.revision, cursor: state.cursor,
    runDeadlineAt: state.runDeadlineAt, maxInvestmentMs: state.maxInvestmentMs,
    investmentUsedMs: state.investmentUsedMs, candidates: candidates.map(macroDescription) });

  if (state.currentGoalId && !qualifies(getGoal(state.currentGoalId))) {
    fail('scheduler_snapshot_current_goal_ineligible', state.currentGoalId);
  }
  if (state.macroRequest) {
    const candidates = availableFromCursor();
    const tied = macroCandidatesFor(candidates);
    const expectedIds = tied.length > 1 ? tied.map(candidate => candidate.goal.id) : [];
    if (state.currentGoalId !== null || tied.length < 2
      || !snapshotEqual(state.macroRequest.candidateIds, expectedIds)
      || state.macroRequest.fingerprint !== macroFingerprint(tied)) fail('scheduler_snapshot_macro_request');
  }

  function resultForCurrent(changed = false) {
    const goal = getGoal(state.currentGoalId);
    return { status: 'selected', goalId: state.currentGoalId, changed, revision: state.revision,
      remainingInvestmentMs: remainingInvestmentMs(goal), runDeadlineAt: state.runDeadlineAt };
  }

  function select() {
    const stopped = runStoppedReason(clock());
    if (stopped) {
      state.currentGoalId = null;
      state.macroRequest = null;
      return { status: 'blocked', reason: stopped, revision: state.revision };
    }
    if (!goals.every(goal => goalView(goal.id).resourceConflictsVerified === true)) {
      return { status: 'blocked', reason: 'resources_unverified', revision: state.revision };
    }
    if (state.currentGoalId) {
      const current = getGoal(state.currentGoalId);
      if (goalIndex.get(current.id) >= state.cursor && qualifies(current)) return resultForCurrent(false);
      state.currentGoalId = null;
    }
    const candidates = availableFromCursor();
    if (!candidates.length) {
      state.macroRequest = null;
      return { status: 'blocked', reason: 'no_eligible_goal', revision: state.revision };
    }
    const first = candidates[0];
    const tied = macroCandidatesFor(candidates);
    if (tied.length > 1) {
      const fingerprint = macroFingerprint(tied);
      state.macroRequest = { fingerprint, revision: state.revision,
        candidateIds: tied.map(candidate => candidate.goal.id), candidates: tied.map(macroDescription) };
      return { status: 'needs_macro', candidates: clone(state.macroRequest.candidates), fingerprint,
        revision: state.revision };
    }
    state.macroRequest = null;
    state.currentGoalId = first.goal.id;
    state.cursor = Math.max(state.cursor, first.index);
    return resultForCurrent(true);
  }

  function invalidateMacroRequest() {
    state.macroRequest = null;
  }

  function setBlock({ goalId, reason, semanticEvidence }) {
    const goal = getGoal(goalId);
    const block = semanticBlock(goal.id, nonEmptyText(reason, '$.reason'), semanticEvidence);
    const previous = state.blockedByGoal[goal.id];
    if (previous?.fingerprint === block.fingerprint) return false;
    state.blockedByGoal[goal.id] = block;
    if (state.currentGoalId === goal.id) state.currentGoalId = null;
    state.revision++;
    invalidateMacroRequest();
    return true;
  }

  function recordInvestment({ goalId, amountMs } = {}) {
    const goal = getGoal(goalId);
    safeInteger(amountMs, '$.amountMs', 1);
    if (state.currentGoalId !== goal.id) fail('investment_not_current_goal');
    const remainingDeadlineMs = state.runDeadlineAt - clock();
    if (remainingDeadlineMs <= 0 || amountMs > remainingDeadlineMs) fail('investment_deadline_exceeded');
    if (amountMs > state.maxInvestmentMs - state.investmentUsedMs
      || (goal.investmentLimitMs !== null && amountMs > goal.investmentLimitMs - state.investmentByGoalMs[goal.id])) {
      fail('investment_limit_exceeded');
    }
    state.investmentUsedMs += amountMs;
    state.investmentByGoalMs[goal.id] += amountMs;
    state.revision++;
    invalidateMacroRequest();
    const activeIndex = goalIndex.get(goal.id);
    const goalCapReached = goal.investmentLimitMs !== null
      && state.investmentByGoalMs[goal.id] >= goal.investmentLimitMs;
    const runCapReached = state.investmentUsedMs >= state.maxInvestmentMs;
    let nextSelection = null;
    if (goalCapReached) {
      state.currentGoalId = null;
      state.cursor = Math.max(state.cursor, activeIndex + 1);
    }
    if (runCapReached) state.currentGoalId = null;
    if (goalCapReached || runCapReached) nextSelection = select();
    return { status: 'charged', goalId: goal.id, amountMs,
      remainingGlobalMs: Math.max(0, state.maxInvestmentMs - state.investmentUsedMs),
      remainingDeadlineMs: Math.max(0, state.runDeadlineAt - clock()),
      remainingGoalMs: goal.investmentLimitMs === null ? null
        : Math.max(0, goal.investmentLimitMs - state.investmentByGoalMs[goal.id]),
      nextSelection, revision: state.revision };
  }

  function recordElapsedInvestment({ goalId, startedAt, endedAt } = {}) {
    const goal = getGoal(goalId);
    safeInteger(startedAt, '$.startedAt');
    safeInteger(endedAt, '$.endedAt');
    if (startedAt > endedAt || endedAt > clock()) fail('invalid_elapsed_interval');
    if (state.currentGoalId !== goal.id) fail('investment_not_current_goal');
    if (startedAt >= state.runDeadlineAt) fail('investment_started_after_deadline');
    const amountMs = endedAt - startedAt;
    if (amountMs > state.maxInvestmentMs - state.investmentUsedMs
      || (goal.investmentLimitMs !== null
        && amountMs > goal.investmentLimitMs - state.investmentByGoalMs[goal.id])) {
      fail('investment_limit_exceeded');
    }
    state.investmentUsedMs += amountMs;
    state.investmentByGoalMs[goal.id] += amountMs;
    state.revision++;
    invalidateMacroRequest();
    const activeIndex = goalIndex.get(goal.id);
    const goalCapReached = goal.investmentLimitMs !== null
      && state.investmentByGoalMs[goal.id] >= goal.investmentLimitMs;
    const runCapReached = state.investmentUsedMs >= state.maxInvestmentMs;
    if (goalCapReached) {
      state.currentGoalId = null;
      state.cursor = Math.max(state.cursor, activeIndex + 1);
    }
    if (runCapReached) state.currentGoalId = null;
    const selection = select();
    return { status: 'charged', goalId: goal.id, amountMs, selection,
      remainingGlobalMs: Math.max(0, state.maxInvestmentMs - state.investmentUsedMs),
      remainingGoalMs: goal.investmentLimitMs === null ? null
        : Math.max(0, goal.investmentLimitMs - state.investmentByGoalMs[goal.id]),
      revision: state.revision };
  }

  function updateEligibility(event) {
    const goal = getGoal(event.goalId);
    const current = goalView(goal.id);
    const next = { ...current };
    if (event.eligibility !== undefined) {
      if (!ELIGIBILITY.has(event.eligibility)) throw new ProtocolError('invalid_semantics', '$.event.eligibility');
      next.eligibility = event.eligibility;
    }
    if (event.contentStatus !== undefined) {
      if (!CONTENT_STATUS.has(event.contentStatus)) throw new ProtocolError('invalid_semantics', '$.event.contentStatus');
      next.contentStatus = event.contentStatus;
    }
    if (event.eligibilityEvidenceIds !== undefined) {
      next.eligibilityEvidenceIds = listOfIds(event.eligibilityEvidenceIds, '$.event.eligibilityEvidenceIds');
    }
    if (event.requiredCapabilities !== undefined) {
      next.requiredCapabilities = listOfIds(event.requiredCapabilities, '$.event.requiredCapabilities');
    }
    if (event.resourceConflicts !== undefined) {
      next.resourceConflicts = listOfIds(event.resourceConflicts, '$.event.resourceConflicts');
      next.resourceConflictsVerified = event.resourceConflictsVerified === true;
    } else if (event.resourceConflictsVerified === true) {
      throw new ProtocolError('invalid_semantics', '$.event.resourceConflicts');
    } else if (event.resourceConflictsVerified === false || event.type === 'resources_changed') {
      next.resourceConflictsVerified = false;
    }
    if (event.resourceConflictsVerified !== undefined && typeof event.resourceConflictsVerified !== 'boolean') {
      throw new ProtocolError('invalid_semantics', '$.event.resourceConflictsVerified');
    }
    if (next.eligibility === 'eligible' && !next.eligibilityEvidenceIds.length) next.eligibility = 'unknown';
    if (!snapshotEqual(current, next)) {
      state.eligibilityByGoal[goal.id] = next;
      state.revision++;
      invalidateMacroRequest();
      if (state.currentGoalId === goal.id && !qualifies(goal)) state.currentGoalId = null;
    }
  }

  function handleEvent(event = {}) {
    if (!event || typeof event !== 'object' || Array.isArray(event) || typeof event.type !== 'string') {
      throw new ProtocolError('invalid_semantics', '$.event');
    }
    if (event.type === 'goal_completed') {
      const goal = getGoal(event.goalId);
      if (!state.completedGoalIds.includes(goal.id)) {
        state.completedGoalIds.push(goal.id);
        state.revision++;
        invalidateMacroRequest();
      }
      if (state.currentGoalId === goal.id) state.currentGoalId = null;
      while (state.cursor < goals.length && state.completedGoalIds.includes(goals[state.cursor].id)) {
        state.cursor++;
      }
    } else if (event.type === 'goal_blocked') {
      setBlock(event);
    } else if (event.type === 'goal_evidence') {
      const goal = getGoal(event.goalId);
      const existing = state.blockedByGoal[goal.id];
      if (existing) {
        const updated = semanticBlock(goal.id, existing.reason, event.semanticEvidence);
        if (updated.fingerprint !== existing.fingerprint) {
          delete state.blockedByGoal[goal.id];
          state.revision++;
          invalidateMacroRequest();
        }
      }
    } else if (event.type === 'resources_changed' && event.goalId === undefined) {
      const changed = Object.values(state.eligibilityByGoal).some(view => view.resourceConflictsVerified);
      for (const view of Object.values(state.eligibilityByGoal)) view.resourceConflictsVerified = false;
      state.currentGoalId = null;
      state.macroRequest = null;
      if (changed) state.revision++;
    } else if (event.type === 'eligibility_changed' || event.type === 'execution_view_changed'
      || (event.type === 'resources_changed' && event.goalId !== undefined)) {
      updateEligibility(event);
    } else if (event.type === 'capabilities_changed') {
      const next = listOfIds(event.capabilities, '$.event.capabilities');
      if (!snapshotEqual(next, state.capabilities)) {
        state.capabilities = next;
        state.revision++;
        invalidateMacroRequest();
        if (state.currentGoalId && !qualifies(getGoal(state.currentGoalId))) state.currentGoalId = null;
      }
    } else if (event.type === 'investment') {
      return recordInvestment({ goalId: event.goalId, amountMs: event.amountMs });
    } else if (!TRIGGER_EVENTS.has(event.type)) {
      return { status: 'ignored', reason: 'unsupported_event', revision: state.revision };
    }
    return select();
  }

  function macroCandidates() {
    if (!state.macroRequest) return { status: 'not_needed', candidates: [] };
    return { status: 'needs_macro', fingerprint: state.macroRequest.fingerprint,
      revision: state.macroRequest.revision, candidates: clone(state.macroRequest.candidates) };
  }

  function applyMacroSelection({ goalId, fingerprint } = {}) {
    const request = state.macroRequest;
    if (!request || fingerprint !== request.fingerprint || request.revision !== state.revision) {
      return { status: 'blocked', reason: 'stale_macro_choice', revision: state.revision };
    }
    if (!request.candidateIds.includes(goalId)) {
      return { status: 'blocked', reason: 'invalid_macro_candidate', revision: state.revision };
    }
    const goal = getGoal(goalId);
    const index = goalIndex.get(goalId);
    if (index < state.cursor || !qualifies(goal) || clock() >= state.runDeadlineAt) {
      state.macroRequest = null;
      return { status: 'blocked', reason: 'stale_macro_choice', revision: state.revision };
    }
    state.currentGoalId = goalId;
    state.cursor = Math.max(state.cursor, index);
    state.macroRequest = null;
    return resultForCurrent(true);
  }

  function snapshot() {
    return clone({ ...state, goals: goals.map(goal => clone(goal)) });
  }

  return Object.freeze({ select, handleEvent, recordInvestment, recordElapsedInvestment, snapshot,
    macroCandidates, applyMacroSelection });
}

function validateRestoredState(goals, state) {
  for (const [key, value] of [['investmentByGoalMs', state.investmentByGoalMs],
    ['eligibilityByGoal', state.eligibilityByGoal], ['blockedByGoal', state.blockedByGoal]]) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('scheduler_snapshot_invalid_field', key);
  }
  if (state.investmentUsedMs > state.maxInvestmentMs) fail('scheduler_snapshot_investment_over_limit');
  if (state.cursor > goals.length) fail('scheduler_snapshot_cursor');
  const ids = new Set(goals.map(goal => goal.id));
  for (const id of [...state.completedGoalIds, ...Object.keys(state.investmentByGoalMs),
    ...Object.keys(state.eligibilityByGoal), ...Object.keys(state.blockedByGoal)]) {
    if (!ids.has(id)) fail('scheduler_snapshot_unknown_goal', id);
  }
  const totalByGoal = Object.values(state.investmentByGoalMs).reduce((sum, value) => sum + safeInteger(value,
    '$.snapshot.investmentByGoalMs'), 0);
  if (totalByGoal !== state.investmentUsedMs) fail('scheduler_snapshot_investment_mismatch');
  for (const goal of goals) {
    if (state.investmentByGoalMs[goal.id] > state.maxInvestmentMs
      || (goal.investmentLimitMs !== null && state.investmentByGoalMs[goal.id] > goal.investmentLimitMs)) {
      fail('scheduler_snapshot_goal_investment_over_limit', goal.id);
    }
  }
  if (!Number.isSafeInteger(totalByGoal)) fail('scheduler_snapshot_investment_mismatch');
  if (state.currentGoalId !== null && !ids.has(state.currentGoalId)) fail('scheduler_snapshot_current_goal');
  if (state.currentGoalId !== null && goalIndexAfter(goals, state.currentGoalId) < state.cursor) {
    fail('scheduler_snapshot_cursor_current_goal');
  }
  for (const goal of goals) {
    if (!Object.hasOwn(state.investmentByGoalMs, goal.id)
      || !Object.hasOwn(state.eligibilityByGoal, goal.id)) fail('scheduler_snapshot_goal_state', goal.id);
    const view = state.eligibilityByGoal[goal.id];
    if (!ELIGIBILITY.has(view.eligibility) || !CONTENT_STATUS.has(view.contentStatus)
      || !Array.isArray(view.eligibilityEvidenceIds) || !Array.isArray(view.requiredCapabilities)
      || !Array.isArray(view.resourceConflicts) || typeof view.resourceConflictsVerified !== 'boolean') {
      fail('scheduler_snapshot_execution_view', goal.id);
    }
    listOfIds(view.eligibilityEvidenceIds, `$.snapshot.eligibilityByGoal.${goal.id}.eligibilityEvidenceIds`);
    listOfIds(view.requiredCapabilities, `$.snapshot.eligibilityByGoal.${goal.id}.requiredCapabilities`);
    listOfIds(view.resourceConflicts, `$.snapshot.eligibilityByGoal.${goal.id}.resourceConflicts`);
    if (view.eligibility === 'eligible' && !view.eligibilityEvidenceIds.length) {
      fail('scheduler_snapshot_eligibility_evidence', goal.id);
    }
  }
  for (const [goalId, blocked] of Object.entries(state.blockedByGoal)) {
    if (!blocked || typeof blocked !== 'object' || typeof blocked.reason !== 'string'
      || !blocked.fingerprint || blocked.fingerprint !== semanticBlock(goalId, blocked.reason,
        blocked.semanticEvidence).fingerprint) fail('scheduler_snapshot_block_fingerprint', goalId);
  }
  if (state.macroRequest && (!Array.isArray(state.macroRequest.candidateIds)
    || !state.macroRequest.candidateIds.length || state.macroRequest.revision !== state.revision
    || state.macroRequest.candidateIds.some(id => !ids.has(id)))) fail('scheduler_snapshot_macro_request');
}

function goalIndexAfter(goals, id) {
  return goals.findIndex(goal => goal.id === id);
}
