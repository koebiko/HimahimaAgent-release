import { createHash } from 'node:crypto';
import { PROTOCOL_VERSION, validateProtocol } from '../protocol/index.js';
import { fromResourceId, searchSubject, toResourceId } from './ids.js';

const clone = value => structuredClone(value);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const resource = value => toResourceId(fromResourceId(value));
const safeTime = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const finitePosition = value => {
  const position = Array.isArray(value) ? value
    : Array.isArray(value?.pos) ? value.pos : value && [value.x, value.y, value.z];
  return position?.length === 3 && position.every(Number.isFinite) ? [...position] : null;
};
const canonicalDimension = value => ['overworld', 'the_nether', 'the_end'].includes(value)
  ? `minecraft:${value}` : typeof value === 'string' && /^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(value)
    ? value : null;
const blockPosition = entry => Array.isArray(entry?.pos) && entry.pos.length === 3
  && entry.pos.every(Number.isFinite) && typeof entry.dimension === 'string'
  ? { dimension: entry.dimension, coordinates: [...entry.pos] } : null;
const observationFor = (facts, eventId) => facts?.observations?.findLast(entry => entry?.eventId === eventId) ?? null;
const observationKey = observation => JSON.stringify([observation.eventId, observation.query,
  observation.queryKey, observation.startedAt ?? null, observation.endedAt ?? observation.observedAt ?? null]);

function bindingFor(facility, scope, bindingsByType, facilitiesByType) {
  const explicit = bindingsByType?.[facility.type];
  if (explicit && facilitiesByType.get(facility.type)?.length === 1) return explicit;
  return `binding:${hash([scope.runId, facility.type, facility.dimension, facility.pos]).slice(0, 40)}`;
}

function queriedResources(queryKey) {
  if (typeof queryKey !== 'string' || !queryKey.startsWith('find_blocks:')) return [];
  return queryKey.slice('find_blocks:'.length).split(':')[0].split(',').filter(Boolean).map(resource);
}

function expectedFindQuery(leaf) {
  if (!Array.isArray(leaf?.types) || !leaf.types.length
    || leaf.types.some(type => typeof type !== 'string' || !type)) return null;
  const types = [...new Set(leaf.types.map(value => fromResourceId(value)))].sort();
  const radius = leaf.radius ?? 16, limit = leaf.limit ?? 64;
  if (!Number.isSafeInteger(radius) || radius < 1 || radius > 64
    || !Number.isSafeInteger(limit) || limit < 1 || limit > 256) return null;
  return { queryKey: `find_blocks:${types.join(',')}:${radius}:${limit}`, types, radius, limit };
}

function canonicalBlocks(entries) {
  if (!Array.isArray(entries)) return null;
  const blocks = [];
  for (const entry of entries) {
    const name = entry?.name ?? entry?.block;
    const pos = finitePosition(entry?.pos);
    if (typeof name !== 'string' || !name || !pos || !pos.every(Number.isSafeInteger)) return null;
    blocks.push([resource(name), ...pos]);
  }
  return blocks.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
}

function discoverSource({ facts, executionLeaf, newObservationIds, idFor, observedAfter }) {
  if (executionLeaf?.kind !== 'discover') return null;
  const query = expectedFindQuery(executionLeaf);
  const claimedBlocks = executionLeaf.blocks === undefined ? undefined : canonicalBlocks(executionLeaf.blocks);
  const cutoff = safeTime(observedAfter);
  if (!query || cutoff === null || (executionLeaf.blocks !== undefined && !claimedBlocks)) return null;
  const observation = [...(facts.observations ?? [])].reverse().find(entry =>
    entry?.query === 'find_blocks' && entry.outcome === 'known'
    && entry.queryKey === query.queryKey && newObservationIds.has(entry.eventId)
    && safeTime(entry.startedAt) !== null && entry.startedAt >= cutoff);
  const evidenceId = observation && idFor(observation.eventId);
  if (!evidenceId) return null;
  if (claimedBlocks !== undefined) {
    const actualBlocks = canonicalBlocks((facts.knownSources ?? [])
      .filter(entry => entry.sourceEventId === observation.eventId)
      .map(entry => ({ name: entry.block ?? entry.item, pos: entry.pos })));
    if (!actualBlocks || actualBlocks.some(([name]) => !query.types.includes(fromResourceId(name)))
      || JSON.stringify(actualBlocks) !== JSON.stringify(claimedBlocks)) return null;
  }
  return { evidenceIds: [evidenceId], quantity: 1, location: null };
}

