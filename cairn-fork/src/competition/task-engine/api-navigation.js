import { randomUUID } from 'node:crypto';
import { createExecutionBoundary } from './execution-boundary.js';
import { setTimeout as delay } from 'node:timers/promises';
import minecraftData from 'minecraft-data';
import { isBodyClear, isTraversalHazard, isWaterCell, standSurface } from './traversal-geometry.js';

import { navigationMaterial, navigationStock } from './navigation-materials.js';

const directions = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const soft = /(?:_leaves|grass|dirt|vine|moss|snow)$/;
const falling = /^(?:sand|red_sand|gravel|suspicious_sand|suspicious_gravel|.*anvil|.*_concrete_powder)$/;
const data = minecraftData('1.21.11');
const containers = /(?:^(?:crafting_table|furnace|blast_furnace|smoker|barrel|hopper|dispenser|dropper|brewing_stand|crafter|chiseled_bookshelf|decorated_pot|lectern|jukebox|beacon|ender_chest)$|(?:^|_)(?:chest|shulker_box)$)/;
const unrestricted = Object.freeze({ edit: 'mine', place: true, bridge: true, shallow: true,
  swim: true, ascend: true, descend: true });
export const RETREAT_NAVIGATION = Object.freeze({ edit: false, place: true, bridge: true,
  stableOnly: true, knownLanding: true, maxNodes: 48, maxRouteSteps: 6, checkSupply: false,
  maxBlockReads: 320 });
export const RETREAT_RADIUS = 8;
const key = pos => pos.join(',');
const centered = ([x, y, z]) => [x + 0.5, y, z + 0.5];
const cell = ([x, y, z]) => [Math.floor(x), Math.round(y), Math.floor(z)];
const horizontal = (left, right) => Math.hypot(left[0] - right[0], left[2] - right[2]);
const distance = (left, right) => Math.hypot(...left.map((value, axis) => value - right[axis]));
const above = ([x, y, z], dy = 1) => [x, y + dy, z];
const underneath = pos => above(pos, -1);
const support = block => standSurface(block) === 1;
const safeCut = block => !isTraversalHazard(block) && !isWaterCell(block)
  && ![true, 'true'].includes(block.properties?.waterlogged);
const metadata = block => data.blocksByName[block?.name?.replace(/^minecraft:/, '')];
const editable = (block, edit, inventory) => {
  const info = metadata(block);
  return edit && safeCut(block) && info?.diggable && block.diggable !== false
    && !containers.test(info.name) && (edit !== 'soft' || soft.test(info.name))
    && (!inventory || !info.harvestTools || Object.keys(info.harvestTools).some(id => inventory[data.items[id]?.name] > 0));
};
const inventoryCounts = receipt => (receipt.items ?? []).reduce((counts, item) => {
  counts[item.name] = (counts[item.name] ?? 0) + item.count;
  return counts;
}, Object.create(null));
export const navigationIdle = status => !!status && status.busy == null && !status.held_controls?.keys?.length;

// A FIFO semaphore for leaf reads. The navigation search fans out to whole neighbour shells and
// every cut re-reads six cells; without a shared cap a single segment can put 50+ get_block
// requests in flight. The wrapped task never calls itself recursively, so it cannot deadlock.
export const DEFAULT_MAX_CONCURRENT_READS = 12;
export function createConcurrencyLimiter(limit = DEFAULT_MAX_CONCURRENT_READS) {
  let active = 0;
  const waiting = [];
  const release = () => {
    const next = waiting.shift();
    if (next) next(); else active--;
  };
  const acquire = () => {
    if (active < limit) { active++; return Promise.resolve(); }
    return new Promise(resolve => waiting.push(resolve));
  };
  return async task => {
    await acquire();
    try { return await task(); } finally { release(); }
  };
}
const sharedReadLimiter = createConcurrencyLimiter(DEFAULT_MAX_CONCURRENT_READS);

export async function canClearNavigationBlock(read, pos, edit, inventory) {
  const block = await read(pos);
  if (!editable(block, edit, inventory)) return false;
  const [x, y, z] = pos;
  const [neighbors, over] = await Promise.all([
    Promise.all([...directions.map(([dx, dz]) => [x + dx, y, z + dz]), underneath(pos)].map(read)),
    read(above(pos)),
  ]);
  // Cutting under a sand/gravel column drops it into the freshly opened cell: a 1x2 tunnel
  // would be buried by its own floor. Never treat that step as a safe passage.
  if (!safeCut(over) || falling.test(over?.name ?? '')) return false;
  return neighbors.every(safeCut);
}

