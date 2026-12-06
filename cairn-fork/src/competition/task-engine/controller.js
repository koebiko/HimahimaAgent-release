import path from 'node:path';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { openTaskRuntime, restoreTaskRuntime } from './runtime/index.js';
import { createMethodRegistry } from './registry/index.js';
import { createExecutionBoundary } from './execution-boundary.js';
import { createContextCompiler } from './context/index.js';
import { createDecisionCoordinator, DECISION_PROMPT_VERSION } from './decision/index.js';
import { createGoalScheduler } from './scheduler/index.js';
import { createConfirmationLedger } from './confirmations/index.js';
import { createRunMetrics } from './metrics/index.js';
import * as catalog from '../achievement-catalog/index.js';
import { createTaskFacts, readTaskFacts } from './facts.js';
import { createBoundedClient } from './executor.js';
import { taskGoalSatisfied } from './resolver.js';
import { createResourcePlanner } from './planning-state.js';
import { createRecoveryPolicy } from './recovery-policy.js';
import { discoverSafeReplanRoutes } from './replan.js';
import { evaluateCondition } from './ledger/index.js';
import { validateProtocol } from './protocol/index.js';
import { registerResourceLeaf } from './bridge/resource-backend.js';
import { compileLegacyPlan } from './bridge/plan.js';
import { publicFactsToLedgerChanges, bindReceiptToCommit } from './bridge/observations.js';
import { fromResourceId, toResourceId } from './bridge/ids.js';
import { proveNoEffect, proveBlockedCollection, evaluateKillEffect } from './bridge/reconciliation.js';
import { createStagePlanDecisionInput, createGoalReselectDecisionInput } from './bridge/decision-inputs.js';
import { reserveLeafInputs, releaseKnownConsumedReservations, publicFurnaceWindowToInProcess } from './bridge/resource-ledger.js';
import { classifyExecutionFailure, recoverResourceOperation } from './recovery/index.js';
import { ACQUISITION_SOURCES, RECIPES, SMELTING_RULES, KILL_SOURCES,
  probabilisticDropBudget } from './catalog.js';
import { runResourceRoute } from './routes/index.js';
import { nextExplorationStep, recordExplorationStep } from './exploration.js';
import { isSurvivalRecoveryNeeded, recoverFromSubmersion } from '../survival-recovery.js';
import { recoverTerrain } from '../terrain-recovery.js';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const clone = value => structuredClone(value);
const fail = code => Object.assign(new Error(code), { code });
// The competition server reports null when its action lock is free.
const idle = facts => facts.status?.ready === true
  && (facts.status.busy === null || facts.status.busy === false);
const pointInRegion = (point, region) => Array.isArray(point) && point.length === 3
  && point.every((value, index) => value >= region.min[index] && value <= region.max[index]);
const capabilities = ['discover', 'navigate', 'deploy', 'collect', 'craft', 'smelt', 'kill_collect']
  .map(kind => `resource:${kind}`);
// Contract §3.2 (kill-collect-mine-design-2026-11-19): bounded reconciliation ends
// in a terminal lost close. RECONCILE_MAX_ATTEMPTS mirrors the recovery-policy
// maxReconcileRounds default (3) and caps overrides; RECONCILE_LOST_WINDOW_MS is
// the outer wall-clock cap (vanilla dropped items despawn after 5 minutes). The
// policy's own maxReconcileMs (default 10s) is stricter and its quarantine also
// routes into the lost close; existing quarantine behaviour is preserved.
const RECONCILE_MAX_ATTEMPTS = 3;
const RECONCILE_LOST_WINDOW_MS = 300000;
// Compatibility field for the decision protocol: observation readiness, not a
// prediction of danger from motion, water, injury or nearby entities.
const safe = facts => Boolean(facts.status?.ready === true && facts.status.alive === true
  && facts.inventory !== null && facts.position);
const DEFAULT_CONTEXT_POLICY = Object.freeze({ maxInputTokens: 1500, hardMaxInputTokens: 4096,
  maxInputBytes: 6000, hardMaxInputBytes: 16384, modelContextTokens: 32768,
  reservedOutputTokens: 256, templateMarginTokens: 512, maxPackingPasses: 8,
  maxDependencyDepth: 16, maxRelatedNodes: 256, maxFacts: 512 });

/** Generic resource-stage entry. Benchmark task IDs and judge state never enter this module.
 * All side effects use M6 + M7; M2 owns plan state, receipts and module snapshots.
 */
