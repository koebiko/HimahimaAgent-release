import { createHash } from 'node:crypto';
import { executeLeaf } from '../executor.js';
import { ACQUISITION_SOURCES, RECIPES } from '../catalog.js';
import { validateProtocol, PROTOCOL_VERSION, ProtocolError } from '../protocol/index.js';
import { toResourceId, fromResourceId } from './ids.js';
import { classifyExecutionFailure } from '../recovery/index.js';

const registrations = new WeakMap();
const KINDS = new Set(['discover', 'navigate', 'deploy', 'collect', 'craft', 'smelt', 'kill']);
const positive = value => Number.isSafeInteger(value) && value > 0;
const samePos = (left, right) => Array.isArray(left) && Array.isArray(right)
  && left.length === 3 && right.length === 3 && left.every((value, index) => value === right[index]);

export function classifyResourceLeafFailure(input = {}) {
  if (input.reason !== 'path_not_found') return classifyExecutionFailure(input);
  return classifyExecutionFailure({ ...input, dispatched: false, effectKnown: true, effectKnowledge: 'known' });
}
const location = value => value ? [value.dimension ?? null, value.pos ?? null, value.type ?? value.block ?? null,
  value.bindingId ?? null] : null;

/** Register an existing verified executor leaf as an actual M6 backend.
 * Resolving and deriving a task graph remain the controller's responsibilities.
 * A successful empty discovery proves a query ran, not that a resource exists.
 */
