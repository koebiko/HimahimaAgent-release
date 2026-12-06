import { createHash } from 'node:crypto';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sameInventory = (left, right) => left && right
  && [...new Set([...Object.keys(left), ...Object.keys(right)])].every(item => (left[item] ?? 0) === (right[item] ?? 0));
const emptyFurnace = (view, type) => view?.window === type && view.info?.burning === false
  && ['input', 'fuel', 'output'].every(key => Array.isArray(view.sections?.[key]) && view.sections[key].length === 0);

export function proveBlockedCollection({ context, intent, node, facts, sequence, at }) {
  const source = context?.leaf?.source;
  if (context?.operationId !== intent.id || context.leaf.kind !== 'collect' || !source
    || facts.status?.ready !== true || ![null, false].includes(facts.status.busy) || !facts.inventory) return null;
  const observations = facts.observations.filter(entry => entry.outcome === 'known'
    && entry.startedAt >= context.reconcileStartedAt && entry.endedAt <= at);
  const block = facts.blockObservations.findLast(entry => entry.dimension === source.dimension
    && JSON.stringify(entry.pos) === JSON.stringify(source.pos));
  if (!block || !observations.some(entry => entry.query === 'get_block' && entry.eventId === block.sourceEventId)
    || !['status', 'inventory', 'get_entities'].every(query => observations.some(entry => entry.query === query))) return null;
  if ((facts.knownDrops ?? []).some(drop => drop.observedAt >= context.reconcileStartedAt
    && Array.isArray(drop.pos) && Math.hypot(...drop.pos.map((value, index) => value - source.pos[index])) <= 6
    && (!drop.item || drop.item.replace(/^minecraft:/, '') === context.leaf.item))) return null;
  const id = `evidence:blocked:${hash([intent.id, sequence]).slice(0, 40)}`;
  const evidence = { schemaVersion: '1.0.0', id, scope: intent.scope, eventSequence: sequence,
    origin: 'public_api', observedAt: at, reference: JSON.stringify({ operationId: intent.id, nodeId: node.id,
      outcome: 'blocked', item: context.leaf.item, source, observedBlock: block.name,
      inventory: facts.inventory, observations: observations.map(entry => ({ eventId: entry.eventId,
        query: entry.query, startedAt: entry.startedAt, endedAt: entry.endedAt })) }) };
  const fact = { schemaVersion: '1.0.0', id: `fact:blocked:${hash([intent.id, sequence]).slice(0, 40)}`,
    scope: intent.scope, eventSequence: sequence, kind: 'event', eventType: 'operation_blocked',
    subject: node.completion.subject, knowledge: 'known', quantity: 1, ownerId: node.id,
    location: { dimension: source.dimension, coordinates: [...source.pos] }, facilityBindingId: null,
    operationId: intent.id, evidenceIds: [id], observedAt: at, expiresAt: null };
  return { evidence: [evidence], facts: [fact], reservations: [], evidenceIds: [id] };
}

/**
 * Contract §2.4 four-branch kill effect evaluation, pure over the latest facts:
 *  1. bound target still visible            → known, satisfied=false
 *  2. target gone + stock gained + pickup  → known, satisfied=true
 *  3. target gone, no matching drop        → known, satisfied=false
 *  4. observation itself unavailable       → known=false (do not judge)
 */
export function evaluateKillEffect({ facts, leaf, beforeInventory, beforeEventSeq }) {
  const target = leaf?.target;
  const entityObservation = [...(facts.observations ?? [])].reverse().find(entry =>
    entry.query === 'get_entities' && entry.outcome === 'known');
  const inventoryObservation = facts.inventoryObservations?.at(-1);
  const inventoryPublic = inventoryObservation && (facts.observations ?? []).find(entry =>
    entry.eventId === inventoryObservation.eventId && entry.query === 'inventory');
  const targetRecord = target && (facts.knownEntities ?? []).find(entry =>
    (entry.entityId === target.entityId || entry.name === target.name)
    && (!entityObservation || entry.sourceEventId === entityObservation.eventId));
  const expected = leaf.outputCount ?? leaf.count ?? 1;
  const gained = (facts.inventory?.[leaf.item] ?? 0) - (beforeInventory?.[leaf.item] ?? 0);
  const pickupMatch = (facts.serverEvents ?? []).some(event => event.type === 'pickup'
    && event.item === leaf.item && (beforeEventSeq == null || event.seq > beforeEventSeq));
  // Branch 4: no latest known entity scan → unknown, keep quarantined. A
  // missing observation must never be read as "target vanished"; stale stock
  // gains or pickup events from an earlier op cannot prove this kill.
  if (!entityObservation) return { known: false, satisfied: false, evidenceIds: [] };
  // Branch 1: bound target still visible → effect did not happen.
  if (targetRecord) {
    return { known: true, satisfied: false,
      evidenceIds: entityObservation ? [entityObservation.eventId] : [] };
  }
  if (facts.inventory === null || !inventoryPublic || inventoryPublic.outcome !== 'known') {
    return { known: false, satisfied: false, evidenceIds: [] };
  }
  // Branch 2: target gone, stock gained, pickup event attributed to this op.
  if (gained >= expected && pickupMatch) {
    return { known: true, satisfied: true, evidenceIds: [...new Set([
      ...(entityObservation ? [entityObservation.eventId] : []), inventoryObservation.eventId])] };
  }
  // Branch 3: target gone but no matching drop — effect is not ours.
  return { known: true, satisfied: false, evidenceIds: [inventoryObservation.eventId] };
}

