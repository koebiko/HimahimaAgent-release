import { DROP_PROBABILITIES } from './catalog.js';

const FACILITY_TYPES = new Set(['crafting_table', 'furnace', 'blast_furnace', 'smoker']);
let observationSequence = 0;
const verifiedProgressTokens = new WeakMap();

function itemName(value) {
  if (typeof value !== 'string') return null;
  const match = /^(?:minecraft:)?([a-z0-9_]+)$/.exec(value);
  return match?.[1] ?? null;
}

function validPosition(value) {
  return Array.isArray(value) && value.length === 3
    && value.every(coordinate => Number.isFinite(coordinate));
}

function dimensionName(value) {
  if (['overworld', 'the_nether', 'the_end'].includes(value)) return `minecraft:${value}`;
  return typeof value === 'string' && /^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(value) ? value : null;
}

function increment(counts, item, count) {
  const next = (counts[item] ?? 0) + count;
  if (!Number.isSafeInteger(next)) throw new TypeError('inventory_count_overflow');
  counts[item] = next;
}

export function aggregateInventory(response) {
  if (!response || typeof response !== 'object' || !Array.isArray(response.items)) {
    throw new TypeError('inventory_response_unknown');
  }
  const counts = {};
  for (const stack of response.items) {
    const name = itemName(stack?.name);
    if (!name || !Number.isSafeInteger(stack.count) || stack.count <= 0) {
      throw new TypeError('inventory_stack_unparseable');
    }
    increment(counts, name, stack.count);
  }
  return counts;
}

function validFindRequest(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)
    || Object.keys(request).some(key => !['types', 'radius', 'limit', 'completeCoverage'].includes(key))) return false;
  if (!Array.isArray(request.types) || request.types.length === 0
    || request.types.some(type => !itemName(type))) return false;
  const radius = request.radius ?? 16;
  const limit = request.limit ?? 64;
  return Number.isSafeInteger(radius) && radius > 0 && radius <= 64
    && Number.isSafeInteger(limit) && limit > 0 && limit <= 256;
}

function validGetRequest(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)
    || Object.keys(request).some(key => !['pos', 'dimension'].includes(key))
    || !validPosition(request.pos) || !request.pos.every(Number.isSafeInteger)) return false;
  return request.dimension === undefined || dimensionName(request.dimension) !== null;
}

function validEntityRequest(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)
    || Object.keys(request).some(key => !['radius', 'types'].includes(key))) return false;
  const radius = request.radius ?? 16;
  return Number.isSafeInteger(radius) && radius > 0 && radius <= 64
    && (request.types === undefined || (Array.isArray(request.types) && request.types.length > 0
      && request.types.every(type => typeof type === 'string' && /^[a-z0-9_]+$/.test(type))));
}

function validEventRequest(request) {
  if (!request || typeof request !== 'object' || Array.isArray(request)
    || Object.keys(request).some(key => !['since', 'limit'].includes(key))) return false;
  const since = request.since ?? null;
  const limit = request.limit ?? 64;
  return (since === null || (Number.isSafeInteger(since) && since >= 0))
    && Number.isSafeInteger(limit) && limit > 0 && limit <= 256;
}

function canonicalSourceFacts(sources, blockObservations) {
  return sources.map(source => {
    const latest = blockObservations.filter(observation => observation.dimension === source.dimension
      && samePosition(observation.pos, source.pos))
      .sort((left, right) => (left.observedAt ?? 0) - (right.observedAt ?? 0)).at(-1);
    if (!latest) return source;
    return { ...source, status: latest.name === source.block ? 'available' : 'exhausted',
      observedAt: Math.max(source.observedAt ?? 0, latest.observedAt ?? 0),
      ...(latest.name === source.block ? { sourceEventId: latest.sourceEventId } : { invalidatedAt: latest.observedAt }) };
  });
}

function stableUniqueLatest(entries, keyFor) {
  const latest = new Map();
  for (const entry of entries) latest.set(keyFor(entry), entry);
  return [...latest.values()];
}

