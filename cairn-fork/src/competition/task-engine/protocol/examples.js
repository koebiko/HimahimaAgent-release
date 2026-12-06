import { PROTOCOL_VERSION, deepFreeze } from './schemas.js';

const schemaVersion = PROTOCOL_VERSION;
const wrap = fields => ({ schemaVersion, ...fields });
const budget = { runDeadlineAt: 180000, deadlineAt: 120000, maxAttempts: 2, maxModelCalls: 1,
  attemptsUsed: 0, modelCallsUsed: 0 };
const sources = [{ document: 'docs/project/task-engine-modular-delivery-2026-11-15.md',
  revision: 'working-tree-2026-11-15', license: null, adaptation: 'Synthetic protocol fixture; not a live execution claim.' }];
const itemCondition = (item, quantity) => ({ kind: 'item', item, quantity, scope: 'current' });
const eventCondition = (eventType, subject, quantity, sourceConstraint = null) => ({
  kind: 'event', eventType, subject, quantity, scope: 'run', sourceConstraint,
});

function example(id, item, unsupported = false) {
  const workshop = id === 'workshop';
  const scope = { worldId: 'fixture-world', sessionId: 'fixture-session', runId: `${id}:run` };
  const named = suffix => `${id}:${suffix}`;
  const sourceConstraint = { facilityType: 'blast_furnace', bindingId: named('furnace-binding'), sameFacility: true, scope: 'run' };
  const sourceConstraints = workshop ? [sourceConstraint] : [];
  const completion = unsupported ? { kind: 'any', conditions: [
    { kind: 'location', dimension: 'minecraft:the_nether', locationTag: 'nether_arrival' },
    eventCondition('dimension_entered', 'minecraft:the_nether', 1),
  ] } : { kind: 'all', conditions: [itemCondition(item, 1), eventCondition('crafted', item, 1),
    ...(workshop ? [eventCondition('smelt_output_taken', 'iron_ingot', 4, sourceConstraint)] : []),
  ] };
  const capabilityIds = unsupported ? ['travel:nether'] : workshop ? ['skill:smelt', 'skill:craft'] : ['skill:craft'];
  const nodeId = named('node');
  const methodId = named('method');
  const evidenceId = named('evidence');
  const factId = named('inventory');
  const stageId = named('stage');
  const achievementId = named('goal');
  const records = {
    AchievementSpec: [wrap({ id: achievementId, title: unsupported ? 'Enter the Nether (not implemented)' : item,
      contentStatus: 'declared', sources, eligibility: 'unknown', eligibilityEvidenceIds: [], score: null,
      completion, requiredCapabilities: capabilityIds, routes: [{ id: named('route'), stageIds: [stageId] }] })],
    StageSpec: [wrap({ id: stageId, achievementId, templateId: unsupported ? 'template:travel' : 'template:produce',
      contentStatus: unsupported ? 'declared' : 'implemented', completion, exitCondition: null,
      requiredCapabilities: capabilityIds, methodIds: [methodId], sourceConstraints, sources })],
    CapabilitySpec: unsupported ? [] : capabilityIds.map(capabilityId => wrap({ id: capabilityId, version: 'fixture-v1',
      contentStatus: 'implemented', goalKinds: ['item', 'event'], evidenceKinds: ['public_api', 'skill_receipt'], sources })),
    MethodSpec: [wrap({ id: methodId, version: 'fixture-v1', contentStatus: unsupported ? 'declared' : 'implemented',
      skillId: unsupported ? 'travel' : 'craft', requiredCapabilities: capabilityIds,
      preconditions: unsupported ? [] : [itemCondition('iron_ingot', workshop ? 4 : 3)],
      inputs: unsupported ? [] : [{ item: 'iron_ingot', quantity: workshop ? 4 : 3, consumed: true },
        ...(workshop ? [] : [{ item: 'stick', quantity: 2, consumed: true }])],
      outputs: unsupported ? [] : [{ item, quantity: 1 }], quantitySemantics: 'executions',
      outputPerExecution: 1, sourceConstraints: [], sources })],
    TaskNode: [wrap({ id: nodeId, stageId, parentId: null, dependencyIds: [], instanceKey: `${id}:run:stage:binding-v1`,
      completion, methodId: unsupported ? null : methodId, candidateMethodIds: [methodId],
      status: unsupported ? 'blocked' : 'pending', planRevision: 1, budget, waitingFor: null,
      evidenceIds: [], operationId: null, recovery: 'none', attempts: [], excludedCandidateIds: [] })],
    PlanExpansion: [wrap({ id: named('expansion'), stageId, planRevision: 1, factRevision: 1, nodeIds: [nodeId],
      rootNodeIds: [nodeId], frontierNodeIds: [nodeId], reservationIds: unsupported ? [] : [named('reservation')],
      status: unsupported ? 'unsupported' : 'partial', error: unsupported
        ? { code: 'unsupported_capability', category: 'capability', message: 'travel:nether is not registered' } : null, budget })],
    RunSnapshot: [wrap({ id: named('snapshot'), scope, planRevision: 1, factRevision: 1, eventSequence: 3,
      achievementId, stageId, nodeIds: [nodeId], activePath: [nodeId], pendingNodeIds: unsupported ? [] : [nodeId],
      waitingNodeIds: [], blockedNodeIds: unsupported ? [nodeId] : [], completedNodeIds: [], cancelledNodeIds: [],
      reconcileOperationIds: [], budget,
      versions: { code: 'fixture@a719cd12ea40', catalog: 'fixture-v1', config: 'fixture-v1', prompt: 'fixture-v1', model: null } })],
    Evidence: [wrap({ id: evidenceId, scope, eventSequence: 1, origin: 'public_api',
      reference: 'fixture://public/inventory', observedAt: 1000 })],
    Fact: [wrap({ id: factId, scope, eventSequence: 1, kind: 'inventory', subject: 'iron_ingot',
      knowledge: unsupported ? 'unknown' : 'known', quantity: unsupported ? null : workshop ? 0 : 3,
      ownerId: null, location: null, facilityBindingId: null, operationId: null,
      evidenceIds: [evidenceId], observedAt: 1000, expiresAt: 2000 })],
    Reservation: unsupported ? [] : [wrap({ id: named('reservation'), ownerNodeId: nodeId,
      factId, quantity: 3, status: 'active', operationId: null })],
    FactSnapshot: [wrap({ id: named('facts'), scope, factRevision: 1, eventSequence: 3,
      factIds: [factId], reservationIds: unsupported ? [] : [named('reservation')], evidenceIds: [evidenceId] })],
    LedgerQuery: [wrap({ id: named('query'), scope, factRevision: 1, ownerNodeId: nodeId,
      subjects: unsupported ? ['minecraft:the_nether'] : ['iron_ingot'], kinds: ['inventory', 'in_process', 'event'],
      eventTypes: [], includeStale: true, subtractOtherReservations: true })],
    OperationIntent: [], ExecutionReceipt: [],
    AchievementConfirmation: [wrap({ id: named('confirmation'), achievementId, scope,
      local: 'pending', server: 'unknown', competition: 'unknown', eligibility: 'unknown',
      localEvidenceIds: [], serverEvidenceIds: [], competitionEvidenceIds: [] })],
    DecisionContext: [], Decision: [],
  };
  if (!unsupported && !workshop) {
    records.Fact.push(wrap({ id: named('historical-craft'), scope, eventSequence: 1, kind: 'event',
      subject: 'stick', eventType: 'crafted', knowledge: 'known', quantity: 4, ownerId: null,
      location: null, facilityBindingId: null, operationId: null, evidenceIds: [evidenceId],
      observedAt: 1000, expiresAt: null }));
    records.FactSnapshot[0].factIds.push(named('historical-craft'));
  }
  if (workshop) {
    const smeltNodeId = named('smelt-node');
    const smeltMethodId = named('smelt-method');
    const operationId = named('operation');
    const receiptId = named('receipt');
    const inProcessId = named('in-process');
    records.MethodSpec.push(wrap({ id: smeltMethodId, version: 'fixture-v1', contentStatus: 'implemented',
      skillId: 'smelt', requiredCapabilities: ['skill:smelt'], preconditions: [],
      inputs: [{ item: 'iron_ore', quantity: 4, consumed: true }, { item: 'coal', quantity: 1, consumed: true }],
      outputs: [{ item: 'iron_ingot', quantity: 4 }], quantitySemantics: 'output_delta', outputPerExecution: 1,
      sourceConstraints, sources }));
    records.StageSpec[0].methodIds.push(smeltMethodId);
    records.TaskNode[0].dependencyIds.push(smeltNodeId);
    records.TaskNode.push(wrap({ id: smeltNodeId, stageId, parentId: nodeId, dependencyIds: [],
      instanceKey: named('smelt:binding-v1'), completion: eventCondition('smelt_output_taken', 'iron_ingot', 4, sourceConstraint),
      methodId: smeltMethodId, candidateMethodIds: [smeltMethodId], status: 'blocked', planRevision: 1, budget,
      waitingFor: null, evidenceIds: [evidenceId], operationId, recovery: 'reconcile_required',
      attempts: [{ operationId, receiptId, methodId: smeltMethodId }], excludedCandidateIds: [] }));
    records.OperationIntent.push(wrap({ id: operationId, scope, eventSequence: 2, nodeId: smeltNodeId,
      methodId: smeltMethodId, planRevision: 1, budget, requestedAt: 1100 }));
    records.Evidence.push(wrap({ id: named('window-evidence'), scope, eventSequence: 3, origin: 'public_api',
      reference: 'fixture://public/window-view', observedAt: 1200 }));
    const location = { dimension: 'minecraft:overworld', coordinates: [3, 64, 2] };
    records.Fact.push(wrap({ id: inProcessId, scope, eventSequence: 3, kind: 'in_process', subject: 'iron_ore',
      knowledge: 'known', quantity: 4, ownerId: smeltNodeId, location, facilityBindingId: sourceConstraint.bindingId,
      operationId, evidenceIds: [named('window-evidence')], observedAt: 1200, expiresAt: 2200 }));
    records.Fact.push(wrap({ id: sourceConstraint.bindingId, scope, eventSequence: 3, kind: 'facility', subject: 'blast_furnace',
      knowledge: 'known', quantity: null, ownerId: null, location, facilityBindingId: sourceConstraint.bindingId,
      operationId: null, evidenceIds: [named('window-evidence')], observedAt: 1200, expiresAt: 2200 }));
    records.ExecutionReceipt.push(wrap({ id: receiptId, scope, eventSequence: 3, operationId, nodeId: smeltNodeId,
      status: 'unknown', effectFactIds: [inProcessId], evidenceIds: [named('window-evidence')], residualFactIds: [inProcessId],
      error: { code: 'request_timeout', category: 'infrastructure', message: 'Output withdrawal not observed; reconcile before retry.' },
      recovery: 'reconcile_required', startedAt: 1100, endedAt: 1200 }));
    Object.assign(records.Reservation[0], { ownerNodeId: smeltNodeId, factId: inProcessId, quantity: 4,
      status: 'converted', operationId });
    records.PlanExpansion[0].nodeIds.push(smeltNodeId);
    records.PlanExpansion[0].frontierNodeIds = [smeltNodeId];
    records.RunSnapshot[0].nodeIds.push(smeltNodeId);
    records.RunSnapshot[0].activePath.push(smeltNodeId);
    records.RunSnapshot[0].blockedNodeIds.push(smeltNodeId);
    records.RunSnapshot[0].reconcileOperationIds.push(operationId);
    records.RunSnapshot[0].budget = { ...budget, attemptsUsed: 1 };
    records.TaskNode[1].budget = { ...budget, attemptsUsed: 1 };
    records.FactSnapshot[0].factIds.push(inProcessId, sourceConstraint.bindingId);
    records.FactSnapshot[0].evidenceIds.push(named('window-evidence'));
  }
  if (!unsupported) {
    for (const kind of ['stage_plan', 'exception_replan', 'goal_reselect']) {
      const candidateKind = { stage_plan: 'route', exception_replan: 'revision', goal_reselect: 'goal' }[kind];
      const contextId = named(kind);
      const candidateId = named(`${kind}:candidate`);
      const context = wrap({ id: contextId, kind, trigger: `${kind}:fixture-only`, promptVersion: `${kind}-v1`,
        scope, planRevision: 1, factRevision: 1, eventSequence: 3, problemFingerprint: named(`${kind}:semantic-v1`),
        achievementId, stageId, completion, evidenceIds: [evidenceId], budget,
        constraints: { sourceConstraints, safetyRules: ['No new action during stop, danger, reconciliation or expired budget.'],
          forbiddenCandidateIds: [], unknownFactIds: [], inProcessFactIds: workshop ? [named('in-process')] : [],
          reservationIds: [named('reservation')] },
        resources: [{ subject: 'iron_ingot', knowledge: 'known', availableQuantity: 0,
          inProcessQuantity: 0, reservedQuantity: workshop ? 0 : 3, factIds: [factId], evidenceIds: [evidenceId] },
        ...(workshop ? [{ subject: 'iron_ore', knowledge: 'known', availableQuantity: 0,
          inProcessQuantity: 4, reservedQuantity: 0, factIds: [named('in-process')], evidenceIds: [named('window-evidence')] }] : [])],
        candidates: [{ id: candidateId, kind: candidateKind,
          targetId: kind === 'goal_reselect' ? achievementId : stageId,
          summary: 'Hypothetical legal candidate, not permission to call AI for this runtime snapshot.', requiredCapabilities: capabilityIds,
          proposal: { completion, exitCondition: null, sourceConstraints,
            retainResources: [{ item: 'iron_ingot', quantity: workshop ? 4 : 3 }], budget },
          goal: kind === 'goal_reselect' ? { eligibility: 'eligible', eligibilityEvidenceIds: [named('eligibility-evidence')],
            score: null, local: 'pending', server: 'unknown', competition: 'unknown',
            costEstimate: 'unknown', uncertainty: 'Synthetic candidate; not a catalog or runtime eligibility claim.' } : null }],
        projection: { stage: kind === 'stage_plan' ? { routeSummary: 'Compare supported stage routes.' } : null,
          exception: kind === 'exception_replan' ? { activePath: [nodeId], failure: 'Hypothetical verified game blockage after bounded recovery.',
            attemptedCandidateIds: [], forbiddenRetryConditions: ['Do not repeat an unchanged failed route.'] } : null,
          macro: kind === 'goal_reselect' ? { switchingCost: 'unknown', sharedResourceConflicts: ['Retain reserved iron.'],
            remainingGoalIds: [achievementId] } : null },
        diagnostics: { retained: ['completion', 'constraints', 'candidates'], omitted: ['full_history'],
          inputTokens: 1000, tokenCounting: 'synthetic fixture estimate, not tokenizer output', maxInputTokens: 2000 } });
      records.DecisionContext.push(context);
      records.Decision.push(wrap({ id: named(`${kind}:decision`), contextId, kind, promptVersion: context.promptVersion,
        planRevision: 1, factRevision: 1, eventSequence: 3, problemFingerprint: context.problemFingerprint,
        action: 'select', candidateId, reason: 'Protocol demonstration only.' }));
    }
    records.Evidence.push(wrap({ id: named('eligibility-evidence'), scope, eventSequence: 3, origin: 'competition_judge',
      reference: 'fixture://hypothetical-candidate-eligibility', observedAt: 1200 }));
    records.FactSnapshot[0].evidenceIds.push(named('eligibility-evidence'));
  }
  return { id, records };
}

export const HANDOFF_EXAMPLES = deepFreeze([
  example('iron-pickaxe', 'iron_pickaxe'), example('workshop', 'iron_boots'), example('nether', null, true),
]);
