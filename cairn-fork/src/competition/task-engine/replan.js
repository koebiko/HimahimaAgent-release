import { createHash } from 'node:crypto';
import minecraftData from 'minecraft-data';
import { validateTaskGoal, validateTaskEngineLimits } from './contracts.js';
import { readTaskFacts } from './facts.js';
import { ACQUISITION_SOURCES } from './catalog.js';

const GAME_DATA = minecraftData('1.21.11');
const FRONTIERS = Object.freeze([
  { id: 'frontier_1', direction: 'north', dx: 0, dz: -1 },
  { id: 'frontier_2', direction: 'east', dx: 1, dz: 0 },
  { id: 'frontier_3', direction: 'south', dx: 0, dz: 1 },
  { id: 'frontier_4', direction: 'west', dx: -1, dz: 0 },
]);
const INVENTORY_ITEMS = Object.freeze([
  'oak_log', 'oak_planks', 'stick', 'crafting_table', 'wooden_pickaxe', 'cobblestone',
  'stone_pickaxe', 'coal', 'raw_iron', 'iron_ore', 'furnace', 'iron_ingot', 'iron_pickaxe', 'iron_boots',
]);
const SAFE_AIR_BLOCKS = new Set(['air', 'cave_air', 'void_air']);
const UNSAFE_SUPPORTS = new Set([
  'magma_block', 'campfire', 'soul_campfire', 'cactus', 'sweet_berry_bush', 'wither_rose',
]);
const MAX_PUBLIC_EVIDENCE = 8;
const MAX_FAILED_CANDIDATES = 16;

export function createReplanState() {
  return { modelCalls: 0, attemptedFingerprints: new Set() };
}

// Shared deterministic candidate discovery for the v2 M4/M5 coordinator.
// This performs public reads only; selecting and executing remain outside.
export async function discoverSafeReplanRoutes({ client, facts, signal, deadlineAt, now = Date.now,
  failedCandidates = [] }) {
  const origin = position(facts?.position), dimension = dimensionOf(facts);
  if (!origin || !dimension) return { facts, routes: [] };
  const requests = FRONTIERS.flatMap(frontier => {
    const cells = cellChecks(origin, frontier);
    return [cells.support, cells.feet, cells.head].map(pos => ({ pos, dimension }));
  });
  const previous = readEventIds(facts);
  const current = await readTaskFacts(client, { previousFacts: facts, getBlocks: requests, signal, now });
  if (now() >= deadlineAt || !latestStatusAndInventoryKnown(current)
    || !sameBlockPosition(origin, position(current.position))
    || unknownGetBlockFacts(current, requests, dimension)) return { facts: current, routes: [] };
  return { facts: current, routes: buildRoutes(current, dimension,
    freshGetBlockEvents(current, previous, requests, dimension), bannedPositions(failedCandidates)) };
}

function hash(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}

function safeToken(value, max = 100) {
  return typeof value === 'string' && value.length > 0 && value.length <= max
    && /^[a-zA-Z0-9_.:-]+$/.test(value) ? value : null;
}

function position(value) {
  if (Array.isArray(value) && value.length === 3 && value.every(Number.isFinite)) return [...value];
  if (isRecord(value) && ['x', 'y', 'z'].every(key => Number.isFinite(value[key]))) {
    return [value.x, value.y, value.z];
  }
  return null;
}

function dimensionOf(facts) {
  const dimension = facts?.position?.dimension;
  return typeof dimension === 'string' && /^[a-z0-9_.-]+:[a-z0-9_./-]+$/.test(dimension)
    ? dimension : null;
}

function eventIds(value, depth = 0, result = new Set()) {
  if (depth > 3 || value == null) return result;
  if (typeof value === 'string') {
    if (safeToken(value, 160)) result.add(value);
    return result;
  }
  if (Array.isArray(value)) {
    for (const child of value.slice(-64)) eventIds(child, depth + 1, result);
    return result;
  }
  if (!isRecord(value)) return result;
  for (const key of ['eventId', 'observationEventId', 'eventIds', 'observationIds', 'observationEventIds', 'observations']) {
    if (Object.hasOwn(value, key)) eventIds(value[key], depth + 1, result);
  }
  return result;
}