const solidStand = blocks => blocks.every(safeCut) && support(blocks[0])
  && isBodyClear(blocks[1]) && isBodyClear(blocks[2]);
const standBlocks = (read, pos) => Promise.all([read(underneath(pos)), read(pos), read(above(pos))]);

// A stand on any supported surface. Falling blocks (sand/gravel) are safe to leave and to dig
// under, but never a safe landing: that distinction belongs to knownDryStand.
export async function knownSolidStand(read, pos) {
  return solidStand(await standBlocks(read, pos));
}

export async function knownDryStand(read, pos) {
  const blocks = await standBlocks(read, pos);
  return solidStand(blocks) && !falling.test(blocks[0].name);
}

export async function canInteractFrom(read, stand, goal, range) {
  if (distance(stand, goal) > range) return false;
  const eye = above(centered(stand), 1.62);
  const target = above(centered(goal), 0.5);
  const samples = Math.ceil(distance(eye, target) * 4);
  for (let step = 1; step < samples; step++) {
    const point = eye.map((value, axis) => Math.floor(value + (target[axis] - value) * step / samples));
    if (key(point) === key(goal)) return true;
    const block = await read(point);
    if (!isBodyClear(block) && !isWaterCell(block)) return false;
  }
  return true;
}

export async function findApiRoute(options) {
  return (await searchApiRoute(options)).route ?? null;
}

