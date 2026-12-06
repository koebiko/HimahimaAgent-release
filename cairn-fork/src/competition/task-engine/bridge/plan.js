import { createHash } from 'node:crypto';
import { PROTOCOL_VERSION, validateProtocol } from '../protocol/index.js';
import { normalizeResourceCondition, searchSubject, toResourceId } from './ids.js';
import { DROP_PROBABILITIES } from '../catalog.js';

const clone = value => structuredClone(value);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function completionFor(leaf, batchSubject) {
  const eventType = leaf.kind === 'discover' ? 'search_completed_batch'
    : leaf.kind === 'deploy' ? 'facility_observed_batch'
      : leaf.kind === 'navigate' ? 'position_verified_batch'
        : leaf.kind === 'craft' ? 'crafted_batch'
          : leaf.kind === 'smelt' ? 'smelt_output_taken_batch'
            : leaf.kind === 'kill' ? 'killed_batch' : 'collected_batch';
  const subject = batchSubject;
  const quantity = ['discover', 'deploy', 'navigate'].includes(leaf.kind) ? 1
    : leaf.outputCount ?? leaf.count ?? 1;
  const sourceConstraint = leaf.kind === 'smelt' && leaf.facility?.bindingId
    ? { facilityType: toResourceId(leaf.facility.type), bindingId: leaf.facility.bindingId,
      sameFacility: true, scope: 'run' } : null;
  return { kind: 'event', eventType, subject, quantity, scope: 'run', sourceConstraint };
}

// Design contract §1.2.3: a probabilistic collect leaf mines a source block
// that differs from the goal item (e.g. gravel → flint). Only items listed in
// DROP_PROBABILITIES are probabilistic; deterministic block-difference sources
// such as cobblestone←stone pass through unchanged. Pure: returns a copy,
// never mutates the input leaf.
export function normalizeCollectLeaf(leaf) {
  if (leaf?.kind !== 'collect' || !DROP_PROBABILITIES[leaf.item] || !leaf.source?.block
    || leaf.source.block === leaf.item) return leaf;
  return { ...leaf, block: leaf.source.block, dropItem: leaf.item };
}