function relevantNode(node, goal) {
  if (typeof node === 'string') {
    const item = safeToken(node, 80);
    return { kind: 'node', item: item ?? goal.output.item, ...(item ? { pathItem: item } : {}) };
  }
  if (!isRecord(node)) return { kind: 'node', item: goal.output.item };
  const kind = ['discover', 'collect'].includes(node.kind) ? node.kind : 'node';
  const item = safeToken(node.item) ?? safeToken(node.block) ?? goal.output.item;
  const rawTypes = Array.isArray(node.types) ? node.types
    : (ACQUISITION_SOURCES[item] ?? []).map(source => source.block);
  const types = [...new Set(rawTypes.map(value => safeToken(value, 80)).filter(Boolean))].slice(0, 8);
  return { kind, item, ...(types.length ? { types } : {}) };
}

function publicEvidence(facts, blocked, nodeSummary) {
  const referenced = eventIds(blocked.evidence);
  if (!referenced.size) return [];
  for (const field of ['eventId', 'blockedEventId']) {
    const id = safeToken(blocked[field], 160);
    if (id) referenced.add(id);
  }
  const observations = (facts?.observations ?? []).filter(observation => {
    if (!isRecord(observation) || observation.outcome !== 'known' || observation.query !== 'find_blocks'
      || !safeToken(observation.eventId, 160) || !validFindBlocksKey(observation.queryKey)) return false;
    const originPos = position(observation.origin?.pos);
    const originDimension = observation.origin?.dimension;
    if (!originPos || typeof originDimension !== 'string' || !originDimension.includes(':')) return false;
    if (!referenced.has(observation.eventId) || originDimension !== dimensionOf(facts)
      || !sameBlockPosition(originPos, position(facts.position))) return false;
    const listedTypes = observation.queryKey.slice('find_blocks:'.length).split(':')[0].split(',');
    const wanted = new Set([nodeSummary.item, ...(nodeSummary.types ?? [])]);
    return listedTypes.some(type => wanted.has(type));
  }).slice(-MAX_PUBLIC_EVIDENCE);
  return observations.map(observation => ({
    eventId: observation.eventId,
    queryKey: observation.queryKey,
    outcome: 'known',
    origin: { dimension: observation.origin.dimension, pos: position(observation.origin.pos) },
  }));
}

function validFindBlocksKey(value) {
  return typeof value === 'string' && value.length <= 220
    && /^find_blocks:[a-z0-9_]+(?:,[a-z0-9_]+)*:[1-9][0-9]*:[1-9][0-9]*$/.test(value);
}

function failedCandidateIds(values) {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.filter(value => typeof value === 'string' && value.length <= 500)
    .map(value => `failed_${hash(value).slice(0, 12)}`))].slice(0, MAX_FAILED_CANDIDATES);
}

function blockObservation(facts, pos, dimension) {
  return (facts?.blockObservations ?? []).findLast(block => block?.dimension === dimension
    && Array.isArray(block.pos) && block.pos.length === 3 && block.pos.every((v, i) => v === pos[i]));
}

function fullCubeShape(shape) {
  return Array.isArray(shape) && shape.length > 0 && shape.every(box => Array.isArray(box) && box.length === 6
    && box.every(Number.isFinite) && box[0] === 0 && box[1] === 0 && box[2] === 0
    && box[3] === 1 && box[4] === 1 && box[5] === 1);
}

function isFullSolidSupport(name) {
  const block = GAME_DATA.blocksByName[name];
  if (!block || block.boundingBox !== 'block' || UNSAFE_SUPPORTS.has(name)
    || name.endsWith('_concrete_powder')) return false;
  const shapeRef = GAME_DATA.blockCollisionShapes?.blocks?.[name];
  const shapeRefs = typeof shapeRef === 'number' ? [shapeRef]
    : Array.isArray(shapeRef) ? [...new Set(shapeRef)] : [];
  return shapeRefs.length > 0 && shapeRefs.every(id => fullCubeShape(GAME_DATA.blockCollisionShapes.shapes?.[id]));
}

