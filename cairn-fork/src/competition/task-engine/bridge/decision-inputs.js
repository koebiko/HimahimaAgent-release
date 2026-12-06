import { PROTOCOL_VERSION, ProtocolError, validateProtocol } from '../protocol/index.js';

const clone = value => value === undefined ? undefined : structuredClone(value);
const ID = /^[a-zA-Z0-9_.:/@-]{1,160}$/;
const DEFAULT_SAFETY_RULES = Object.freeze([
  'Select only an offered candidate; never invent a goal, route, method, skill, or completion contract.',
  'Preserve the original run and node deadlines, source constraints, reservations, and safety gates.',
  'The model returns a candidate ID only. Controller and execution layers perform every action.',
]);
const DEFAULT_FORBIDDEN_RETRIES = Object.freeze([
  'Do not repeat an unchanged blocked route.',
  'Do not retry a candidate whose required method is not registered and supported.',
]);

const fail = (path, code = 'invalid_semantics') => {
  throw new ProtocolError(code, path);
};

function record(value, path) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(path);
  return value;
}

function identifier(value, path) {
  if (typeof value !== 'string' || !ID.test(value)) fail(path);
  return value;
}

function text(value, path) {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096) fail(path);
  return value;
}

function strings(value, path, { nonEmpty = false } = {}) {
  if (!Array.isArray(value) || (nonEmpty && value.length === 0)) fail(path);
  const result = value.map((entry, index) => identifier(entry, `${path}[${index}]`));
  if (new Set(result).size !== result.length) fail(path);
  return result;
}

function sourceConstraints(value, path) {
  if (!Array.isArray(value)) fail(path);
  return value.map((entry, index) => {
    record(entry, `${path}[${index}]`);
    identifier(entry.facilityType, `${path}[${index}].facilityType`);
    identifier(entry.bindingId, `${path}[${index}].bindingId`);
    if (typeof entry.sameFacility !== 'boolean' || !['run', 'session'].includes(entry.scope)) {
      fail(`${path}[${index}]`);
    }
    return clone(entry);
  });
}

function retainResources(value, path) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(path);
  return value.map((entry, index) => {
    record(entry, `${path}[${index}]`);
    identifier(entry.item, `${path}[${index}].item`);
    if (!Number.isSafeInteger(entry.quantity) || entry.quantity <= 0) fail(`${path}[${index}].quantity`);
    return clone(entry);
  });
}

function safetyRules(value, path) {
  if (value === undefined) return [...DEFAULT_SAFETY_RULES];
  if (!Array.isArray(value) || value.length === 0
    || value.some(entry => typeof entry !== 'string' || !entry.trim() || entry.length > 4096)) fail(path);
  return [...value];
}

function optionalDetails(value, path) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) fail(path);
  return clone(value);
}

function originalBudget(snapshot, path = '$.snapshot.run.budget') {
  record(snapshot, '$.snapshot');
  record(snapshot.run, '$.snapshot.run');
  const budget = record(snapshot.run.budget, path);
  for (const field of ['runDeadlineAt', 'deadlineAt', 'maxAttempts', 'maxModelCalls',
    'attemptsUsed', 'modelCallsUsed']) {
    if (!Number.isSafeInteger(budget[field]) || budget[field] < 0) fail(`${path}.${field}`);
  }
  if (budget.deadlineAt > budget.runDeadlineAt
    || budget.attemptsUsed > budget.maxAttempts
    || budget.modelCallsUsed > budget.maxModelCalls) fail(path);
  return clone(budget);
}

function condition(value, path) {
  record(value, path);
  return clone(value);
}

function registryApi(registry) {
  if (!registry || typeof registry.getMethod !== 'function' || typeof registry.checkSupport !== 'function') {
    fail('$.registry');
  }
  return registry;
}