const sourceKey = source => JSON.stringify([source.worldId ?? null, source.dimension,
  source.pos, source.block ?? source.type ?? source.item]);
const samePosition = (left, right) => Array.isArray(left) && Array.isArray(right)
  && left.length === 3 && right.length === 3 && left.every((value, index) => value === right[index]);

/** Merge public source observations without allowing a stale scan to revive a
 * source invalidated by a newer coordinate check. Omission only proves absence
 * when the scan explicitly covers that source and is known to be complete.
 */
export function reconcileResourceSources({ sources = [], observation } = {}) {
  if (!Array.isArray(sources) || !observation || typeof observation !== 'object') {
    throw new TypeError('invalid_source_reconciliation');
  }
  const merged = new Map(sources.map(source => [sourceKey(source), structuredClone(source)]));
  const requiredQueries = [];
  const at = Number.isSafeInteger(observation.observedAt) ? observation.observedAt : null;
  const evidenceIds = Array.isArray(observation.evidenceIds) ? observation.evidenceIds : [];
  const matchingTypes = new Set((observation.types ?? []).map(itemName).filter(Boolean));
  const returned = Array.isArray(observation.blocks) ? observation.blocks : [];
  const isCoordinateCheck = observation.query === 'get_block' && validPosition(observation.pos);

  for (const [key, source] of merged) {
    if (observation.dimension && source.dimension !== observation.dimension) continue;
    const block = source.block ?? source.type ?? source.item;
    const found = returned.some(entry => (entry.name ?? entry.block ?? entry.item) === block
      && samePosition(entry.pos, source.pos));
    const newer = at !== null && at >= (source.invalidatedAt ?? source.observedAt ?? 0);
    if (isCoordinateCheck && samePosition(observation.pos, source.pos) && newer) {
      const observedBlock = itemName(observation.name);
      if (observedBlock && observedBlock !== block) {
        merged.set(key, { ...source, status: 'exhausted', invalidatedAt: at,
          invalidationEvidenceIds: [...new Set([...(source.invalidationEvidenceIds ?? []), ...evidenceIds])] });
      } else if (observedBlock === block) {
        merged.set(key, { ...source, status: source.status === 'exhausted' ? 'exhausted' : 'available', observedAt: at,
          sourceEventId: observation.sourceEventId ?? source.sourceEventId });
      }
      continue;
    }
    if (!matchingTypes.has(block) || found || !Array.isArray(observation.origin)
      || !Number.isFinite(observation.radius) || !newer) continue;
    // The public API doesn't declare a complete spatial coverage volume for
    // find_blocks. Even an untruncated result cannot prove every omitted
    // coordinate absent; request get_block for that specific identity.
    const distance = Math.hypot(...source.pos.map((value, index) => value - observation.origin[index]));
    if (distance <= observation.radius && (observation.truncated === true
      || observation.completeCoverage !== true || !Number.isSafeInteger(observation.total)
      || observation.total > returned.length)) {
      requiredQueries.push({ query: 'get_block', pos: [...source.pos], dimension: source.dimension,
        reason: 'search_omission_requires_coordinate_check' });
    }
  }

  for (const entry of returned) {
    const block = itemName(entry.name ?? entry.block ?? entry.item);
    if (!block || !validPosition(entry.pos) || typeof observation.dimension !== 'string') continue;
    const currentKey = sourceKey({ ...(observation.worldId ? { worldId: observation.worldId } : {}),
      dimension: observation.dimension, pos: entry.pos, block });
    const priorKey = [...merged.entries()].find(([, candidate]) => candidate.dimension === observation.dimension
      && candidate.block === block && samePosition(candidate.pos, entry.pos))?.[0];
    const source = { ...(merged.get(priorKey ?? currentKey) ?? {}),
      ...(observation.worldId ? { worldId: observation.worldId } : {}), item: block, block,
      pos: [...entry.pos], dimension: observation.dimension, sourceEventId: observation.sourceEventId ?? null,
      observedAt: at ?? 0, status: 'available' };
    const key = sourceKey(source), previous = merged.get(priorKey ?? key);
    if (previous?.status === 'exhausted' && (previous.invalidatedAt ?? Infinity) >= (at ?? 0)) continue;
    if (priorKey && priorKey !== key) merged.delete(priorKey);
    merged.set(key, { ...previous, ...source });
  }

  if (observation.query === 'find_blocks' && observation.truncated === true) {
    for (const source of merged.values()) {
      if (source.status === 'exhausted' || (observation.dimension && source.dimension !== observation.dimension)
        || !matchingTypes.has(source.block ?? source.item)) continue;
      if (Array.isArray(observation.origin) && Number.isFinite(observation.radius)
        && Math.hypot(...source.pos.map((value, index) => value - observation.origin[index])) <= observation.radius
        && !returned.some(entry => (entry.name ?? entry.block ?? entry.item) === (source.block ?? source.item)
          && samePosition(entry.pos, source.pos))) {
        requiredQueries.push({ query: 'get_block', pos: [...source.pos], dimension: source.dimension,
          reason: 'truncated_search_cannot_prove_absence' });
      }
    }
  }
  return { sources: [...merged.values()], requiredQueries };
}