function isClearHeadspace(name) {
  return SAFE_AIR_BLOCKS.has(name) && GAME_DATA.blocksByName[name]?.boundingBox === 'empty';
}

function cellChecks(origin, frontier) {
  const x = Math.floor(origin[0]) + frontier.dx;
  const y = Math.floor(origin[1]);
  const z = Math.floor(origin[2]) + frontier.dz;
  return {
    feet: [x, y, z], head: [x, y + 1, z], support: [x, y - 1, z],
    target: [x + 0.5, y, z + 0.5],
  };
}

function freshBlockObservation(facts, pos, dimension, freshEvents) {
  const block = blockObservation(facts, pos, dimension);
  if (!block || !freshEvents.has(block.sourceEventId)) return null;
  const queryKey = `get_block:${pos.join(',')}:${dimension}`;
  return freshEvents.get(block.sourceEventId)?.queryKey === queryKey ? block : null;
}

function validFrontier(facts, dimension, checks, freshEvents) {
  const support = freshBlockObservation(facts, checks.support, dimension, freshEvents);
  const feet = freshBlockObservation(facts, checks.feet, dimension, freshEvents);
  const head = freshBlockObservation(facts, checks.head, dimension, freshEvents);
  return support && feet && head && isFullSolidSupport(support.name)
    && isClearHeadspace(feet.name) && isClearHeadspace(head.name);
}

function latestStatusAndInventoryKnown(facts) {
  const s = facts?.status;
  return facts && s && s.ready === true && s.alive === true && !s.busy
    && facts.inventory && facts.position && dimensionOf(facts)
    && Array.isArray(facts.observations)
    && facts.observations.findLast(entry => entry.query === 'status')?.outcome === 'known'
    && facts.observations.findLast(entry => entry.query === 'inventory')?.outcome === 'known';
}

function bannedPositions(values) {
  const positions = [];
  for (const value of Array.isArray(values) ? values : []) {
    if (typeof value !== 'string' || value.length > 500) continue;
    let key;
    try { key = JSON.parse(value); } catch { continue; }
    if (!Array.isArray(key) || key.length < 4 || typeof key[2] !== 'string') continue;
    const pos = position(key[3]);
    if (pos?.every(Number.isSafeInteger)) positions.push({ dimension: key[2], pos });
  }
  return positions;
}

function isBannedRoute(pos, dimension, banned) {
  const cell = pos.map(Math.floor);
  return banned.some(entry => entry.dimension === dimension
    && entry.pos.every((value, index) => value === cell[index]));
}

function buildRoutes(facts, dimension, freshEvents, banned) {
  const origin = position(facts.position);
  if (!origin) return [];
  return FRONTIERS.flatMap(frontier => {
    const checks = cellChecks(origin, frontier);
    if (isBannedRoute(checks.target, dimension, banned)
      || !validFrontier(facts, dimension, checks, freshEvents)) return [];
    return [{ id: frontier.id, direction: frontier.direction, pos: checks.target, dimension,
      _checks: checks, _origin: origin }];
  });
}

function freshGetBlockEvents(facts, previousEventIds, requests, dimension) {
  const requested = new Set(requests.map(request => `get_block:${request.pos.join(',')}:${dimension}`));
  const fresh = new Map();
  for (const observation of facts?.observations ?? []) {
    if (observation?.query === 'get_block' && observation.outcome === 'known'
      && safeToken(observation.eventId, 160) && requested.has(observation.queryKey)
      && !previousEventIds.has(observation.eventId)) {
      fresh.set(observation.eventId, observation);
    }
  }
  return fresh;
}

function unknownGetBlockFacts(facts, requests, dimension) {
  const requested = new Set(requests.map(request => `get_block:${request.pos.join(',')}:${dimension}`));
  return (facts?.unknownQueries ?? []).some(query => requested.has(query.queryKey));
}

function readEventIds(facts) {
  return new Set((facts?.observations ?? []).map(observation => observation?.eventId).filter(Boolean));
}

function sameBlockPosition(first, second) {
  return first && second && first.every((value, index) => Math.floor(value) === Math.floor(second[index]));
}