export async function searchApiRoute({ start, goal, read, inventory, reservations = {}, signal,
  initialMode = 'walk', maxNodes = 320, rules = unrestricted, range = 0, allowed = () => true,
  allowPartial = false, extraStock = 0, positionCost = () => 0, maxBlockReads = Infinity, readBudget = null,
  partialOnBudget = false, readLimiter }) {
  const stable = navigationStock(inventory, 'bridge', reservations).reduce((sum, item) => sum + item.count, 0);
  const fallingStock = rules.stableOnly ? 0 : navigationStock(inventory, 'step', reservations)
    .filter(item => navigationMaterial(item.name) === 'falling').reduce((sum, item) => sum + item.count, 0);
  // The budget counts distinct positions, matching what the shared block cache turns into remote
  // requests: repeated lookups of one cell are local hits. Retries can share one Set/budget.
  const readLimit = rules.maxBlockReads ?? maxBlockReads;
  const seenReads = readBudget ?? new Set();
  // Direct callers (tests, plan probes) share one 12-read cap; navigation segments pass `false`
  // because their cached get_block leaf already owns the segment limiter.
  const limitReads = readLimiter === undefined ? sharedReadLimiter
    : readLimiter === false || readLimiter === null ? task => task() : readLimiter;
  const budgetRead = pos => {
    const id = key(pos);
    if (!seenReads.has(id)) {
      if (seenReads.size >= readLimit) throw Object.assign(new Error('read_budget'), { code: 'read_budget' });
      seenReads.add(id);
    }
    return limitReads(() => read(pos));
  };
  const result = (node, status) => {
    const route = [];
    for (let step = node; step.previous; step = step.previous) {
      route.push({ pos: step.pos, from: step.previous.pos, mode: step.mode, cuts: step.cuts,
        place: step.place, ...(step.usage ? { usage: step.usage } : {}),
        ...(step.landing ? { landing: step.landing } : {}) });
    }
    return { status, route: route.reverse(), deficit: node.deficit ?? 0,
      usage: node.bridges > stable ? 'bridge' : 'step' };
  };
  let first;
  let best;
  try {
    if (rules.knownLanding && !await knownDryStand(budgetRead, goal)) return { status: 'path_not_found' };
    const solid = range >= 1 && support(await budgetRead(goal));
    const guess = point => Math.max(0, distance(goal, point) - (solid ? range : 0));
    const within = point => point.every((value, axis) => value >= Math.min(start[axis], goal[axis]) - (axis === 1 ? 2 : 4)
      && value <= Math.max(start[axis], goal[axis]) + (axis === 1 ? 2 : 4)) && allowed(point);
    first = { pos: start, mode: initialMode, bridges: 0, steps: 0, length: 0, cost: 0, score: guess(start) };
    const open = [first];
    const costs = new Map();
    const index = node => [key(node.pos), node.mode, node.bridges, node.steps, Boolean(node.place),
      rules.maxRouteSteps ? node.length : 0].join(':');
    costs.set(index(first), 0);
    best = first;

    async function edge(current, point) {
      const base = underneath(point);
      const upper = above(point);
      const [below, feet, head] = await Promise.all([budgetRead(base), budgetRead(point), budgetRead(upper)]);
      const dy = point[1] - current.pos[1];
      const aquatic = current.mode === 'swim' || current.mode === 'wade';
      const bodyClear = isBodyClear(feet) && isBodyClear(head);
      if (isWaterCell(below) && bodyClear) {
        const shallow = support(await budgetRead(underneath(base)));
        if (shallow ? rules.shallow : rules.swim) return { mode: shallow ? 'wade' : 'swim', weight: shallow ? 2.5 : 6 };
      }
      const clearance = dy > 0 ? above(current.pos, 2) : dy < 0 ? above(point, 2) : null;
      const ceiling = clearance && await budgetRead(clearance);
      if (support(below) && bodyClear && (!aquatic || dy <= 0)) {
        if (!clearance || isBodyClear(ceiling)) return { mode: aquatic ? 'shore' : 'walk', weight: dy === 0 ? 1 : 1.5 };
      }
      if (rules.edit && support(below) && !aquatic && (dy === 0 || dy === -1 && rules.descend || dy === 1 && rules.ascend)) {
        const top = clearance ? [[ceiling, clearance]] : [];
        const cuts = [...top, [head, upper], [feet, point]].filter(([block]) => !isBodyClear(block));
        if (cuts.length && cuts.every(([block, pos]) => (!solid || key(pos) !== key(goal))
          && editable(block, rules.edit, inventory))
          && (await Promise.all(cuts.map(([, pos]) =>
            canClearNavigationBlock(budgetRead, pos, rules.edit, inventory)))).every(Boolean)) {
          return { mode: 'walk', cuts: cuts.map(([, pos]) => pos), weight: 1 + cuts.reduce((sum, [block]) =>
            sum + (metadata(block).material === 'mineable/shovel' ? 1 : 2), 0) };
        }
      }
      if (aquatic || !rules.place || !bodyClear || !isBodyClear(below)) return null;
      const bridge = dy === 0 && rules.bridge
        && (Boolean(current.place) || support(await budgetRead(underneath(current.pos))));
      const footing = dy === 1 && point[1] <= goal[1] ? await budgetRead(underneath(base)) : null;
      const step = support(footing) && !falling.test(footing.name) && isBodyClear(await budgetRead(above(current.pos, 2)));
      if (!bridge && !step) return null;
      const bridges = current.bridges + Number(bridge);
      const steps = current.steps + Number(step);
      if (bridges + steps > (rules.maxPlacements ?? Infinity)) return null;
      const landing = bridge ? point.map((value, axis) => axis === 1 ? value : 2 * value - current.pos[axis]) : goal;
      if (rules.knownLanding && (!within(landing) || !await knownDryStand(budgetRead, landing))) return null;
      const deficit = Math.max(0, bridges + Math.max(0, steps - fallingStock) - stable);
      if (deficit <= extraStock) return { mode: 'walk', place: base, usage: bridge ? 'bridge' : 'step',
        landing: rules.knownLanding ? landing : undefined,
        bridges, steps, deficit, weight: (bridge ? 4.5 : 2.75) + (deficit - (current.deficit ?? 0)) * 32 };
      return null;
    }

    let expanded = 0;
    while (open.length && expanded < maxNodes) {
      signal?.throwIfAborted();
      open.sort((left, right) => right.score - left.score || right.cost - left.cost);
      const current = open.pop();
      if (current.cost !== costs.get(index(current))) continue;
      expanded++;
      if (solid ? await canInteractFrom(budgetRead, current.pos, goal, range) : key(current.pos) === key(goal)) {
        return result(current, 'found');
      }
      if ((current.mode === 'walk' || current.mode === 'shore') && guess(current.pos) < guess(best.pos)) best = current;
      if (current.length >= (rules.maxRouteSteps ?? Infinity)) continue;
      const [x, y, z] = current.pos;
      const neighbors = directions.flatMap(([dx, dz]) => [0, 1, -1].map(dy => [x + dx, y + dy, z + dz])).filter(within);
      const edges = await Promise.all(neighbors.map(point => edge(current, point)));
      for (const [position, point] of neighbors.entries()) {
        const transition = edges[position];
        if (!transition) continue;
        const cost = current.cost + transition.weight + positionCost(point);
        const node = { bridges: current.bridges, steps: current.steps, deficit: current.deficit,
          ...transition, pos: point, length: current.length + 1, cost, score: cost + guess(point), previous: current };
        if (cost >= (costs.get(index(node)) ?? Infinity)) continue;
        costs.set(index(node), cost);
        open.push(node);
      }
    }
    if (allowPartial && best !== first) return result(best, 'partial');
    if (open.length) return { status: 'search_exhausted' };
    return { status: 'path_not_found' };
  } catch (error) {
    if (error.code !== 'read_budget') throw error;
    if ((allowPartial || partialOnBudget) && best && best !== first) return result(best, 'partial');
    return { status: 'search_exhausted' };
  }
}