export async function runAchievementController(options = {}) {
  const { client, directory, scope, versions, signal, now = Date.now, trace = async () => {},
    model, countMessages = messages => Buffer.byteLength(JSON.stringify(messages), 'utf8'),
    contextPolicy: requestedContextPolicy, limits = {} } = options;
  const contextPolicy = { ...DEFAULT_CONTEXT_POLICY, ...requestedContextPolicy };
  const tasks = clone(options.tasks ?? [options.task]);
  if (!client || !directory || !scope || !versions || !tasks.length || tasks.some(task => !task?.goal || !task.target)) {
    throw fail('controller_options_required');
  }
  tasks.forEach(task => validateProtocol('AchievementSpec', task.goal));
  const external = tasks.every(task => task.external === true);
  if (!external && tasks.some(task => task.external === true)) throw fail('mixed_external_and_scored_goals');
  // Contract §2.1/§2.2: passive-mob observations are only requested when a
  // goal closure (including smelt/craft dependency inputs) can resolve through
  // a kill drop. Otherwise every observation cycle would spend an extra
  // get_entities call for mobs the goal can never use.
  const killClosureHits = () => {
    const seeds = tasks.flatMap(entry => [entry.target?.item,
      ...Object.keys(entry.requirements ?? {})]).map(fromResourceId).filter(Boolean);
    const seen = new Set(), queue = [...seeds];
    while (queue.length) {
      const item = queue.pop();
      if (!item || seen.has(item)) continue;
      seen.add(item);
      if (KILL_SOURCES[item]) return true;
      for (const recipe of RECIPES[item] ?? []) {
        for (const ingredient of Object.keys(recipe.inputs ?? {})) queue.push(ingredient);
      }
      const smelt = SMELTING_RULES[item];
      if (smelt) for (const source of smelt.inputSources ?? []) queue.push(source.item);
    }
    return false;
  };
  const killEntityQuery = () => killClosureHits()
    ? { getEntities: [{ radius: 16, types: ['animal'] }] } : {};
  let taskIndex = 0, task = tasks[0], runtime, rawFacts, scheduler, confirmations;
  let active = null, lastResult = null, lastChanges = null, lastPrepared = null, decisionInput = null;
  let lastDecisionEvidenceFingerprint = null;
  let registeredObservation = null;
  let operationContext = null;
  const modelOperations = [];
  const trackedInventorySubjects = new Set(tasks.map(entry => entry.target.item));
  const selectedRoutes = new Map();
  const reconciliationProofs = new Map();
  const nodeStates = new Map(), excludedCandidates = new Set();
  // Contract §1.2.4: total dispatch attempts per probabilistic collect_mine goal
  // (keyed by kind + goal item, aggregated across re-planned sources).
  const probabilisticAttempts = new Map();
  const metrics = createRunMetrics({ now, provenance: { ...versions, scope },
    policy: { contextPolicy, tokenCounting: options.tokenizerId ?? 'utf8-bytes-conservative-bound/v1',
      processingWait: 'Not independently instrumented inside skill RPCs; included in execute.' } });
  let metricSequence = 0;
  const measured = async (phase, work, inputTokens = null) => {
    const id = `phase:${++metricSequence}`; metrics.start({ id, phase, inputTokens });
    try { const value = await work(); metrics.finish({ id }); return value; }
    catch (error) { metrics.finish({ id, outcome: error.code ?? 'error' }); throw error; }
  };
  const emit = async (type, fields = {}) => trace(type, { at: now(), ...fields });
  const inventoryCounts = raw => Array.isArray(raw?.items)
    ? Object.fromEntries(raw.items.filter(entry => typeof entry?.name === 'string'
      && Number.isSafeInteger(entry.count) && entry.count > 0)
      .map(entry => [fromResourceId(entry.name), entry.count]))
    : raw && typeof raw === 'object' && !Array.isArray(raw)
      ? Object.fromEntries(Object.entries(raw).filter(([, count]) => Number.isSafeInteger(count) && count >= 0)
        .map(([item, count]) => [fromResourceId(item), count])) : {};
  const stageId = entry => entry.stageId ?? `stage:${hash([entry.goal.id, entry.target, entry.requirements]).slice(0, 40)}`;
  try {
    const restoring = existsSync(path.join(directory, 'events.jsonl'));
    runtime = restoring ? restoreTaskRuntime({ directory, scope, versions, now })
      : openTaskRuntime({ directory, scope, versions, achievementId: task.goal.id,
        stageId: stageId(task), budget: options.budget, now });
    const initial = runtime.snapshot();
    taskIndex = tasks.findIndex(entry => entry.goal.id === initial.run.achievementId && stageId(entry) === initial.run.stageId);
    if (taskIndex < 0) throw fail('restore_task_contract_mismatch');
    task = tasks[taskIndex];
    const saved = initial.moduleStates['controller:state']?.value;
    if (saved && saved.taskContractHash !== hash(tasks)) throw fail('restore_task_contract_mismatch');
    rawFacts = saved?.rawFacts ? clone(saved.rawFacts) : createTaskFacts({ now });
    operationContext = saved?.operationContext ? clone(saved.operationContext) : null;
    modelOperations.push(...(saved?.modelOperations ?? []));
    for (const entry of saved?.nodeStates ?? []) nodeStates.set(...entry);
    for (const entry of saved?.excludedCandidates ?? []) excludedCandidates.add(entry);
    for (const [attemptKey, attemptCount] of saved?.probabilisticAttempts ?? []) probabilisticAttempts.set(attemptKey, attemptCount);
    for (const entry of saved?.selectedRoutes ?? []) selectedRoutes.set(...entry);
    const explorationVisits = new Map(saved?.explorationVisits ?? []);
    const exploration = saved?.exploration ?? {};
    const planners = new Map();
    const plannerSnapshots = saved?.planners ?? {};
    let recoveryPolicy = createRecoveryPolicy({ snapshot: saved?.recoveryPolicy, now, policy: options.recoveryPolicy });
    const runStartedAt = saved?.runStartedAt ?? now();
    const deadlineAt = Math.min(initial.run.budget.runDeadlineAt, initial.run.budget.deadlineAt);
    const bounded = createBoundedClient(client, { signal, deadlineAt, now });
    const executionViews = Object.fromEntries(tasks.map(entry => [entry.goal.id, {
      contentStatus: entry.goal.contentStatus, eligibility: entry.goal.eligibility,
      eligibilityEvidenceIds: entry.goal.eligibilityEvidenceIds, requiredCapabilities: entry.goal.requiredCapabilities,
      resourceConflicts: [], resourceConflictsVerified: true,
    }]));
    scheduler = createGoalScheduler({ goals: tasks.map(entry => ({ spec: entry.goal,
      ruleMetadata: { macroGroup: entry.macroGroup ?? null,
        ...(entry.investmentLimitMs === undefined ? {} : { investmentLimitMs: entry.investmentLimitMs }) } })), executionViews, capabilities,
      runDeadlineAt: initial.run.budget.runDeadlineAt,
      maxInvestmentMs: options.maxInvestmentMs ?? Math.max(1, initial.run.budget.runDeadlineAt - runStartedAt),
      ...(saved?.scheduler ? { snapshot: saved.scheduler } : {}), now });
    confirmations = createConfirmationLedger({ scope, runStartedAt, runDeadlineAt: initial.run.budget.runDeadlineAt,
      lookupAchievement: id => catalog.getAchievement(id) ?? tasks.find(entry => entry.goal.id === id)?.goal ?? null,
      lookupRuleMetadata: id => catalog.getRuleMetadata(id), snapshot: saved?.confirmations,
      resolveEligibility: ({ achievement }) => achievement?.eligibility === 'eligible'
        ? { status: 'eligible', evidenceIds: achievement.eligibilityEvidenceIds } : { status: 'unknown', evidenceIds: [] } });
    const registry = options.registry ?? createMethodRegistry();
    if (['getMethod', 'checkSupport', 'resolve', 'dispatch'].some(name => typeof registry[name] !== 'function')) {
      throw fail('invalid_method_registry');
    }
    const moduleUpdate = () => ({ moduleId: 'controller:state', version: '1',
        expectedEventSequence: runtime.snapshot().run.eventSequence,
        value: { taskContractHash: hash(tasks), runStartedAt, rawFacts,
          budgetAccounting: 'production-attempts/v2',
          activityCounts: { observations: rawFacts?.observations?.length ?? 0,
            movements: (exploration.segments ?? 0) + modelOperations.filter(entry => entry.leaf.kind === 'navigate').length,
            production: runtime.snapshot().run.budget.attemptsUsed,
            model: runtime.snapshot().run.budget.modelCallsUsed },
          operationContext, modelOperations,
          planners: Object.fromEntries([...planners].map(([id, planner]) => [id, planner.snapshot()])),
          recoveryPolicy: recoveryPolicy.snapshot(),
          selectedRoutes: [...selectedRoutes], explorationVisits: [...explorationVisits], exploration,
          nodeStates: [...nodeStates], excludedCandidates: [...excludedCandidates],
          probabilisticAttempts: [...probabilisticAttempts],
          scheduler: scheduler.snapshot(), confirmations: confirmations.snapshot() } });
    const persist = () => runtime.commitModuleState(moduleUpdate());
    const bindIds = () => Object.fromEntries((task.sourceConstraints ?? []).map(constraint =>
      [fromResourceId(constraint.facilityType), constraint.bindingId]));
    const synchronizeBindings = () => {
      const state = runtime.snapshot();
      rawFacts.facilities = rawFacts.facilities.map(facility => {
        const matched = state.ledger.facts.find(fact => fact.kind === 'facility'
          && fact.subject === `minecraft:${facility.type}` && fact.location?.dimension === facility.dimension
          && JSON.stringify(fact.location.coordinates) === JSON.stringify(facility.pos));
        return matched ? { ...facility, bindingId: matched.facilityBindingId } : facility;
      });
    };
    const changes = extra => {
      const state = runtime.snapshot();
      return publicFactsToLedgerChanges(rawFacts, { scope, eventSequence: state.run.eventSequence + 1,
        observedAt: now(), previousFacts: state.ledger.facts, previousEvidence: state.ledger.evidence,
        evidenceIds: state.ledger.evidence.map(entry => entry.id), bindingIdsByFacility: bindIds(),
        inventorySubjects: [...trackedInventorySubjects], ...extra });
    };
    const refresh = async (queries = {}, commit = true) => measured('observe', async () => {
      const merged = { ...(killClosureHits() ? { getEvents: [{ limit: 64 }] } : {}), ...queries };
      rawFacts = await recoveryPolicy.observe(async () => {
        const previousCount = rawFacts.observations.length;
        rawFacts = await readTaskFacts(bounded, { previousFacts: rawFacts, signal, now, ...merged });
        return { facts: rawFacts, observations: rawFacts.observations.slice(previousCount) };
      }, value => value.facts.status?.alive === false || value.facts.status?.ready === true
        && value.facts.inventory !== null && value.facts.position
        && value.observations.every(entry => entry.outcome === 'known'), {
        signal, deadlineAt, onRetry: async diagnostic => {
          await emit('observation_retry', diagnostic); persist();
        },
      }).then(value => value.facts);
      if (commit) {
        const history = rawFacts.events; rawFacts.events = [];
        try { runtime.observe(changes()); synchronizeBindings(); } finally { rawFacts.events = history; }
      }
      return rawFacts;
    });
    const pollAdvancements = async () => {
      try {
        const response = await measured('observe', () => bounded.call('advancements', { status: 'all', include_criteria: true }));
        confirmations.ingestAdvancements(response, { scope, evidenceId: `advancements:${hash([scope, response.updated_at, response.packets_received]).slice(0, 40)}` });
      } catch (error) {
        confirmations.ingestAdvancements({ ready: false }, { scope });
        await emit('advancements_unknown', { code: error.code ?? 'observation_error' });
      }
    };
    const register = leaf => {
      const binding = registerResourceLeaf(registry, { leaf, client: bounded, readFacts: () => rawFacts,
      now, executeOptions: {
        sleepFn: (ms, sleepSignal) => measured('processing_wait', () => delay(ms, undefined, { signal: sleepSignal })),
        onProcessingCheckpoint: async checkpoint => {
          rawFacts = checkpoint.facts;
          if (operationContext) operationContext.processingCheckpoint = JSON.parse(JSON.stringify(checkpoint));
          const state = runtime.snapshot(), sequence = state.run.eventSequence + 1;
          const intent = state.operations.find(entry => entry.id === active?.id);
          const node = state.nodes.find(entry => entry.id === intent?.nodeId);
          if (checkpoint.window?.sections && intent && node) {
            const publicChanges = changes({ observedAfter: intent.requestedAt });
            const transitions = publicChanges.facts.filter(entry => entry.kind === 'inventory').map(afterFact => ({
              beforeFact: state.ledger.facts.find(entry => entry.id === afterFact.id), afterFact,
            })).filter(entry => entry.beforeFact);
            const processing = publicFurnaceWindowToInProcess(state, {
              leaf: { ...operationContext.leaf, methodId: node.methodId }, node, operation: intent,
              window: checkpoint.window, windowEventId: `window:${intent.id}:${sequence}`,
              observedAt: checkpoint.observedAt, sequence, now: now(),
              inventoryTransitions: transitions, evidence: publicChanges.evidence,
            });
            if (processing.status === 'ready') runtime.observe(processing.changes);
            else await emit('processing_unknown', { operationId: intent.id, reason: processing.reason });
          }
          persist();
        },
      }, onResult: result => { rawFacts = result.facts; lastResult = result; } });
      if (leaf.kind === 'craft' && !leaf.inputs) leaf.inputs = Object.fromEntries(registry.getMethod(binding.methodId).inputs
        .filter(input => input.consumed).map(input => [fromResourceId(input.item), input.quantity * leaf.count]));
      const method = registry.getMethod(binding.methodId);
      for (const resource of [...method.inputs, ...method.outputs]) trackedInventorySubjects.add(resource.item);
      return binding;
    };
    const publicState = async () => {
      await refresh({ ...killEntityQuery() }, active === null);
      while (!safe(rawFacts) && rawFacts.status?.alive !== false && !signal?.aborted && now() < deadlineAt) {
        await delay(Math.min(250, Math.max(1, deadlineAt - now())), undefined, { signal });
        await refresh({ ...killEntityQuery() }, active === null);
      }
      const state = runtime.snapshot();
      return { alive: rawFacts.status?.alive, safe: safe(rawFacts), idle: idle(rawFacts), stopped: state.stopped || state.paused,
        reconcileRequired: state.run.reconcileOperationIds.length > 0,
        budget: state.run.budget, planRevision: state.run.planRevision, factRevision: state.run.factRevision,
        eventSequence: state.run.eventSequence,
        semanticKey: lastPrepared?.audit.semanticKey ?? `state:${state.run.planRevision}` };
    };
    const refreshDecisionEvidence = async (prepared, observedAfter, { validate = true } = {}) => {
      const context = prepared?.context;
      const facilityTypes = new Set((context?.constraints?.sourceConstraints ?? [])
        .map(entry => fromResourceId(entry.facilityType)));
      for (const taskRoute of task.routes ?? []) for (const leaf of taskRoute.leaves ?? []) {
        if (leaf.facility?.type) facilityTypes.add(fromResourceId(leaf.facility.type));
      }
      const facilityPositions = rawFacts.facilities.filter(entry => facilityTypes.has(entry.type))
        .map(entry => ({ pos: [...entry.pos], dimension: entry.dimension }));
      const resourceItems = new Set([fromResourceId(task.target.item),
        ...Object.keys(task.requirements ?? {}).map(fromResourceId)]);
      const sourceTypes = [...new Set([...resourceItems].flatMap(item =>
        (ACQUISITION_SOURCES[item] ?? []).map(source => source.block)))];
      const sourcePositions = rawFacts.knownSources.filter(source => sourceTypes.includes(source.block))
        .map(source => ({ pos: [...source.pos], dimension: source.dimension }));
      const getBlocks = [...facilityPositions, ...sourcePositions].filter((entry, index, all) =>
        all.findIndex(candidate => candidate.dimension === entry.dimension
          && JSON.stringify(candidate.pos) === JSON.stringify(entry.pos)) === index);
      await refresh({ getBlocks,
        ...(facilityTypes.size || sourceTypes.length ? { findBlocks: [{
          types: [...new Set([...facilityTypes, ...sourceTypes])], radius: 16, limit: 64,
        }] } : {}),
        ...killEntityQuery() });
      const smeltFacility = operationContext?.leaf?.kind === 'smelt' ? operationContext.leaf.facility
        : task.routes?.flatMap(route => route.leaves ?? []).find(leaf => leaf.kind === 'smelt')?.facility;
      let furnaceState = null;
      if (smeltFacility && rawFacts.position?.dimension === smeltFacility.dimension) {
        const window = await bounded.call('window/view', { target: { pos: smeltFacility.pos } });
        furnaceState = { window: window?.window ?? null, sections: window?.sections ?? null, info: window?.info ?? null };
        await emit('decision_reobservation', { observedAfter, query: 'window/view',
          facility: { type: smeltFacility.type, dimension: smeltFacility.dimension, pos: smeltFacility.pos },
          outcome: window?.window === smeltFacility.type ? 'known' : 'unknown' });
      }
      const evidenceFingerprint = hash({ facilities: rawFacts.facilities.filter(entry => facilityTypes.has(entry.type))
          .map(entry => [entry.type, entry.dimension, entry.pos, entry.sourceEventId]).sort(),
        sources: rawFacts.knownSources.filter(entry => sourceTypes.includes(entry.block))
          .map(entry => [entry.block, entry.dimension, entry.pos, entry.status ?? 'available']).sort(),
        sourceChecks: rawFacts.blockObservations.filter(entry => sourceTypes.includes(entry.name)
          || facilityTypes.has(entry.name)).map(entry => [entry.name, entry.dimension, entry.pos]).sort(),
        inProcess: runtime.snapshot().ledger.facts.filter(entry => entry.kind === 'in_process'
          && (sourceTypes.includes(fromResourceId(entry.subject)) || facilityTypes.has(fromResourceId(entry.subject))))
          .map(entry => [entry.subject, entry.quantity, entry.knowledge, entry.facilityBindingId]).sort(),
        furnaceState });
      const fresh = validate ? await compiler.validateFreshness(prepared, { observedAfter }) : { status: 'valid' };
      if (observedAfter !== undefined && lastDecisionEvidenceFingerprint
        && evidenceFingerprint !== lastDecisionEvidenceFingerprint) {
        return { status: 'stale', reason: 'live_resource_changed', evidenceFingerprint };
      }
      return { ...fresh, evidenceFingerprint };
    };
    const boundary = createExecutionBoundary({ laneKey: `resource-controller:${hash(scope)}`, now,
      apiTimeoutMs: Math.max(1, deadlineAt - now()),
      readState: publicState,
      persistIntent: intent => {
        operationContext.beforeInventory = clone(rawFacts.inventory);
        operationContext.beforeInventoryEventId = rawFacts.inventoryObservations.at(-1)?.eventId ?? null;
        runtime.begin({ ...intent, eventSequence: runtime.snapshot().run.eventSequence + 1 }, [moduleUpdate()]);
        active = intent;
      },
      perform: (intent, control) => measured('execute', async () => {
        let receipt = await registry.dispatch({ intent, ...pendingBinding,
          inventory: Object.fromEntries(Object.entries(rawFacts.inventory ?? {}).map(([item, count]) => [toResourceId(item), count])),
          signal: control.signal, deadlineAt: control.deadlineAt });
        registeredObservation = null;
        if (pendingBinding?.registered) {
          const observedFacts = await readTaskFacts(bounded, { previousFacts: rawFacts, signal, now });
          const observation = observedFacts.inventoryObservations.at(-1);
          let probe = null;
          try {
            if (options.observeRegisteredEffect) probe = await options.observeRegisteredEffect({ methodId: intent.methodId,
              intent: clone(intent), inventory: clone(observedFacts.inventory), observation: observation ? clone(observation) : null });
          } catch { /* Public inventory below remains the source of execution proof. */ }
          const required = operationContext?.leaf.registeredMethod?.outputs ?? [];
          const completionOutputs = operationContext?.leaf.registeredMethod?.completionOutputs ?? [];
          const requiredCounts = inventoryCounts(rawFacts.inventory);
          const observedCounts = inventoryCounts(observedFacts.inventory);
          const outputVerified = observation?.outcome === 'known' && observedFacts.inventory !== null
            && (!probe || probe.query === 'inventory' && probe.outcome === 'known')
            && required.length > 0 && required.every(output => {
              const expected = completionOutputs.find(entry => entry.item === output.item)?.quantity
                ?? (requiredCounts[fromResourceId(output.item)] ?? 0) + output.quantity;
              return (observedCounts[fromResourceId(output.item)] ?? 0) >= expected;
            });
          rawFacts = observedFacts;
          registeredObservation = { query: 'inventory', outcome: observation?.outcome === 'known' ? 'known' : 'unknown',
            outputVerified, eventId: observation?.eventId ?? null };
          if (registeredObservation.eventId) receipt = { ...receipt, evidenceIds: [registeredObservation.eventId] };
          if (!outputVerified) {
            receipt = { ...receipt, status: 'failed', recovery: 'retry_allowed',
              error: { code: 'registered_output_unverified', category: 'observation',
                message: 'Registered method output was not confirmed by a fresh public inventory observation.' } };
          }
        }
        return receipt;
      }),
      verifyEffect: intent => {
        if (reconciliationProofs.has(intent.id)) return { known: true, satisfied: false,
          evidenceIds: reconciliationProofs.get(intent.id) };
        if (operationContext?.leaf?.kind === 'kill') {
          return evaluateKillEffect({ facts: rawFacts, leaf: operationContext.leaf,
            beforeInventory: operationContext.beforeInventory, beforeEventSeq: operationContext.beforeEventSeq });
        }
        if (operationContext?.leaf.registeredMethod) {
          const inventoryObservation = rawFacts.inventoryObservations.at(-1);
          const publicObservation = inventoryObservation && rawFacts.observations.find(entry =>
            entry.eventId === inventoryObservation.eventId && entry.query === 'inventory');
          const registered = operationContext.leaf.registeredMethod;
          const beforeCounts = inventoryCounts(operationContext.beforeInventory);
          const afterCounts = inventoryCounts(rawFacts.inventory);
          const outputsVerified = publicObservation?.outcome === 'known'
            && publicObservation.startedAt >= operationContext.startedAt && rawFacts.inventory !== null
            && registered.outputs.length > 0 && registered.outputs.every(output => {
              const expected = registered.completionOutputs?.find(entry => entry.item === output.item)?.quantity
                ?? (beforeCounts[fromResourceId(output.item)] ?? 0) + output.quantity;
              return (afterCounts[fromResourceId(output.item)] ?? 0) >= expected;
            });
          registeredObservation = { query: 'inventory', outcome: publicObservation?.outcome ?? 'unknown',
            outputVerified: outputsVerified, eventId: inventoryObservation?.eventId ?? null };
        }
        const state = runtime.snapshot(), node = state.nodes.find(entry => entry.id === intent.nodeId);
        lastChanges = changes({ operationId: intent.id, nodeId: intent.nodeId,
          completion: node.completion, executionResult: lastResult, executionLeaf: operationContext?.leaf,
          observedAfter: operationContext?.leaf.registeredMethod ? undefined : intent.requestedAt });
        const hypothetical = { ...state.ledger, facts: [...state.ledger.facts.filter(fact =>
          !lastChanges.facts.some(next => next.id === fact.id)), ...lastChanges.facts] };
        const effect = evaluateCondition(hypothetical, node.completion, node.id, now());
        const registeredObservationKnown = !operationContext?.leaf.registeredMethod
          || (registeredObservation?.query === 'inventory' && registeredObservation?.outcome === 'known');
        const executionKnown = operationContext?.leaf.registeredMethod
          ? registeredObservation?.outputVerified === true : lastResult?.ok === true || lastResult?.status !== 'unknown';
        return { known: registeredObservationKnown && executionKnown,
          satisfied: effect.satisfied, evidenceIds: effect.evidenceIds.length ? effect.evidenceIds
            : [...new Set(lastChanges.evidence.map(entry => entry.id))] };
      },
      stop: control => bounded.call('stop', {}, control),
      restoreUnresolved: initial.operations.filter(intent => initial.run.reconcileOperationIds.includes(intent.id)),
      restoreSettled: initial.reconciliations.map(entry => ({ ...entry,
        intent: initial.operations.find(intent => intent.id === entry.operationId) })),
    });
    // Intent objects are immutable wire values; keep backend bindings outside them.
    let pendingBinding = null;
    const originalExecute = boundary.execute;
    const dispatch = async (leaf, node, binding) => {
      const state = runtime.snapshot(), startedAt = now();
      const allocation = scheduler.snapshot();
      const goalCap = allocation.goals.find(entry => entry.id === task.goal.id)?.investmentLimitMs;
      const remaining = Math.min(allocation.maxInvestmentMs - allocation.investmentUsedMs,
        goalCap === null || goalCap === undefined ? Infinity : goalCap - allocation.investmentByGoalMs[task.goal.id],
        deadlineAt - startedAt);
      if (remaining <= 0) throw fail('investment_cap');
      const intent = { schemaVersion: '1.0.0', id: `operation:${hash([scope.runId, state.run.eventSequence, node.id]).slice(0, 40)}`,
        scope, eventSequence: state.run.eventSequence + 1, nodeId: node.id, methodId: node.methodId,
        planRevision: state.run.planRevision, budget: node.budget, requestedAt: startedAt };
      pendingBinding = binding; lastChanges = null; lastResult = null;
      operationContext = { operationId: intent.id, leaf: JSON.parse(JSON.stringify(leaf)),
        beforeInventory: clone(rawFacts.inventory), startedAt,
        beforeEventSeq: rawFacts.serverEvents?.length
          ? Math.max(...rawFacts.serverEvents.map(entry => entry.seq)) : null };
      if (leaf.kind === 'smelt' && leaf.facility) {
        operationContext.beforeFurnace = await bounded.call('window/view', { target: { pos: leaf.facility.pos } });
        operationContext.beforeFurnaceObservedAt = now();
      }
      const receipt = await originalExecute({ intent, deadlineAt: Math.min(deadlineAt, startedAt + remaining), signal });
      // Boundary-generated failures may have no persisted intent (pre-dispatch gate).
      if (runtime.snapshot().operations.some(entry => entry.id === intent.id)) {
        const stateAfter = runtime.snapshot();
        const ledgerChanges = lastChanges ?? changes({ operationId: intent.id, nodeId: node.id });
        const sequence = stateAfter.run.eventSequence + 1;
        for (const field of ['facts', 'evidence', 'reservations']) ledgerChanges[field] = (ledgerChanges[field] ?? [])
          .map(entry => ({ ...entry, eventSequence: sequence }));
        const accepted = [...stateAfter.ledger.evidence, ...ledgerChanges.evidence].map(entry => entry.id);
        const canonical = bindReceiptToCommit(receipt, { nextEventSequence: sequence, scope,
          acceptedEvidenceIds: accepted, evidenceIdMap: ledgerChanges.evidenceIdMap });
        modelOperations.push({ leaf: JSON.parse(JSON.stringify(Object.fromEntries(
          ['kind','item','count','outputCount','source','facility','pos'].filter(key => leaf[key] !== undefined)
            .map(key => [key,leaf[key]])))),
          receipt: { operationId: canonical.operationId, status: canonical.status, error: canonical.error } });
        const reservationLeaf = leaf.registeredMethod ? { ...leaf, inputs: leaf.inputs } : leaf;
        const releases = releaseKnownConsumedReservations(stateAfter, canonical, reservationLeaf, node,
          { evidence: ledgerChanges.evidence, facts: ledgerChanges.facts,
            reservationChanges: ledgerChanges.reservations, sequence, now: now() });
        ledgerChanges.reservations.push(...releases.changes.reservations);
        if (canonical.status === 'success' && canonical.recovery === 'none') {
          for (const held of stateAfter.ledger.reservations.filter(entry => entry.ownerNodeId === node.id && entry.status === 'active')) {
            if (!ledgerChanges.reservations.some(entry => entry.id === held.id)) ledgerChanges.reservations.push({ ...held, status: 'released' });
          }
        }
        if (canonical.status === 'success') nodeStates.set(leaf.key, { status: 'completed' });
        else if (canonical.error?.category === 'game'
          || leaf.registeredMethod && canonical.error?.category === 'observation' && canonical.error.code === 'registered_output_unverified') {
          nodeStates.set(leaf.key, { status: 'blocked', reason: canonical.error.code });
        }
        if (canonical.recovery !== 'reconcile_required') operationContext = null;
        const endedAt = now();
        if (!external && endedAt > startedAt) scheduler.recordElapsedInvestment({ goalId: task.goal.id, startedAt, endedAt });
        runtime.receive(canonical, ledgerChanges, [moduleUpdate()]);
      }
      active = null; pendingBinding = null;
      persist();
      await emit('task_operation', { intent, receipt, backendResult: lastResult ? { ok: lastResult.ok, reason: lastResult.reason } : null });
      return receipt;
    };
    // Contract §1.2.4: record one dispatch attempt for a probabilistic collect_mine
    // goal and report whether its per-goal attempt budget is exhausted. The key is
    // stable across re-planned source candidates (kind + goal item); deterministic
    // collect leaves return null and keep the existing retry policy unchanged.
    const noteProbabilisticAttempt = leaf => {
      const budget = leaf.kind === 'collect' ? probabilisticDropBudget(leaf.item) : null;
      if (budget === null) return null;
      // Stable across re-planned source candidates: methodId embeds the candidate
      // fingerprint, so the budget is keyed by kind + goal item only.
      const key = hash([leaf.kind, leaf.item]);
      const attempts = (probabilisticAttempts.get(key) ?? 0) + 1;
      probabilisticAttempts.set(key, attempts);
      return { attempts, budget, exhausted: attempts > budget };
    };
    const settleOperation = async ({ intent, node, outcome, proof, blockedReason = null }) => {
      const operationId = intent.id;
      reconciliationProofs.set(operationId, proof.evidenceIds);
      active = intent;
      let prepared;
      try { prepared = await boundary.reconcile({ operationId, deadlineAt, deferCommit: true }); }
      finally { active = null; }
      if (prepared.recovery === 'reconcile_required' || prepared.status === 'unknown') return false;
      const nextNodes = new Map(nodeStates), nextExcluded = new Set(excludedCandidates);
      const leaf = operationContext.leaf;
      const nextPolicy = createRecoveryPolicy({ snapshot: recoveryPolicy.snapshot(), now, policy: options.recoveryPolicy });
      const retryAllowed = outcome !== 'no_effect' || nextPolicy.localRetry(hash([leaf.key, operationContext.beforeInventory]));
      const attempt = outcome !== 'completed' ? noteProbabilisticAttempt(leaf) : null;
      const budgetExhausted = Boolean(attempt?.exhausted);
      const budgetReason = 'collect_drop_budget_exhausted';
      if (outcome === 'blocked') {
        nextNodes.set(leaf.key, { status: 'blocked', reason: budgetExhausted ? budgetReason : (blockedReason ?? 'residual_not_recovered') });
        const source = leaf.source;
        if (source) nextExcluded.add(JSON.stringify([leaf.item, leaf.methodId ?? null, source.dimension, source.pos]));
      } else if (!retryAllowed) {
        nextNodes.set(leaf.key, { status: 'blocked', reason: budgetExhausted ? budgetReason : 'local_retry_exhausted' });
        const source = leaf.source ?? leaf.facility;
        if (source) nextExcluded.add(JSON.stringify([leaf.item, leaf.methodId ?? null, source.dimension, source.pos]));
      } else if (budgetExhausted) {
        nextNodes.set(leaf.key, { status: 'blocked', reason: budgetReason });
        const source = leaf.source ?? leaf.facility;
        if (source) nextExcluded.add(JSON.stringify([leaf.item, leaf.methodId ?? null, source.dimension, source.pos]));
      } else nextNodes.delete(leaf.key);
      const update = moduleUpdate();
      update.value = { ...update.value, operationContext: null, nodeStates: [...nextNodes],
        excludedCandidates: [...nextExcluded], recoveryPolicy: nextPolicy.snapshot(),
        probabilisticAttempts: [...probabilisticAttempts] };
      const held = runtime.snapshot().ledger.reservations.filter(entry => entry.ownerNodeId === node.id && entry.status === 'active');
      const settlement = { ...proof, reservations: [...(proof.reservations ?? []),
        ...held.map(entry => ({ ...entry, status: 'released' }))] };
      runtime.reconcile({ operationId, outcome, evidenceIds: proof.evidenceIds, changes: settlement,
        moduleStateUpdates: [update] });
      nodeStates.clear(); for (const entry of nextNodes) nodeStates.set(...entry);
      excludedCandidates.clear(); for (const entry of nextExcluded) excludedCandidates.add(entry);
      recoveryPolicy = nextPolicy;
      operationContext = null;
      boundary.commitReconciliation({ operationId });
      reconciliationProofs.delete(operationId);
      return true;
    };
    const reconcilePending = async () => measured('recovery', async () => {
      const state = runtime.snapshot();
      for (const operationId of state.run.reconcileOperationIds) {
        const intent = state.operations.find(entry => entry.id === operationId);
        const node = state.nodes.find(entry => entry.operationId === operationId);
        if (!intent || !node || operationContext?.operationId !== operationId) return false;
        operationContext.reconcileStartedAt = now();
        await refresh();
        if (!idle(rawFacts)) {
          try { await bounded.call('stop', {}); }
          catch (error) {
            if (!['request_timeout', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT'].includes(error.code)) throw error;
            await emit('operation_stop_unconfirmed', { operationId, code: error.code });
          }
          await refresh();
        }
        if (!idle(rawFacts)) return false;
        let furnaceView = null;
        if (operationContext.leaf.kind === 'collect' && operationContext.leaf.source) {
          await refresh({ getBlocks: [{ pos: operationContext.leaf.source.pos,
            dimension: operationContext.leaf.source.dimension }] });
          const leaf = operationContext.leaf, source = leaf.source;
          const inventoryBefore = operationContext.beforeInventory?.[leaf.item] ?? 0;
          const inventoryAfter = rawFacts.inventory?.[leaf.item] ?? 0;
          const gained = inventoryAfter - inventoryBefore;
          const expected = leaf.outputCount ?? leaf.count ?? 1;
          const sourceBlock = rawFacts.blockObservations.find(entry => entry.dimension === source.dimension
            && JSON.stringify(entry.pos) === JSON.stringify(source.pos));
          const sourceObservation = sourceBlock && rawFacts.observations.find(entry =>
            entry.eventId === sourceBlock.sourceEventId && entry.query === 'get_block'
            && entry.outcome === 'known' && entry.startedAt >= operationContext.reconcileStartedAt);
          const inventoryObservation = [...rawFacts.inventoryObservations].reverse().find(entry =>
            entry.observedAt >= operationContext.reconcileStartedAt && rawFacts.observations.some(observation =>
              observation.eventId === entry.eventId && observation.outcome === 'known'));
          const inventoryQuery = inventoryObservation && rawFacts.observations.find(entry =>
            entry.eventId === inventoryObservation.eventId && entry.query === 'inventory'
            && entry.startedAt >= operationContext.reconcileStartedAt && entry.outcome === 'known');
          if (gained < expected && sourceBlock?.name !== source.block) {
            await refresh({ getEntities: [{ radius: 6, types: ['item'] }] });
            const residual = rawFacts.knownDrops.filter(entity => Array.isArray(entity.pos)
              && entity.observedAt >= operationContext.reconcileStartedAt
              && Math.hypot(...entity.pos.map((value, index) => value - source.pos[index])) <= 6
              && (!entity.item || fromResourceId(entity.item) === leaf.item));
            const drop = residual[0];
            const observationIds = rawFacts.observations.filter(observation => observation.outcome === 'known'
              && observation.startedAt >= operationContext.reconcileStartedAt).map(observation => observation.eventId);
            const committedPublic = runtime.snapshot().ledger.evidence;
            const recoveryEvidence = observationIds.map(rawId => committedPublic.find(entry => {
              try { return JSON.parse(entry.reference).eventId === rawId; } catch { return false; }
            })?.id).filter(Boolean);
            const observedRecovery = { safe: safe(rawFacts), idle: idle(rawFacts),
              ...(drop ? { drop: { item: leaf.item, quantity: Math.max(1, expected - gained), pos: [...drop.pos],
                evidenceIds: recoveryEvidence } } : {}),
              relevantEvidence: recoveryEvidence, evidenceIds: recoveryEvidence,
              effectKnowledge: 'unknown', noEffect: sourceBlock?.name === source.block,
              noEffectKnown: sourceBlock?.name === source.block && inventoryAfter === inventoryBefore };
            const recovered = await recoverResourceOperation({ directory, scope, operationId,
              failureReason: 'collect_no_inventory_gain', effectKnowledge: 'unknown',
              fingerprint: hash(['collect', leaf.item, source.dimension, source.pos, source.block,
                (runtime.snapshot().nodes.find(entry => entry.operationId === operationId)?.methodId ?? null)]),
              maxLocalAttempts: 1, target: { item: leaf.item, quantity: expected },
              progress: { quantity: Math.max(0, gained), evidenceIds: recoveryEvidence },
              residualEvidenceIds: recoveryEvidence, budget: runtime.snapshot().run.budget,
              observe: async () => observedRecovery,
              pickup: async ({ drop: foundDrop }) => {
                if (!drop) return { status: 'failed', reason: 'drop_not_found' };
                await bounded.call('move_to', { x: foundDrop.pos[0], y: foundDrop.pos[1], z: foundDrop.pos[2], range: 0.5 });
                const beforePickup = rawFacts.inventory?.[leaf.item] ?? 0;
                await refresh();
                const quantity = (rawFacts.inventory?.[leaf.item] ?? 0) - beforePickup;
                const pickupEvidence = rawFacts.observations.filter(entry => entry.query === 'inventory'
                  && entry.outcome === 'known' && entry.startedAt >= operationContext.reconcileStartedAt)
                  .map(entry => runtime.snapshot().ledger.evidence.find(item => {
                    try { return JSON.parse(item.reference).eventId === entry.eventId; } catch { return false; }
                  })?.id).filter(Boolean);
                return quantity > 0 && pickupEvidence.length
                  ? { quantity, evidenceIds: pickupEvidence } : { status: 'failed', reason: 'pickup_unverified' };
              },
              retry: async () => ({ status: 'failed', reason: 'unknown_effect_not_replayed' }),
            });
            await emit('resource_recovery', { operationId, status: recovered.status,
              recovery: recovered.recovery, reason: recovered.reason ?? null,
              failureReason: 'collect_no_inventory_gain', effectKnowledge: 'unknown',
              progress: recovered.progress });
            if (recovered.recovery === 'reconcile_required' || recovered.status === 'blocked') {
              // The source was changed but no verified target yield was recovered.
              // Close as blocked, never as no_effect; retain residual evidence and
              // forbid replay of this exact source while allowing another route.
              if (!sourceObservation || !inventoryQuery || !recoveryEvidence.length) return false;
              const proof = proveBlockedCollection({ context: operationContext, intent, node, facts: rawFacts,
                sequence: runtime.snapshot().run.eventSequence + 1, at: now() });
              if (!proof || !await settleOperation({ intent, node, outcome: 'blocked', proof,
                blockedReason: recovered.reason })) return false;
              await emit('operation_reconciled', { operationId, outcome:'blocked', residualEvidenceIds:recoveryEvidence });
              continue;
            }
            if (recovered.status === 'partial' && recovered.recovery === 'local') {
              const proof = proveBlockedCollection({ context: operationContext, intent, node, facts: rawFacts,
                sequence: runtime.snapshot().run.eventSequence + 1, at: now() });
              if (!proof || !await settleOperation({ intent, node, outcome: 'blocked', proof,
                blockedReason: 'partial_collection_residual' })) return false;
              continue;
            }
            if (!['verified', 'completed'].includes(recovered.status)) return false;
            const allPublicEvidence = runtime.snapshot().ledger.evidence.filter(entry => entry.origin === 'public_api'
              && entry.eventSequence > (runtime.snapshot().receipts.find(receipt => receipt.operationId === operationId)?.eventSequence
                ?? intent.eventSequence)
              && entry.observedAt >= (runtime.snapshot().receipts.find(receipt => receipt.operationId === operationId)?.endedAt
                ?? intent.requestedAt));
            const effectEvidenceIds = [...new Set(allPublicEvidence.map(entry => entry.id))];
            if (!effectEvidenceIds.length) return false;
            const current = runtime.snapshot(), sequence = current.run.eventSequence + 1;
            const eventId = `fact:reconciled-collect:${hash([operationId, sequence]).slice(0, 40)}`;
            const event = { schemaVersion: '1.0.0', id: eventId, scope, eventSequence: sequence,
              kind: 'event', subject: node.completion.subject, eventType: node.completion.eventType,
              knowledge: 'known', quantity: recovered.progress.quantity, ownerId: null,
              location: { dimension: source.dimension, coordinates: [...source.pos] },
              facilityBindingId: null, operationId, evidenceIds: effectEvidenceIds,
              observedAt: now(), expiresAt: null };
            if (!await settleOperation({ intent, node, outcome: 'completed',
              proof: { evidence: [], facts: [event], evidenceIds: effectEvidenceIds } })) return false;
            await emit('operation_reconciled', { operationId, outcome: 'completed', kind: 'collect',
              quantity: recovered.progress.quantity });
            continue;
          }
          if (gained >= expected && sourceBlock && sourceBlock.name !== source.block && sourceObservation && inventoryQuery) {
            const committedPublic = runtime.snapshot().ledger.evidence;
            const publicIdFor = observation => committedPublic.find(entry => {
              try { return JSON.parse(entry.reference).eventId === observation.eventId; } catch { return false; }
            })?.id;
            const effectEvidenceIds = [...new Set([publicIdFor(sourceObservation), publicIdFor(inventoryQuery)].filter(Boolean))];
            if (effectEvidenceIds.length === 2) {
              const current = runtime.snapshot(), sequence = current.run.eventSequence + 1;
              const eventId = `fact:reconciled-collect:${hash([operationId, sequence]).slice(0, 40)}`;
              const event = { schemaVersion: '1.0.0', id: eventId, scope, eventSequence: sequence,
                kind: 'event', subject: node.completion.subject, eventType: node.completion.eventType,
                knowledge: 'known', quantity: gained, ownerId: null,
                location: { dimension: source.dimension, coordinates: [...source.pos] },
                facilityBindingId: null, operationId, evidenceIds: effectEvidenceIds,
                observedAt: now(), expiresAt: null };
              if (!await settleOperation({ intent, node, outcome: 'completed',
                proof: { evidence: [], facts: [event], evidenceIds: effectEvidenceIds } })) return false;
              await emit('operation_reconciled', { operationId, outcome: 'completed', kind: 'collect', quantity: gained });
              continue;
            }
          }
        }
        if (operationContext?.leaf.kind === 'kill') {
          const leaf = operationContext.leaf, target = leaf.target;
          await refresh({ getEntities: [{ radius: 16, types: ['animal'] }] });
          const entityObservation = [...rawFacts.observations].reverse().find(entry =>
            entry.query === 'get_entities' && entry.outcome === 'known'
            && entry.startedAt >= operationContext.reconcileStartedAt);
          // No latest known entity scan → leave the operation quarantined for
          // the next reconcile/budget exhaustion; never infer "target vanished"
          // from a missing observation, and never match stale roster records.
          if (!entityObservation) return false;
          const inventoryObservation = [...rawFacts.inventoryObservations].reverse().find(entry =>
            entry.observedAt >= operationContext.reconcileStartedAt && rawFacts.observations.some(observation =>
              observation.eventId === entry.eventId && observation.outcome === 'known'));
          const inventoryQuery = inventoryObservation && rawFacts.observations.find(entry =>
            entry.eventId === inventoryObservation.eventId && entry.query === 'inventory'
            && entry.startedAt >= operationContext.reconcileStartedAt && entry.outcome === 'known');
          if (!inventoryQuery) return false;
          const freshRecord = entry => !entityObservation || entry.sourceEventId === entityObservation.eventId;
          const targetRecord = target && rawFacts.knownEntities.find(entry =>
            (entry.entityId === target.entityId || entry.name === target.name) && freshRecord(entry));
          const inventoryBefore = operationContext.beforeInventory?.[leaf.item] ?? 0;
          const inventoryAfter = rawFacts.inventory?.[leaf.item] ?? 0;
          const gained = inventoryAfter - inventoryBefore;
          const expected = leaf.outputCount ?? leaf.count ?? 1;
          const pickupMatch = (rawFacts.serverEvents ?? []).some(event => event.type === 'pickup'
            && event.item === leaf.item
            && (operationContext.beforeEventSeq == null || event.seq > operationContext.beforeEventSeq));
          if (!targetRecord && gained >= expected && pickupMatch) {
            const committedPublic = runtime.snapshot().ledger.evidence;
            const publicIdFor = observation => committedPublic.find(entry => {
              try { return JSON.parse(entry.reference).eventId === observation.eventId; } catch { return false; }
            })?.id;
            const effectEvidenceIds = [...new Set([publicIdFor(entityObservation), publicIdFor(inventoryQuery)].filter(Boolean))];
            if (!effectEvidenceIds.length) return false;
            const current = runtime.snapshot(), sequence = current.run.eventSequence + 1;
            const eventId = `fact:reconciled-kill:${hash([operationId, sequence]).slice(0, 40)}`;
            const event = { schemaVersion: '1.0.0', id: eventId, scope, eventSequence: sequence,
              kind: 'event', subject: node.completion.subject, eventType: node.completion.eventType,
              knowledge: 'known', quantity: gained, ownerId: null, location: null, facilityBindingId: null,
              operationId, evidenceIds: effectEvidenceIds, observedAt: now(), expiresAt: null };
            if (!await settleOperation({ intent, node, outcome: 'completed',
              proof: { evidence: [], facts: [event], evidenceIds: effectEvidenceIds } })) return false;
            await emit('operation_reconciled', { operationId, outcome: 'completed', kind: 'kill', quantity: gained });
            continue;
          }
          // Target still alive, or vanished without a matching gain: fall through
          // to proveNoEffect (unchanged stock, no attributed pickup).
        }
        if (operationContext?.leaf.kind === 'smelt') {
          const facility = operationContext.leaf.facility;
          if (!facility || rawFacts.position?.dimension !== facility.dimension) return false;
          furnaceView = await bounded.call('window/view', { target: { pos: facility.pos } });
        }
        const current = runtime.snapshot();
        const proof = proveNoEffect({ context: operationContext, intent, node, facts: rawFacts,
          snapshot: current, sequence: current.run.eventSequence + 1, at: now(), furnaceView });
        if (!proof) { await emit('operation_reconcile_blocked', { operationId, reason: 'public_effect_or_residual_unknown' }); return false; }
        const stockProof = changes({ observedAfter: operationContext.reconcileStartedAt });
        proof.evidence.push(...stockProof.evidence); proof.facts.push(...stockProof.facts);
        proof.evidenceIds.push(...stockProof.evidence.map(entry => entry.id));
        proof.evidenceIds.push(...current.ledger.evidence.filter(entry => entry.origin === 'public_api'
          && entry.eventSequence > intent.eventSequence && entry.observedAt >= operationContext.reconcileStartedAt)
          .map(entry => entry.id));
        const key = operationContext.leaf.key;
        // Clear the backend's pending marker only after the bound empty window
        // proved that no materials remain in the furnace.
        const failedLeaf = operationContext.leaf;
        if (!await settleOperation({ intent, node, outcome: 'no_effect', proof })) return false;
        rawFacts.events = rawFacts.events.filter(entry => !(entry.kind === 'smelt_attempt'
          && entry.status === 'pending' && entry.pos?.every((value, index) => value === failedLeaf.facility?.pos[index])));
        await emit('operation_reconciled', { operationId, outcome: 'no_effect' });
        // Settle the old write before terrain recovery changes inventory/world.
        if (failedLeaf.kind === 'collect') {
          const held = runtime.snapshot().ledger.reservations.filter(entry => entry.ownerNodeId === node.id && entry.status === 'active');
          if (held.length) runtime.reserve(held.map(entry => ({ ...entry, status: 'released' })));
          const source = failedLeaf.source;
          let recovery = await recoverTerrain(bounded, { kind:'pit' }, { signal });
          if (!recovery.recovered && source && /_log$/.test(source.block))
            recovery = await recoverTerrain(bounded, { kind:'leaf_blocked_log', target:source.pos }, { signal });
          await emit('terrain_recovery', { operationId, ...recovery });
          await refresh(source ? { getBlocks:[{pos:source.pos,dimension:source.dimension}] } : {});
          if (recovery.recovered) nodeStates.delete(key);
        }
      }
      return true;
    });
    // Contract §3.2–§3.3: an unknown write that cannot be reconciled within the
    // bounded budget ends in a terminal lost close — durable audit, no guessed
    // effect facts, lane quarantine released, replanning from the last verified
    // snapshot. Audit evidence is the freshest committed public_api trail; the
    // lost outcome relaxes freshness/relevance rules because observation itself
    // is what failed, but it never fabricates effect knowledge.
    const lostAuditEvidence = operationId => {
      const snapshot = runtime.snapshot();
      const receipt = snapshot.receipts.find(entry => entry.operationId === operationId);
      const after = receipt?.eventSequence ?? 0;
      const fresh = snapshot.ledger.evidence.filter(entry => entry.origin === 'public_api' && entry.eventSequence > after);
      const pool = fresh.length ? fresh : snapshot.ledger.evidence.filter(entry => entry.origin === 'public_api');
      const ids = [...new Set([...(receipt?.evidenceIds ?? []), ...pool.map(entry => entry.id)])].slice(-16);
      return ids.length ? ids : snapshot.ledger.evidence.map(entry => entry.id).slice(-16);
    };
    const closeLostOperation = async ({ operationId, reason, reobserve = true }) => {
      const state = runtime.snapshot();
      const intent = state.operations.find(entry => entry.id === operationId);
      const node = state.nodes.find(entry => entry.operationId === operationId);
      if (!intent || !node) return false;
      if (reobserve) {
        try { await refresh(); }
        catch { /* observation unavailable (e.g. death): fall back to committed evidence */ }
      }
      let terminal;
      try {
        terminal = boundary.closeLost({ operationId, reason, evidenceIds: lostAuditEvidence(operationId) });
      } catch (error) {
        await emit('operation_lost_close_failed', { operationId, reason, code: error.code ?? error.message });
        return false;
      }
      const held = runtime.snapshot().ledger.reservations.filter(entry => entry.ownerNodeId === node.id && entry.status === 'active');
      const update = moduleUpdate();
      const contextMatches = operationContext?.operationId === operationId;
      if (contextMatches) {
        const nextNodes = new Map(nodeStates);
        nextNodes.delete(operationContext.leaf.key);
        update.value = { ...update.value, operationContext: null, nodeStates: [...nextNodes] };
      }
      runtime.reconcile({ operationId, outcome: 'lost', lostReason: reason, evidenceIds: terminal.evidenceIds,
        changes: { evidence: [], facts: [], reservations: held.map(entry => ({ ...entry, status: 'released' })) },
        moduleStateUpdates: [update] });
      if (contextMatches) {
        operationContext = null;
        nodeStates.clear(); for (const entry of update.value.nodeStates) nodeStates.set(...entry);
      }
      await emit('operation_lost', { operationId, reason, receiptId: terminal.id,
        recovery: terminal.recovery, evidenceIds: terminal.evidenceIds });
      return true;
    };
    // Bind only when perform runs, after the intent has been durably written.
    // This closure is used below instead of adding non-wire data to an intent.
    const compiler = createContextCompiler({ readSnapshot: () => runtime.snapshot(), registry, countMessages,
      tokenizerId: options.tokenizerId ?? 'utf8-bytes-conservative-bound/v1', policy: contextPolicy, now,
      readDecisionInput: () => ({ ...decisionInput, modelData: {
        ...decisionInput?.modelData,
        mode: external ? 'task' : 'competition',
        taskBrief: task.goal.title,
        currentGoal: task.goal.title,
        rawFacts: clone(rawFacts), operations: clone(modelOperations),
      } }) });
    let selectedRevision = null;
    const coordinator = createDecisionCoordinator({ now, requestTimeoutMs: limits.modelRequestTimeoutMs ?? 30000,
      readState: async () => {
        const state = runtime.snapshot();
        return { alive: rawFacts.status?.alive, safe: safe(rawFacts), idle: idle(rawFacts), stopped: state.stopped || state.paused,
          reconcileRequired: state.run.reconcileOperationIds.length > 0,
          budget: state.run.budget, planRevision: state.run.planRevision, factRevision: state.run.factRevision,
          eventSequence: state.run.eventSequence, semanticKey: lastPrepared?.audit.semanticKey ?? 'initial' };
      },
      prepareDecision: async kind => {
        lastPrepared = await compiler.prepare({ kind, ownerNodeId: runtime.snapshot().nodes.find(node => node.parentId === null).id });
        await emit('decision_context', { audit: lastPrepared.audit, kind }); return lastPrepared;
      },
      consumeModelCall: request => runtime.consumeModelRequest({ ...request,
        nodeId: runtime.snapshot().nodes.find(node => node.parentId === null).id }),
      model: { complete: request => measured('model', async () => {
        if (!model?.complete) throw fail('model_transport_missing');
        const result = await model.complete(request);
        const returnedAt = now();
        const fresh = await refreshDecisionEvidence(lastPrepared, returnedAt);
        if (fresh.status !== 'valid') throw fail(`stale_decision:${fresh.reason}`);
        return result;
      }, lastPrepared?.audit.countingUnit === 'tokens' ? lastPrepared.audit.inputTokens : null) },
      applyDecision: decision => { if (decision.action === 'select') selectedRevision = decision.candidateId; },
    });
    const ensureRoot = () => {
      if (!runtime.snapshot().nodes.length) runtime.expand(compileLegacyPlan({ scope,
        achievementId: task.goal.id, stageId: stageId(task), completion: task.goal.completion,
        budget: runtime.snapshot().run.budget, planRevision: runtime.snapshot().run.planRevision + 1,
        factRevision: runtime.snapshot().run.factRevision, leaves: [] }));
    };
    const decide = async (kind, signals, cycleId) => {
      ensureRoot();
      const preparedFactRevision = runtime.snapshot().run.factRevision;
      lastPrepared = await compiler.prepare({ kind,
        ownerNodeId: runtime.snapshot().nodes.find(node => node.parentId === null).id });
      await refreshDecisionEvidence(lastPrepared);
      lastPrepared = await compiler.prepare({ kind,
        ownerNodeId: runtime.snapshot().nodes.find(node => node.parentId === null).id });
      if (lastPrepared.context.candidates.length === 1) {
        const candidateId = lastPrepared.context.candidates[0].id;
        const result = { status: 'applied', reason: 'unique_legal_candidate', candidateId };
        await emit('decision_gate', { kind, outcome: 'suppressed', reason: 'unique_legal_candidate', candidateId });
        await emit('task_decision', { kind, ...result }); persist();
        return result;
      }
      const release = await model?.acquire?.({ signal, deadlineAt });
      try {
      if (signal?.aborted) throw fail('operation_aborted');
      await refreshDecisionEvidence(lastPrepared);
      lastPrepared = await compiler.prepare({ kind,
        ownerNodeId: runtime.snapshot().nodes.find(node => node.parentId === null).id });
      const observed = await refreshDecisionEvidence(lastPrepared);
      lastDecisionEvidenceFingerprint = observed.evidenceFingerprint;
      // evaluate() must capture its initial revisions and semantic key after
      // queue admission and the final observation, before constructing messages.
      lastPrepared = await compiler.prepare({ kind,
        ownerNodeId: runtime.snapshot().nodes.find(node => node.parentId === null).id });
      await emit('decision_gate', { kind, outcome: 'evaluate', reason: signals?.decisionReason
        ?? (kind === 'goal_reselect' ? 'scheduler_has_multiple_feasible_goals'
          : kind === 'stage_plan' ? 'multiple_legal_routes_after_observation' : 'verified_exception_after_local_recovery'),
        evidence: { eventSequence: runtime.snapshot().run.eventSequence, factRevision: preparedFactRevision,
          candidateIds: lastPrepared.context.candidates.map(candidate => candidate.id),
          modelBudgetRemaining: runtime.snapshot().run.budget.maxModelCalls
            - runtime.snapshot().run.budget.modelCallsUsed } });
      if (lastPrepared.context.candidates.length === 1) {
        selectedRevision = lastPrepared.context.candidates[0].id;
        const result = { status: 'applied', reason: 'unique_legal_candidate', candidateId: selectedRevision };
        await emit('decision_gate', { kind, outcome: 'suppressed', reason: 'unique_legal_candidate',
          candidateId: selectedRevision });
        await emit('task_decision', { kind, ...result }); persist();
        const candidateId = selectedRevision; selectedRevision = null;
        return { ...result, candidateId };
      }
      const result = await coordinator.evaluate({ cycleId, signal, signals });
      await emit('task_decision', { kind, ...result }); persist();
      const candidateId = selectedRevision; selectedRevision = null;
      return { ...result, candidateId };
      } finally { await release?.(); }
    };
    const legacyContract = entry => entry.legacyGoal ?? { id: entry.goal.id,
      output: { item: fromResourceId(entry.target.item), count: entry.target.quantity }, requirements: entry.requirements ?? {} };
    const registeredResolution = (entry, states = nodeStates) => {
      if (!options.registry || !rawFacts.inventory || entry.goal.completion?.kind !== 'item'
        || entry.requirements?.craftedThisRun || entry.requirements?.smeltedThisRun) return null;
      const state = runtime.snapshot();
      const otherReservations = {};
      for (const reservation of state.ledger.reservations.filter(value => value.status === 'active')) {
        const fact = state.ledger.facts.find(value => value.id === reservation.factId);
        if (fact?.kind === 'inventory') otherReservations[fromResourceId(fact.subject)] =
          (otherReservations[fromResourceId(fact.subject)] ?? 0) + reservation.quantity;
      }
      const inProcess = {};
      for (const fact of state.ledger.facts.filter(value => value.kind === 'in_process' && value.knowledge === 'known')) {
        inProcess[fromResourceId(fact.subject)] = (inProcess[fromResourceId(fact.subject)] ?? 0) + fact.quantity;
      }
      const inventory = Object.fromEntries(Object.entries(rawFacts.inventory).map(([item, count]) => [toResourceId(item), count]));
      const normalizedReservations = Object.fromEntries(Object.entries(otherReservations)
        .map(([item, count]) => [toResourceId(item), count]));
      const normalizedInProcess = Object.fromEntries(Object.entries(inProcess)
        .map(([item, count]) => [toResourceId(item), count]));
      const target = { ...entry.target, item: toResourceId(fromResourceId(entry.target.item)) };
      const plan = registry.resolve({ target, inventory, otherReservations: normalizedReservations, inProcess: normalizedInProcess,
        facilities: rawFacts.facilities.map(value => ({ type: `minecraft:${value.type}`, bindingId: value.bindingId,
          verified: Boolean(value.bindingId && value.sourceEventId) })),
        sourceConstraints: entry.sourceConstraints ?? [], maxDependencyDepth: limits.maxDependencyDepth ?? 16 });
      if (plan.status === 'satisfied') {
        return taskGoalSatisfied({ goal: legacyContract(entry), facts: rawFacts, nodeStates })
          ? { status: 'success', tree: null, reservations: {} } : null;
      }
      if (plan.status !== 'ready' || !plan.steps?.length) return null;

      const projected = { ...inventory };
      const leaves = [];
      for (const step of plan.steps) {
        const method = registry.getMethod(step.methodId);
        if (!method || registry.checkSupport({ methodId: step.methodId }).status !== 'supported'
          || !Number.isSafeInteger(step.executions) || step.executions <= 0
          || !Array.isArray(step.inputs) || !Array.isArray(step.outputs) || !step.outputs.length) return null;
        if (step.inputs.some(input => !input.consumed
          && (projected[toResourceId(fromResourceId(input.item))] ?? 0) < input.quantity)) return null;
        const expectedInputs = method.inputs.map(input => ({ ...input,
          quantity: input.quantity * (input.consumed ? step.executions : 1) }))
          .sort((left, right) => left.item.localeCompare(right.item));
        const actualInputs = step.inputs.map(input => ({ item: input.item, quantity: input.quantity, consumed: input.consumed }))
          .sort((left, right) => left.item.localeCompare(right.item));
        const expectedOutputs = method.outputs.map(output => ({ ...output,
          quantity: output.quantity * step.executions })).sort((left, right) => left.item.localeCompare(right.item));
        const actualOutputs = step.outputs.map(output => ({ item: output.item, quantity: output.quantity }))
          .sort((left, right) => left.item.localeCompare(right.item));
        if (JSON.stringify(actualInputs) !== JSON.stringify(expectedInputs)
          || JSON.stringify(actualOutputs) !== JSON.stringify(expectedOutputs)) return null;
        const consumed = {};
        for (const input of step.inputs) {
          if (!Number.isSafeInteger(input.quantity) || input.quantity <= 0) return null;
          if (input.consumed) {
            const item = toResourceId(fromResourceId(input.item));
            consumed[item] = (consumed[item] ?? 0) + input.quantity;
          }
        }
        const next = { ...projected };
        for (const [item, quantity] of Object.entries(consumed)) {
          if ((next[item] ?? 0) < quantity) return null;
          next[item] -= quantity;
        }
        for (const output of step.outputs) {
          const item = toResourceId(fromResourceId(output.item));
          if (!Number.isSafeInteger(output.quantity) || output.quantity <= 0) return null;
          next[item] = (next[item] ?? 0) + output.quantity;
          // Every registered step must be independently verifiable from a
          // fresh public inventory increase before downstream steps run.
          if (next[item] <= (projected[item] ?? 0)) return null;
        }
        const primary = step.outputs[0];
        const leaf = { kind: 'craft', item: fromResourceId(primary.item), count: step.executions,
          outputCount: primary.quantity, inputs: step.inputs.filter(input => input.consumed)
            .map(input => [fromResourceId(input.item), input.quantity])
            .reduce((all, [item, quantity]) => ({ ...all, [item]: quantity }), {}),
          methodId: step.methodId, key: `m6:${hash([entry.goal.id, step.methodId, step.executions, step.inputs, step.outputs])}`,
          registeredMethod: { methodId: step.methodId, executions: step.executions,
            outputs: step.outputs.map(output => ({ item: fromResourceId(output.item), quantity: output.quantity })),
            completionOutputs: step.outputs.map(output => ({ item: fromResourceId(output.item),
              quantity: next[toResourceId(fromResourceId(output.item))] })) } };
        if (states.get(leaf.key)?.status === 'blocked') {
          return { status: 'blocked', reason: 'candidate_failed',
            tree: { item: fromResourceId(target.item), children: leaves, rejectedMethods: [] } };
        }
        leaves.push(leaf);
        Object.assign(projected, next);
      }
      const targetItem = fromResourceId(target.item);
      const requiredTarget = entry.target.mode === 'incremental'
        ? (inventory[toResourceId(targetItem)] ?? 0) + entry.target.quantity : entry.target.quantity;
      if ((projected[toResourceId(targetItem)] ?? 0) < requiredTarget) return null;
      return { status: 'ready', leaf: leaves[0], reservations: {},
        tree: { item: targetItem, children: leaves, rejectedMethods: [] } };
    };
    const resolveEntry = async (entry, goal = legacyContract(entry), states = nodeStates) => {
      if (!planners.has(entry.goal.id)) planners.set(entry.goal.id, createResourcePlanner({
        policy: options.planningPolicy, snapshot: plannerSnapshots[entry.goal.id] }));
      await emit('planning_started', { goalId: entry.goal.id, factRevision: runtime.snapshot().run.factRevision });
      const legacy = await planners.get(entry.goal.id).resolve({ goal, facts: rawFacts, limits,
        nodeStates: states, excludedCandidates, signal, deadlineAt, now });
      await emit(legacy.status === 'planning_yielded' ? 'planning_yielded' : 'planning_finished', {
        goalId: entry.goal.id, status: legacy.status, reason: legacy.reason ?? null,
        nextAction: legacy.leaf ? { kind: legacy.leaf.kind, item: legacy.leaf.item } : null,
        ...legacy.planning, factRevision: runtime.snapshot().run.factRevision });
      if (legacy.status !== 'unsupported') return legacy;
      const registered = registeredResolution(entry, states);
      if (!registered) return legacy;
      if (registered.status === 'ready' && registered.leaf
        && states.get(registered.leaf.key)?.status === 'completed') {
        return { status: 'blocked', reason: 'registered_method_output_unverified',
          tree: { item: registered.tree.item, children: registered.tree.children, rejectedMethods: [] } };
      }
      return registered;
    };
    const registerPlannedLeaf = leaf => leaf.registeredMethod
      ? { ...leaf.registeredMethod, registered: true }
      : register(leaf);
    const registeredCompletion = leaf => {
      const conditions = (leaf.registeredMethod.completionOutputs ?? leaf.registeredMethod.outputs).map(output => ({ kind: 'item',
        item: toResourceId(output.item),
        quantity: output.quantity, scope: 'current' }));
      return conditions.length === 1 ? conditions[0] : { kind: 'all', conditions };
    };
    const switchTask = (nextIndex, reason = 'superseded') => {
      const previous = runtime.snapshot(); taskIndex = nextIndex; task = tasks[taskIndex];
      runtime.transition({ achievementId: task.goal.id, stageId: stageId(task),
        expectedPlanRevision: previous.run.planRevision, reason, budget: previous.run.budget,
        reservationDispositions: previous.ledger.reservations.filter(entry => ['active', 'converted'].includes(entry.status))
          .map(entry => ({ reservationId: entry.id, disposition: 'retain' })),
        moduleStateUpdates: [moduleUpdate()] });
    };
    // The backend binding must stay outside canonical OperationIntent.
    await emit('controller_started', { version: 'achievement-controller-v2', versions, restored: restoring,
      modules: ['M1', 'M2', 'M3', 'M4', 'M5', 'M6', 'M7', 'M8', 'confirmations', 'metrics'] });
    await measured(restoring ? 'recovery' : 'prepare', async () => {
      await refresh({ ...killEntityQuery() });
      if (runtime.snapshot().paused) runtime.resume();
      for (const entry of tasks) scheduler.handleEvent({ type: 'resources_changed', goalId: entry.goal.id,
        resourceConflicts: [], resourceConflictsVerified: true });
      await pollAdvancements(); persist();
    });
    let status = 'blocked', reason = 'no_progress', iterations = 0, stagnantIterations = 0;
    let routeSteps = 0;
    while (!signal?.aborted && now() < deadlineAt && iterations++ < (options.maxIterations ?? Number.MAX_SAFE_INTEGER)) {
      const state = runtime.snapshot();
      if (rawFacts.status?.alive === false) {
        for (const lostId of [...state.run.reconcileOperationIds])
          await closeLostOperation({ operationId: lostId, reason: 'agent_death', reobserve: false });
        reason = 'dead'; break;
      }
      if (isSurvivalRecoveryNeeded(rawFacts.status)) {
        const recovery = await recoverFromSubmersion(bounded, { signal });
        await refresh();
        await emit('survival_recovery', recovery);
        persist();
        if (!recovery.recovered) await delay(250, undefined, { signal });
        continue;
      }
      if (!safe(rawFacts)) { await publicState(); continue; }
      if (state.run.reconcileOperationIds.length) {
        const operationId = state.run.reconcileOperationIds[0];
        const allowance = recoveryPolicy.beginReconcile(operationId);
        persist();
        const lostIntent = state.operations.find(entry => entry.id === operationId);
        const lostWindowEnd = Math.min(lostIntent?.budget?.deadlineAt ?? deadlineAt,
          (allowance.startedAt ?? now()) + RECONCILE_LOST_WINDOW_MS);
        if (allowance.quarantined || allowance.rounds >= RECONCILE_MAX_ATTEMPTS || now() >= lostWindowEnd) {
          await emit('operation_quarantined', { operationId, ...allowance });
          if (await closeLostOperation({ operationId, reason: 'reconciliation_exhausted' })) {
            persist(); await refresh(); continue;
          }
        }
        let reconciled = false;
        if (allowance.allowed) {
          try { reconciled = await reconcilePending(); }
          catch (error) {
            if (!/^reconciliation_(evidence_|completion_|no_effect_|blocked_)/.test(error.message)
              && !['completion_unverified', 'processing_not_reconciled'].includes(error.message)) throw error;
            const retry = recoveryPolicy.validationFailure(operationId);
            await emit('reconciliation_validation_failed', { operationId, code: error.code ?? error.message,
              path: error.path ?? null, retry, round: allowance.rounds });
            persist();
          }
        } else {
          await emit('operation_quarantined', { operationId, ...allowance });
          if (!idle(rawFacts)) { reason = 'action_stop_unconfirmed'; break; }
        }
        if (!reconciled) {
          reason = 'reconcile_required';
          await emit('recovery_wait', { reason, operationIds:runtime.snapshot().run.reconcileOperationIds });
          persist();
          await delay(allowance.allowed ? 250 : 1000, undefined, { signal });
          await refresh();
        }
        continue;
      }
      if (scheduler.snapshot().completedGoalIds.includes(task.goal.id)
        && evaluateCondition(state.ledger, task.goal.completion, null, now()).satisfied
        && taskIndex === tasks.length - 1) {
        status = 'success'; reason = 'goal_contract_satisfied'; break;
      }
      let selection = external ? { status: 'selected', goalId: task.goal.id } : scheduler.select();
      if (selection.status === 'needs_macro') {
        ensureRoot();
        const expandedGoals = new Map();
        let planningYielded = false;
        for (const candidate of selection.candidates) {
          const candidateTask = tasks.find(entry => entry.goal.id === candidate.id);
          if (!candidateTask) continue;
          const expanded = await resolveEntry(candidateTask, legacyContract(candidateTask), new Map(nodeStates));
          expandedGoals.set(candidateTask.goal.id, expanded);
          planningYielded ||= expanded.status === 'planning_yielded';
        }
        if (planningYielded) { persist(); continue; }
        decisionInput = await createGoalReselectDecisionInput({ snapshot: runtime.snapshot(), tasks, selection, registry,
          expandCandidate: async ({ task: candidateTask }) => {
            const expanded = expandedGoals.get(candidateTask.goal.id);
            if (!expanded.leaf) return { status: 'blocked', reason: expanded.reason ?? 'no_execution_needed' };
            const leaves = (expanded.tree?.children ?? [expanded.leaf]).map(leaf => ({ ...leaf, methodId: registerPlannedLeaf(leaf).methodId }));
            return { leaves, methodIds: [...new Set(leaves.map(leaf => leaf.methodId))] };
          } });
        const chosen = await decide('goal_reselect', { macro: { event: 'scheduler_needs_macro',
          rulesCanChoose: false, hasLegalCandidates: true } }, `macro:${iterations}`);
        if (chosen.status !== 'applied' || !chosen.candidateId) { reason = chosen.reason ?? 'macro_choice_required'; break; }
        selection = scheduler.applyMacroSelection({ goalId: chosen.candidateId, fingerprint: selection.fingerprint });
      }
      if (selection.status !== 'selected') { reason = selection.reason ?? 'macro_choice_required'; break; }
      if (selection.goalId !== task.goal.id) { switchTask(tasks.findIndex(entry => entry.goal.id === selection.goalId)); continue; }
      const legacyGoal = legacyContract(task);
      let resolution = await resolveEntry(task, legacyGoal);
      if (resolution.status === 'planning_yielded') { persist(); continue; }
      if (resolution.reason === 'planning_budget_exhausted' && !model?.complete) {
        persist();
        await delay(1000, undefined, { signal });
        continue;
      }
      if (resolution.status === 'blocked' && resolution.reason === 'all_sources_exhausted_or_excluded') {
        const sourceFailures = [...nodeStates.values()].filter(entry => entry.status === 'blocked').length;
        if (sourceFailures > 0 && task.routes?.length >= 1 && model?.complete
          && runtime.snapshot().run.budget.modelCallsUsed < runtime.snapshot().run.budget.maxModelCalls) {
          const routeEntries = task.routes.filter(route => route.legal !== false && Array.isArray(route.leaves)).map(route => {
            const leaves = (route.leaves ?? []).map(leaf => ({ ...leaf, methodId: registerPlannedLeaf(leaf).methodId }));
            return { route, leaves, methodIds: [...new Set(leaves.map(leaf => leaf.methodId))] };
          }).filter(entry => entry.methodIds.length && entry.leaves.length);
          if (routeEntries.length) {
            const selected = routeEntries.length === 1
              ? { status: 'applied', reason: 'unique_legal_candidate', candidateId: routeEntries[0].route.id }
              : await (async () => {
                decisionInput = await createStagePlanDecisionInput({ snapshot: runtime.snapshot(),
                  task: { ...task, routes: routeEntries.map(entry => ({ ...entry.route, leaves: entry.leaves, methodIds: entry.methodIds })) },
                  registry, dependenciesExpanded: true, capabilitiesAvailable: true, cheapObservationAvailable: false });
                return decide('stage_plan', { stage: { needsChoice: true, validRoute: false,
                  dependenciesExpanded: true, capabilitiesAvailable: true, rulesCanChoose: false,
                  cheapObservationAvailable: false, hasLegalCandidates: true },
                  decisionReason: 'local_source_recovery_exhausted' }, `stage-sources:${iterations}`);
              })();
            if (routeEntries.length === 1) await emit('decision_gate', { kind: 'stage_plan', outcome: 'suppressed',
              reason: 'unique_legal_candidate', candidateId: selected.candidateId,
              evidence: { candidateIds: [selected.candidateId], eventSequence: runtime.snapshot().run.eventSequence } });
            if (selected.status !== 'applied' || !selected.candidateId) { reason = selected.reason ?? 'stage_choice_required'; break; }
            selectedRoutes.set(stageId(task), selected.candidateId); persist();
            const route = routeEntries.find(entry => entry.route.id === selected.candidateId);
            if (route) {
              resolution = { status: 'ready', leaf: route.leaves[0], tree: { children: route.leaves } };
              nodeStates.clear(); excludedCandidates.clear();
            }
          }
        }
      }
      if (resolution.status === 'blocked' && /facility|source_/.test(resolution.reason ?? '')
        && !['missing_tool', 'unsupported_method'].includes(resolution.reason)) {
        await refreshDecisionEvidence({ context: { constraints: { sourceConstraints: task.sourceConstraints ?? [] } } }, now(), { validate: false });
        resolution = await resolveEntry(task, legacyGoal);
        if (resolution.status === 'planning_yielded') { persist(); continue; }
      }
      if (resolution.status !== 'success' && resolution.reason === 'all_sources_exhausted_or_excluded'
        && Array.isArray(options.resourceRoutes) && options.resourceRoutes.length) {
        const route = options.resourceRoutes.find(candidate => candidate.target?.item === task.target.item
          && candidate.target.quantity >= task.target.quantity && candidate.region?.dimension === rawFacts.position?.dimension);
        if (route) {
          const remainingBudget = runtime.snapshot().run.budget;
          const inventoryEvidence = runtime.snapshot().ledger.facts.filter(fact => fact.kind === 'inventory'
            && fact.subject === task.target.item && fact.knowledge === 'known' && fact.quantity > 0
            && fact.evidenceIds.length > 0);
          const initialRouteProgress = inventoryEvidence.reduce((quantity, fact) => quantity + fact.quantity, 0);
          const routeResult = await measured('recovery', () => runResourceRoute({ directory, scope,
            route: { ...route, budget: remainingBudget }, budget: remainingBudget, now,
            initialProgress: { quantity: Math.min(task.target.quantity, initialRouteProgress),
              evidenceIds: inventoryEvidence.flatMap(fact => fact.evidenceIds) },
            stopAfterSteps: Math.max(1, (options.maxRouteSteps ?? 32) - routeSteps),
            selectRoute: async () => route.id,
            startPosition: [rawFacts.position.x, rawFacts.position.y, rawFacts.position.z],
            moveTo: async ({ point }) => {
              await bounded.call('move_to', { x: point[0], y: point[1], z: point[2], range: 2 });
              await refresh();
              const actual = [rawFacts.position?.x, rawFacts.position?.y, rawFacts.position?.z];
              const reached = actual.every(Number.isFinite) && rawFacts.position.dimension === route.region.dimension
                && Math.hypot(...actual.map((value, index) => value - point[index])) <= 3;
              return { status: reached ? 'reached' : 'unknown', budget: runtime.snapshot().run.budget };
            },
            search: async ({ searchPoint }) => {
              const factsSampleStartedAt = now();
              rawFacts = await readTaskFacts(bounded, { previousFacts: rawFacts, now,
                findBlocks: [{ types: (ACQUISITION_SOURCES[fromResourceId(task.target.item)] ?? []).map(source => source.block),
                  radius: route.searchRadius ?? 16, limit: route.searchLimit ?? 64 }] });
              const foundSources = rawFacts.knownSources.filter(source => source.status !== 'exhausted'
                && pointInRegion(source.pos, route.region)).map(source => ({ ...source }));
              const newObservations = rawFacts.observations.filter(entry => entry.query === 'find_blocks'
                && entry.startedAt >= factsSampleStartedAt).map(entry => runtime.snapshot().ledger.evidence.find(item => {
                  try { return JSON.parse(item.reference).eventId === entry.eventId; } catch { return false; }
                })?.id).filter(Boolean);
              runtime.observe(changes());
              persist();
              const observation = rawFacts.observations.findLast(entry => entry.query === 'find_blocks');
              return { outcome: observation?.outcome ?? 'unknown', evidenceIds: observation ? [observation.eventId] : [],
                sourceEvidenceIds: newObservations, sources: foundSources };
            },
            executeSource: async ({ source, remaining }) => {
              const refreshed = await refresh({ getBlocks: [{ pos: source.pos,
                dimension: source.dimension ?? route.region.dimension }] });
              const verified = refreshed.knownSources.find(candidate => candidate.block === source.block
                && candidate.dimension === (source.dimension ?? route.region.dimension)
                && JSON.stringify(candidate.pos) === JSON.stringify(source.pos) && candidate.status !== 'exhausted');
              if (!verified) return { reachable: false, reason: 'source_unverified', evidenceIds: [],
                budget: runtime.snapshot().run.budget };
              const leaf = { kind: 'collect', item: fromResourceId(task.target.item), count: 1, outputCount: 1,
                source: verified, key: `route:${route.id}:${source.pos.join(',')}` };
              const binding = register(leaf), beforeCount = rawFacts.inventory?.[leaf.item] ?? 0;
              const current = runtime.snapshot();
              const routeNode = compileLegacyPlan({ scope, achievementId: task.goal.id, stageId: stageId(task),
                completion: task.goal.completion, budget: current.run.budget, planRevision: current.run.planRevision + 1,
                factRevision: current.run.factRevision, leaves: [{ ...leaf, methodId: binding.methodId }],
                existingNodes: current.nodes });
              const selectedNode = routeNode.nodes.find(node => node.parentId !== null);
              runtime.expand({ ...routeNode, expansion: { ...routeNode.expansion,
                factRevision: runtime.snapshot().run.factRevision } });
              const node = runtime.snapshot().nodes.find(entry => entry.id === selectedNode.id);
              pendingBinding = binding;
              const collectedAt = now();
              const receipt = await dispatch({ ...leaf, methodId: binding.methodId }, node, binding);
              await refresh();
              if (receipt.status !== 'success') return { reachable: receipt.error?.code !== 'collect_source_exhausted',
                evidenceIds: receipt.evidenceIds, reason: receipt.error?.code,
                budget: runtime.snapshot().run.budget };
              const effectEvidenceIds = runtime.snapshot().ledger.evidence.filter(entry => entry.origin === 'public_api'
                && entry.observedAt >= collectedAt).map(entry => entry.id);
              return { quantity: Math.min(remaining, (rawFacts.inventory?.[leaf.item] ?? 0) - beforeCount),
                evidenceIds: [...new Set(effectEvidenceIds)], budget: runtime.snapshot().run.budget };
            } }));
          routeSteps += Math.max(1, routeResult.visited.length);
          await emit('resource_route', { routeId: route.id, routeInstanceId: routeResult.routeInstanceId,
            status: routeResult.status, reason: routeResult.reason, progress: routeResult.progress,
            recoveryScope: routeResult.recoveryScope });
          if (routeResult.status === 'completed') { await refresh(); continue; }
          if (routeResult.status === 'blocked') { reason = routeResult.reason ?? 'resource_route_blocked'; break; }
          reason = 'route_checkpoint'; persist(); break;
        }
      }
      if (resolution.status !== 'success' && task.routes?.length > 1
        && !selectedRoutes.has(stageId(task))) {
        ensureRoot();
        const routes = task.routes.filter(route => route.legal !== false).map(route => {
          const leaves = route.leaves.map(leaf => ({ ...leaf, methodId: registerPlannedLeaf(leaf).methodId }));
          return { ...route, leaves, methodIds: [...new Set(leaves.map(leaf => leaf.methodId))] };
        }).filter(route => route.methodIds.length && route.methodIds.every(methodId =>
          registry.checkSupport({ methodId }).status === 'supported'));
        if (!routes.length) { reason = resolution.reason ?? 'no_legal_route'; break; }
        const chosen = routes.length === 1
          ? { status: 'applied', reason: 'unique_legal_candidate', candidateId: routes[0].id }
          : await (async () => {
            decisionInput = await createStagePlanDecisionInput({ snapshot: runtime.snapshot(), task: { ...task, routes }, registry,
              dependenciesExpanded: true, capabilitiesAvailable: true, cheapObservationAvailable: false });
            return decide('stage_plan', { stage: { needsChoice: true, validRoute: false,
              dependenciesExpanded: true, capabilitiesAvailable: true, rulesCanChoose: false,
              cheapObservationAvailable: false, hasLegalCandidates: true },
              decisionReason: 'multiple_legal_routes_after_observation' }, `stage:${iterations}`);
          })();
        if (routes.length === 1) await emit('decision_gate', { kind: 'stage_plan', outcome: 'suppressed',
          reason: 'unique_legal_candidate', candidateId: chosen.candidateId,
          evidence: { candidateIds: [chosen.candidateId], eventSequence: runtime.snapshot().run.eventSequence } });
        if (chosen.status !== 'applied' || !chosen.candidateId) { reason = chosen.reason ?? 'stage_choice_required'; break; }
        selectedRoutes.set(stageId(task), chosen.candidateId); persist();
      }
      if (resolution.status !== 'success' && selectedRoutes.has(stageId(task))) {
        const route = task.routes.find(entry => entry.id === selectedRoutes.get(stageId(task)));
        if (!route || route.leaves.some(leaf => nodeStates.get(leaf.key)?.status === 'blocked')) {
          reason = 'selected_route_blocked'; break;
        }
        const leaves = route.leaves.filter(leaf => nodeStates.get(leaf.key)?.status !== 'completed');
        if (leaves.length) resolution = { status: 'ready', leaf: leaves[0], tree: { children: leaves } };
      }
      await emit('task_resolution', { status: resolution.status, reason: resolution.reason, tree: resolution.tree });
      if (resolution.status === 'success' && taskGoalSatisfied({ goal: legacyGoal, facts: rawFacts, nodeStates })) {
        const effect = evaluateCondition(runtime.snapshot().ledger, task.goal.completion, null, now());
        if (!effect.satisfied) { reason = 'goal_contract_unverified'; break; }
        confirmations.markLocal({ achievementId: task.goal.id, evidenceIds: effect.evidenceIds, observedAt: now() });
        scheduler.handleEvent({ type: 'goal_completed', goalId: task.goal.id });
        await pollAdvancements(); persist();
        if (taskIndex + 1 >= tasks.length) { status = 'success'; reason = 'goal_contract_satisfied'; break; }
        switchTask(taskIndex + 1);
        persist(); continue;
      }
      if (resolution.status === 'ready') await emit('decision_gate', { kind: 'stage_plan', outcome: 'suppressed',
        reason: nodeStates.size ? 'local_recovery_available' : 'deterministic_progress',
        evidence: { eventSequence: runtime.snapshot().run.eventSequence, factRevision: runtime.snapshot().run.factRevision,
          resolution: resolution.reason ?? 'deterministic_route_ready', modelBudgetRemaining:
            runtime.snapshot().run.budget.maxModelCalls - runtime.snapshot().run.budget.modelCallsUsed } });
      let leaf = resolution.leaf;
      if (!leaf && ['resource_search_exhausted', 'all_sources_exhausted_or_excluded',
        'candidate_failed', 'unresolved_route'].includes(resolution.reason) && !task.routes?.length) {
        const before = { ...rawFacts.position };
        const step = nextExplorationStep(exploration, before, options.explorationOptions);
        exploration.segments = (exploration.segments ?? 0) + 1;
        const travelStartedAt = now(), allocation = scheduler.snapshot();
        const goalCap = allocation.goals.find(entry => entry.id === task.goal.id)?.investmentLimitMs;
        const travelBudgetMs = Math.min(deadlineAt - travelStartedAt,
          allocation.maxInvestmentMs - allocation.investmentUsedMs,
          goalCap == null ? Infinity : goalCap - (allocation.investmentByGoalMs[task.goal.id] ?? 0));
        if (travelBudgetMs <= 0) { reason = 'investment_cap'; break; }
        let error = null;
        const travelSignal = new AbortController();
        let checking = false, checkWork = Promise.resolve();
        const monitor = setInterval(() => {
          if (checking) return;
          checking = true;
          checkWork = (async () => {
            const status = await bounded.call('status', undefined, { timeoutMs: 2000 });
            if (isSurvivalRecoveryNeeded(status) || status.alive === false || status.health <= 4
              || status.in_lava || status.on_fire) {
              await bounded.call('stop', {}); travelSignal.abort();
            }
          })().catch(async () => {
            await bounded.call('stop', {}).catch(() => {}); travelSignal.abort();
          }).finally(() => { checking = false; });
        }, 500);
        try { await bounded.call('move_to', { ...step.body, timeout: Math.min(step.body.timeout, travelBudgetMs) },
          { signal: travelSignal.signal, timeoutMs: Math.min(15000, travelBudgetMs) }); }
        catch (failure) { error = failure; }
        finally { clearInterval(monitor); await checkWork; }
        await refresh();
        if (!external && now() > travelStartedAt) scheduler.recordElapsedInvestment({
          goalId:task.goal.id, startedAt:travelStartedAt, endedAt:now() });
        const moved = recordExplorationStep(exploration, before, rawFacts.position, !error);
        stagnantIterations = moved >= 2 ? 0 : stagnantIterations + 1;
        // Suppress only obsolete query reuse, not transit through visited regions.
        if (moved >= 8) rawFacts.searchInvalidatedAt = now();
        await emit('exploration_step', { destination: step.destination, from: before, to: rawFacts.position,
          moved, travelled: exploration.travelled, reason: error?.code ?? 'segment_completed' });
        if (error && !isSurvivalRecoveryNeeded(rawFacts.status)) {
          const recovery = await recoverTerrain(bounded, { kind: 'pit' }, { signal });
          await refresh(); await emit('terrain_recovery', recovery);
        }
        persist();
        if (stagnantIterations) await delay(Math.min(250 * stagnantIterations, 2000), undefined, { signal });
        continue;
      }
      if (!leaf) {
        if (resolution.status === 'unknown') {
          await emit('observation_recovery', {reason:resolution.reason});
          await delay(250, undefined, {signal});
          const failedQuery = rawFacts.observations.findLast(entry => entry.query === 'find_blocks' && entry.outcome === 'unknown');
          const fields = failedQuery?.queryKey?.split(':');
          await refresh(failedQuery ? {findBlocks:[{types:failedQuery.types ?? fields[1].split(','),
            radius:failedQuery.radius ?? Number(fields[2]),limit:64}]} : {});
          continue;
        }
        if (resolution.status === 'unsupported') { reason = resolution.reason; break; }
        if (!model?.complete || state.run.budget.modelCallsUsed >= state.run.budget.maxModelCalls) { reason = resolution.reason ?? 'unresolved_route'; break; }
        const candidates = await measured('recovery', () => discoverSafeReplanRoutes({ client: bounded,
          facts: rawFacts, signal, deadlineAt, now, failedCandidates: [...excludedCandidates] }));
        rawFacts = candidates.facts; await refresh();
        if (!candidates.routes.length) {
          if (resolution.reason === 'planning_budget_exhausted') {
            persist(); await delay(1000, undefined, { signal }); continue;
          }
          reason = 'no_safe_replan_route'; break;
        }
        const exploring = resolution.reason === 'resource_search_exhausted';
        const cellKey = pos => JSON.stringify([rawFacts.position.dimension, ...pos.map(Math.floor)]);
        const originKey = cellKey([rawFacts.position.x, rawFacts.position.y, rawFacts.position.z]);
        if (exploring) explorationVisits.set(originKey, (explorationVisits.get(originKey) ?? 0) + 1);
        const routes = exploring ? candidates.routes.filter(route => !explorationVisits.has(cellKey(route.pos))) : candidates.routes;
        if (!routes.length) { reason = exploring ? 'exploration_frontier_exhausted' : 'no_safe_replan_route'; break; }
        const entries = routes.map(route => {
          const candidateLeaf = { kind: 'navigate', pos: route.pos, range: 0.4, item: 'air',
            key: `revision:${originKey}:${route.id}`, methodId: `revision:${route.id}` };
          const binding = register(candidateLeaf);
          return { route, leaf: { ...candidateLeaf, methodId: binding.methodId }, binding };
        });
        if (!runtime.snapshot().nodes.length) runtime.expand(compileLegacyPlan({ scope,
          achievementId: task.goal.id, stageId: stageId(task), completion: task.goal.completion,
          budget: runtime.snapshot().run.budget, planRevision: runtime.snapshot().run.planRevision + 1,
          factRevision: runtime.snapshot().run.factRevision, leaves: [] }));
        const searchResource = resolution.item ?? resolution.blockedLeaf?.item ?? resolution.tree?.path?.at(-1)
          ?? modelOperations.findLast(op => op.receipt.status === 'failed')?.leaf.item
          ?? rawFacts.requiredSourceQueries?.at(-1)?.types?.[0] ?? task.target.item;
        decisionInput = { trigger: exploring ? 'resource_search_exhausted' : 'verified_resource_route_blocked', completion: task.goal.completion,
          modelData: { optionTargets: Object.fromEntries(entries.map(entry => [entry.route.id, {
            type: 'explore_for_resource', resource: toResourceId(searchResource), option: entry.route.direction,
          }])) },
          sourceConstraints: task.sourceConstraints ?? [], safetyRules: ['Keep the original run deadline; execute only publicly verified supported routes.'],
          candidates: entries.map(entry => ({ methodIds: [entry.binding.methodId], candidate: { id: entry.route.id,
            kind: 'revision', targetId: stageId(task), summary: `Explore one verified adjacent cell ${entry.route.direction} at ${entry.route.pos.join(",")}.${exploring ? " Required resource searches at this origin returned no usable source through radius 64; search again after moving." : ""}`,
            requiredCapabilities: ['resource:navigate'], goal: null,
            proposal: { completion: task.goal.completion, exitCondition: null, sourceConstraints: task.sourceConstraints ?? [],
              retainResources: [], budget: runtime.snapshot().run.budget } } })),
          projection: { exception: { activePath: runtime.snapshot().run.activePath,
            failure: resolution.reason ?? 'unresolved_route', attemptedCandidateIds: [],
            forbiddenRetryConditions: ['Do not repeat the unchanged blocked source.', ...(exploring ? [`Already visited cells: ${JSON.stringify([...explorationVisits.keys()].slice(-32))}`] : [])] } } };
        lastPrepared = await compiler.prepare({ kind: 'exception_replan',
          ownerNodeId: runtime.snapshot().nodes.find(node => node.parentId === null).id });
        const failedNodeIds = new Set(runtime.snapshot().nodes.filter(node => node.status === 'blocked')
          .map(node => node.id));
        const failedOperationIds = new Set(runtime.snapshot().operations.filter(operation => failedNodeIds.has(operation.nodeId))
          .map(operation => operation.id));
        const lastLocalFailure = [...nodeStates.values()].findLast(entry => entry.status === 'blocked');
        const failedReceipt = runtime.snapshot().receipts.findLast(receipt =>
          (failedOperationIds.has(receipt.operationId) || receipt.error?.code === lastLocalFailure?.reason)
          && receipt.status !== 'unknown' && receipt.recovery !== 'reconcile_required');
        const failureEvidence = new Set(runtime.snapshot().ledger.evidence.filter(entry => entry.origin === 'public_api')
          .map(entry => entry.id));
        const classifiedFailure = classifyExecutionFailure({ reason: failedReceipt?.error?.code
          ?? resolution.reason ?? 'unverified_failure', dispatched: failedOperationIds.size > 0,
          effectKnowledge: failedReceipt?.status === 'partial' ? 'known' : undefined });
        const exceptionSignals = { exception: {
          present: resolution.status === 'blocked' && typeof resolution.reason === 'string',
          verified: Boolean(failedReceipt && failedReceipt.error?.category === 'game'
            && failedReceipt.evidenceIds.some(id => failureEvidence.has(id))),
          category: failedReceipt?.error?.category ?? 'observation',
          recoveryExhausted: resolution.reason === 'all_sources_exhausted_or_excluded'
            && [...nodeStates.values()].some(entry => entry.status === 'blocked'),
          parentAlternativeAvailable: resolution.status === 'ready'
            || selectedRoutes.has(stageId(task)) || (options.resourceRoutes ?? []).some(route =>
              route.target?.item === task.target.item && route.region?.dimension === rawFacts.position?.dimension),
          hasEffectiveRevision: entries.length > 0 && classifiedFailure.recoveryScope !== 'terminal',
        } };
        const decision = await decide('exception_replan', resolution.reason === 'planning_budget_exhausted'
          ? { planning: { budgetExhausted: true, expansions: resolution.planning.totalExpansions,
            hasLegalCandidates: entries.length > 0 } }
          : exploring ? { exploration: { searchExhausted: true, knownEmpty: true,
            hasLegalCandidates: entries.length > 0 } } : exceptionSignals, `cycle:${iterations}`);
        await emit('decision_gate', { kind: 'exception_replan', outcome: decision.status === 'not_needed'
          ? 'suppressed' : 'evaluate', reason: decision.status === 'not_needed'
          ? 'runtime_evidence_did_not_meet_exception_trigger' : exploring ? 'resource_search_exhausted' : 'runtime_evidence_verified_exception',
          evidence: { fingerprint: hash([classifiedFailure, resolution.reason, [...excludedCandidates].sort()]),
            failureReason: classifiedFailure.failureReason, effectKnowledge: classifiedFailure.effectKnowledge,
            recoveryScope: classifiedFailure.recoveryScope, signals: exceptionSignals.exception,
            candidateIds: entries.map(entry => entry.route.id) } });
        if (decision.status !== 'applied' || !decision.candidateId) {
          if (resolution.reason === 'planning_budget_exhausted') {
            persist(); await delay(1000, undefined, { signal }); continue;
          }
          reason = decision.reason ?? 'no_revision_selected'; break;
        }
        leaf = entries.find(entry => entry.route.id === decision.candidateId)?.leaf;
      }
      if (!leaf) { reason = 'missing_execution_leaf'; break; }
      const plannedLeaves = resolution.leaf === leaf ? (resolution.tree?.children ?? [leaf]) : [leaf];
      const bindings = plannedLeaves.map(planned => registerPlannedLeaf(planned));
      const binding = bindings[0];
      const selected = { ...leaf, methodId: binding.methodId,
        ...(leaf.registeredMethod ? { inputs: registry.getMethod(binding.methodId).inputs.map(input => ({ ...input,
          quantity: input.quantity * (input.consumed ? binding.executions : 1) })) } : {}) };
      const current = runtime.snapshot();
      let plan = compileLegacyPlan({ scope, achievementId: task.goal.id, stageId: stageId(task),
        completion: task.goal.completion, budget: current.run.budget, planRevision: current.run.planRevision + 1,
        factRevision: current.run.factRevision, leaves: plannedLeaves.map((planned, index) =>
          ({ ...planned, methodId: bindings[index].methodId })), existingNodes: current.nodes });
      plan = { ...plan, nodes: plan.nodes.map((node, index) => {
        const plannedIndex = index - 1;
        const planned = plannedLeaves[plannedIndex];
        return index > 0 && planned?.registeredMethod
          ? validateProtocol('TaskNode', { ...node, completion: registeredCompletion(planned) }) : node;
      }) };
      const selectedNode = plan.nodes.find(node => node.parentId !== null);
      for (const obsolete of current.nodes.filter(node => node.parentId !== null && !plan.nodes.some(next => next.id === node.id)
        && !['completed', 'cancelled'].includes(node.status))) runtime.setNodeState({ nodeId: obsolete.id, status: 'cancelled' });
      runtime.expand({ ...plan, expansion: { ...plan.expansion, factRevision: runtime.snapshot().run.factRevision } }); persist();
      // Set the operation's transient binding through a separate closure.
      const node = runtime.snapshot().nodes.find(entry => entry.id === selectedNode.id);
      const reservationLeaf = leaf.registeredMethod ? { ...selected, inputs: selected.inputs.map(input => ({ ...input })) } : selected;
      const reservation = reserveLeafInputs(runtime.snapshot(), reservationLeaf, node,
        runtime.snapshot().run.eventSequence + 1, now());
      if (reservation.status !== 'ready') { reason = reservation.reason; break; }
      if (reservation.reservations.length) runtime.reserve(reservation.reservations);
      pendingBinding = binding;
      const receipt = await dispatch(selected, node, binding);
      if (receipt.status === 'success') nodeStates.set(leaf.key, { status: 'completed' });
      else {
        if (receipt.error?.code === 'dead') {
          for (const lostId of [...runtime.snapshot().run.reconcileOperationIds])
            await closeLostOperation({ operationId: lostId, reason: 'agent_death', reobserve: false });
          reason = 'dead'; break;
        }
        if (receipt.recovery === 'reconcile_required') { persist(); await refresh(); continue; }
        if (!leaf.registeredMethod && ['infrastructure', 'observation', 'budget', 'cancelled', 'safety', 'contract'].includes(receipt.error?.category)) {
          if (!['infrastructure', 'observation'].includes(receipt.error.category)) { reason = receipt.error.code; break; }
          const retry = recoveryPolicy.localRetry(hash([leaf.key, rawFacts.inventory]));
          await emit('action_retry', { operationId: receipt.operationId, code: receipt.error.code, retry });
          if (retry) { persist(); await refresh(); continue; }
        }
        const attempt = noteProbabilisticAttempt(leaf);
        nodeStates.set(leaf.key, { status: 'blocked',
          reason: attempt?.exhausted ? 'collect_drop_budget_exhausted' : receipt.error?.code });
        const source = leaf.source ?? leaf.facility;
        if (source?.pos) excludedCandidates.add(JSON.stringify([leaf.item, leaf.methodId ?? null, source.dimension, source.pos]));
      }
      persist(); await refresh();
    }
    if (signal?.aborted) reason = 'operation_aborted';
    else if (now() >= deadlineAt) reason = 'deadline';
    else if (iterations >= (options.maxIterations ?? Number.MAX_SAFE_INTEGER)) reason = 'iteration_cap';
    await emit('controller_result', { status, reason, modelCalls: runtime.snapshot().run.budget.modelCallsUsed,
      metrics: metrics.snapshot(), confirmations: confirmations.snapshot(), runtime: runtime.snapshot() });
    if (status !== 'success') metrics.failure({ category: /deadline|timeout/.test(reason) ? undefined
      : reason === 'reconcile_required' ? 'observation' : 'game', code: reason,
      progressObserved: runtime.snapshot().receipts.some(receipt => receipt.status === 'success') });
    await pollAdvancements(); persist(); runtime.checkpoint();
    return { ok: status === 'success', status, reason, modelCalls: runtime.snapshot().run.budget.modelCallsUsed,
      facts: rawFacts, progress: { contractSatisfied: status === 'success', judgeVerified: false },
      runtime: runtime.snapshot(), confirmations: confirmations.snapshot(), metrics: metrics.snapshot(), versions,
      promptVersion: DECISION_PROMPT_VERSION };
  } catch (error) {
    metrics.failure({ category: error.code?.startsWith('stale') ? 'observation' : 'code', code: error.code ?? error.message });
    await emit('controller_error', { code: error.code ?? error.message, path: error.path });
    return { ok: false, status: ['operation_aborted', 'task_deadline_exceeded', 'observation_unavailable'].includes(error.code)
      ? 'blocked' : 'infra_error', reason: error.code ?? error.message,
      modelCalls: runtime?.snapshot().run.budget.modelCallsUsed ?? 0,
      runtime: runtime?.snapshot(), facts: rawFacts, metrics: metrics.snapshot(), versions };
  } finally { runtime?.close(); }
}