function asErrorCode(error) {
  return /^[a-z0-9_]{1,60}$/.test(error?.code || '') ? error.code : 'request_failed';
}

export function createTaskFacts({ now = Date.now } = {}) {
  const sampledAt = now();
  return {
    status: null,
    inventory: {},
    position: null,
    facilities: [],
    knownSources: [],
    requiredSourceQueries: [],
    knownDrops: [],
    knownEntities: [],
    blockObservations: [],
    inventoryObservations: [],
    unknownQueries: [],
    serverEvents: [],
    producedThisRun: {},
    craftedThisRun: {},
    reservations: {},
    events: [],
    observations: [],
    sampledAt: { start: sampledAt, end: sampledAt },
  };
}

function matchingInventoryObservation(facts, eventId) {
  return facts.inventoryObservations.find(observation => observation.eventId === eventId
    && observation.counts && observation.dimension);
}

function validActionStep(actionResult, kind) {
  if (!actionResult || actionResult.ok !== true || !Array.isArray(actionResult.steps)
    || actionResult.steps.length !== 1) return null;
  const step = actionResult.steps[0];
  if (step?.ok !== true || !step.state || typeof step.state !== 'object') return null;
  // The kill leaf delegates to the runtime-only `hunt` core skill, so its step
  // carries that skill name rather than the leaf kind `kill`.
  const expectedSkill = kind === 'kill' ? 'hunt' : kind;
  if (step.call?.skill !== expectedSkill) return null;
  return step;
}

function sameBlockPosition(value, pos) {
  const candidate = Array.isArray(value) ? value
    : value && typeof value === 'object' ? [value.x, value.y, value.z] : null;
  return candidate?.length === 3 && candidate.every((coordinate, index) => coordinate === pos[index]);
}