function navigateSource({ facts, executionLeaf, newObservationIds, idFor, observedAfter }) {
  if (executionLeaf?.kind !== 'navigate') return null;
  const target = finitePosition(executionLeaf.pos);
  const range = executionLeaf.range ?? 1;
  const cutoff = safeTime(observedAfter);
  if (!target || !Number.isFinite(range) || range < 0 || cutoff === null) return null;
  const observation = [...(facts.observations ?? [])].reverse().find(entry =>
    entry?.query === 'status' && entry.outcome === 'known' && newObservationIds.has(entry.eventId)
    && safeTime(entry.startedAt) !== null && entry.startedAt >= cutoff);
  const evidenceId = observation && idFor(observation.eventId);
  if (!evidenceId) return null;
  const actual = finitePosition(facts.status?.pos);
  const dimension = canonicalDimension(facts.status?.dimension);
  const current = facts.position;
  const currentPosition = finitePosition(current);
  if (!actual || !dimension || !currentPosition
    || canonicalDimension(current.dimension) !== dimension
    || actual.some((value, index) => value !== currentPosition[index])
    || (executionLeaf.dimension !== undefined
      && canonicalDimension(executionLeaf.dimension) !== dimension)) return null;
  const distance = Math.hypot(...target.map((value, index) => value - actual[index]));
  if (!Number.isFinite(distance) || distance > range) return null;
  return { evidenceIds: [evidenceId], quantity: 1,
    location: { dimension, coordinates: actual } };
}

function evidenceReference(entry) {
  try { return JSON.parse(entry.reference); } catch { return null; }
}

/** Convert readTaskFacts output into one M2/M3 transaction. Raw observation
 * counters are process-local; durable evidence IDs instead include the M2
 * commit sequence. References preserve the actual public query identity. */