const halted = code => Object.assign(new Error(code), { code });
const retryable = new Set(['path_changed', 'dig_unconfirmed', 'place_unconfirmed', 'out_of_reach',
  'protected_region', 'blocked_by_self', 'blocked_by_entity', 'no_support', 'stalled']);

export function createCompetitionActionBoundary(client, { laneKey = randomUUID(), now = Date.now } = {}) {
  const unexpectedEffect = async () => { throw new Error('unexpected_persistent_operation'); };
  return createExecutionBoundary({
    laneKey, now, apiTimeoutMs: 10000, cleanupTimeoutMs: 5500,
    async readState() {
      const status = await client.call('status', undefined, { timeoutMs: 2500 });
      return { alive: status.alive, safe: status.ready === true, idle: navigationIdle(status) };
    },
    stop: control => client.call('stop', {}, control),
    persistIntent: unexpectedEffect, perform: unexpectedEffect, verifyEffect: unexpectedEffect,
  });
}

export function callCompetitionAction({ boundary, client, route, body, deadlineAt, signal, effect, check = () => {} }) {
  check();
  return boundary.executePrimitive({ deadlineAt, signal, effect, perform: control => {
    check();
    return client.call(route, { ...body, stop_on: [] }, control);
  } });
}

export function navigationReader(client, { signal, remaining = () => 1000 } = {}) {
  return async (route, args) => {
    signal?.throwIfAborted();
    const timeoutMs = Math.min(remaining(), 2500);
    if (timeoutMs <= 1) throw halted('deadline');
    return client.call(route, args, { signal, timeoutMs });
  };
}

export async function navigationArrival(read, destination, range, state = null) {
  const current = state ?? await read('status');
  if (!current?.pos || current.alive === false || current.ready === false || !navigationIdle(current) || !current.on_ground || current.in_vehicle
    || current.in_water && current.submerged) return false;
  const goal = cell(destination);
  if (range >= 1) {
    const get = pos => read('get_block', { pos }).catch(error => {
      if (error.code === 'not_loaded') return null;
      throw error;
    });
    // Interactive solid targets (furnace, crafting table) are reached from a stand whose block
    // center is within range, exactly like searchApiRoute's canInteractFrom. Measuring to the
    // integer corner of the block rejected a stand 2.89 m from the furnace center.
    if (support(await get(goal))) {
      return distance(current.pos, centered(goal)) <= range
        && await canInteractFrom(get, cell(current.pos), goal, range);
    }
  }
  return distance(current.pos, destination) <= range;
}