// The opaque token ties a progress update to a successful one-skill receipt,
// observed inventory delta, and (for smelting) the observed locked facility.
export function createVerifiedProgressEvidence(facts, input = {}) {
  if (!facts || !Array.isArray(facts.events) || !Array.isArray(facts.inventoryObservations)) {
    throw new TypeError('invalid_task_facts');
  }
  const allowedKeys = ['item', 'count', 'kind', 'eventId', 'actionResult',
    'beforeInventoryEventId', 'afterInventoryEventId', 'furnaceType', 'facilitySourceEventId'];
  if (!input || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).some(key => !allowedKeys.includes(key))) {
    throw new TypeError('invalid_progress_evidence');
  }
  const item = itemName(input.item);
  const { count, kind, eventId } = input;
  if (!item || !Number.isSafeInteger(count) || count <= 0
    || !['collect', 'craft', 'smelt', 'kill'].includes(kind)
    || typeof eventId !== 'string' || !eventId
    || facts.events.some(event => event.id === eventId)
    || facts.observations.some(observation => observation.eventId === eventId)) {
    throw new TypeError('invalid_progress_evidence');
  }

  const step = validActionStep(input.actionResult, kind);
  if (!step) throw new TypeError('progress_evidence_unverified');
  const state = step.state;
  // Contract §1.2.6: probabilistic collect_mine items (members of DROP_PROBABILITIES)
  // pass the mined source block in params.block and the goal item in params.dropItem
  // (e.g. gravel → flint); verify against the drop target. Deterministic collects
  // are gated out and keep the original params.block check verbatim.
  const probabilisticCollect = Object.hasOwn(DROP_PROBABILITIES, item);
  const collectTarget = probabilisticCollect ? step.call.params?.dropItem : step.call.params?.block;
  if (kind === 'collect' && (itemName(collectTarget) !== item || itemName(state.item) !== item
    || !Number.isSafeInteger(state.gained?.[item]) || state.gained[item] !== count)) {
    throw new TypeError('progress_evidence_unverified');
  }
  if (kind === 'craft' && (itemName(step.call.params?.item) !== item || itemName(state.crafted) !== item
    || !Number.isSafeInteger(state.gained) || state.gained !== count)) {
    throw new TypeError('progress_evidence_unverified');
  }
  if (kind === 'smelt' && (itemName(step.call.params?.output) !== item || itemName(state.output) !== item
    || !Number.isSafeInteger(state.outputTaken) || state.outputTaken !== count)) {
    throw new TypeError('progress_evidence_unverified');
  }
  if (kind === 'kill' && (typeof step.call.params?.entity_id !== 'string'
    || !step.call.params.entity_id || state.killed !== true
    || itemName(state.item) !== item
    || !Number.isSafeInteger(state.gained?.[item]) || state.gained[item] < count)) {
    throw new TypeError('progress_evidence_unverified');
  }

  const before = matchingInventoryObservation(facts, input.beforeInventoryEventId);
  const after = matchingInventoryObservation(facts, input.afterInventoryEventId);
  const observations = facts.inventoryObservations;
  if (!before || !after || observations.indexOf(before) >= observations.indexOf(after)
    || before.dimension !== after.dimension
    || (after.counts[item] ?? 0) - (before.counts[item] ?? 0) < count) {
    throw new TypeError('progress_inventory_delta_unverified');
  }

  let source;
  if (kind === 'smelt') {
    if (!['furnace', 'blast_furnace'].includes(input.furnaceType)
      || typeof input.facilitySourceEventId !== 'string' || !input.facilitySourceEventId) {
      throw new TypeError('progress_facility_unverified');
    }
    const facility = facts.facilities.find(candidate => candidate.sourceEventId === input.facilitySourceEventId
      && candidate.type === input.furnaceType && candidate.dimension === after.dimension);
    if (!facility || !sameBlockPosition(state.lockedFurnacePos, facility.pos)) {
      throw new TypeError('progress_facility_unverified');
    }
    source = { furnaceType: facility.type, facilitySourceEventId: facility.sourceEventId,
      pos: [...facility.pos], dimension: facility.dimension, withdrawalEventId: eventId };
  } else if (input.furnaceType !== undefined || input.facilitySourceEventId !== undefined) {
    throw new TypeError('invalid_progress_evidence');
  }

  const token = Object.freeze(Object.create(null));
  verifiedProgressTokens.set(token, {
    facts, item, count, kind, eventId, source,
    beforeInventoryEventId: before.eventId,
    afterInventoryEventId: after.eventId,
    actionSkill: step.call.skill,
    used: false,
  });
  return token;
}