export function publicFactsToLedgerChanges(facts, { scope, eventSequence, observedAt,
  previousFacts = [], previousEvidence = [], evidenceIds = [], operationId = null, nodeId = null,
  completion = null, executionResult = null, executionLeaf = null, observedAfter = null,
  bindingIdsByFacility = {}, inventorySubjects = [] } = {}) {
  if (!facts || !scope || !Number.isSafeInteger(eventSequence) || !Number.isSafeInteger(observedAt)) {
    throw new TypeError('invalid_public_facts_conversion');
  }
  const evidence = [];
  const evidenceIdMap = new Map();
  const existingEvidenceIds = new Set(evidenceIds);
  const existingByObservation = new Map();
  for (const entry of previousEvidence) {
    if (entry.origin !== 'public_api') continue;
    const ref = evidenceReference(entry);
    if (ref?.eventId) existingByObservation.set(JSON.stringify([ref.eventId, ref.query, ref.queryKey,
      ref.startedAt ?? null, ref.endedAt ?? null]), entry.id);
  }
  const observations = facts.observations ?? [];
  const newObservationIds = new Set();
  observations.forEach((observation, index) => {
    if (typeof observation?.eventId !== 'string' || !observation.eventId) return;
    const key = observationKey(observation);
    const priorId = existingByObservation.get(key);
    if (priorId) { evidenceIdMap.set(observation.eventId, priorId); return; }
    const end = safeTime(observation.endedAt ?? observation.observedAt) ?? observedAt;
    if (observedAfter !== null && (safeTime(observation.startedAt) ?? end) < observedAfter) return;
    const id = `evidence:public:${hash([scope.runId, eventSequence, index, key]).slice(0, 40)}`;
    const entry = validateProtocol('Evidence', {
      schemaVersion: PROTOCOL_VERSION, id, scope, eventSequence, origin: 'public_api',
      reference: JSON.stringify({ eventId: observation.eventId, query: observation.query ?? 'unknown',
        queryKey: observation.queryKey ?? 'unknown', outcome: observation.outcome ?? 'unknown',
        ...(observation.query === 'find_blocks' ? { types: observation.types ?? [],
          truncated: observation.truncated ?? true, total: observation.total ?? null } : {}),
        startedAt: observation.startedAt ?? null, endedAt: observation.endedAt ?? observation.observedAt ?? null }),
      observedAt: Math.min(end, observedAt),
    });
    evidence.push(entry);
    evidenceIdMap.set(observation.eventId, id);
    newObservationIds.add(observation.eventId);
  });

  const idFor = rawId => evidenceIdMap.get(rawId) ?? (existingEvidenceIds.has(rawId) ? rawId : null);
  const changesFacts = [];
  const oldInventory = previousFacts.filter(fact => fact.kind === 'inventory');
  const itemNames = new Set([...oldInventory.map(fact => fromResourceId(fact.subject)),
    ...Object.keys(facts.inventory ?? {}), ...inventorySubjects.map(fromResourceId)]);
  const inventoryObservation = [...(facts.inventoryObservations ?? [])].reverse().find(entry =>
    newObservationIds.has(entry.eventId) && observationFor(facts, entry.eventId)?.outcome === 'known');
  const unknownInventoryObservation = [...observations].reverse().find(entry => entry.query === 'inventory'
    && entry.outcome === 'unknown' && newObservationIds.has(entry.eventId));
  for (const item of itemNames) {
    const subject = resource(item);
    const old = oldInventory.find(fact => fact.subject === subject);
    const source = inventoryObservation ?? (facts.inventory === null ? unknownInventoryObservation : null);
    const evidenceId = source && idFor(source.eventId);
    if (!source || !evidenceId) continue;
    const known = source === inventoryObservation;
    changesFacts.push(validateProtocol('Fact', {
      schemaVersion: PROTOCOL_VERSION, id: old?.id ?? `fact:inventory:${hash([scope.runId, subject]).slice(0, 40)}`,
      scope, eventSequence, kind: 'inventory', subject, knowledge: known ? 'known' : 'unknown',
      quantity: known ? (facts.inventory?.[fromResourceId(subject)] ?? 0) : null,
      ownerId: null, location: null, facilityBindingId: null, operationId: null,
      evidenceIds: [evidenceId], observedAt: Math.min(safeTime(source.observedAt ?? source.endedAt) ?? observedAt, observedAt),
      expiresAt: null,
    }));
  }

  const facilitiesByType = new Map();
  for (const facility of facts.facilities ?? []) {
    const list = facilitiesByType.get(facility.type) ?? [];
    list.push(facility); facilitiesByType.set(facility.type, list);
  }
  const bindingIds = new Map();
  const eventCandidates = [];
  for (const facility of facts.facilities ?? []) {
    const location = blockPosition(facility), rawEvidenceId = facility.sourceEventId;
    const observation = observationFor(facts, rawEvidenceId), evidenceId = idFor(rawEvidenceId);
    if (!location || observation?.outcome !== 'known' || !evidenceId) continue;
    const bindingId = bindingFor(facility, scope, bindingIdsByFacility, facilitiesByType);
    bindingIds.set(rawEvidenceId, bindingId);
    if (!newObservationIds.has(rawEvidenceId)) continue;
    const subject = resource(facility.type);
    const old = previousFacts.find(entry => entry.kind === 'facility' && entry.facilityBindingId === bindingId);
    changesFacts.push(validateProtocol('Fact', {
      schemaVersion: PROTOCOL_VERSION,
      id: old?.id ?? `fact:facility:${hash([scope.runId, bindingId]).slice(0, 40)}`,
      scope, eventSequence, kind: 'facility', subject, knowledge: 'known', quantity: null,
      ownerId: null, location, facilityBindingId: bindingId, operationId: null,
      evidenceIds: [evidenceId], observedAt: Math.min(safeTime(facility.observedAt) ?? observedAt, observedAt),
      expiresAt: null,
    }));
    eventCandidates.push({ semanticId: `facility:${bindingId}`, eventType: 'facility_observed', subject,
      quantity: 1, evidenceIds: [evidenceId], facilityBindingId: bindingId, location });
  }

  for (const observation of observations) {
    if (observation?.query !== 'find_blocks' || observation.outcome !== 'known'
      || !newObservationIds.has(observation.eventId)) continue;
    const queriedTypes = queriedResources(observation.queryKey);
    const querySubject = searchSubject(queriedTypes), evidenceId = idFor(observation.eventId);
    const searchEvidence = evidence.find(entry => entry.id === evidenceId)
      ?? previousEvidence.find(entry => entry.id === evidenceId);
    let coverage = {};
    try { coverage = JSON.parse(searchEvidence?.reference ?? '{}'); } catch {}
    eventCandidates.push({ semanticId: `search:${evidenceId}`, eventType: 'search_completed',
      subject: querySubject, quantity: 1, evidenceIds: [evidenceId], facilityBindingId: null, location: null });
    for (const source of facts.knownSources ?? []) {
      if (source.sourceEventId !== observation.eventId || !queriedTypes.includes(resource(source.block))) continue;
      eventCandidates.push({ semanticId: `source:${evidenceId}:${resource(source.block)}:${JSON.stringify(source.pos)}`,
        eventType: 'source_observed', subject: resource(source.block), quantity: 1, evidenceIds: [evidenceId],
        facilityBindingId: null, location: blockPosition(source) });
    }
    if (coverage.truncated === false) for (const previous of previousFacts.filter(fact => fact.kind === 'event'
      && fact.eventType === 'source_observed' && fact.knowledge === 'known' && fact.location
      && coverage.types?.includes(fromResourceId(fact.subject)))) {
      const coordinate = previous.location.coordinates;
      const present = (facts.knownSources ?? []).some(source => fromResourceId(source.block) === fromResourceId(previous.subject)
        && source.dimension === previous.location.dimension && JSON.stringify(source.pos) === JSON.stringify(coordinate));
      if (present) continue;
      const absent = (facts.blockObservations ?? []).find(block => block.name !== fromResourceId(previous.subject)
        && block.dimension === previous.location.dimension && JSON.stringify(block.pos) === JSON.stringify(coordinate)
        && observations.some(entry => entry.eventId === block.sourceEventId && entry.query === 'get_block'
          && entry.outcome === 'known' && entry.startedAt >= (observation.startedAt ?? 0)));
      if (!absent) continue;
      const rawCheck = observations.find(entry => entry.eventId === absent.sourceEventId);
      const checkedEvidence = rawCheck && evidence.find(entry => {
        try { return JSON.parse(entry.reference).eventId === rawCheck.eventId; } catch { return false; }
      });
      if (checkedEvidence) eventCandidates.push({ semanticId: `source-invalidated:${checkedEvidence.id}:${previous.id}`,
        eventType: 'source_invalidated', subject: resource(previous.subject), quantity: 1,
        evidenceIds: [checkedEvidence.id], facilityBindingId: null, location: previous.location });
    }
  }

  const rawBatchEvent = new Map();
  for (const event of operationId ? facts.events ?? [] : []) {
    if (!event?.id || !['collect', 'craft', 'smelt', 'kill'].includes(event.kind)
      || !Number.isSafeInteger(event.count) || event.count <= 0) continue;
    const beforeRaw = event.evidence?.beforeInventoryEventId, afterRaw = event.evidence?.afterInventoryEventId;
    const beforeObservation = observationFor(facts, beforeRaw), afterObservation = observationFor(facts, afterRaw);
    const beforeEvidence = idFor(beforeRaw), afterEvidence = idFor(afterRaw);
    if (beforeObservation?.outcome !== 'known' || afterObservation?.outcome !== 'known'
      || !beforeEvidence || !afterEvidence || !event.evidence?.actionSkill
      || !newObservationIds.has(afterRaw)) continue;
    let facilityBindingId = null, location = null;
    if (event.kind === 'smelt') {
      facilityBindingId = bindingIds.get(event.source?.facilitySourceEventId);
      const facility = (facts.facilities ?? []).find(entry => entry.sourceEventId === event.source?.facilitySourceEventId);
      if (!facilityBindingId || !facility || facility.type !== event.source?.furnaceType) continue;
      location = blockPosition(facility);
    }
    const subject = resource(event.item);
    const eventType = event.kind === 'craft' ? 'crafted' : event.kind === 'smelt' ? 'smelt_output_taken'
      : event.kind === 'kill' ? 'killed' : 'collected';
    const semantic = { operationId, nodeId, kind: event.kind, item: subject, count: event.count, facilityBindingId };
    const skillEvidenceId = operationId
      ? `evidence:skill:${hash([scope.runId, operationId, semantic]).slice(0, 40)}`
      : `evidence:skill:${hash([scope.runId, event.id, semantic]).slice(0, 40)}`;
    if (!existingEvidenceIds.has(skillEvidenceId) && !evidence.some(entry => entry.id === skillEvidenceId)) {
      evidence.push(validateProtocol('Evidence', {
        schemaVersion: PROTOCOL_VERSION, id: skillEvidenceId, scope, eventSequence, origin: 'skill_receipt',
        reference: JSON.stringify({ operationId, nodeId, actionSkill: event.evidence.actionSkill,
          beforeInventoryEventId: beforeRaw, afterInventoryEventId: afterRaw,
          facilitySourceEventId: event.source?.facilitySourceEventId ?? null }),
        observedAt: Math.min(safeTime(afterObservation.endedAt ?? afterObservation.observedAt) ?? observedAt, observedAt),
      }));
    }
    const refs = [...new Set([beforeEvidence, afterEvidence, skillEvidenceId])];
    const semanticId = `operation:${operationId ?? event.id}:${hash(semantic).slice(0, 32)}`;
    eventCandidates.push({ semanticId, eventType, subject, quantity: event.count, evidenceIds: refs,
      facilityBindingId, location });
    evidenceIdMap.set(event.id, skillEvidenceId);
    rawBatchEvent.set(event.kind, { semanticId, eventType, subject, quantity: event.count, evidenceIds: refs,
      facilityBindingId, location });
  }

  if (operationId && nodeId && completion && executionResult?.ok === true) {
    const batchTypes = { discover: 'search_completed_batch', navigate: 'position_verified_batch',
      deploy: 'facility_observed_batch', collect: 'collected_batch', craft: 'crafted_batch',
      smelt: 'smelt_output_taken_batch', kill: 'killed_batch' };
    const kind = completion.eventType === 'search_completed_batch' ? 'discover'
      : completion.eventType === 'position_verified_batch' ? 'navigate'
        : completion.eventType === 'facility_observed_batch' ? 'deploy'
          : completion.eventType === 'collected_batch' ? 'collect'
            : completion.eventType === 'crafted_batch' ? 'craft'
              : completion.eventType === 'smelt_output_taken_batch' ? 'smelt'
                : completion.eventType === 'killed_batch' ? 'kill' : null;
    if (kind && batchTypes[kind] === completion.eventType) {
      let sourceEvent;
      if (['collect', 'craft', 'smelt', 'kill'].includes(kind)) sourceEvent = rawBatchEvent.get(kind);
      else if (kind === 'discover') {
        sourceEvent = discoverSource({ facts, executionLeaf, newObservationIds, idFor, observedAfter });
      } else if (kind === 'navigate') {
        sourceEvent = navigateSource({ facts, executionLeaf, newObservationIds, idFor, observedAfter });
      }
      else if (kind === 'deploy') {
        const rawBlockId = executionResult.evidence?.blockEventId;
        const blockEvidenceId = typeof rawBlockId === 'string' ? idFor(rawBlockId) : null;
        sourceEvent = eventCandidates.find(entry => entry.eventType === 'facility_observed'
          && blockEvidenceId && entry.evidenceIds.includes(blockEvidenceId));
      }
      if (sourceEvent?.evidenceIds?.length) {
        const bindId = sourceEvent.facilityBindingId ?? null;
        const sourceFact = sourceEvent.location ?? null;
        eventCandidates.push({ semanticId: `batch:${operationId}:${nodeId}`, eventType: completion.eventType,
          subject: completion.subject, quantity: sourceEvent.quantity ?? 1, evidenceIds: sourceEvent.evidenceIds,
          facilityBindingId: bindId, location: sourceFact });
      }
    }
  }

  const oldEventIds = new Set(previousFacts.filter(fact => fact.kind === 'event').map(fact => fact.id));
  for (const event of eventCandidates) {
    const id = `fact:event:${hash([scope.runId, event.semanticId]).slice(0, 40)}`;
    if (oldEventIds.has(id) || event.evidenceIds.some(evidenceId =>
      !existingEvidenceIds.has(evidenceId) && !evidence.some(entry => entry.id === evidenceId))) continue;
    changesFacts.push(validateProtocol('Fact', {
      schemaVersion: PROTOCOL_VERSION, id, scope, eventSequence, kind: 'event', subject: event.subject,
      eventType: event.eventType, knowledge: 'known', quantity: event.quantity, ownerId: null,
      location: event.location, facilityBindingId: event.facilityBindingId, operationId,
      evidenceIds: event.evidenceIds, observedAt, expiresAt: null,
    }));
  }
  return { evidence, facts: changesFacts, reservations: [], evidenceIdMap };
}