// Merge consecutive flat, collinear walk steps into one control pulse. Any per-step validator or
// cut/place/bend/water transition keeps the original step so safety checks stay per-cell.
export function mergeStraightWalkSteps(segment, { hasStepValidator = false, hasCutValidator = false } = {}) {
  if (hasStepValidator || hasCutValidator) return segment;
  const merged = [];
  let run = null;
  let direction = null;
  for (const step of segment) {
    const straight = step.mode === 'walk' && !step.place && !step.cuts?.length;
    const vector = straight ? [step.pos[0] - step.from[0], step.pos[2] - step.from[2]] : null;
    const flat = straight && step.pos[1] === step.from[1];
    if (flat && run && run.count < 3 && direction
      && vector[0] === direction[0] && vector[1] === direction[1]) {
      run.count++;
      run.step.pos = step.pos;
      continue;
    }
    run = flat ? { count: 1, step: { ...step } } : null;
    direction = vector;
    merged.push(run ? run.step : step);
  }
  return merged;
}

export async function navigateApiSegment({ read, act, destination, startState, signal, remaining, rules = unrestricted,
  range = 0.45, reservations, maxSteps = Infinity, localRadius = Infinity, allowed, onCut = () => {},
  onStand, onBlockReads = () => {}, validateStep, validateCut, positionCost, maxBlockReads = 900, cutTool }) {
  let state = startState ?? await read('status');
  const initial = state;
  let marks = 0;
  let committed = false;
  const movedEnough = () => (initial.in_water && state.in_water ? horizontal(initial.pos, state.pos) : distance(initial.pos, state.pos)) > 0.25;
  const outcome = (status, details) => ({ status, progressed: committed || movedEnough(),
    ...details });
  const status = () => read('status');
  let blockReads = 0;
  let placed = 0;
  // Every uncached leaf get_block funnels through one segment-wide FIFO cap. Cuts re-read six
  // neighbour cells each and the search expands whole shells; without this a single segment
  // reached 50+ in-flight requests and the competition server answered with p95=486ms timeouts.
  const limitReads = createConcurrencyLimiter(rules.maxConcurrentReads ?? DEFAULT_MAX_CONCURRENT_READS);
  const getBlock = pos => {
    onBlockReads(++blockReads);
    return limitReads(() => read('get_block', { pos })).catch(error => {
      if (error.code === 'not_loaded') return null;
      throw error;
    });
  };
  const settledAt = async (target, from, tolerance, aquatic) => {
    await delay(110, undefined, { signal });
    state = await status();
    if (!state.alive || state.dimension !== from.dimension) throw halted('interrupted');
    return horizontal(state.pos, target) <= tolerance
      && (aquatic || Math.abs(state.pos[1] - target[1]) <= 0.25 && state.on_ground && !state.in_water);
  };
  const pulse = async (target, mode, from, tolerance, { requireSettle = false } = {}) => {
    let moved = false;
    for (let attempt = 0; attempt < 8; attempt++) {
      signal?.throwIfAborted();
      const delta = horizontal(state.pos, target);
      const aquatic = mode === 'swim' || mode === 'wade';
      const precise = requireSettle || tolerance <= 0.25;
      if (delta <= tolerance && (aquatic || Math.abs(state.pos[1] - target[1]) <= 0.25 && state.on_ground && !state.in_water)) {
        // A precise footstep must survive the post-control glide (+0.2..0.3m on the competition
        // server) before the caller validates the stand or places the next bridging block.
        if (!precise || !moved && !requireSettle) return true;
        if (await settledAt(target, from, tolerance, aquatic)) return true;
        moved = false;
        continue;
      }
      const swimming = state.in_water && (!state.on_ground || state.submerged);
      // A jump only helps when the head cell is open: the online run jumped into the stone
      // above its feet after a mid-route teleport and reported a stand one block too high.
      let jump = (mode === 'shore' || mode === 'swim' || (mode === 'wade' && target[1] - state.pos[1] > 0.15)) && state.in_water;
      if (!jump && !aquatic && target[1] - state.pos[1] > 0.25) {
        jump = isBodyClear(await getBlock(above(cell(state.pos))));
      }
      const yaw = Math.atan2(state.pos[0] - target[0], state.pos[2] - target[2]);
      // Sprinting adds a longer glide and cannot stop inside a 0.18 bridge step.
      const sprint = mode === 'walk' && !jump && !state.in_water && (state.food ?? 20) > 6
        && !precise && delta > 1.2;
      // Measured physics: walk 4.0 m/s, sprint 5.2 m/s, plus the key-release glide. The pulse is
      // shortened by one slide length so the body coasts the rest of the distance.
      const effectiveDelta = Math.max(0, delta - (delta > 0.45 ? 0.25 : 0));
      const rawDuration = Math.round(Math.min(sprint ? 700 : 480,
        Math.max(50, effectiveDelta * (swimming ? 315 : sprint ? 185 : 225))));
      const duration = (mode === 'shore' || swimming) && state.in_water
        ? Math.max(220, Math.min(480, rawDuration)) : rawDuration;
      const before = state.pos;
      if (duration + 40 >= remaining()) throw halted('deadline');

      if (delta > 0.12 || jump) {
        await act('control', { yaw, pitch: 0, forward: delta > 0.12, jump, sprint, ms: duration });
        moved = true;
      } else await delay(100, undefined, { signal });
      state = await status();
      if (!state.alive || state.dimension !== from.dimension) throw halted('interrupted');
      const stepDelta = state.in_water && (aquatic || mode === 'shore')
        ? horizontal(before, state.pos) : distance(before, state.pos);
      marks = stepDelta < 0.09 ? marks + 1 : 0;
      if (marks >= 3) return false;
    }
    return false;
  };

  // Block cache and read budget are shared across the three planning attempts of this segment so
  // the reported blockReads (unique cells) and the remote get_block traffic stay bounded.
  const blocks = new Map();
  const cached = pos => {
    const id = key(pos);
    if (!blocks.has(id)) blocks.set(id, getBlock(pos));
    return blocks.get(id);
  };
  const searchReads = new Set();
  const readLimit = rules.maxBlockReads ?? maxBlockReads;

  for (let attempt = 0; attempt < 3; attempt++) {
    signal?.throwIfAborted();
    if (await navigationArrival(read, destination, range, state)) {
      if (rules.knownLanding && !await knownDryStand(getBlock, cell(destination))) {
        return outcome('path_not_found', { reason: 'landing_changed' });
      }
      return outcome('arrived');
    }
    const start = cell(state.pos);
    const goal = cell(destination);
    const span = Math.max(...goal.map((value, axis) => Math.abs(value - start[axis])));
    if (rules.knownLanding && span > localRadius) return outcome('path_not_found', { reason: 'outside_retreat_range' });
    const partial = span > localRadius;
    const localGoal = partial ? goal.map((value, axis) => Math.round(start[axis] + (value - start[axis]) * localRadius / span)) : goal;
    const initialMode = state.in_water ? (state.on_ground ? 'wade' : 'swim') : 'walk';
    const isUnknownBlock = block => !block || !metadata(block);
    if (initialMode === 'swim' || initialMode === 'wade') {
      const startFeetY = start[1];
      const startBlock = await getBlock(start);
      if (isUnknownBlock(startBlock)) return outcome('path_not_found', { reason: 'water_surface_unconfirmed' });
      let surfaceFound = !isWaterCell(startBlock);
      let ceilingBlocked = false;
      if (surfaceFound && isBodyClear(startBlock)) {
        const headAbove = await getBlock(above(start));
        if (isUnknownBlock(headAbove)) return outcome('path_not_found', { reason: 'water_surface_unconfirmed' });
        if (!isBodyClear(headAbove)) ceilingBlocked = true;
      }
      for (let level = 0; level < 4 && !surfaceFound && !ceilingBlocked; level++) {
        const nextPos = above(start);
        const nextBlock = await getBlock(nextPos);
        if (isUnknownBlock(nextBlock)) return outcome('path_not_found', { reason: 'water_surface_unconfirmed' });
        if (isWaterCell(nextBlock)) {
          start[1]++;
        } else if (isBodyClear(nextBlock)) {
          const headAbove = await getBlock(above(nextPos));
          if (isUnknownBlock(headAbove)) return outcome('path_not_found', { reason: 'water_surface_unconfirmed' });
          if (!isBodyClear(headAbove)) { ceilingBlocked = true; break; }
          start[1]++;
          surfaceFound = true;
        } else {
          ceilingBlocked = true;
          break;
        }
      }
      if (ceilingBlocked) {
        // Wading under a solid ceiling can still step sideways onto a bank; swimming with no surface is trapped.
        if (initialMode !== 'wade') return outcome('path_not_found', { reason: 'water_ceiling_blocked' });
        start[1] = startFeetY;
      } else if (!surfaceFound) {
        return outcome('path_not_found', { reason: 'water_surface_unconfirmed' });
      }
    }
    let inventory = inventoryCounts(await read('inventory'));
    let inventoryChanged = false;
    // A finite read budget can cut a long approach short; accept the best leg found so far and
    // re-plan from closer instead of abandoning the destination outright.
    const options = { start, goal: localGoal, read: cached, inventory, signal, initialMode,
      rules: { ...rules, maxPlacements: (rules.maxPlacements ?? Infinity) - placed },
      maxNodes: rules.maxNodes, range: partial ? 0 : range, reservations,
      allowPartial: partial, partialOnBudget: Number.isFinite(readLimit), allowed, positionCost,
      maxBlockReads: readLimit,
      readBudget: searchReads, readLimiter: false };
    const search = await searchApiRoute(options);

    if (!search.route) {
      if (!partial && search.status === 'path_not_found' && rules.place && rules.checkSupply !== false) {
        const proof = await searchApiRoute({ ...options, extraStock: 32 });
        if (proof.status === 'found' && proof.deficit > 0) {
          return outcome('missing_material', { usage: proof.usage, deficit: proof.deficit });
        }
      }
      return outcome(search.status, { reason: search.status });
    }
    const { route } = search;
    const segment = route.slice(0, maxSteps);
    const steps = mergeStraightWalkSteps(segment, { hasStepValidator: Boolean(validateStep),
      hasCutValidator: Boolean(validateCut) });
    let remainingBridges = route.filter(step => step.usage === 'bridge').length;
    try {
      for (const [index, step] of steps.entries()) {
        signal?.throwIfAborted();
        if (validateStep && !await validateStep(state, centered(step.pos))) {
          return outcome('path_not_found', { reason: 'unsafe_step' });
        }
        for (const pos of step.cuts ?? []) {
          for (let cut = 0; ; cut++) {
            const block = await getBlock(pos);
            if (isBodyClear(block)) {
              if (validateCut && cut === 0) return outcome('path_changed', { reason: 'path_changed' });
              break;
            }
            if (cut >= 8 || cut > 0 && !falling.test(block?.name ?? '')) throw halted('dig_unconfirmed');
            if (inventoryChanged) {
              inventory = inventoryCounts(await read('inventory'));
              inventoryChanged = false;
            }
            if (!await canClearNavigationBlock(getBlock, pos, rules.edit, inventory)) {
              if (validateCut) return outcome('path_changed', { reason: 'path_changed' });
              throw halted('path_changed');
            }
            const overhead = await getBlock(above(pos));
            if (validateCut && !await validateCut(pos, await getBlock(pos), overhead)) {
              return outcome('path_changed', { reason: 'path_changed' });
            }
            const tool = cutTool?.(pos, block, inventory);
            await act('dig', tool ? { pos, collect: false, tool } : { pos, collect: false });
            inventoryChanged = true;
            if (falling.test(block.name) || falling.test(overhead?.name ?? '')) await delay(370, undefined, { signal });
            const afterCut = await getBlock(pos);
            if (!isBodyClear(afterCut) && !falling.test(afterCut?.name ?? '')) throw halted('dig_unconfirmed');
            committed = true;
            await onCut(pos);
          }
        }
        if (step.place) {
          const [target, anchor] = await Promise.all([getBlock(step.place), getBlock(underneath(step.from))]);
          if (!support(target)) {
            if (inventoryChanged) {
              inventory = inventoryCounts(await read('inventory'));
              inventoryChanged = false;
            }
            const below = step.usage === 'step' ? await getBlock(underneath(step.place)) : anchor;
            const stock = navigationStock(inventory, step.usage, reservations)
              .filter(item => !rules.stableOnly || navigationMaterial(item.name) === 'stable');
            const stableCount = stock.filter(item => navigationMaterial(item.name) === 'stable').reduce((sum, item) => sum + item.count, 0);
            const material = step.usage === 'step' && stableCount <= remainingBridges
              ? stock.find(item => navigationMaterial(item.name) === 'falling')?.name : stock[0]?.name;
            if (placed >= (rules.maxPlacements ?? Infinity) || step.landing && !await knownDryStand(getBlock, step.landing)
              || !material || !isBodyClear(target) || !support(below) || navigationMaterial(material) === 'falling'
              && (!support(below) || falling.test(below.name))) throw halted('path_changed');
            placed++;
            await act('place', { item: material, pos: step.place });
            inventory[material]--;
            if (navigationMaterial(material) === 'falling') await delay(65, undefined, { signal });
            if ((await getBlock(step.place))?.name !== material) throw halted('place_unconfirmed');
            committed = true;
          }
          remainingBridges -= Number(step.usage === 'bridge');
        }
        state = await status();
        const target = centered(step.pos);
        if ((rules.knownLanding || validateCut) && !await knownDryStand(getBlock, step.pos)) {
          if (validateCut) return outcome('path_changed', { reason: 'path_changed' });
          throw halted('path_changed');
        }
        const tolerance = step.place ? 0.18 : index === route.length - 1 ? 0.3 : 0.29;
        if (!await pulse(target, step.mode, state, tolerance, { requireSettle: Boolean(step.place || validateStep) })) {
          throw halted('stalled');
        }
        if (validateStep && !await validateStep(state, state.pos)) {
          return outcome('path_not_found', { reason: 'unsafe_landing' });
        }
        if (onStand && state.on_ground && !state.in_water && ['walk', 'shore'].includes(step.mode)
          && await knownDryStand(getBlock, step.pos)) onStand(state);
      }
      if (await navigationArrival(read, destination, range, state)) return outcome('arrived');
      if (!route.length && !partial) {
        // An empty route means the start cell already satisfies the search's interaction check.
        // For a solid target, walk to the center of the current cell first: pulsing at the far
        // block corner dragged the player's shoulder into the neighbouring bee_nest (stalled).
        const solidGoal = range >= 1 && support(await getBlock(goal));
        if (solidGoal) {
          if (await pulse(centered(start), 'walk', state, 0.25)
            && await navigationArrival(read, destination, range, state)) return outcome('arrived');
        } else if (await pulse(destination, 'walk', state, Math.min(range, 0.3))
          && await navigationArrival(read, destination, range, state)) return outcome('arrived');
      }
      if (partial || search.status === 'partial' || segment.length < route.length) return outcome('moving');
    } catch (error) {
      if (!retryable.has(error.code)) throw error;
      if (committed || movedEnough()) return outcome('moving', { reason: error.code });
    }
    state = await status();
  }
  return outcome('stalled', { reason: 'stalled' });
}