export function recordTaskProgress(facts, evidence) {
  const verified = evidence && typeof evidence === 'object' ? verifiedProgressTokens.get(evidence) : null;
  if (!verified) throw new TypeError('progress_evidence_required');
  if (verified.facts !== facts) throw new TypeError('progress_evidence_mismatch');
  if (verified.used) return false;
  if (facts.events.some(event => event.id === verified.eventId)) { verified.used = true; return false; }
  const produced = (facts.producedThisRun[verified.item] ?? 0) + verified.count;
  const crafted = (facts.craftedThisRun[verified.item] ?? 0) + (verified.kind === 'craft' ? verified.count : 0);
  if (!Number.isSafeInteger(produced) || !Number.isSafeInteger(crafted)) {
    throw new TypeError('progress_count_overflow');
  }
  verified.used = true;
  facts.producedThisRun[verified.item] = produced;
  if (verified.kind === 'craft') facts.craftedThisRun[verified.item] = crafted;
  facts.events.push({ id: verified.eventId, item: verified.item, count: verified.count, kind: verified.kind,
    evidence: { beforeInventoryEventId: verified.beforeInventoryEventId,
      afterInventoryEventId: verified.afterInventoryEventId, actionSkill: verified.actionSkill },
    ...(verified.source ? { source: { ...verified.source, pos: [...verified.source.pos] } } : {}),
  });
  return true;
}

export function setTaskReservations(facts, reservations) {
  if (!facts || typeof facts !== 'object' || !reservations || typeof reservations !== 'object'
    || Array.isArray(reservations)) throw new TypeError('invalid_reservations');
  const normalized = {};
  for (const [item, count] of Object.entries(reservations)) {
    const name = itemName(item);
    if (!name || !Number.isSafeInteger(count) || count < 0) throw new TypeError('invalid_reservations');
    if (count > 0) normalized[name] = (normalized[name] ?? 0) + count;
    if (!Number.isSafeInteger(normalized[name] ?? 0)) throw new TypeError('reservation_count_overflow');
  }
  facts.reservations = normalized;
  return facts.reservations;
}