function registeredMethods(methodIds, registry, path, { requireSupported = true } = {}) {
  const methods = registryApi(registry);
  return strings(methodIds, path, { nonEmpty: true }).map(id => {
    const method = methods.getMethod(id);
    if (!method || method.id !== id) fail(`${path}.unknown_method:${id}`, 'unsupported_capability');
    if (requireSupported) {
      let support;
      try {
        support = methods.checkSupport({ methodId: id });
      } catch {
        support = { status: 'unsupported' };
      }
      if (support?.status !== 'supported') fail(`${path}.unsupported_method:${id}`, 'unsupported_capability');
    }
    return id;
  });
}

function leafMethodIds(leaves, path) {
  if (!Array.isArray(leaves) || leaves.length === 0) fail(path);
  return [...new Set(leaves.map((leaf, index) => {
    record(leaf, `${path}[${index}]`);
    if (typeof leaf.kind !== 'string' || !leaf.kind) fail(`${path}[${index}].kind`);
    return identifier(leaf.methodId, `${path}[${index}].methodId`);
  }))];
}

function assertMethodClosure(leaves, methodIds, registry, path) {
  const actual = leafMethodIds(leaves, `${path}.leaves`);
  const declared = registeredMethods(methodIds, registry, `${path}.methodIds`);
  if (JSON.stringify([...actual].sort()) !== JSON.stringify([...declared].sort())) {
    fail(`${path}.methodIds`, 'invalid_candidate');
  }
  return declared;
}

function candidate({ id, kind, targetId, summary, requiredCapabilities, proposal, goal = null }) {
  identifier(id, '$.candidate.id');
  identifier(targetId, '$.candidate.targetId');
  text(summary, '$.candidate.summary');
  return {
    id,
    kind,
    targetId,
    summary,
    requiredCapabilities: strings(requiredCapabilities ?? [], '$.candidate.requiredCapabilities'),
    proposal: {
      completion: condition(proposal.completion, '$.candidate.proposal.completion'),
      exitCondition: proposal.exitCondition === null || proposal.exitCondition === undefined
        ? null : condition(proposal.exitCondition, '$.candidate.proposal.exitCondition'),
      sourceConstraints: sourceConstraints(proposal.sourceConstraints ?? [],
        '$.candidate.proposal.sourceConstraints'),
      retainResources: retainResources(proposal.retainResources, '$.candidate.proposal.retainResources'),
      budget: clone(proposal.budget),
    },
    goal: goal === null ? null : clone(goal),
  };
}

function localTaskGoal(task, path = '$.task') {
  record(task, path);
  const raw = task.goal ?? task.spec ?? task;
  return validateProtocol('AchievementSpec', raw);
}

function localTaskMethods(task, goalId, methodIdsByGoal) {
  if (typeof methodIdsByGoal === 'function') return methodIdsByGoal(goalId, task);
  if (methodIdsByGoal instanceof Map) return methodIdsByGoal.get(goalId);
  if (methodIdsByGoal && Object.hasOwn(methodIdsByGoal, goalId)) return methodIdsByGoal[goalId];
  return task.methodIds ?? task.routeMethodIds ?? task.decisionMethodIds;
}

function taskSourceConstraints(task) {
  return task.sourceConstraints ?? task.source_constraints ?? task.goal?.sourceConstraints ?? [];
}

function taskById(tasks, id) {
  if (Array.isArray(tasks)) {
    return tasks.find(entry => {
      const goal = entry?.goal ?? entry?.spec ?? entry;
      return goal?.id === id;
    }) ?? null;
  }
  if (tasks instanceof Map) return tasks.get(id) ?? null;
  if (tasks && typeof tasks === 'object') return tasks[id] ?? null;
  return null;
}

function allTasks(tasks) {
  if (Array.isArray(tasks)) return tasks;
  if (tasks instanceof Map) return [...tasks.values()];
  if (tasks && typeof tasks === 'object') return Object.values(tasks);
  fail('$.tasks');
}

function routeView(route, index) {
  const path = `$.task.routes[${index}]`;
  record(route, path);
  const id = identifier(route.id, `${path}.id`);
  const leaves = clone(route.leaves);
  const methodIds = strings(route.methodIds, `${path}.methodIds`, { nonEmpty: true });
  const summary = text(route.summary, `${path}.summary`);
  if (route.legal === false || route.status === 'blocked' || route.status === 'unsupported'
    || route.executable === false) return { legal: false, id };
  return { legal: true, id, summary, leaves, methodIds,
    path, completion: route.completion, exitCondition: route.exitCondition,
    sourceConstraints: route.sourceConstraints, requiredCapabilities: route.requiredCapabilities,
    retainResources: route.retainResources };
}