export function registerResourceLeaf(registry, options) {
  const { client, readFacts, onResult, now = Date.now, executeOptions = {} } = options ?? {};
  let leaf = options?.leaf;
  if (!KINDS.has(leaf?.kind) || !client || typeof client.call !== 'function'
    || typeof readFacts !== 'function' || (onResult !== undefined && typeof onResult !== 'function')) {
    throw new ProtocolError('invalid_semantics', '$.resourceBackend');
  }
  // Smelting has discrete fuel batches: 8 outputs + 1 coal cannot be
  // represented as eight integer-input executions each consuming 1/8 coal.
  const executions = ['craft', 'collect'].includes(leaf.kind) ? leaf.count : 1;
  if (!positive(executions)) throw new ProtocolError('invalid_semantics', '$.resourceBackend.count');
  const outputTotal = leaf.outputCount ?? leaf.count ?? 1;
  const perExecution = leaf.kind === 'collect' ? 1 : leaf.kind === 'smelt' ? outputTotal
    : leaf.kind === 'craft' ? outputTotal / executions : 1;
  if (!positive(perExecution)) throw new ProtocolError('invalid_semantics', '$.resourceBackend.output');
  const item = fromResourceId(leaf.item);
  const inputs = [];
  if (leaf.kind === 'collect') {
    const source = (ACQUISITION_SOURCES[item] ?? []).find(entry => !leaf.source || entry.block === leaf.source.block);
    if (source?.requiredTool) inputs.push({ item: toResourceId(source.requiredTool), quantity: 1, consumed: false });
  } else if (leaf.kind === 'deploy') inputs.push({ item: toResourceId(item), quantity: 1, consumed: true });
  else if (leaf.kind === 'craft') {
    const declared = leaf.inputs && Object.fromEntries(Object.entries(leaf.inputs)
      .map(([name, total]) => [fromResourceId(name), total / executions]));
    const recipes = (RECIPES[item] ?? []).filter(recipe => recipe.outputCount === perExecution);
    const recipe = recipes.find(recipe => !declared || JSON.stringify(Object.entries(recipe.inputs).sort())
      === JSON.stringify(Object.entries(declared).sort()));
    if (!recipe || !declared && recipes.length !== 1) throw new ProtocolError('invalid_semantics', '$.resourceBackend.recipe');
    for (const [name, quantity] of Object.entries(recipe.inputs)) inputs.push({ item: toResourceId(name), quantity, consumed: true });
    // Persist the actual recipe consumption even when an explicit route omitted it.
    leaf = { ...leaf, inputs: Object.fromEntries(Object.entries(recipe.inputs).map(([name, quantity]) => [name, quantity * executions])) };
  }
  else if (leaf.inputs) {
    for (const [name, total] of Object.entries(leaf.inputs)) {
      const quantity = total / executions;
      if (!positive(quantity)) throw new ProtocolError('invalid_semantics', '$.resourceBackend.inputs');
      inputs.push({ item: toResourceId(name), quantity, consumed: true });
    }
  }
  const sourceConstraints = leaf.facility?.bindingId ? [{ facilityType: toResourceId(leaf.facility.type),
    bindingId: leaf.facility.bindingId, sameFacility: true, scope: 'run' }] : [];
  const targetLocation = leaf.target ? [leaf.target.entityId ?? null, leaf.target.name ?? null,
    leaf.target.dimension ?? null, leaf.target.pos ?? null, leaf.target.sourceEventId ?? null] : null;
  const signature = [leaf.kind, leaf.methodId ?? null, leaf.item ?? null, location(leaf.source), location(leaf.facility),
    [...(leaf.types ?? [])].sort(), leaf.radius ?? null, leaf.limit ?? null, leaf.pos ?? null, leaf.range ?? null,
    perExecution, leaf.input ?? null, leaf.inputs ?? null, targetLocation];
  const digest = createHash('sha256').update(JSON.stringify(signature)).digest('hex');
  const methodId = `resource:${leaf.kind}:${digest}`;
  const capabilityId = `resource:${leaf.kind}`;
  if (!registrations.has(registry)) registrations.set(registry, { entries: new Map(), capabilities: new Set() });
  const cache = registrations.get(registry);
  const binding = { ...options, leaf: structuredClone(leaf) };
  if (cache.entries.has(methodId)) {
    cache.entries.set(methodId, binding);
    return { methodId, executions };
  }
  const sources = [{ document: 'cairn-fork/src/competition/task-engine/executor.js', revision: 'resource-leaf-adapter/1',
    license: null, adaptation: 'Delegate to the existing executor; public effects are verified, no external implementation ported.' }];
  if (!cache.capabilities.has(capabilityId)) {
    registry.registerCapability({ schemaVersion: PROTOCOL_VERSION, id: capabilityId, version: '1',
      contentStatus: 'implemented', goalKinds: ['item', 'event', 'location'],
      evidenceKinds: ['public_api', 'skill_receipt'], sources });
    cache.capabilities.add(capabilityId);
  }
  const skillId = `skill:${methodId}`;
  registry.registerSkill({ id: skillId, execute: async request => {
    if (request.signal?.aborted) throw new ProtocolError('cancelled');
    const current = cache.entries.get(methodId);
    const startedAt = (current.now ?? now)();
    const before = await current.readFacts();
    const beforeIds = new Set((before.observations ?? []).map(entry => entry.eventId));
    const selected = structuredClone(current.leaf);
    if (['collect', 'craft', 'smelt'].includes(selected.kind)) {
      selected.count = selected.kind === 'smelt' ? request.executions * perExecution : request.executions;
      selected.outputCount = request.executions * perExecution;
    }
    if (selected.source) {
      const source = before.knownSources?.find(entry => entry.dimension === selected.source.dimension
        && entry.block === selected.source.block && samePos(entry.pos, selected.source.pos));
      if (source) selected.source = structuredClone(source);
    }
    if (selected.facility) {
      const facility = before.facilities?.find(entry => entry.dimension === selected.facility.dimension
        && entry.type === selected.facility.type && samePos(entry.pos, selected.facility.pos));
      if (facility) selected.facility = { ...structuredClone(facility), bindingId: selected.facility.bindingId };
    }
    if (selected.target) {
      const bound = before.knownEntities?.find(entry => entry.entityId === selected.target.entityId)
        ?? before.knownEntities?.find(entry => entry.name === selected.target.name
          && (!selected.target.dimension || entry.dimension === selected.target.dimension)
          && (!selected.target.pos || samePos(entry.pos, selected.target.pos)));
      if (bound) selected.target = structuredClone(bound);
    }
    const result = await executeLeaf({ ...current.executeOptions, client: current.client, leaf: selected,
      facts: before, signal: request.signal, deadlineAt: request.deadlineAt, now: current.now ?? now });
    if (current.onResult) await current.onResult(result, request.intent);
    const known = (result.facts?.observations ?? []).filter(entry => entry.outcome === 'known');
    const publicIds = new Set(known.map(entry => entry.eventId));
    const fresh = known.filter(entry => !beforeIds.has(entry.eventId)).map(entry => entry.eventId);
    const references = Object.values(result.evidence ?? {}).filter(value => typeof value === 'string' && publicIds.has(value));
    const evidenceIds = [...new Set([...references, ...fresh])];
    const success = result.ok === true && fresh.length > 0;
    const knownNoEffect = new Set(['collect_source_unverified', 'collect_source_observation_unknown',
      'collect_source_exhausted', 'collect_source_mismatch', 'collect_target_not_found',
      'unsupported_leaf', 'unsupported_workstation', 'unsupported_smelting_input',
      'invalid_leaf_count', 'invalid_api_parameters', 'survival_blocked', 'path_blocked',
      'missing_tool', 'missing_materials', 'missing_smelting_materials', 'facility_unverified',
      'facility_changed_or_unknown', 'navigation_position_unverified', 'no_safe_workstation_site',
      'missing_workstation_item', 'workstation_site_changed', 'kill_target_unverified',
      'kill_target_observation_unknown', 'kill_target_survived', 'kill_no_inventory_gain',
      'leaf_output_unverified', 'leaf_receipt_unverified']);
    const reason = success ? null : result.reason ?? 'execution_failed';
    const knownAfterDispatch = new Set(['collect_source_exhausted', 'collect_source_unverified',
      'collect_source_mismatch', 'collect_target_not_found', 'path_blocked', 'missing_tool',
      'missing_materials', 'missing_smelting_materials', 'facility_unverified',
      'facility_changed_or_unknown', 'navigation_position_unverified', 'no_safe_workstation_site',
      'missing_workstation_item', 'workstation_site_changed', 'kill_target_survived',
      'kill_no_inventory_gain', 'leaf_output_unverified', 'leaf_receipt_unverified']);
    const classification = success ? null : classifyResourceLeafFailure({ reason,
      dispatched: Boolean(result.actionResult) && !knownAfterDispatch.has(reason),
      effectKnown: result.status === 'unsupported' || knownNoEffect.has(reason),
      effectKnowledge: knownNoEffect.has(reason) || result.status === 'unsupported' ? 'known' : undefined,
      targetGained: result.changes?.[item] > 0 ? result.changes[item] : 0,
      residualEvidenceIds: result.residualEvidenceIds ?? [],
      progressEvidenceIds: fresh,
    });
    const status = success ? 'success' : result.status === 'unsupported' ? 'unsupported'
      : classification.effectKnowledge === 'unknown' ? 'unknown'
        : classification.status === 'partial' ? 'partial' : 'failed';
    const recovery = success ? 'none' : status === 'unsupported' || classification.recoveryScope === 'terminal'
      ? 'terminal' : status === 'unknown' ? 'reconcile_required' : 'retry_allowed';
    return validateProtocol('ExecutionReceipt', {
      schemaVersion: PROTOCOL_VERSION,
      id: `receipt:${createHash('sha256').update(request.intent.id).digest('hex')}`, scope: request.intent.scope,
      eventSequence: request.intent.eventSequence + 1, operationId: request.intent.id, nodeId: request.intent.nodeId,
      status, effectFactIds: [], evidenceIds, residualFactIds: [],
      recovery,
      error: success ? null : { code: reason, category: classification.recoveryScope === 'terminal' ? 'contract'
        : ['survival_blocked', 'unsafe'].includes(reason) ? 'safety'
          : ['request_timeout', 'request_failed', 'connection_refused', 'connection_reset'].includes(reason)
            ? 'infrastructure' : status === 'unsupported' ? 'capability' : 'game',
        message: reason },
      startedAt, endedAt: (current.now ?? now)(),
    });
  } });
  registry.registerMethod({ schemaVersion: PROTOCOL_VERSION, id: methodId, version: '1', contentStatus: 'implemented',
    skillId, requiredCapabilities: [capabilityId], preconditions: [], inputs,
    outputs: ['craft', 'collect', 'smelt', 'kill'].includes(leaf.kind) ? [{ item: toResourceId(item), quantity: perExecution }] : [],
    quantitySemantics: 'executions', outputPerExecution: perExecution, sourceConstraints, sources });
  cache.entries.set(methodId, binding);
  return { methodId, executions };
}
