import { createHash } from 'node:crypto';
import { RECIPES, RECIPE_DATA_METADATA, ACQUISITION_SOURCES, SMELTING_RULES, KILL_SOURCES } from '../catalog.js';
import { executeLeaf } from '../executor.js';
import { classifyExecutionFailure } from '../recovery/index.js';
import { PROTOCOL_VERSION, ProtocolError, validateProtocol } from '../protocol/index.js';
import { createMethodRegistry } from './index.js';

export function createLegacyMethodRegistry({ client, readFacts, onResult, facilities = [], now = Date.now } = {}) {
  if (!client || typeof readFacts !== 'function' || (onResult !== undefined && typeof onResult !== 'function')) {
    throw new ProtocolError('invalid_semantics', '$.legacyBackend');
  }
  const registry = createMethodRegistry();
  const sources = [{ document: 'cairn-fork/src/competition/task-engine/catalog.js',
    revision: `minecraft-data@${RECIPE_DATA_METADATA.packageVersion}:${RECIPE_DATA_METADATA.recipeDigest}`,
    license: null, adaptation: 'Existing local catalog and executeLeaf delegation; no external code transplanted.' }];
  const boundFacilities = facilities.filter(facility => facility.verified === true && facility.bindingId
    && facility.sourceEventId && Array.isArray(facility.pos) && facility.dimension).map(facility => structuredClone(facility));
  const constraintFor = facility => ({ facilityType: facility.type, bindingId: facility.bindingId,
    sameFacility: true, scope: 'run' });
  for (const kind of ['craft', 'collect', 'smelt']) registry.registerCapability({
    schemaVersion: PROTOCOL_VERSION, id: `legacy:${kind}`, version: '1', contentStatus: 'implemented',
    goalKinds: ['item'], evidenceKinds: ['public_api', 'skill_receipt'], sources,
  });
  function register({ id, kind, item, inputs, outputCount, facility, source, inputItem, fuel }) {
    const skillId = `legacy:${createHash('sha256').update(id).digest('hex')}`;
    registry.registerSkill({ id: skillId, execute: async request => {
      const startedAt = now();
      const facts = await readFacts();
      const amount = request.executions * outputCount;
      const leaf = { key: id, methodId: id, kind, item,
        count: kind === 'craft' ? request.executions : amount, outputCount: amount,
        ...(facility ? { facility } : {}),
        ...(inputItem ? { input: inputItem } : {}),
        ...(fuel ? { fuel, inputs: { [inputItem]: amount, [fuel]: request.executions } } : {}),
      };
      if (source) {
        const observed = facts?.knownSources?.find(entry => entry.block === source.block);
        if (observed) leaf.source = observed;
      }
      const result = await executeLeaf({ client, leaf, facts, signal: request.signal,
        deadlineAt: request.deadlineAt, now });
      if (onResult) await onResult(result, request.intent);
      const evidenceIds = [...new Set(Object.entries(result.evidence ?? {})
        .filter(([key, value]) => /EventId$|^eventId$/.test(key) && typeof value === 'string')
        .map(([, value]) => value))];
      const success = result.ok === true && evidenceIds.length > 0;
      const status = success ? 'success' : result.status === 'unsupported' ? 'unsupported' : 'unknown';
      return validateProtocol('ExecutionReceipt', {
        schemaVersion: request.intent.schemaVersion, id: `receipt:${createHash('sha256').update(request.intent.id).digest('hex')}`,
        scope: request.intent.scope, eventSequence: request.intent.eventSequence + 1,
        operationId: request.intent.id, nodeId: request.intent.nodeId, status,
        effectFactIds: [], evidenceIds, residualFactIds: [],
        error: success ? null : { code: 'legacy_execution_unverified', category: status === 'unsupported' ? 'capability' : 'observation',
          message: result.reason ?? 'Legacy backend did not establish completion.' },
        recovery: success ? 'none' : status === 'unsupported' ? 'terminal' : 'reconcile_required',
        startedAt, endedAt: now(),
      });
    } });
    registry.registerMethod({ schemaVersion: PROTOCOL_VERSION, id, version: '1', contentStatus: 'implemented',
      skillId, requiredCapabilities: [`legacy:${kind}`], preconditions: [], inputs,
      outputs: [{ item, quantity: outputCount }], quantitySemantics: 'executions', outputPerExecution: outputCount,
      sourceConstraints: facility ? [constraintFor(facility)] : [], sources });
  }
  for (const [item, recipes] of Object.entries(RECIPES)) {
    for (const recipe of recipes.filter(candidate => candidate.status === 'ready')) {
      const bindings = recipe.facility === 'inventory' ? [null]
        : boundFacilities.filter(facility => facility.type === recipe.facility);
      for (const facility of bindings) register({ id: facility
        ? `craft:${createHash('sha256').update(`${recipe.methodId}:${facility.bindingId}`).digest('hex')}` : recipe.methodId,
      kind: 'craft', item, outputCount: recipe.outputCount, facility,
      inputs: Object.entries(recipe.inputs).map(([ingredient, quantity]) => ({ item: ingredient, quantity, consumed: true })) });
    }
  }
  for (const [item, acquisition] of Object.entries(ACQUISITION_SOURCES)) {
    for (const source of acquisition) register({ id: `collect:${item}:${source.block}`, kind: 'collect', item,
      outputCount: 1, source,
      inputs: source.requiredTool ? [{ item: source.requiredTool, quantity: 1, consumed: false }] : [] });
  }
  for (const [item, rule] of Object.entries(SMELTING_RULES)) {
    for (const facility of boundFacilities.filter(binding => rule.furnaceTypes.includes(binding.type))) {
      for (const input of rule.inputSources) {
        for (let batch = rule.itemsPerFuelEstimate; batch >= 1; batch--) {
          for (const fuel of rule.fuels) {
            const identity = `${item}:${input.item}:${facility.bindingId}${fuel === rule.fuel ? '' : `:${fuel}`}`;
            const digest = createHash('sha256').update(identity).digest('hex');
            register({ id: `smelt:${String(rule.itemsPerFuelEstimate - batch).padStart(3, '0')}:${digest}`,
              kind: 'smelt', item, inputItem: input.item, outputCount: batch, facility, fuel,
              inputs: [{ item: input.item, quantity: input.unitsPerOutput * batch, consumed: true },
                { item: fuel, quantity: 1, consumed: true }] });
          }
        }
      }
    }
  }

  // Contract §2.2 kill_collect family. Block B registers the capability and
  // kill:<drop> methods offline; the executor kill branch (attack / verifyEffect)
  // lands in block C. Dispatching a kill method in this stage reaches executeLeaf
  // without a kill branch and returns unsupported_leaf — the expected inter-block
  // window; offline tests never dispatch kill execution. The target-observed and
  // weapon precondition is enforced by planning-side filtering (planning-state /
  // resolver). The M0 Condition schema has no entity-observation kind, so
  // MethodSpec.preconditions is recorded empty by schema limitation, not because
  // the precondition does not exist.
  const killSources = [sources[0], {
    document: 'docs/project/kill-collect-mine-design-2026-11-19.md',
    revision: 'kill-collect-mine-design/2026-11-19',
    license: null,
    adaptation: 'Mob→drop mapping crosschecked against vanilla 1.21.11 loot tables and Odyssey pre_collect.json; conservative minimum one drop per execution.',
  }];
  registry.registerCapability({ schemaVersion: PROTOCOL_VERSION, id: 'resource:kill_collect', version: '1',
    contentStatus: 'implemented', goalKinds: ['item'], evidenceKinds: ['public_api', 'skill_receipt'],
    sources: killSources });
  const killTargetOf = observed => observed ? {
    entityId: observed.entityId ?? null, name: observed.name ?? null,
    pos: observed.pos ? [...observed.pos] : null, dimension: observed.dimension ?? null,
    sourceEventId: observed.sourceEventId ?? null,
  } : null;
  const killKnownNoEffect = new Set(['collect_source_unverified', 'collect_source_observation_unknown',
    'collect_source_exhausted', 'collect_source_mismatch', 'collect_target_not_found',
    'unsupported_leaf', 'unsupported_workstation', 'unsupported_smelting_input',
    'invalid_leaf_count', 'invalid_api_parameters', 'survival_blocked', 'path_blocked',
    'missing_tool', 'missing_materials', 'missing_smelting_materials', 'facility_unverified',
    'facility_changed_or_unknown', 'navigation_position_unverified', 'no_safe_workstation_site',
    'missing_workstation_item', 'workstation_site_changed', 'kill_target_unverified',
    'kill_target_observation_unknown', 'kill_target_survived', 'kill_no_inventory_gain',
    'leaf_output_unverified', 'leaf_receipt_unverified']);
  const killKnownAfterDispatch = new Set(['collect_source_exhausted', 'collect_source_unverified',
    'collect_source_mismatch', 'collect_target_not_found', 'path_blocked', 'missing_tool',
    'missing_materials', 'missing_smelting_materials', 'facility_unverified',
    'facility_changed_or_unknown', 'navigation_position_unverified', 'no_safe_workstation_site',
    'missing_workstation_item', 'workstation_site_changed', 'kill_target_survived',
    'kill_no_inventory_gain', 'leaf_output_unverified', 'leaf_receipt_unverified']);
  for (const [drop, { mob }] of Object.entries(KILL_SOURCES)) {
    const id = `kill:${drop}`;
    const skillId = `legacy:${createHash('sha256').update(id).digest('hex')}`;
    registry.registerSkill({ id: skillId, execute: async request => {
      const startedAt = now();
      const before = await readFacts();
      const beforeIds = new Set((before?.observations ?? []).map(entry => entry.eventId));
      // The legacy backend has no resolver-bound target on the dispatch request;
      // pick the nearest visible same-name mob instead of the first roster match.
      // The executor re-verifies this record against fresh facts by
      // (entityId, name, pos, dimension, sourceEventId) before attacking.
      const observed = (before?.knownEntities ?? []).filter(entry => entry.name === mob)
        .sort((a, b) => (a.dist ?? Infinity) - (b.dist ?? Infinity))[0];
      const leaf = { key: id, methodId: id, kind: 'kill', item: drop, count: request.executions,
        outputCount: request.executions, target: killTargetOf(observed) };
      const result = await executeLeaf({ client, leaf, facts: before, signal: request.signal,
        deadlineAt: request.deadlineAt, now });
      if (onResult) await onResult(result, request.intent);
      const known = (result.facts?.observations ?? []).filter(entry => entry.outcome === 'known');
      const publicIds = new Set(known.map(entry => entry.eventId));
      const fresh = known.filter(entry => !beforeIds.has(entry.eventId)).map(entry => entry.eventId);
      const references = Object.values(result.evidence ?? {}).filter(value => typeof value === 'string' && publicIds.has(value));
      const evidenceIds = [...new Set([...references, ...fresh])];
      const success = result.ok === true && fresh.length > 0;
      const reason = success ? null : result.reason ?? 'execution_failed';
      const classification = success ? null : classifyExecutionFailure({ reason,
        dispatched: Boolean(result.actionResult) && !killKnownAfterDispatch.has(reason),
        effectKnown: result.status === 'unsupported' || killKnownNoEffect.has(reason),
        effectKnowledge: killKnownNoEffect.has(reason) || result.status === 'unsupported' ? 'known' : undefined,
        targetGained: result.changes?.[drop] > 0 ? result.changes[drop] : 0,
        residualEvidenceIds: result.residualEvidenceIds ?? [], progressEvidenceIds: fresh });
      const status = success ? 'success' : result.status === 'unsupported' ? 'unsupported'
        : classification.effectKnowledge === 'unknown' ? 'unknown'
          : classification.status === 'partial' ? 'partial' : 'failed';
      const recovery = success ? 'none' : status === 'unsupported' || classification.recoveryScope === 'terminal'
        ? 'terminal' : status === 'unknown' ? 'reconcile_required' : 'retry_allowed';
      return validateProtocol('ExecutionReceipt', {
        schemaVersion: PROTOCOL_VERSION, id: `receipt:${createHash('sha256').update(request.intent.id).digest('hex')}`,
        scope: request.intent.scope, eventSequence: request.intent.eventSequence + 1,
        operationId: request.intent.id, nodeId: request.intent.nodeId, status, effectFactIds: [], evidenceIds,
        residualFactIds: [], recovery,
        error: success ? null : { code: reason, category: classification.recoveryScope === 'terminal' ? 'contract'
          : ['survival_blocked', 'unsafe'].includes(reason) ? 'safety'
            : ['request_timeout', 'request_failed', 'connection_refused', 'connection_reset'].includes(reason)
              ? 'infrastructure' : status === 'unsupported' ? 'capability' : 'game', message: reason },
        startedAt, endedAt: now(),
      });
    } });
    registry.registerMethod({ schemaVersion: PROTOCOL_VERSION, id, version: '1', contentStatus: 'implemented',
      skillId, requiredCapabilities: ['resource:kill_collect'], preconditions: [], inputs: [],
      outputs: [{ item: drop, quantity: 1 }], quantitySemantics: 'executions', outputPerExecution: 1,
      sourceConstraints: [], sources: killSources });
  }
  return registry;
}