function macroCandidates(selection) {
  if (!selection || selection.status !== 'needs_macro' || !Array.isArray(selection.candidates)
    || selection.candidates.length < 2) fail('$.selection', 'invalid_candidate');
  const ids = selection.candidates.map((entry, index) => identifier(entry?.id,
    `$.selection.candidates[${index}].id`));
  if (new Set(ids).size !== ids.length) fail('$.selection.candidates', 'invalid_candidate');
  return ids;
}

async function expandMacroCandidate({ expandCandidate, expandedByGoal, task, schedulerCandidate, goal }) {
  if (expandedByGoal instanceof Map && expandedByGoal.has(goal.id)) return expandedByGoal.get(goal.id);
  if (expandedByGoal && Object.hasOwn(expandedByGoal, goal.id)) return expandedByGoal[goal.id];
  if (typeof expandCandidate !== 'function') fail('$.expandCandidate');
  return expandCandidate({ task: clone(task), schedulerCandidate: clone(schedulerCandidate),
    goal: clone(goal) });
}

function expansionBlocked(expansion) {
  return !expansion || expansion.status === 'blocked' || expansion.status === 'unsupported'
    || expansion.blocked === true || expansion.executable === false
    || !Array.isArray(expansion.leaves) || expansion.leaves.length === 0;
}

function expansionReason(expansion) {
  if (!expansion) return 'missing_expansion';
  if (typeof expansion.reason === 'string' && expansion.reason) return expansion.reason;
  if (expansion.status === 'blocked' || expansion.blocked === true) return 'blocked';
  if (expansion.status === 'unsupported' || expansion.executable === false) return 'unsupported';
  return 'no_executable_leaves';
}

function goalMetadata(goal, task, schedulerCandidate, options) {
  if (goal.eligibility !== 'eligible' || !goal.eligibilityEvidenceIds.length) {
    fail('$.task.goal.eligibility', 'invalid_candidate');
  }
  if (!['implemented', 'verified'].includes(goal.contentStatus)) {
    fail('$.task.goal.contentStatus', 'content_not_implemented');
  }
  if (!Number.isSafeInteger(goal.score) || goal.score <= 0) fail('$.task.goal.score', 'invalid_candidate');
  const confirmation = task.confirmation ?? options.confirmationByGoal?.[goal.id] ?? {};
  if (confirmation.competition === 'scored') fail('$.confirmation.competition', 'invalid_semantics');
  return {
    eligibility: 'eligible',
    eligibilityEvidenceIds: [...goal.eligibilityEvidenceIds],
    score: goal.score,
    local: confirmation.local ?? task.local ?? 'pending',
    server: confirmation.server ?? task.server ?? 'unknown',
    competition: confirmation.competition ?? task.competition ?? 'unknown',
    costEstimate: task.costEstimate
      ?? `At most ${schedulerCandidate.remainingInvestmentMs} ms of the remaining run investment envelope.`,
    uncertainty: task.uncertainty ?? (schedulerCandidate.resourceConflicts?.length
      ? `Shared resource conflicts: ${schedulerCandidate.resourceConflicts.join(', ')}.`
      : 'Exact execution cost is not independently observed.'),
  };
}