export async function navigateCompetitionApi(api, destination, { signal, remaining, native = true } = {}) {
  const read = navigationReader(api, { signal, remaining });
  const boundary = createCompetitionActionBoundary(api);
  const act = (route, body) => callCompetitionAction({ boundary, client: api, route, body,
    deadlineAt: Date.now() + remaining(), signal });
  const settled = async () => {
    if (remaining() <= 100) return false;
    await delay(Math.min(120, Math.max(0, remaining() - 80)), undefined, { signal });
    let before = await read('status');
    let stable = 0;
    for (let sample = 0; sample < 3 && remaining() > 75; sample++) {
      if (sample) await delay(75, undefined, { signal });
      const after = await read('status');
      const still = after.on_ground && !after.in_water && navigationIdle(after)
        && distance(after.pos, destination) <= 0.45 && distance(after.pos, before.pos) < 0.09;
      stable = still ? stable + 1 : 0;
      if (stable >= 2) return true;
      before = after;
    }
    return false;
  };
  if (native && remaining() > 700) {
    try {
      const [x, y, z] = destination;
      await act('move_to', { x, y, z, range: 0.35, timeout: Math.min(5000, remaining() - 200) });
      const state = await read('status');
      if (distance(state.pos, destination) <= 0.65 && state.on_ground && !state.in_water && await settled()) return 'arrived';
    } catch (error) {
      if (!['path_not_found', 'stalled', 'timeout', 'move_timeout', 'request_timeout'].includes(error.code)) throw error;
    }
    if (!await boundary.confirmStop({ onlyIfNeeded: true })) return 'stop_unconfirmed';
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    const result = await navigateApiSegment({ read, act, destination, signal, remaining });
    if (result.status === 'arrived') return await settled() ? 'arrived' : 'stalled';
    if (result.status !== 'moving') return result.status === 'path_not_found' ? 'no_path' : result.status;
  }
  return 'stalled';
}