function payloadFor({ goal, node, facts, blocked, evidence, routes, failedCandidates, remainingMs }) {
  const nodeSummary = relevantNode(node, goal);
  const inventory = Object.fromEntries(INVENTORY_ITEMS.filter(item => Number.isSafeInteger(facts.inventory[item])
    && facts.inventory[item] > 0).map(item => [item, facts.inventory[item]]));
  const facilities = [...new Set((facts.facilities ?? []).filter(f => safeToken(f.type, 80))
    .map(f => f.type))].sort();
  return {
    goal: { id: goal.id, output: goal.output, requirements: goal.requirements },
    node: nodeSummary,
    blocked: { reason: 'unresolved_route', ...(safeToken(blocked.eventId, 160)
      ? { eventId: blocked.eventId } : {}) },
    facts: { inventory, position: { pos: position(facts.position), dimension: dimensionOf(facts) }, facilities },
    evidence,
    failedCandidates,
    remainingMs,
    routes: routes.map(({ id, direction, pos, dimension }) => ({ id, direction, pos, dimension })),
  };
}

function parseDecision(raw, routes) {
  if (typeof raw !== 'string') return null;
  let decision;
  try { decision = JSON.parse(raw); } catch { return null; }
  if (!isRecord(decision)) return null;
  // Valid responses have only two primitive string properties. Count raw key
  // tokens as well so JSON.parse cannot silently collapse duplicate fields.
  const rawKeys = [...raw.matchAll(/"(?:[^"\\]|\\.)*"\s*:/g)];
  if (rawKeys.length !== 2) return null;
  const keys = Object.keys(decision).sort();
  if (decision.decision === 'blocked') {
    return keys.length === 2 && keys[0] === 'decision' && keys[1] === 'reason'
      && decision.reason === 'no_supported_route' ? { decision: 'blocked' } : null;
  }
  if (decision.decision !== 'choose_route' || keys.length !== 2
    || keys[0] !== 'decision' || keys[1] !== 'routeId'
    || typeof decision.routeId !== 'string') return null;
  return routes.some(route => route.id === decision.routeId)
    ? { decision: 'choose_route', routeId: decision.routeId } : null;
}

function result(state, facts, reason, fingerprint) {
  return { ok: false, reason, facts, ...(fingerprint ? { fingerprint } : {}), modelCalls: state.modelCalls };
}