export async function createStagePlanDecisionInput(options = {}) {
  const { snapshot, task, registry, rulesCanChoose = false, validRoute = false,
    dependenciesExpanded = task?.dependenciesExpanded, capabilitiesAvailable = task?.capabilitiesAvailable,
    cheapObservationAvailable = task?.cheapObservationAvailable, trigger = 'stage_routes_require_choice',
    safety = options.safetyRules, details = options.optionalDetails } = options;
  const budget = originalBudget(snapshot);
  const goal = localTaskGoal(task);
  const stage = task.stage ?? task.stageSpec ?? {};
  const stageId = identifier(options.stageId ?? stage.id ?? task.stageId ?? snapshot.run.stageId,
    '$.stageId');
  if (!Array.isArray(task.routes) || task.routes.length < 2) fail('$.task.routes', 'invalid_candidate');
  if (rulesCanChoose !== false || validRoute !== false
    || dependenciesExpanded === false || capabilitiesAvailable === false
    || cheapObservationAvailable === true) fail('$.stageDecisionPreconditions', 'invalid_candidate');
  const routes = task.routes.map(routeView);
  const legal = routes.filter(route => route.legal);
  if (legal.length < 2) fail('$.task.routes.legal', 'invalid_candidate');
  if (new Set(legal.map(route => route.id)).size !== legal.length) fail('$.task.routes.id', 'invalid_candidate');
  const candidates = legal.map(route => {
    assertMethodClosure(route.leaves, route.methodIds, registry, route.path);
    return candidate({
      id: route.id,
      kind: 'route',
      targetId: stageId,
      summary: route.summary,
      requiredCapabilities: route.requiredCapabilities ?? stage.requiredCapabilities ?? goal.requiredCapabilities,
      proposal: {
        completion: route.completion ?? stage.completion ?? goal.completion,
        exitCondition: route.exitCondition ?? stage.exitCondition ?? null,
        sourceConstraints: route.sourceConstraints ?? stage.sourceConstraints ?? taskSourceConstraints(task),
        retainResources: route.retainResources ?? task.retainResources,
        budget,
      },
    });
  });
  return {
    achievementId: goal.id,
    stageId,
    trigger: identifier(trigger, '$.trigger'),
    completion: clone(stage.completion ?? goal.completion),
    sourceConstraints: sourceConstraints(stage.sourceConstraints ?? taskSourceConstraints(task),
      '$.sourceConstraints'),
    safetyRules: safetyRules(safety, '$.safetyRules'),
    candidates: candidates.map(entry => ({ candidate: entry,
      methodIds: legal.find(route => route.id === entry.id).methodIds })),
    projection: {
      stage: { routeSummary: `Choose among explicit legal routes ${legal.map(route => route.id).join(', ')}; `
        + 'each route carries pre-expanded executable leaves and a frozen completion contract.' },
      exception: null,
      macro: null,
    },
    optionalDetails: optionalDetails(details, '$.optionalDetails'),
  };
}