/** Convert the legacy resolver's ordered leaf list into a durable M0 tree. */
export function compileLegacyPlan({ scope, achievementId, stageId, completion, budget, planRevision,
  factRevision, leaves = [], existingNodes = [] } = {}) {
  if (!scope || !budget || !Array.isArray(leaves) || !Number.isSafeInteger(planRevision)
    || !Number.isSafeInteger(factRevision) || !achievementId || !stageId) {
    throw new TypeError('invalid_plan_compilation_input');
  }
  const rootKey = `stage:${scope.runId}:${stageId}`;
  const rootId = `node:${hash([scope.runId, rootKey]).slice(0, 40)}`;
  const prior = new Map(existingNodes.map(node => [node.instanceKey, node]));
  const nodes = [];
  const root = {
    schemaVersion: PROTOCOL_VERSION, id: rootId, stageId, parentId: null, dependencyIds: [],
    instanceKey: rootKey, completion: normalizeResourceCondition(completion), methodId: null,
    candidateMethodIds: [], status: 'pending', planRevision,
    budget: { ...clone(budget), attemptsUsed: prior.get(rootKey)?.budget.attemptsUsed ?? 0,
      modelCallsUsed: prior.get(rootKey)?.budget.modelCallsUsed ?? 0 }, waitingFor: null,
    evidenceIds: [], operationId: null, recovery: 'none', attempts: [], excludedCandidateIds: [],
  };
  nodes.push(root);
  let previousId = null;
  const usedBatchGenerations = new Map();
  for (const leaf of leaves) {
    if (!leaf || typeof leaf.kind !== 'string' || typeof leaf.methodId !== 'string' || !leaf.methodId) {
      throw new TypeError('legacy_leaf_method_missing');
    }
    const source = leaf.source ? { block: leaf.source.block ?? leaf.source.type ?? null,
      dimension: leaf.source.dimension ?? null, pos: leaf.source.pos ?? null } : null;
    const facility = leaf.facility ? { type: leaf.facility.type ?? null, dimension: leaf.facility.dimension ?? null,
      pos: leaf.facility.pos ?? null, bindingId: leaf.facility.bindingId ?? null } : null;
    const target = leaf.target ? { entityId: leaf.target.entityId ?? null, name: leaf.target.name ?? null,
      dimension: leaf.target.dimension ?? null, pos: leaf.target.pos ?? null,
      sourceEventId: leaf.target.sourceEventId ?? null } : null;
    const quantityContract = leaf.kind === 'craft'
      ? { executions: leaf.count ?? null, output: leaf.outputCount ?? null }
      : leaf.kind === 'smelt' ? { batchCount: leaf.count ?? null, output: leaf.outputCount ?? leaf.count ?? null,
        inputs: leaf.inputs ?? null }
        : { output: leaf.outputCount ?? leaf.count ?? null };
    const signature = { kind: leaf.kind, methodId: leaf.methodId, item: leaf.item ?? null,
      types: leaf.kind === 'discover' ? [...(leaf.types ?? [])].sort() : null,
      source, facility, target, quantityContract };
    const baseKey = `leaf:${scope.runId}:${stageId}:${hash(signature).slice(0, 40)}`;
    const candidates = existingNodes.filter(node => node.instanceKey.startsWith(`${baseKey}:g`))
      .map(node => ({ node, generation: Number(node.instanceKey.slice(`${baseKey}:g`.length)) }))
      .filter(entry => Number.isSafeInteger(entry.generation) && entry.generation >= 0)
      .sort((left, right) => left.generation - right.generation);
    const used = usedBatchGenerations.get(baseKey) ?? new Set();
    const activeGeneration = candidates.find(entry => !used.has(entry.generation)
      && ['pending', 'waiting', 'blocked'].includes(entry.node.status));
    const last = candidates.at(-1);
    let generation = activeGeneration?.generation
      ?? (last ? Math.max(...candidates.map(entry => entry.generation)) + 1 : 0);
    while (used.has(generation)) generation++;
    used.add(generation);
    usedBatchGenerations.set(baseKey, used);
    const instanceKey = `${baseKey}:g${generation}`;
    const id = `node:${hash([scope.runId, instanceKey]).slice(0, 40)}`;
    const batchSubject = `batch:${hash([scope.runId, id]).slice(0, 40)}`;
    const old = prior.get(instanceKey);
    const node = {
      schemaVersion: PROTOCOL_VERSION, id, stageId, parentId: rootId,
      dependencyIds: previousId ? [previousId] : [], instanceKey,
      completion: completionFor(leaf, batchSubject), methodId: leaf.methodId, candidateMethodIds: [leaf.methodId],
      status: old?.status && ['pending', 'waiting', 'blocked', 'completed', 'cancelled'].includes(old.status)
        ? old.status : 'pending',
      planRevision, budget: { ...clone(budget), attemptsUsed: old?.budget?.attemptsUsed ?? 0,
        modelCallsUsed: old?.budget?.modelCallsUsed ?? 0 },
      waitingFor: old?.waitingFor ?? null, evidenceIds: old?.evidenceIds ? [...old.evidenceIds] : [],
      operationId: old?.operationId ?? null, recovery: old?.recovery ?? 'none',
      attempts: old?.attempts ? clone(old.attempts) : [],
      excludedCandidateIds: old?.excludedCandidateIds ? [...old.excludedCandidateIds] : [],
    };
    nodes.push(node);
    previousId = id;
  }
  const expansion = validateProtocol('PlanExpansion', {
    schemaVersion: PROTOCOL_VERSION, id: `expansion:${hash([scope.runId, stageId, planRevision]).slice(0, 40)}`,
    stageId, planRevision, factRevision, nodeIds: nodes.map(node => node.id), rootNodeIds: [rootId],
    frontierNodeIds: [previousId ? nodes[1].id : rootId], reservationIds: [], status: 'ready', error: null,
    budget: clone(budget),
  });
  return { expansion, nodes: nodes.map(node => validateProtocol('TaskNode', node)), reservations: [] };
}