/** A missing receipt never authorizes replay. Only public observations after an
 * idle checkpoint, matching pre-stock, and (for smelt) an empty bound furnace
 * can establish no effect. Production provenance cannot be recovered from a delta. */
export function proveNoEffect({ context, intent, node, facts, snapshot, sequence, at, furnaceView = null }) {
  if (!context || context.operationId !== intent.id || facts.status?.ready !== true
    || ![null, false].includes(facts.status.busy) || facts.inventory === null
    || !sameInventory(context.beforeInventory, facts.inventory)
    || snapshot.ledger.facts.some(fact => fact.operationId === intent.id
      && (fact.kind === 'event' && !fact.eventType.endsWith('_no_effect')
        || fact.kind === 'in_process' && (fact.knowledge !== 'known' || fact.quantity > 0)))) return null;
  const leaf = context.leaf;
  if (!['discover', 'navigate', 'craft', 'collect', 'smelt', 'kill'].includes(leaf.kind)) return null;
  if (leaf.kind === 'smelt' && (!emptyFurnace(furnaceView, leaf.facility?.type)
    || !emptyFurnace(context.beforeFurnace, leaf.facility?.type))) return null;
  // Collection may leave a mined block or dropped item even with unchanged stock.
  // Such residual world effects require a source-specific recovery method.
  if (leaf.kind === 'collect') {
    const source = leaf.source;
    const block = source && facts.blockObservations.findLast(entry => entry.dimension === source.dimension
      && JSON.stringify(entry.pos) === JSON.stringify(source.pos));
    if (!block || block.name !== source.block || !facts.observations.some(entry =>
      entry.eventId === block.sourceEventId && entry.outcome === 'known'
      && entry.startedAt >= context.reconcileStartedAt)) return null;
  }
  // Kill no-effect: a fresh entity scan and unchanged stock with no matching
  // pickup event prove this dispatch yielded nothing. The bound mob may still
  // be alive (attack missed) or may have vanished to another actor (drop lost);
  // both are settled as no effect here, never as a fabricated kill.
  if (leaf.kind === 'kill') {
    const entityObservation = facts.observations.findLast(entry => entry.query === 'get_entities'
      && entry.outcome === 'known' && entry.startedAt >= context.reconcileStartedAt);
    const pickupAfter = (facts.serverEvents ?? []).some(event => event.type === 'pickup'
      && event.item === leaf.item
      && (context.beforeEventSeq === undefined || event.seq > context.beforeEventSeq));
    if (!entityObservation || pickupAfter) return null;
  }
  const requiredQueries = leaf.kind === 'kill' ? ['status', 'inventory', 'get_entities'] : ['status', 'inventory'];
  const observations = facts.observations.filter(entry => entry.outcome === 'known'
    && entry.startedAt >= context.reconcileStartedAt && requiredQueries.includes(entry.query));
  if (!requiredQueries.every(query => observations.some(entry => entry.query === query))) return null;
  const id = `evidence:reconcile:${hash([intent.id, sequence]).slice(0, 40)}`;
  const evidence = { schemaVersion: '1.0.0', id, scope: intent.scope, eventSequence: sequence,
    origin: 'public_api', reference: JSON.stringify({ operationId: intent.id, nodeId: node.id, outcome: 'no_effect',
      beforeInventoryEventId: context.beforeInventoryEventId ?? null,
      beforeInventory: context.beforeInventory,
      observations: observations.map(entry => ({ eventId: entry.eventId, query: entry.query,
        startedAt: entry.startedAt, endedAt: entry.endedAt })),
      ...(leaf.kind === 'collect' ? { item: leaf.item, source: leaf.source,
        sourceObservation: facts.observations.findLast(entry => entry.query === 'get_block'
          && entry.eventId === facts.blockObservations.findLast(block => block.dimension === leaf.source.dimension
            && JSON.stringify(block.pos) === JSON.stringify(leaf.source.pos))?.sourceEventId) } : {}),
      ...(leaf.kind === 'smelt' ? { furnace: { pos: leaf.facility.pos, type: leaf.facility.type,
        observedAt: at, view: furnaceView, beforeView: context.beforeFurnace,
        beforeObservedAt: context.beforeFurnaceObservedAt } } : {}) }), observedAt: at };
  const fact = { schemaVersion: '1.0.0', id: `fact:reconcile:${hash([intent.id, sequence]).slice(0, 40)}`,
    scope: intent.scope, eventSequence: sequence, kind: 'event', eventType: 'operation_no_effect',
    subject: node.completion.subject, knowledge: 'known', quantity: 1, ownerId: node.id,
    location: null, facilityBindingId: leaf.facility?.bindingId ?? null, operationId: intent.id,
    evidenceIds: [id], observedAt: at, expiresAt: null };
  return { evidence: [evidence], facts: [fact], reservations: [], evidenceIds: [id] };
}