async function boundedCall(callback, args, { signal, timeoutMs }) {
  if (signal?.aborted) throw Object.assign(new Error('operation_aborted'), { code: 'operation_aborted' });
  const controller = new AbortController();
  let rejectBoundary;
  const boundary = new Promise((_, reject) => { rejectBoundary = reject; });
  const abort = () => {
    controller.abort(signal?.reason);
    rejectBoundary(Object.assign(new Error('operation_aborted'), { code: 'operation_aborted' }));
  };
  const timer = setTimeout(() => {
    controller.abort();
    rejectBoundary(Object.assign(new Error('request_timeout'), { code: 'request_timeout' }));
  }, timeoutMs);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([
      Promise.resolve().then(() => callback(...args, { signal: controller.signal, timeoutMs })), boundary,
    ]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export async function tryReplan({ client, goal: rawGoal, facts, blocked, requestReplan, limits: rawLimits,
  signal, deadlineAt, now = Date.now, state = createReplanState(), readFacts = readTaskFacts } = {}) {
  if (!isRecord(state) || !Number.isSafeInteger(state.modelCalls) || state.modelCalls < 0) {
    state = createReplanState();
  }
  if (!(state.attemptedFingerprints instanceof Set)) state.attemptedFingerprints = new Set();
  if (!isRecord(blocked) || blocked.reason !== 'unresolved_route' || typeof requestReplan !== 'function'
    || typeof readFacts !== 'function' || !client || typeof client.call !== 'function'
    || !Number.isFinite(deadlineAt) || typeof now !== 'function') {
    return result(state, facts, 'not_eligible');
  }

  let goal;
  let limits;
  try {
    goal = validateTaskGoal(rawGoal);
    limits = validateTaskEngineLimits(rawLimits);
  } catch {
    return result(state, facts, 'not_eligible');
  }
  const node = blocked.node ?? goal.output.item;
  const nodeSummary = relevantNode(node, goal);
  const readWithBound = (targetClient, options, bound) => {
    const queryDeadline = now() + bound.timeoutMs;
    const boundedClient = {
      call(route, body, callOptions = {}) {
        const timeoutMs = Math.floor(Math.min(bound.timeoutMs, queryDeadline - now()));
        if (timeoutMs <= 0) throw Object.assign(new Error('request_timeout'), { code: 'request_timeout' });
        const signals = [bound.signal, callOptions.signal].filter(Boolean);
        return targetClient.call(route, body, { ...callOptions, timeoutMs,
          ...(signals.length ? { signal: signals.length === 1 ? signals[0] : AbortSignal.any(signals) } : {}) });
      },
    };
    return readFacts(boundedClient, { ...options, signal: bound.signal, timeoutMs: bound.timeoutMs, now });
  };
  let evidence = publicEvidence(facts, blocked, nodeSummary);
  if (!evidence.length) return result(state, facts, 'public_evidence_required');

  const readTimeout = Math.min(30000, deadlineAt - now());
  if (readTimeout <= 0 || signal?.aborted) return result(state, facts, signal?.aborted ? 'cancelled' : 'deadline');
  let currentFacts;
  try {
    currentFacts = await boundedCall(readWithBound, [client, { previousFacts: facts }], {
      signal, timeoutMs: readTimeout,
    });
  } catch {
    return result(state, facts, 'unknown_facts');
  }
  if (!latestStatusAndInventoryKnown(currentFacts)) return result(state, currentFacts, 'unknown_facts');
  const dimension = dimensionOf(currentFacts);
  const origin = position(currentFacts.position);
  const initialProblem = hash({ goal, node: nodeSummary, reason: blocked.reason,
    evidence: evidence.map(item => item.eventId), inventory: currentFacts.inventory,
    dimension, origin: origin.map(Math.floor), failedCandidates: failedCandidateIds(blocked.failedCandidates) });
  if (state.attemptedFingerprints.has(initialProblem)) return result(state, currentFacts, 'already_asked', initialProblem);
  if (state.modelCalls >= Math.min(limits.maxReplansPerProblem, limits.maxReplansPerTask)) {
    return result(state, currentFacts, 'replan_budget_exhausted', initialProblem);
  }

  const checks = FRONTIERS.map(frontier => ({ frontier, checks: cellChecks(origin, frontier) }));
  const allBlockRequests = checks.flatMap(({ checks: cells }) => [cells.support, cells.feet, cells.head])
    .map(pos => ({ pos, dimension }));
  const previousBlockEventIds = readEventIds(currentFacts);
  const queryTimeout = Math.min(30000, deadlineAt - now());
  if (queryTimeout <= 0 || signal?.aborted) return result(state, currentFacts, signal?.aborted ? 'cancelled' : 'deadline', initialProblem);
  try {
    currentFacts = await boundedCall(readWithBound, [client, {
      previousFacts: currentFacts, getBlocks: allBlockRequests,
    }], { signal, timeoutMs: queryTimeout });
  } catch {
    return result(state, currentFacts, 'unknown_facts', initialProblem);
  }
  if (!latestStatusAndInventoryKnown(currentFacts)) return result(state, currentFacts, 'unknown_facts', initialProblem);
  if (unknownGetBlockFacts(currentFacts, allBlockRequests, dimension)) {
    return result(state, currentFacts, 'unknown_facts', initialProblem);
  }
  const freshEvents = freshGetBlockEvents(currentFacts, previousBlockEventIds, allBlockRequests, dimension);
  const banned = bannedPositions(blocked.failedCandidates);
  const routes = buildRoutes(currentFacts, dimension, freshEvents, banned);
  if (!routes.length) return result(state, currentFacts, 'no_supported_route', initialProblem);

  const refreshedOrigin = position(currentFacts.position);
  const refreshedDimension = dimensionOf(currentFacts);
  if (!sameBlockPosition(origin, refreshedOrigin) || refreshedDimension !== dimension) {
    return result(state, currentFacts, 'candidate_stale', initialProblem);
  }
  evidence = publicEvidence(currentFacts, blocked, nodeSummary);
  if (!evidence.length) return result(state, currentFacts, 'public_evidence_required', initialProblem);
  const fingerprint = hash({ goal, node: nodeSummary, reason: blocked.reason,
    evidence: evidence.map(item => item.eventId), inventory: currentFacts.inventory,
    dimension, origin: refreshedOrigin.map(Math.floor),
    routes: routes.map(route => [route.id, route.pos]),
    failedCandidates: failedCandidateIds(blocked.failedCandidates) });
  if (state.attemptedFingerprints.has(fingerprint)) return result(state, currentFacts, 'already_asked', fingerprint);

  const remainingMs = Math.floor(deadlineAt - now());
  const timeoutMs = Math.floor(Math.min(30000, limits.modelRequestTimeoutMs, remainingMs));
  if (timeoutMs <= 0 || signal?.aborted) return result(state, currentFacts, signal?.aborted ? 'cancelled' : 'deadline', fingerprint);
  const payload = payloadFor({ goal, node, facts: currentFacts, blocked, evidence, routes,
    failedCandidates: failedCandidateIds(blocked.failedCandidates), remainingMs });
  state.modelCalls += 1;
  state.attemptedFingerprints.add(fingerprint);

  let raw;
  try {
    raw = await boundedCall(requestReplan, [payload], { signal, timeoutMs });
  } catch {
    return result(state, currentFacts, 'model_error', fingerprint);
  }
  const decision = parseDecision(raw, routes);
  if (!decision) return result(state, currentFacts, 'invalid_model_output', fingerprint);
  if (decision.decision === 'blocked') return result(state, currentFacts, 'no_supported_route', fingerprint);

  const chosen = routes.find(route => route.id === decision.routeId);
  if (!chosen) return result(state, currentFacts, 'invalid_model_output', fingerprint);
  const afterModelTimeout = Math.min(30000, deadlineAt - now());
  if (afterModelTimeout <= 0 || signal?.aborted) return result(state, currentFacts, signal?.aborted ? 'cancelled' : 'deadline', fingerprint);
  const previousChosenEventIds = readEventIds(currentFacts);
  const chosenRequests = [chosen._checks.support, chosen._checks.feet, chosen._checks.head]
    .map(pos => ({ pos, dimension: chosen.dimension }));
  try {
    currentFacts = await boundedCall(readWithBound, [client, {
      previousFacts: currentFacts,
      getBlocks: chosenRequests,
    }], { signal, timeoutMs: afterModelTimeout });
  } catch {
    return result(state, currentFacts, 'candidate_stale', fingerprint);
  }
  if (!latestStatusAndInventoryKnown(currentFacts) || dimensionOf(currentFacts) !== chosen.dimension
    || !sameBlockPosition(chosen._origin, position(currentFacts.position))) {
    return result(state, currentFacts, 'candidate_stale', fingerprint);
  }
  if (unknownGetBlockFacts(currentFacts, chosenRequests, chosen.dimension)) {
    return result(state, currentFacts, 'candidate_stale', fingerprint);
  }
  const frontier = FRONTIERS.find(item => item.id === chosen.id);
  const refreshedChecks = cellChecks(position(currentFacts.position), frontier);
  const freshChosenEvents = freshGetBlockEvents(currentFacts, previousChosenEventIds, chosenRequests, chosen.dimension);
  if (JSON.stringify(refreshedChecks.target) !== JSON.stringify(chosen.pos)
    || !validFrontier(currentFacts, chosen.dimension, refreshedChecks, freshChosenEvents)
    || isBannedRoute(chosen.pos, chosen.dimension, banned)) {
    return result(state, currentFacts, 'candidate_stale', fingerprint);
  }

  return { ok: true, reason: 'route_selected', facts: currentFacts, fingerprint, modelCalls: state.modelCalls,
    leaf: { kind: 'navigate', key: `replan:${fingerprint.slice(0, 16)}:${chosen.id}`,
      pos: [...chosen.pos], dimension: chosen.dimension, range: 0 } };
}