/** Resequence raw backend receipts to the next atomic M2 commit. */
export function bindReceiptToCommit(rawReceipt, { nextEventSequence, scope, acceptedEvidenceIds,
  evidenceIdMap = new Map() } = {}) {
  const receipt = validateProtocol('ExecutionReceipt', rawReceipt);
  if (!Number.isSafeInteger(nextEventSequence) || !scope || !Array.isArray(acceptedEvidenceIds)) {
    throw new TypeError('invalid_receipt_commit_binding');
  }
  const accepted = new Set(acceptedEvidenceIds);
  const evidenceIds = [...new Set(receipt.evidenceIds.map(id => evidenceIdMap.get(id) ?? id)
    .filter(id => accepted.has(id)))];
  const unresolvedEvidence = evidenceIds.length !== new Set(receipt.evidenceIds.map(id => evidenceIdMap.get(id) ?? id)).size;
  const normalized = { ...receipt, scope: clone(scope), eventSequence: nextEventSequence, evidenceIds };
  if (unresolvedEvidence || (receipt.status === 'success' && evidenceIds.length === 0)) {
    normalized.status = 'unknown';
    normalized.error = { code: 'receipt_evidence_unbound', category: 'observation',
      message: 'Receipt evidence did not resolve to a committed public observation or skill receipt.' };
    normalized.recovery = 'reconcile_required';
  }
  return validateProtocol('ExecutionReceipt', normalized);
}