export async function createGoalReselectDecisionInput(options = {}) {
  const { snapshot, tasks, selection, registry, expandCandidate, expandedByGoal,
    currentTaskId, trigger = 'scheduler_needs_macro', safety = options.safetyRules,
    details = options.optionalDetails, methodIdsByGoal } = options;
  const budget = originalBudget(snapshot);
  const ids = macroCandidates(selection);
  const scheduled = selection.candidates;
  const current = taskById(tasks, currentTaskId ?? snapshot.run.achievementId) ?? allTasks(tasks)[0];
  if (!current) fail('$.tasks.current', 'invalid_candidate');
  const currentGoal = localTaskGoal(current);
  const omitted = [];
  const accepted = [];
  for (const schedulerCandidate of scheduled) {
    const goalId = identifier(schedulerCandidate.id, '$.selection.candidate.id');
    const task = taskById(tasks, goalId);
    if (!task) {
      omitted.push(`candidate:${goalId}:task_missing`);
      continue;
    }
    const goal = localTaskGoal(task, `$.tasks.${goalId}`);
    let expansion;
    try {
      expansion = await expandMacroCandidate({ expandCandidate, expandedByGoal, task, schedulerCandidate, goal });
    } catch (error) {
      if (error?.code === 'invalid_semantics' || error?.code === 'invalid_candidate') throw error;
      omitted.push(`candidate:${goalId}:expansion_error:${error?.code ?? error?.message ?? 'error'}`);
      continue;
    }
    if (expansionBlocked(expansion)) {
      omitted.push(`candidate:${goalId}:${expansionReason(expansion)}`);
      continue;
    }
    const declared = expansion.methodIds ?? localTaskMethods(task, goalId, methodIdsByGoal);
    if (!Array.isArray(declared) || declared.length === 0) {
      omitted.push(`candidate:${goalId}:missing_method_route`);
      continue;
    }
    try {
      const methodIds = assertMethodClosure(expansion.leaves, declared, registry,
        `$.tasks.${goalId}`);
      const metadata = goalMetadata(goal, task, schedulerCandidate, options);
      accepted.push({
        schedulerCandidate,
        task,
        goal,
        methodIds,
        entry: candidate({
          id: goalId,
          kind: 'goal',
          targetId: goal.id,
          summary: task.summary
            ?? `Select the frozen target contract ${goal.title} (${goal.id}) with its expanded executable route.`,
          requiredCapabilities: schedulerCandidate.requiredCapabilities ?? goal.requiredCapabilities,
          proposal: {
            completion: expansion.completion ?? goal.completion,
            exitCondition: expansion.exitCondition ?? task.exitCondition ?? null,
            sourceConstraints: expansion.sourceConstraints ?? taskSourceConstraints(task),
            retainResources: expansion.retainResources ?? task.retainResources,
            budget,
          },
          goal: metadata,
        }),
      });
    } catch (error) {
      if (error?.code === 'unsupported_capability' || error?.code === 'content_not_implemented'
        || error?.code === 'invalid_candidate') {
        omitted.push(`candidate:${goalId}:${error.code}`);
        continue;
      }
      throw error;
    }
  }
  if (accepted.length < 2) fail('$.selection.executableCandidates', 'unsupported_capability');
  if (accepted.map(entry => entry.entry.id).join('\0') !== ids
    .filter(id => accepted.some(entry => entry.entry.id === id)).join('\0')) {
    fail('$.selection.order', 'invalid_candidate');
  }
  const sharedConflicts = [...new Set(accepted.flatMap(entry =>
    entry.schedulerCandidate.resourceConflicts ?? []))].sort();
  return {
    achievementId: currentGoal.id,
    stageId: snapshot.run.stageId,
    trigger: identifier(trigger, '$.trigger'),
    completion: clone(currentGoal.completion),
    sourceConstraints: sourceConstraints(options.sourceConstraints ?? taskSourceConstraints(current),
      '$.sourceConstraints'),
    safetyRules: safetyRules(safety, '$.safetyRules'),
    candidates: accepted.map(entry => ({ candidate: entry.entry, methodIds: entry.methodIds })),
    projection: {
      stage: null,
      exception: null,
      macro: {
        switchingCost: options.switchingCost
          ?? 'No scheduler ordering remains after executable filtration; compare the offered target contracts.',
        sharedResourceConflicts: options.sharedResourceConflicts ?? sharedConflicts,
        remainingGoalIds: accepted.map(entry => entry.entry.id),
      },
    },
    optionalDetails: [...optionalDetails(details, '$.optionalDetails'), ...omitted],
  };
}

function exceptionCandidate(entry, index, { stageId, completion, budget, sourceConstraintsValue, registry }) {
  const path = `$.candidates[${index}]`;
  record(entry, path);
  if (entry.candidate) {
    const raw = record(entry.candidate, `${path}.candidate`);
    if (!['revision', 'observation'].includes(raw.kind)) fail(`${path}.candidate.kind`);
    const methodIds = raw.kind === 'observation' ? []
      : registeredMethods(entry.methodIds ?? raw.methodIds ?? [], registry, `${path}.methodIds`);
    const normalized = candidate({
      id: raw.id,
      kind: raw.kind,
      targetId: raw.targetId,
      summary: raw.summary,
      requiredCapabilities: raw.requiredCapabilities,
      proposal: {
        completion: raw.proposal?.completion ?? completion,
        exitCondition: raw.proposal?.exitCondition ?? null,
        sourceConstraints: raw.proposal?.sourceConstraints ?? sourceConstraintsValue,
        retainResources: raw.proposal?.retainResources,
        budget,
      },
    });
    return { candidate: normalized, methodIds };
  }
  if (entry.route) {
    const route = record(entry.route, `${path}.route`);
    const methodIds = registeredMethods(entry.methodIds
      ?? (entry.binding?.methodId ? [entry.binding.methodId] : route.methodIds ?? []),
    registry, `${path}.methodIds`);
    return {
      candidate: candidate({
        id: route.id,
        kind: 'revision',
        targetId: route.targetId ?? stageId,
        summary: route.summary ?? `Use the verified replacement route ${route.id}.`,
        requiredCapabilities: entry.requiredCapabilities ?? route.requiredCapabilities,
        proposal: {
          completion: route.completion ?? completion,
          exitCondition: route.exitCondition ?? null,
          sourceConstraints: route.sourceConstraints ?? sourceConstraintsValue,
          retainResources: route.retainResources,
          budget,
        },
      }),
      methodIds,
    };
  }
  fail(path);
}