export async function readTaskFacts(client, {
  findBlocks = [], getBlocks = [], getEntities = [], getEvents = [], previousFacts = null, signal,
  now = Date.now, eventIdFactory = () => `task-observation-${++observationSequence}`,
} = {}) {
  if (!client || typeof client.call !== 'function') throw new TypeError('invalid_competition_client');
  for (const entry of previousFacts?.observations ?? []) {
    const suffix = /^task-observation-(\d+)$/.exec(entry.eventId ?? '');
    if (suffix && Number.isSafeInteger(Number(suffix[1]))) observationSequence = Math.max(observationSequence, Number(suffix[1]));
  }
  if (!Array.isArray(findBlocks) || findBlocks.some(request => !validFindRequest(request))) {
    throw new TypeError('invalid_find_blocks_query');
  }
  if (!Array.isArray(getBlocks) || getBlocks.some(request => !validGetRequest(request))) {
    throw new TypeError('invalid_get_block_query');
  }
  if (!Array.isArray(getEntities) || getEntities.some(request => !validEntityRequest(request))) {
    throw new TypeError('invalid_get_entities_query');
  }
  if (!Array.isArray(getEvents) || getEvents.some(request => !validEventRequest(request))) {
    throw new TypeError('invalid_events_query');
  }

  const sampledStart = now();
  const facts = createTaskFacts({ now: () => sampledStart });
  if (previousFacts) {
    facts.searchInvalidatedAt = previousFacts.searchInvalidatedAt ?? 0;
    facts.producedThisRun = { ...(previousFacts.producedThisRun || {}) };
    facts.craftedThisRun = { ...(previousFacts.craftedThisRun || {}) };
    facts.reservations = { ...(previousFacts.reservations || {}) };
    facts.events = [...(previousFacts.events || [])];
    facts.observations = [...(previousFacts.observations || [])];
    facts.inventoryObservations = [...(previousFacts.inventoryObservations || [])];
    facts.facilities = [...(previousFacts.facilities || [])];
    facts.knownSources = [...(previousFacts.knownSources || [])];
    facts.requiredSourceQueries = [...(previousFacts.requiredSourceQueries || [])];
    facts.knownDrops = [...(previousFacts.knownDrops || [])];
    facts.knownEntities = [...(previousFacts.knownEntities || [])];
    facts.blockObservations = [...(previousFacts.blockObservations || [])];
    facts.unknownQueries = [...(previousFacts.unknownQueries || [])];
    facts.serverEvents = [...(previousFacts.serverEvents || [])];
  }
  let localEventNumber = 0;
  const pendingObservations = [];

  const observe = async (route, body, query, queryKey, parse = value => value) => {
    const eventId = eventIdFactory(++localEventNumber);
    const startedAt = now();
    const origin = route === 'find_blocks' && facts.position ? { origin: {
      dimension: facts.position.dimension, pos: [facts.position.x, facts.position.y, facts.position.z],
    } } : {};
    facts.unknownQueries = facts.unknownQueries.filter(entry => entry.queryKey !== queryKey);
    try {
      const raw = await client.call(route, body, { signal });
      const value = parse(raw);
      const endedAt = now();
      pendingObservations.push({ eventId, query, queryKey, startedAt, endedAt, outcome: 'known', ...origin });
      return { value, eventId, observedAt: endedAt };
    } catch (error) {
      const endedAt = now();
      const reason = error?.code === 'unparseable_response' ? error.code : asErrorCode(error);
      const unknown = { query, queryKey, eventId, reason };
      facts.unknownQueries.push(unknown);
      pendingObservations.push({ eventId, query, queryKey, startedAt, endedAt, outcome: 'unknown', reason, ...origin });
      return null;
    }
  };

  const statusResult = await observe('status', undefined, 'status', 'status', value => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw Object.assign(new Error(), { code: 'unparseable_response' });
    return value;
  });
  facts.status = statusResult?.value ?? null;
  facts.unknownQueries = facts.unknownQueries.filter(entry => entry.queryKey !== 'status_position');
  if (facts.status && validPosition(facts.status.pos) && dimensionName(facts.status.dimension)) {
    facts.position = { x: facts.status.pos[0], y: facts.status.pos[1], z: facts.status.pos[2],
      dimension: dimensionName(facts.status.dimension) };
  } else if (facts.status) {
    facts.unknownQueries.push({ query: 'status_position', queryKey: 'status_position',
      eventId: statusResult.eventId, reason: 'position_unavailable' });
  }
  const currentDimension = dimensionName(facts.status?.dimension);

  const inventoryResult = await observe('inventory', undefined, 'inventory', 'inventory', aggregateInventory);
  facts.inventory = inventoryResult?.value ?? null;
  if (inventoryResult) facts.inventoryObservations.push({ eventId: inventoryResult.eventId,
    observedAt: inventoryResult.observedAt, counts: { ...inventoryResult.value },
    dimension: facts.position?.dimension ?? null });

  for (const request of findBlocks) {
    const types = request.types.map(type => itemName(type));
    const radius = request.radius ?? 16;
    const limit = request.limit ?? 64;
    const queryKey = `find_blocks:${[...types].sort().join(',')}:${radius}:${limit}`;
    const result = await observe('find_blocks', { types, radius, limit }, 'find_blocks', queryKey, raw => {
      if (!raw || typeof raw !== 'object' || !Array.isArray(raw.blocks)) {
        throw Object.assign(new Error(), { code: 'unparseable_response' });
      }
      const blocks = raw.blocks.map(block => {
        const name = itemName(block?.name);
        if (!name || !validPosition(block.pos) || !block.pos.every(Number.isSafeInteger)) {
          throw Object.assign(new Error(), { code: 'unparseable_response' });
        }
        return { name, pos: [...block.pos] };
      });
      const total = Number.isSafeInteger(raw.total) && raw.total >= blocks.length ? raw.total : null;
      return { blocks, total, truncated: raw.truncated === true || (total !== null && total > blocks.length),
        completeCoverage: request.completeCoverage === true && raw.completeCoverage === true };
    });
    if (!result) continue;
    if (!currentDimension) {
      const observation = pendingObservations.find(entry => entry.eventId === result.eventId);
      if (observation) { observation.outcome = 'unknown'; observation.reason = 'dimension_unknown'; }
      facts.unknownQueries.push({ query: 'find_blocks', queryKey, eventId: result.eventId,
        reason: 'dimension_unknown' });
      continue;
    }
    const queryObservation = pendingObservations.find(entry => entry.eventId === result.eventId);
    if (queryObservation) Object.assign(queryObservation, { types, radius, limit,
      total: result.value.total, truncated: result.value.truncated });
    for (const block of result.value.blocks) if (FACILITY_TYPES.has(block.name)) {
      facts.facilities.push({ type: block.name, pos: block.pos, dimension: currentDimension,
        sourceEventId: result.eventId, observedAt: result.observedAt });
    }
    const reconciled = reconcileResourceSources({ sources: facts.knownSources, observation: {
      query: 'find_blocks', types, dimension: currentDimension,
      origin: facts.position ? [facts.position.x, facts.position.y, facts.position.z] : null,
      radius, limit, total: result.value.total, truncated: result.value.truncated,
      completeCoverage: result.value.completeCoverage,
      blocks: result.value.blocks, observedAt: result.observedAt, sourceEventId: result.eventId,
      evidenceIds: [result.eventId],
    } });
    facts.knownSources = reconciled.sources;
    for (const query of reconciled.requiredQueries) {
      const queryKeyForSource = `get_block:${query.pos.join(',')}:${query.dimension}`;
      if (!facts.unknownQueries.some(entry => entry.queryKey === queryKeyForSource)) {
        facts.requiredSourceQueries ??= [];
        facts.requiredSourceQueries.push(query);
      }
    }
  }

  for (const request of getBlocks) {
    const requestedDimension = request.dimension === undefined ? currentDimension : dimensionName(request.dimension);
    const queryKey = `get_block:${request.pos.join(',')}:${requestedDimension ?? 'unknown'}`;
    if (!currentDimension || (requestedDimension && requestedDimension !== currentDimension)) {
      const eventId = eventIdFactory(++localEventNumber);
      const at = now();
      facts.unknownQueries = facts.unknownQueries.filter(entry => entry.queryKey !== queryKey);
      const reason = currentDimension ? 'dimension_not_current' : 'dimension_unknown';
      facts.unknownQueries.push({ query: 'get_block', queryKey, eventId, reason });
      pendingObservations.push({ eventId, query: 'get_block', queryKey, startedAt: at, endedAt: at,
        outcome: 'unknown', reason });
      continue;
    }
    const result = await observe('get_block', { pos: request.pos }, 'get_block', queryKey, raw => {
      const name = itemName(raw?.name);
      if (!name) throw Object.assign(new Error(), { code: 'unparseable_response' });
      return { name, pos: [...request.pos] };
    });
    if (result) {
      facts.blockObservations.push({ ...result.value, dimension: currentDimension,
        sourceEventId: result.eventId, observedAt: result.observedAt });
      facts.knownSources = reconcileResourceSources({ sources: facts.knownSources, observation: {
        query: 'get_block', pos: request.pos, dimension: currentDimension, name: result.value.name,
        observedAt: result.observedAt, sourceEventId: result.eventId, evidenceIds: [result.eventId],
      } }).sources;
      facts.requiredSourceQueries = facts.requiredSourceQueries.filter(query =>
        !(samePosition(query.pos, request.pos) && query.dimension === currentDimension));
    }
  }

  for (const request of getEntities) {
    const radius = request.radius ?? 16;
    const types = request.types ?? ['item'];
    const queryKey = `get_entities:${[...types].sort().join(',')}:${radius}`;
    const result = await observe('get_entities', { radius, types }, 'get_entities', queryKey, raw => {
      if (!raw || typeof raw !== 'object' || !Array.isArray(raw.entities)) {
        throw Object.assign(new Error(), { code: 'unparseable_response' });
      }
      return raw.entities.map(entity => {
        if (typeof entity?.name !== 'string' || !validPosition(entity.pos)) {
          throw Object.assign(new Error(), { code: 'unparseable_response' });
        }
        return { ...entity, pos: [...entity.pos] };
      });
    });
    if (result) {
      facts.knownDrops.push(...result.value.filter(entity => entity.name === 'item')
        .map(entity => ({ ...entity, sourceEventId: result.eventId, observedAt: result.observedAt })));
      // Contract §2.1: non-item entities (passive mobs etc.) are retained as an
      // observable kill target. Drops stay in knownDrops; this domain never
      // duplicates them. Dedup mirrors knownDrops (sourceEventId + entityId + pos).
      facts.knownEntities.push(...result.value.filter(entity => entity.name !== 'item')
        .map(entity => ({
          entityId: entity.entityId ?? entity.id ?? null,
          name: entity.name,
          type: entity.type ?? null,
          pos: [...entity.pos],
          health: Number.isFinite(entity.health) ? entity.health : null,
          dist: Number.isFinite(entity.dist) ? entity.dist : null,
          dimension: currentDimension,
          sourceEventId: result.eventId,
          observedAt: result.observedAt,
        })));
    }
  }

  for (const request of getEvents) {
    const priorSeq = facts.serverEvents.length
      ? Math.max(...facts.serverEvents.map(entry => entry.seq)) : null;
    const since = request.since ?? priorSeq;
    const limit = request.limit ?? 64;
    const queryKey = `events:${since ?? 0}:${limit}`;
    const result = await observe('events', since === null ? { limit } : { since, limit },
      'events', queryKey, raw => {
        if (!raw || typeof raw !== 'object' || !Array.isArray(raw.events)) {
          throw Object.assign(new Error(), { code: 'unparseable_response' });
        }
        return raw.events.map(event => {
          const seq = Number.isSafeInteger(event?.seq) && event.seq >= 0 ? event.seq : null;
          const type = typeof event?.type === 'string' ? event.type : null;
          if (seq === null || !type) throw Object.assign(new Error(), { code: 'unparseable_response' });
          const parsed = { seq, type };
          if (type === 'pickup') {
            const item = itemName(event?.item);
            const count = Number.isSafeInteger(event?.count) && event.count > 0 ? event.count : null;
            if (!item || count === null) {
              throw Object.assign(new Error(), { code: 'unparseable_response' });
            }
            parsed.item = item;
            parsed.count = count;
          }
          return parsed;
        });
      });
    if (!result) continue;
    const bySeq = new Map(facts.serverEvents.map(entry => [entry.seq, entry]));
    for (const event of result.value) bySeq.set(event.seq, event);
    facts.serverEvents = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  }

  facts.facilities = stableUniqueLatest(facts.facilities, facility =>
    `${facility.type}:${facility.dimension}:${facility.pos.join(',')}`);
  facts.knownSources = stableUniqueLatest(canonicalSourceFacts(facts.knownSources, facts.blockObservations), source =>
    `${source.item}:${source.dimension}:${source.pos.join(',')}`);
  facts.blockObservations = stableUniqueLatest(facts.blockObservations, block =>
    `${block.dimension}:${block.pos.join(',')}`);
  facts.knownDrops = stableUniqueLatest(facts.knownDrops, entity =>
    `${entity.sourceEventId}:${entity.entityId ?? entity.id ?? ''}:${JSON.stringify(entity.pos)}`);
  facts.knownEntities = stableUniqueLatest(facts.knownEntities, entity =>
    `${entity.sourceEventId}:${entity.entityId ?? ''}:${JSON.stringify(entity.pos)}`);
  facts.observations.push(...pendingObservations);
  facts.sampledAt = { start: sampledStart, end: now() };
  return facts;
}