export async function createExceptionReplanDecisionInput(options = {}) {
  const { snapshot, registry, failure, candidates, completion,
    activePath = snapshot?.run?.activePath ?? [], attemptedCandidateIds = [],
    forbiddenRetryConditions = DEFAULT_FORBIDDEN_RETRIES,
    trigger = 'verified_exception_requires_revision', safety = options.safetyRules,
    details = options.optionalDetails } = options;
  const budget = originalBudget(snapshot);
  if (!Array.isArray(candidates) || candidates.length === 0) fail('$.candidates', 'invalid_candidate');
  const stageId = identifier(options.stageId ?? snapshot.run.stageId, '$.stageId');
  const root = snapshot.nodes?.find?.(node => node.parentId === null);
  const completionValue = completion ?? options.completion ?? root?.completion;
  condition(completionValue, '$.completion');
  const sourceConstraintsValue = sourceConstraints(options.sourceConstraints ?? [], '$.sourceConstraints');
  const normalized = candidates.map((entry, index) => exceptionCandidate(entry, index, {
    stageId, completion: completionValue, budget, sourceConstraintsValue, registry,
  }));
  const ids = normalized.map(entry => entry.candidate.id);
  if (new Set(ids).size !== ids.length) fail('$.candidates', 'invalid_candidate');
  return {
    achievementId: snapshot.run.achievementId,
    stageId,
    trigger: identifier(trigger, '$.trigger'),
    completion: clone(completionValue),
    sourceConstraints: sourceConstraintsValue,
    safetyRules: safetyRules(safety, '$.safetyRules'),
    candidates: normalized,
    projection: {
      stage: null,
      exception: {
        activePath: strings(activePath, '$.activePath'),
        failure: text(failure, '$.failure'),
        attemptedCandidateIds: strings(attemptedCandidateIds, '$.attemptedCandidateIds'),
        forbiddenRetryConditions: (() => {
          if (!Array.isArray(forbiddenRetryConditions) || forbiddenRetryConditions.length === 0
            || forbiddenRetryConditions.some(entry => typeof entry !== 'string'
              || !entry.trim() || entry.length > 4096)) fail('$.forbiddenRetryConditions');
          return [...forbiddenRetryConditions];
        })(),
      },
      macro: null,
    },
    optionalDetails: optionalDetails(details, '$.optionalDetails'),
  };
}

export async function createDecisionInput(kind, options = {}) {
  if (kind === 'stage_plan') return createStagePlanDecisionInput(options);
  if (kind === 'goal_reselect') return createGoalReselectDecisionInput(options);
  if (kind === 'exception_replan') return createExceptionReplanDecisionInput(options);
  fail('$.kind');
}

export const buildStagePlanDecisionInput = createStagePlanDecisionInput;
export const buildGoalReselectDecisionInput = createGoalReselectDecisionInput;
export const buildExceptionReplanDecisionInput = createExceptionReplanDecisionInput;
export const createMacroGoalDecisionInput = createGoalReselectDecisionInput;
export const buildMacroGoalDecisionInput = createGoalReselectDecisionInput;

export const DECISION_INPUT_PROTOCOL_VERSION = PROTOCOL_VERSION;
export const DECISION_INPUT_SAFETY_RULES = DEFAULT_SAFETY_RULES;
