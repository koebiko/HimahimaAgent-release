import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { isBodyClear, isTraversalHazard, isWaterCell, standSurface } from './traversal-geometry.js';
import { createExecutionBoundary } from './execution-boundary.js';
import { createPostureController } from './tactical-safety.js';
import { navigationStock } from './navigation-materials.js';
import { canClearNavigationBlock, knownDryStand, navigateApiSegment, RETREAT_NAVIGATION } from './api-navigation.js';

const directions = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const ranged = new Set(['skeleton', 'stray', 'bogged', 'witch', 'pillager']);
const distance = (left, right) => Math.hypot(left[0] - right[0], left[2] - right[2]);
const key = pos => pos.join(',');
const cell = ([x, y, z]) => [Math.floor(x), Math.floor(y + 0.05), Math.floor(z)];
const center = ([x, y, z]) => [x + 0.5, y, z + 0.5];
const stopped = state => state.busy == null && !state.held_controls?.keys?.length;
const weapons = ['netherite_sword', 'diamond_sword', 'iron_sword', 'stone_sword',
  'diamond_axe', 'iron_axe', 'wooden_sword', 'stone_axe', 'copper_axe', 'wooden_axe', 'golden_sword', 'golden_axe'];
const foods = ['cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_chicken', 'cooked_salmon', 'cooked_cod',
  'bread', 'baked_potato', 'carrot', 'apple', 'sweet_berries', 'melon_slice', 'dried_kelp', 'beetroot', 'potato',
  'beef', 'porkchop', 'mutton', 'rabbit', 'cod', 'salmon'];
const space = (left, right) => Math.hypot(distance(left, right), left[1] - right[1]);
const lift = ([x, y, z], dy) => [x, y + dy, z];
const underneath = pos => lift(pos, -1);
const placementFailures = new Set(['no_support', 'place_failed', 'protected_region', 'occupied', 'blocked_by_entity', 'missing_item']);
const distanceToSegment = (point, from, to) => {
  const delta = to.map((value, axis) => value - from[axis]);
  const squared = delta.reduce((sum, value) => sum + value ** 2, 0);
  const dot = delta.reduce((sum, value, axis) => sum + value * (point[axis] - from[axis]), 0);
  const fraction = squared ? Math.max(0, Math.min(1, dot / squared)) : 0;
  return space(point, from.map((value, axis) => value + delta[axis] * fraction));
};

// Shoreline landings are how an unarmed retreat drowns: a stand whose foot-level or one-below
// neighbour is water is treated as waterside wherever escape or recorded retreat is ranked.
async function waterside(terrain, point) {
  const [x, y, z] = point;
  const blocks = await Promise.all(directions.flatMap(([dx, dz]) => [
    terrain.read([x + dx, y, z + dz]),
    terrain.read([x + dx, y - 1, z + dz]),
  ]));
  return blocks.some(isWaterCell);
}

function availableBlocks(items, reservations) {
  const inventory = Object.create(null);
  for (const { name, count } of items) inventory[name] = (inventory[name] ?? 0) + count;
  return navigationStock(inventory, 'bridge', reservations);
}

function sealMaterial(stock, items, required) {
  const hasPickaxe = items.some(item => item.count > 0 && item.name.endsWith('_pickaxe'));
  const hasAxe = items.some(item => item.count > 0 && item.name.endsWith('_axe'));
  const cost = name => name === 'dirt' ? 0 : name.endsWith('_planks') ? (hasAxe ? 0 : 1) : hasPickaxe ? 1 : Infinity;
  return stock.filter(item => item.count >= required && Number.isFinite(cost(item.name)))
    .sort((left, right) => cost(left.name) - cost(right.name))[0];
}
export const selectWeapon = items => weapons.find(name => items.some(item => item.name === name && item.count > 0));
export const attackCooldown = name => name.endsWith('_sword') ? 625
  : /^(wooden|stone|copper)_axe$/.test(name) ? 1250 : name === 'iron_axe' ? 1111 : 1000;

export async function safeToLeaveRecovery(state, mobs, line) {
  if (!Array.isArray(mobs)) return false;
  for (const mob of mobs) {
    const range = mob.dist ?? space(state.pos, mob.pos);
    if (ranged.has(mob.name) ? range <= 18 && await line(state.pos, mob.pos) !== 'blocked' : range < 16) return false;
  }
  return true;
}

export function createTacticalTerrain(call, { now = Date.now, ttlMs = 2000, maxReads = Infinity, readBlock = null,
  rayReadBlock = null } = {}) {
  const blocks = new Map();
  let reads = 0;
  const read = pos => {
    const id = key(pos);
    const cached = blocks.get(id);
    if (cached && now() < cached.expires) return cached.value;
    if (reads++ >= maxReads) return Promise.resolve(null);
    const entry = { expires: Infinity, value: null };
    entry.value = Promise.resolve().then(() => readBlock ? readBlock(pos) : call('get_block', { pos })).then(block => {
      entry.expires = now() + ttlMs;
      if (!block && blocks.get(id) === entry) blocks.delete(id);
      return block;
    }, error => {
      if (blocks.get(id) === entry) blocks.delete(id);
      if (error.code === 'not_loaded') return null;
      throw error;
    });
    blocks.set(id, entry);
    return entry.value;
  };
  async function walkable(pos) {
    const [x, y, z] = pos;
    const [under, feet, head] = await Promise.all([read([x, y - 1, z]), read(pos), read([x, y + 1, z])]);
    return standSurface(under) === 1 && isBodyClear(feet) && isBodyClear(head);
  }
  // Line-of-sight scans are pure occlusion geometry: a section-cache `occluded` marker proves a
  // buried solid block, so it must block the ray instead of forcing a single-block get_block.
  const rayBlocks = new Map();
  let rayReads = 0;
  const rayRead = pos => {
    if (!rayReadBlock) return read(pos);
    const id = key(pos);
    const cached = rayBlocks.get(id);
    if (cached && now() < cached.expires) return cached.value;
    if (rayReads++ >= maxReads) return Promise.resolve(null);
    const entry = { expires: Infinity, value: null };
    entry.value = Promise.resolve().then(() => rayReadBlock(pos)).then(block => {
      entry.expires = now() + ttlMs;
      if (!block && rayBlocks.get(id) === entry) rayBlocks.delete(id);
      return block;
    }, error => {
      if (rayBlocks.get(id) === entry) rayBlocks.delete(id);
      if (error.code === 'not_loaded') return null;
      throw error;
    });
    rayBlocks.set(id, entry);
    return entry.value;
  };
  async function ray(from, to, fromHeight, toHeight) {
    const startY = from[1] + fromHeight;
    const endY = to[1] + toHeight;
    const length = Math.ceil(Math.hypot(from[0] - to[0], startY - endY, from[2] - to[2]) * 4);
    const positions = new Map();
    for (let sample = 0; sample <= length; sample++) {
      const fraction = sample / (length || 1);
      const block = [
        Math.floor(from[0] + fraction * (to[0] - from[0])),
        Math.floor(startY + fraction * (endY - startY)),
        Math.floor(from[2] + fraction * (to[2] - from[2])),
      ];
      positions.set(key(block), block);
    }
    const observed = await Promise.all([...positions.values()].map(rayRead));
    if (observed.some(block => block?.occluded === true || standSurface(block) === 1)) return 'blocked';
    return observed.every(isBodyClear) ? 'clear' : 'unknown';
  }
  const line = (from, to, height = 1.55) => ray(from, to, 1.62, height);
  async function arrowCover(from, to) {
    const overLedge = Math.max(from[1] + 1.75, to[1] + 1.75) - to[1];
    const results = await Promise.all([
      ray(from, to, 1.0, 1.62),
      ray(from, to, 1.62, 1.62),
      ray(from, to, 1.75, overLedge),
    ]);
    if (results.every(value => value === 'blocked')) return 'blocked';
    if (results.includes('clear')) return 'clear';
    return 'unknown';
  }
  async function reachable(start, depth) {
    const origin = cell(start);
    const seen = new Set([key(origin)]);
    const reached = [];
    let frontier = [{ pos: origin }];
    for (let step = 0; step < depth && frontier.length; step++) {
      const next = new Map();
      for (const current of frontier) {
        for (const [dx, dz] of directions) {
          const [x, y, z] = current.pos;
          for (const dy of [0, 1, -1, -2, -3]) {
            const pos = [x + dx, y + dy, z + dz];
            const id = key(pos);
            if (seen.has(id)) continue;
            if (!next.has(id)) next.set(id, { pos, edges: [] });
            next.get(id).edges.push({ from: current.pos, dy, first: current.first ?? center(pos) });
          }
        }
      }
      const checked = await Promise.all([...next.values()].map(async ({ pos, edges }) => {
        if (!await walkable(pos)) return null;
        for (const { from, dy, first } of edges) {
          if (dy > 0 && !isBodyClear(await read(lift(from, 2)))) continue;
          const clearance = await Promise.all(Array.from({ length: Math.max(0, -dy) },
            (_, index) => read(lift(pos, index + 2))));
          if (clearance.every(isBodyClear)) return { pos, first, steps: step + 1 };
        }
        return null;
      }));
      frontier = checked.filter(Boolean);
      for (const node of frontier) seen.add(key(node.pos));
      reached.push(...frontier);
    }
    return reached;
  }
  return { line, arrowCover, reachable, read,
    invalidate: pos => { blocks.delete(key(pos)); rayBlocks.delete(key(pos)); },
    clear: () => { blocks.clear(); rayBlocks.clear(); },
    beginObservation() { reads = 0; rayReads = 0; } };
}

export async function detectCombatThreat(call, state, entities, routePoint,
  { recentHurt = false, readBlock = null, rayReadBlock = null } = {}) {
  const terrain = createTacticalTerrain(call, { maxReads: 64, readBlock, rayReadBlock });
  const arrows = entities.filter(entity => entity.name === 'arrow' && entity.pos);
  const candidates = entities.filter(mob => mob.name !== 'arrow' && mob.pos).sort((a, b) => a.dist - b.dist);
  for (const mob of candidates) {
    const range = mob.dist ?? space(state.pos, mob.pos);
    const pressure = ranged.has(mob.name) && (
      (range <= 18 && arrows.some(arrow => space(arrow.pos, mob.pos) <= 6 || space(arrow.pos, state.pos) <= 4))
      || (recentHurt && range <= 24)
    );
    const melee = range <= (mob.name === 'creeper' ? 5.5 : 3.2)
      || routePoint && range <= 5 && distanceToSegment(mob.pos, state.pos, routePoint) <= 2;
    if ((pressure || melee) && await terrain.line(state.pos, mob.pos, mob.name === 'spider' ? 0.5 : 1.5) === 'clear') {
      return mob;
    }
  }
  return null;
}

async function approach(terrain, pos, target, { dryOnly = false } = {}) {
  const options = await terrain.reachable(pos, 4);
  const height = target.name === 'spider' ? 0.55 : 1.45;
  let ranked = options.map(node => ({ ...node,
    cost: space(center(node.pos), target.pos) + node.steps * 0.12 }))
    .sort((left, right) => left.cost - right.cost);
  // An approach step that lands on a shoreline cell can carry the body into the water during
  // the next knockback or cooldown move: keep the first step on confirmed dry ground whenever
  // the reachable set offers one.
  if (dryOnly) {
    const probe = ranked.slice(0, 12);
    const dry = await Promise.all(probe.map(async node => {
      const first = cell(node.first);
      return !await waterside(terrain, first) && await knownDryStand(point => terrain.read(point), first);
    }));
    if (dry.some(Boolean)) {
      const wetCells = new Set(probe.filter((_, index) => !dry[index]).map(node => key(node.pos)));
      ranked = ranked.filter(node => !wetCells.has(key(node.pos)));
    }
  }
  const candidate = ranked.find(node => space(center(node.pos), target.pos) < space(pos, target.pos) - 0.2);
  if (candidate && Math.abs(target.pos[1] - pos[1]) >= 0.75) return candidate.first;
  if (candidate && await terrain.line(candidate.first, target.pos, height) === 'clear') return candidate.first;
  const visible = await Promise.all(ranked.slice(0, 12).map(node => terrain.line(center(node.pos), target.pos, height)));
  return ranked.find((node, index) => visible[index] === 'clear')?.first ?? candidate?.first ?? ranked[0]?.first;
}

async function escape(terrain, pos, mobs, { depth = 4, preferCover = true, requireProgress = false,
  avoidCells = null, dryOnly = false } = {}) {
  const shooters = mobs.filter(mob => ranged.has(mob.name));
  const melee = mobs.filter(mob => !ranged.has(mob.name));
  const threatMobs = melee.length ? melee : shooters;
  const gap = point => threatMobs.length ? Math.min(32, ...threatMobs.map(mob => space(point, mob.pos))) : 32;
  const needMeleeGap = requireProgress && melee.length > 0 && gap(pos) < 16;
  const options = await terrain.reachable(pos, depth);
  const avoidedPenalty = first => avoidCells?.has(key(cell(first))) ? 6 : 0;
  let ranked = options.map(node => {
    const point = center(node.pos);
    return { ...node, point, gap: gap(point), score: gap(point) - node.steps * 0.09 - avoidedPenalty(node.first) };
  }).filter(node => needMeleeGap ? node.gap >= gap(pos) + 0.35
    : requireProgress && melee.length ? node.gap >= 16
      : !melee.length ? true : node.gap >= Math.min(gap(pos) + 0.35, 8))
    .sort((left, right) => right.score - left.score);
  // Shoreline landings are how unarmed retreats drown: bias escape away from cells that touch
  // water at foot level or one below. When a low-health body is being closed on, drop those
  // cells entirely as long as a reachable inland alternative exists.
  const probe = ranked.slice(0, 8);
  const shoreline = await Promise.all(probe.map(node => waterside(terrain, node.pos)));
  if (dryOnly && shoreline.some(value => !value)) {
    const wetCells = new Set(probe.filter((_, index) => shoreline[index]).map(node => key(node.pos)));
    ranked = ranked.filter(node => !wetCells.has(key(node.pos)));
  }
  for (const [index, node] of probe.entries()) if (shoreline[index]) node.score -= 2.5;
  if (shoreline.some(Boolean)) ranked.sort((left, right) => right.score - left.score);
  if (preferCover && shooters.length) {
    const sample = ranked.slice(0, 28);
    const blockedCounts = await Promise.all(sample.map(async node => {
      const lines = await Promise.all(shooters.map(mob => terrain.arrowCover(node.point, mob.pos)));
      return lines.filter(value => value === 'blocked').length;
    }));
    if (!requireProgress || needMeleeGap) {
      if (sample.length) {
        const scores = sample.map((node, index) => node.score + 4 * blockedCounts[index]);
        return sample[scores.indexOf(Math.max(...scores))].first;
      }
    } else {
      const currentLines = await Promise.all(shooters.map(mob => terrain.arrowCover(pos, mob.pos)));
      const currentBlocked = currentLines.filter(value => value === 'blocked').length;
      const bestBlocked = blockedCounts.length ? Math.max(...blockedCounts) : currentBlocked;
      if (bestBlocked > currentBlocked) {
        return sample[blockedCounts.indexOf(bestBlocked)].first;
      }
      const gapToShooter = point => Math.min(...shooters.map(mob => space(point, mob.pos)));
      const preferred = ranked.filter(node => !avoidCells?.has(key(cell(node.first))));
      const pool = preferred.length ? preferred : ranked;
      return [...pool].sort((left, right) => gapToShooter(right.point) - gapToShooter(left.point))
        .find(node => gapToShooter(node.point) > gapToShooter(pos) + 0.35)?.first;
    }
  }
  const preferred = ranked.filter(node => !avoidCells?.has(key(cell(node.first))));
  return (preferred.length ? preferred : ranked)[0]?.first;
}

async function coverStep(terrain, pos, mobs) {
  const shooters = mobs.filter(mob => ranged.has(mob.name) && mob.dist <= 26);
  const exposed = await Promise.all(shooters.map(mob => terrain.arrowCover(pos, mob.pos)));
  if (!exposed.includes('clear')) return null;
  const melee = mobs.filter(mob => !ranged.has(mob.name));
  const options = (await terrain.reachable(pos, 5)).filter(node =>
    melee.every(mob => distance(center(node.pos), mob.pos) > 3.3));
  const safety = await Promise.all(options.map(async node => {
    const lines = await Promise.all(shooters.map(mob => terrain.arrowCover(center(node.pos), mob.pos)));
    return lines.filter(line => line === 'blocked').length;
  }));
  const best = Math.max(0, ...safety);
  return best > exposed.filter(line => line === 'blocked').length ? options[safety.indexOf(best)].first : null;
}

function tacticalSession(api, { budgetMs, signal, boundary, posture = createPostureController(api) }) {
  const deadline = Date.now() + budgetMs;
  const call = (route, args) => {
    signal?.throwIfAborted();
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw Object.assign(new Error('deadline'), { code: 'deadline' });
    return api.call(route, args, { signal, timeoutMs: Math.min(remaining, 1500) });
  };
  const noop = () => {};
  const execution = boundary ?? createExecutionBoundary({ laneKey: randomUUID(), cleanupTimeoutMs: 5500,
    async readState() {
      const state = await api.call('status', undefined, { timeoutMs: 1500 });
      return { ready: state.ready, safe: state.ready === true, idle: stopped(state), alive: state.alive };
    },
    stop: async options => {
      const receipt = await api.call('stop', {}, options);
      return { ...receipt, stopped: receipt.stopped === true };
    },
    persistIntent: noop, perform: noop, verifyEffect: noop });
  const act = (route, args, deadlineAt = deadline) => execution.executePrimitive({
    deadlineAt,
    signal,
    perform: options => api.call(route, { ...args, stop_on: ['death'] }, options),
  });
  return { deadline, call, act, execution, posture };
}

async function pillarStep(call, act, posture, terrain, state, item, signal) {
  const pos = cell(state.pos);
  if (!state.on_ground || await terrain.read(pos).then(isBodyClear) !== true
    || !isBodyClear(await terrain.read(lift(pos, 2)))) return false;
  let failure;
  try {
    await posture({ jump: true });
    for (let attempt = 0; attempt < 12; attempt++) {
      const current = await call('status');
      if (current.pos[1] >= pos[1] + 1) {
        try {
          await act('place', { pos, item });
          terrain.invalidate(pos);
          return (await terrain.read(pos))?.name === item;
        } catch (error) {
          if (placementFailures.has(error.code)) return false;
          if (error.code !== 'blocked_by_self') throw error;
        }
      }
      await delay(25, undefined, { signal });
    }
    return false;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try { await posture({ jump: false }); }
    catch (error) { if (!failure) throw error; }
  }
}

export async function climbTactical(api, destination, { budgetMs = 7000, signal, boundary, posture, reservations = {} } = {}) {
  const session = tacticalSession(api, { budgetMs, signal, boundary, posture });
  const { call, act, execution } = session;
  if (!await execution.confirmStop()) return { status: 'stop_unconfirmed' };
  const initial = await call('status');
  const height = destination[1] - initial.pos[1];
  if (!Number.isInteger(height) || height < 1 || height > 2 || distance(initial.pos, destination) > 0.15) {
    return { status: 'blocked' };
  }
  const { items } = await call('inventory');
  const stock = availableBlocks(items, reservations).flatMap(item => Array(Math.min(2, item.count)).fill(item.name));
  if (stock.length < height) return { status: 'missing_material' };
  const terrain = createTacticalTerrain(call);
  for (let offset = 2; offset <= height + 1; offset++) {
    if (!isBodyClear(await terrain.read(lift(cell(initial.pos), offset)))) return { status: 'blocked' };
  }
  let state = initial;
  for (let step = 0; step < height; step++) {
    if (!await pillarStep(call, act, session.posture, terrain, state, stock[step], signal)) return { status: 'blocked' };
    for (let sample = 0; sample < 20; sample++) {
      state = await call('status');
      if (state.on_ground && state.pos[1] === initial.pos[1] + step + 1) break;
      await delay(40, undefined, { signal });
    }
    if (!state.on_ground || state.pos[1] !== initial.pos[1] + step + 1) return { status: 'blocked' };
  }
  return { status: 'arrived' };
}

async function shelterPlan(terrain, pos) {
  const solid = async point => standSurface(await terrain.read(point)) === 1;
  const origin = cell(pos);
  return seek(origin, []);

  async function seek(point, previous) {
    const [x, y, z] = point;
    const neighbors = directions.map(([dx, dz]) => [x + dx, y, z + dz]);
    if (!await solid(lift(point, -1))) return null;
    const exits = [];
    for (const neighbor of neighbors) {
      if (previous.some(entry => key(entry) === key(neighbor))) continue;
      const blocks = await Promise.all([terrain.read(neighbor), terrain.read(lift(neighbor, 1))]);
      if (blocks.every(block => standSurface(block) === 1)) continue;
      if (!blocks.every(isBodyClear)) return null;
      exits.push(neighbor);
    }
    if (exits.length !== 1) return null;
    const door = exits[0];
    if (!await solid(lift(point, 2))) return previous.length === 0 && await solid(lift(door, 2))
      ? [door, lift(door, 1), lift(point, 2)] : null;
    if (!previous.length) {
      const deeper = await seek(door, [origin]);
      if (deeper) return deeper;
    }
    return [door, lift(door, 1)];
  }
}

const noEvidence = () => {};

export async function clearHostiles(api, { short = false, budgetMs = short ? 3500 : 35000, signal,
  onState = () => {}, onEvidence = noEvidence, routePoint, boundary, posture, shelter = true, reservations = {},
  forceRecovery = false, alreadyStopped = false, maxBlockReads = Infinity, blockedMs = 2800,
  retreatPositions = () => [], threatAt = performance.now(), selectTactic = null,
  corneredFight = false, readBlock = null, rayReadBlock = null } = {}) {
  const session = tacticalSession(api, { budgetMs, signal, boundary, posture });
  const { deadline, call, act, execution } = session;
  const terrain = createTacticalTerrain(call, { maxReads: maxBlockReads, readBlock, rayReadBlock });
  const combatPriority = mob => mob.name === 'creeper' ? 0 : ranged.has(mob.name) && mob.dist <= 10 ? 1 : 2;
  async function eligible(pos, mob) {
    const reach = mob.dist <= (mob.name === 'creeper' ? 5.5 : ranged.has(mob.name) ? 10 : 3.2)
      || routePoint && mob.dist <= 5 && distanceToSegment(mob.pos, pos, routePoint) <= 2;
    return reach && await terrain.line(pos, mob.pos, mob.name === 'spider' ? 0.5 : 1.5) === 'clear';
  }
  let lastHealth;
  let hurtAt = -Infinity;
  let eventCursor = 0;
  async function needsRecovery(state, mobs) {
    const now = Date.now();
    if (state.health < lastHealth) hurtAt = now;
    lastHealth = state.health;
    if (state.health <= 6) return true;
    if (state.health > 10) return false;
    if (state.on_fire || mobs.some(mob => mob.dist <= 12) || now - hurtAt <= 4000) return true;
    const page = await call('events', { since: eventCursor, limit: 500 });
    eventCursor = page.last_seq ?? eventCursor;
    return page.events?.some(event => event.type === 'hurt' && now - event.t <= 4000 && event.t - now <= 1000) ?? false;
  }
  const move = async (from, to, sprint = false) => {
    const span = distance(from, to);
    const jumping = to[1] - from[1] > 0.38;
    const receipt = await act('control', { forward: true, sprint, yaw: Math.atan2(from[0] - to[0], from[2] - to[2]),
      jump: jumping,
      pitch: 0, ms: jumping ? 350 : sprint
        ? Math.round(Math.max(220, Math.min(420, span * 185)))
        : Math.round(Math.max(75, Math.min(195, span * 175))) });
    if (sprint && onEvidence !== noEvidence) {
      const observed = await call('status');
      onEvidence('combat_retreat', { from, target: to, to: observed.pos, receipt });
      return observed;
    }
  };
  let mode;
  let firstRetreatMotion = false;
  let retreatFailure;
  const noCloser = (from, to, mobs) => mobs.every(mob =>
    space(from, mob.pos) > 18 || space(to, mob.pos) >= space(from, mob.pos) - 0.18);
  // The second retreat tier drops per-step monotonicity but never walks into a lethal circle.
  const threatCircle = (point, mobs) => !mobs.some(mob => {
    const gap = space(center(point), mob.pos);
    return mob.name === 'creeper' ? gap <= 4.5 : !ranged.has(mob.name) && gap <= 3.2;
  });
  const blocked = reason => {
    onEvidence('retreat_blocked', { branch: mode, reason: retreatFailure ?? reason });
    return { status: 'escape_blocked' };
  };
  function reportMotion(from, to, target, strategy, reached, reason) {
    const moved = space(from, to) > 0.25;
    const firstMotionMs = moved && !firstRetreatMotion ? performance.now() - threatAt : undefined;
    firstRetreatMotion ||= moved;
    onEvidence('retreat_result', { branch: mode, from, to, target, strategy, reached, firstMotionMs, reason });
    return moved;
  }
  async function retreat(state, mobs, { preferDry = false } = {}) {
    let candidates = [...retreatPositions(state.dimension)].reverse().filter(point =>
      space(state.pos, point) >= 0.65 && space(state.pos, point) <= 7
      && noCloser(state.pos, point, mobs) && (!mobs.length || mobs.some(mob =>
        space(point, mob.pos) > space(state.pos, mob.pos) + 0.25)));
    // A low-health body that is already being closed on must not pick a recorded stand whose
    // only exits touch the water: keep inland stands whenever one is recorded.
    if (preferDry && candidates.length) {
      const wet = await Promise.all(candidates.map(point => waterside(terrain, cell(point))));
      const inland = candidates.filter((_, index) => !wet[index]);
      if (inland.length) candidates = inland;
    }
    candidates = candidates.slice(0, 2);
    const attempt = async ({ budgetMs: windowMs, readBudget, rules, allowed, validateStep, strategy }) => {
      const until = Math.min(deadline, Date.now() + windowMs);
      let reads = 0;
      const statuses = [];
      for (const target of candidates) {
        const remaining = () => until - Date.now();
        if (remaining() < 140 || reads >= readBudget) break;
        const read = (route, args) => {
          if (remaining() <= 0) throw Object.assign(new Error('deadline'), { code: 'deadline' });
          if (route === 'get_block') {
            if (++reads > readBudget) return Promise.resolve(null);
            return terrain.read(args.pos);
          }
          return call(route, args);
        };
        onEvidence('retreat_attempt', { branch: mode, from: state.pos, target });
        let outcome;
        try {
          outcome = await navigateApiSegment({ read, destination: target, startState: state, signal, remaining,
            act: (route, args) => {
              if (route === 'place' || route === 'dig') terrain.invalidate(args.pos);
              return act(route, args, until);
            },
            rules, reservations, maxSteps: 6, localRadius: 7, range: 0.4, allowed, validateStep,
          });
        } catch (error) {
          if (signal?.aborted || !['deadline', 'not_loaded', 'out_of_reach', 'no_support',
            'protected_region', 'missing_item', 'blocked_by_entity'].includes(error.code ?? error.message)) throw error;
          outcome = { status: error.code ?? error.message };
        }
        const after = await call('status');
        if (!after.alive || after.dimension !== state.dimension || !stopped(after)) return { fatal: true };
        const reached = outcome.status === 'arrived' && space(after.pos, target) <= 0.4
          && await knownDryStand(pos => terrain.read(pos), cell(target));
        retreatFailure = outcome.reason ?? outcome.status;
        statuses.push(outcome.status);
        if (reportMotion(state.pos, after.pos, target, strategy, reached, retreatFailure)) return { moved: true };
        // A failed action must settle before trying another point.
        if (outcome.status === 'deadline' && remaining() <= 0) break;
      }
      return { statuses };
    };
    const strict = await attempt({
      budgetMs: 350, readBudget: 80, strategy: 'recorded_route',
      rules: RETREAT_NAVIGATION,
      allowed: point => noCloser(state.pos, center(point), mobs),
      async validateStep(current, next) {
        const fresh = (await call('get_entities', { radius: 28, types: ['hostile'] })).entities ?? [];
        return current.alive && current.dimension === state.dimension && stopped(current)
          && noCloser(current.pos, next, fresh) && noCloser(state.pos, next, fresh);
      },
    });
    if (strict.moved || strict.fatal) return strict.moved;
    if (!strict.statuses?.some(status => status === 'path_not_found' || status === 'deadline')) return false;
    // Strict search failed: allow dry bridges with unchecked landings and one shallow-water corner,
    // while execution still re-checks the live hostile circle before every step.
    const detour = await attempt({
      budgetMs: 450, readBudget: 100, strategy: 'detour_route',
      rules: { ...RETREAT_NAVIGATION, knownLanding: false, shallow: true },
      allowed: point => threatCircle(point, mobs),
      async validateStep(current, next) {
        const fresh = (await call('get_entities', { radius: 28, types: ['hostile'] })).entities ?? [];
        return current.alive && current.dimension === state.dimension && stopped(current)
          && threatCircle(next, fresh);
      },
    });
    return Boolean(detour.moved);
  }
  async function flee(state, next) {
    if (!next) return false;
    const after = await move(state.pos, next, true) ?? await call('status');
    return reportMotion(state.pos, after.pos, next, 'local_escape', after.alive && after.on_ground
      && space(after.pos, next) <= 0.45, 'local_escape');
  }
  const setMode = value => {
    if (mode === value) return;
    mode = value;
    onState(mode);
  };
  let recovering = forceRecovery;
  let recentEscapeCells = [];
  let sealedSamples = 0;
  let safeSamples = 0;
  let emptySamples = 0;
  let airborneSamples = 0;
  let blockedSince;
  let escapeProgress;
  let lastSwing = -Infinity;
  let approachTargetId;
  let approachDist = Infinity;
  let lastCombatProgressAt = performance.now();
  let targetId;
  let retreatFrom;
  let creeperStalls = 0;
  let pendingCreeperStep;
  let kitingTarget;
  const arrows = new Set();
  let coverUntil = 0;
  let ownsLane = false;
  let origin;
  let seal;
  // Placement failures are per-cell: the same plan must not be re-attempted every loop while the
  // recovery is still running.
  const failedSealCells = new Set();
  let pillarTop;
  let weapon;
  let cooldown;
  let lastTacticAt = -Infinity;
  let lastTacticHealth = Infinity;
  async function sealShelter(pos, inventory, stock) {
    const plan = await shelterPlan(terrain, pos);
    // A cell that already failed a placement this recovery must not be retried every loop.
    if (!plan || plan.some(point => failedSealCells.has(key(point)))) return null;
    const material = sealMaterial(stock, inventory.items, plan.length);
    if (!material) return null;
    for (const point of plan) {
      try {
        await act('place', { pos: point, item: material.name });
      } catch (error) {
        if (!placementFailures.has(error.code)) throw error;
        failedSealCells.add(key(point));
        return { status: 'seal_place_failed', pos: point, code: error.code };
      }
      terrain.invalidate(point);
      if ((await terrain.read(point))?.name !== material.name) return { status: 'shelter_unconfirmed' };
    }
    seal = Object.assign(plan, { material: material.name });
    return { status: 'sealed' };
  }
  // No alcove exists: cut a 1x2 pocket out of a safe wall, step in, and seal the old stand.
  // Every cut goes through the same liquid/falling-block guard as ordinary navigation.
  async function digInShelter(pos, inventory, stock, mobs) {
    const material = sealMaterial(stock, inventory.items, 2);
    const totalStock = stock.reduce((sum, item) => sum + item.count, 0);
    if (!material || totalStock < 2) return null;
    if (mobs.some(mob => mob.name === 'creeper' && space(pos, mob.pos) < 3.5)) return null;
    const origin = cell(pos);
    const dry = async point => {
      const [feet, head] = await Promise.all([terrain.read(point), terrain.read(lift(point, 1))]);
      return !isWaterCell(feet) && !isWaterCell(head) && !isTraversalHazard(feet) && !isTraversalHazard(head);
    };
    const entry = await Promise.all([terrain.read(origin), terrain.read(lift(origin, 1))]);
    if (!entry.every(isBodyClear)) return null;
    for (const [dx, dz] of directions) {
      if (!await dry([origin[0] + dx, origin[1], origin[2] + dz])) return null;
    }
    const counts = Object.fromEntries(inventory.items.map(item => [item.name, item.count]));
    const options = [];
    for (const [dx, dz] of directions) {
      const inside = [origin[0] + dx, origin[1], origin[2] + dz];
      if (standSurface(await terrain.read(underneath(inside))) !== 1) continue;
      const cells = [inside, lift(inside, 1)];
      const blocks = await Promise.all(cells.map(terrain.read));
      const cuts = cells.filter((_, index) => !isBodyClear(blocks[index]));
      if (!cuts.length) continue; // an existing open alcove belongs to sealShelter
      let clearable = true;
      for (const point of cuts) {
        if (!await canClearNavigationBlock(terrain.read, point, 'mine', counts)) { clearable = false; break; }
      }
      if (!clearable) continue;
      const gap = mobs.reduce((min, mob) => Math.min(min, space(center(inside), mob.pos)), Infinity);
      options.push({ inside, cells, blocks, gap });
    }
    options.sort((left, right) => right.gap - left.gap);
    for (const option of options) {
      for (const [index, point] of option.cells.entries()) {
        if (isBodyClear(option.blocks[index])) continue;
        await act('dig', { pos: point, collect: false });
        terrain.invalidate(point);
        if (!isBodyClear(await terrain.read(point))) return { status: 'shelter_unconfirmed' };
      }
      await move(pos, center(option.inside));
      const entered = await call('status');
      if (!entered.alive || distance(entered.pos, center(option.inside)) > 0.6) {
        return { status: 'shelter_entry_unconfirmed' };
      }
      const sealed = [origin, lift(origin, 1)];
      for (const point of sealed) {
        try {
          await act('place', { pos: point, item: material.name });
        } catch (error) {
          if (!placementFailures.has(error.code)) throw error;
          return { status: 'seal_place_failed', pos: point, code: error.code };
        }
        terrain.invalidate(point);
        if ((await terrain.read(point))?.name !== material.name) return { status: 'shelter_unconfirmed' };
      }
      seal = Object.assign(sealed, { material: material.name });
      onEvidence('shelter_dug_in', { inside: option.inside, sealed });
      return { status: 'sealed' };
    }
    return null;
  }
  const chooseWeapon = items => {
    weapon = selectWeapon(items);
    cooldown = weapon ? attackCooldown(weapon) + 25 : 0;
  };
  const corneredEngaged = (state, mobs) => corneredFight && Boolean(weapon) && state.health > 2
    && !mobs.some(mob => mob.name === 'creeper' && space(state.pos, mob.pos) < 2.8);
  // The armed swing is shared by the engaging loop and the low-health cornered recovery: both
  // keep the same line-of-sight, equipment and cooldown gates, and the caller re-evaluates the
  // retreat on the next frame after a strike.
  const strike = async (target, state, pos) => {
    const height = target.name === 'spider' ? 0.5 : target.name === 'creeper' ? 1.35 : 1.5;
    const current = await call('status');
    if (current.health < state.health || !current.alive || !current.ready) return 'retry';
    if (!stopped(current)) return 'not_idle';
    if (current.held?.name !== weapon) {
      try { await act('equip', { item: weapon, slot: 'hand' }); }
      catch (error) {
        if (error.code !== 'missing_item') throw error;
        chooseWeapon((await call('inventory')).items);
      }
      return 'retry';
    }
    if (distance(current.pos, pos) > 0.2 || Math.abs(current.pos[1] - pos[1]) > 0.2) return 'retry';
    const dx = target.pos[0] - current.pos[0];
    const dz = target.pos[2] - current.pos[2];
    const pitch = Math.atan2(target.pos[1] + height - (current.pos[1] + 1.62), Math.hypot(dx, dz));
    lastSwing = performance.now();
    approachTargetId = target.id;
    approachDist = space(current.pos, target.pos);
    lastCombatProgressAt = lastSwing;
    const receipt = await act('control', { yaw: Math.atan2(-dx, -dz), pitch, hit: 1, ms: 50 });
    if (onEvidence !== noEvidence) {
      const followup = await call('get_entities', { radius: 8, types: [target.name] }).catch(() => null);
      const updated = followup?.entities?.find(mob => mob.id === target.id);
      const damageConfirmed = Number.isFinite(target.health) && Number.isFinite(updated?.health)
        && updated.health < target.health;
      onEvidence('combat_swing', { target: target.id, name: target.name, weapon, receipt, damageConfirmed });
    }
    if (target.name === 'creeper') {
      retreatFrom = target.id;
      kitingTarget = target.id;
    }
    return 'struck';
  };
  // A starving recovery with no dry route and a melee already inside swing reach answers with
  // the weapon instead of standing in place; the next loop frame re-evaluates the retreat.
  const recoveringStrike = async (state, mobs, pos) => {
    if (!weapon || performance.now() - lastSwing < cooldown) return false;
    const close = mobs.filter(mob => !ranged.has(mob.name) && mob.name !== 'creeper'
      && (mob.dist ?? space(pos, mob.pos)) <= (mob.name === 'spider' ? 2.95 : 3.15))
      .sort((left, right) => space(pos, left.pos) - space(pos, right.pos))[0];
    if (!close) return false;
    if (await terrain.line(pos, close.pos, close.name === 'spider' ? 0.5 : 1.5) !== 'clear') return false;
    const result = await strike(close, state, pos);
    return result === 'struck' || result === 'retry';
  };
  try {
    const { items } = await call('inventory');
    chooseWeapon(items);
    if (short) {
      const [state, scan] = await Promise.all([call('status'), call('get_entities', { radius: 32, types: ['hostile', 'arrow'] })]);
      if (!state.alive || !state.ready) return { status: 'not_alive' };
      const mobs = scan.entities.filter(entity => entity.name !== 'arrow');
      const candidates = await Promise.all(mobs.map(mob => eligible(state.pos, mob)));
      if (!corneredEngaged(state, mobs)) recovering ||= await needsRecovery(state, mobs);
      const rangedThreat = scan.entities.some(arrow => arrow.name === 'arrow' && mobs.some(mob =>
        ranged.has(mob.name) && mob.dist <= 26 && space(arrow.pos, mob.pos) <= 6));
      if (!candidates.includes(true) && !recovering && !rangedThreat) {
        return { status: 'no_engagement' };
      }
      if (scan.entities.some(arrow => arrow.name === 'arrow' && mobs.some(mob =>
        ranged.has(mob.name) && mob.dist > 8 && mob.dist <= 26 && space(arrow.pos, mob.pos) <= 6))) {
        coverUntil = performance.now() + 2600;
      }
      origin = state.pos;
      targetId = mobs.filter((_, index) => candidates[index])
        .sort((a, b) => combatPriority(a) - combatPriority(b) || a.dist - b.dist)[0]?.id;
    }
    if (!alreadyStopped && !await execution.confirmStop()) return { status: 'stop_unconfirmed' };
    ownsLane = !alreadyStopped;
    while (Date.now() < deadline) {
      terrain.beginObservation();
      const [state, scan] = await Promise.all([
        call('status'), call('get_entities', { radius: 32, types: ['hostile', 'arrow'] }),
      ]);
      if (!state.alive || !state.ready) return { status: 'not_alive' };
      if (!stopped(state)) return { status: 'action_not_idle' };
      if (pendingCreeperStep) {
        const { from, target } = pendingCreeperStep;
        pendingCreeperStep = null;
        if (reportMotion(from, state.pos, target, 'local_escape',
          state.on_ground && space(state.pos, target) <= 0.45, 'local_escape')) creeperStalls = 0;
        else creeperStalls++;
      }
      const mobs = scan.entities.filter(entity => entity.name !== 'arrow');
      const pos = state.pos;
      const now = performance.now();
      if (!state.on_ground) {
        // Swimming has no landing to wait for: hand the body back to the shore recovery at once.
        if (state.in_water || state.submerged) return { status: 'in_water' };
        if (++airborneSamples > 12) return { status: 'airborne_stalled' };
        await delay(45, undefined, { signal });
        continue;
      }
      airborneSamples = 0;
      for (const arrow of scan.entities.filter(entity => entity.name === 'arrow' && !arrows.has(entity.id))) {
        arrows.add(arrow.id);
        if (mobs.some(mob => ranged.has(mob.name) && mob.dist > 8 && distance(arrow.pos, mob.pos) <= 6)) {
          coverUntil = now + 2600;
        }
      }
      if (!corneredEngaged(state, mobs) && await needsRecovery(state, mobs)) recovering = true;
      const closeCreeper = mobs.some(mob => (mob.name === 'creeper' && mob.dist < 2.8)
        || (mob.id === retreatFrom && mob.dist < 7.5));
      if (typeof selectTactic === 'function' && !forceRecovery && !seal && state.health > 6 && !closeCreeper
        && mobs.length > 0 && (now - lastTacticAt >= 2500 || state.health < lastTacticHealth)) {
        lastTacticAt = now;
        lastTacticHealth = state.health;
        try {
          const currentInventory = await call('inventory');
          const currentItems = currentInventory.items ?? [];
          chooseWeapon(currentItems);
          const hasFood = Boolean(foods.find(name => currentItems.some(item => item.name === name && item.count)));
          const stock = availableBlocks(currentItems, reservations);
          const totalStock = stock.reduce((sum, item) => sum + item.count, 0);
          const sealPlan = shelter && totalStock >= 2 ? await shelterPlan(terrain, pos) : null;
          const canSeal = Boolean(sealPlan && sealMaterial(stock, currentItems, sealPlan.length));
          const retreatList = retreatPositions(state.dimension).filter(point => space(pos, point) >= 0.65 && space(pos, point) <= 8);
          const shooters = mobs.filter(mob => ranged.has(mob.name));
          const coverPos = shooters.length ? await coverStep(terrain, pos, mobs) : null;
          const headAbove = await terrain.read([Math.floor(pos[0]), Math.floor(pos[1]) + 2, Math.floor(pos[2])]);
          const enrichedMobs = await Promise.all(mobs.slice(0, 6).map(async (mob, index) => ({
            ...mob,
            los: index < 2 ? await terrain.line(pos, mob.pos, mob.name === 'spider' ? 0.5 : 1.5) : 'unknown',
          })));
          const tactic = await selectTactic({
            state,
            items: currentItems,
            mobs: enrichedMobs,
            environment: {
              in_cave: Boolean(headAbove && !isBodyClear(headAbove)),
              arrow_cover_step: coverPos ? { pos: coverPos, dist: Math.round(space(pos, coverPos) * 10) / 10 } : null,
              retreat_route: retreatList.length ? { pos: retreatList.at(-1), dist: Math.round(space(pos, retreatList.at(-1)) * 10) / 10 } : null,
              can_seal_1x2_corridor: canSeal ? { available: true, blocks_needed: sealPlan.length } : { available: false },
            },
            currentMode: recovering ? 'recovering' : (mode ?? 'engaging'),
            hasFood,
            canSeal,
            hasRetreat: retreatList.length > 0,
            hasCover: Boolean(coverPos),
            weapon,
            hurtAgoS: Number.isFinite(hurtAt) && hurtAt > 0 ? Math.max(0, (Date.now() - hurtAt) / 1000) : null,
          });
          if (tactic?.kind === 'selected' && tactic.value) {
            if (tactic.value.kind === 'retreat_and_heal') {
              recovering = true;
            } else if (tactic.value.kind === 'seal_shelter' && canSeal) {
              const sealed = await sealShelter(pos, currentInventory, stock);
              if (sealed?.status === 'sealed') {
                recovering = true;
                continue;
              }
              if (sealed) return sealed;
            } else if (tactic.value.kind === 'take_cover' && coverPos) {
              coverUntil = now + 2600;
            } else if (tactic.value.kind === 'engage' && tactic.value.params?.entityId !== undefined) {
              if (mobs.some(mob => mob.id === tactic.value.params.entityId)) {
                targetId = tactic.value.params.entityId;
                if (state.health > 10) recovering = false;
              }
            }
          }
        } catch (error) {
          if (signal?.aborted) throw error;
        }
      }
      if (recovering) {
        setMode('recovering');
        const inventory = await call('inventory');
        const food = foods.find(name => inventory.items.some(item => item.name === name && item.count));
        const shooters = mobs.filter(mob => ranged.has(mob.name));
        // Release decisions use this frame's terrain: a cached "blocked" line from the previous
        // sample let a re-exposed shooter pass the two-sample safe check.
        terrain.clear();
        const visible = await Promise.all(shooters.map(mob => terrain.arrowCover(pos, mob.pos)));
        const arrowPressure = scan.entities.some(entity => entity.name === 'arrow'
          && entity.pos && space(pos, entity.pos) <= 6);
        const safe = !arrowPressure && (!!seal || mobs.every(mob => ranged.has(mob.name) || space(pos, mob.pos) >= 9
          || !ranged.has(mob.name) && mob.name !== 'spider' && mob.name !== 'creeper' && pos[1] - mob.pos[1] >= 3))
          && visible.every((line, index) => line === 'blocked' || shooters[index].dist > 24);
        const needsDistance = !food && state.food < 18 && !seal;
        const meleeClosing = mobs.some(mob => !ranged.has(mob.name)
          && (mob.dist ?? space(pos, mob.pos)) <= 12);
        if (needsDistance && !arrowPressure
          && await safeToLeaveRecovery(state, mobs, terrain.arrowCover)) {
          if (++safeSamples >= 2) return { status: 'low_health_safe' };
          await delay(125, undefined, { signal });
          continue;
        }
        const sealedStarving = Boolean(seal) && safe && !food && (state.food ?? 20) < 18
          && now - hurtAt > 4000;
        sealedSamples = sealedStarving ? sealedSamples + 1 : 0;
        if (sealedSamples >= 2) return { status: 'low_health_sealed_escape' };
        safeSamples = safe && state.health >= 15 ? safeSamples + 1 : 0;
        if (safeSamples >= 2) {
          if (seal) {
            if (mobs.some(mob => mob.name === 'creeper' && mob.dist < 8)) {
              await delay(125, undefined, { signal });
              continue;
            }
            for (const point of seal.slice(0, 2)) {
              terrain.invalidate(point);
              if (!await terrain.read(point).then(block => block?.name === seal.material)) return { status: 'shelter_changed' };
              await act('dig', { pos: point, collect: false });
              terrain.invalidate(point);
              if (!isBodyClear(await terrain.read(point))) return { status: 'shelter_exit_blocked' };
            }
            seal = undefined;
          }
          if (forceRecovery) return { status: 'low_health_safe' };
          recovering = false;
          recentEscapeCells = [];
          safeSamples = 0;
          blockedSince = undefined;
          escapeProgress = undefined;
          continue;
        } else if (!safe || needsDistance) {
          if (needsDistance) {
            const melee = mobs.filter(mob => !ranged.has(mob.name));
            const gap = melee.length ? Math.min(16, ...melee.map(mob => space(pos, mob.pos)))
              : Math.min(18, ...shooters.map(mob => space(pos, mob.pos)));
            const score = gap + 16 * visible.filter((line, index) => line === 'blocked' || shooters[index].dist > 18).length;
            if (escapeProgress === undefined || score > escapeProgress + 0.25) {
              escapeProgress = score;
              blockedSince = now;
            }
            if (now - blockedSince >= blockedMs) return blocked('recovery_no_progress');
          }
          const stock = availableBlocks(inventory.items, reservations);
          const totalStock = stock.reduce((sum, item) => sum + item.count, 0);
          const canSeal = shelter && !seal && totalStock >= 2;
          const visibleShooter = visible.includes('clear');
          if (canSeal && visibleShooter) {
            const result = await sealShelter(pos, inventory, stock);
            if (result) {
              if (result.status !== 'sealed') return result;
              continue;
            }
          }
          if (await retreat(state, mobs, { preferDry: meleeClosing })) {
            recentEscapeCells = [];
            blockedSince = undefined;
            continue;
          }
          // The recorded-route attempt can spend the whole observation budget on its own
          // ray checks; the replacement dry step is a fresh decision on the same live body.
          terrain.beginObservation();
          const next = pillarTop && pos[1] < pillarTop ? null
            : await escape(terrain, pos, mobs, { requireProgress: needsDistance,
              avoidCells: new Set(recentEscapeCells), dryOnly: meleeClosing });
          if (next) {
            const originCell = key(cell(pos));
            if (await flee(state, next)) {
              recentEscapeCells = [...recentEscapeCells.filter(entry => entry !== originCell), originCell].slice(-3);
              if (!needsDistance) blockedSince = undefined;
              continue;
            }
          }
          if (needsDistance && await recoveringStrike(state, mobs, pos)) continue;
          if (canSeal && !visibleShooter) {
            const result = await sealShelter(pos, inventory, stock);
            if (result) {
              if (result.status !== 'sealed') return result;
              continue;
            }
          }
          if (needsDistance) {
            const dug = await digInShelter(pos, inventory, stock, mobs);
            if (dug) {
              if (dug.status !== 'sealed') return dug;
              continue;
            }
          }
          if (!needsDistance && stock.length && !shooters.length && pos[1] < (pillarTop ?? pos[1] + 3)
            && await pillarStep(call, act, session.posture, terrain, state, stock[0].name, signal)) {
            pillarTop ??= pos[1] + 3;
            blockedSince = undefined;
            await delay(180, undefined, { signal });
          } else {
            blockedSince ??= now;
            terrain.clear();
            if (now - blockedSince >= blockedMs) return blocked('no_recovery_route');
            await delay(80, undefined, { signal });
          }
          continue;
        } else {
          if (food && state.food < 20) {
            const result = await act('use_item', { item: food });
            if (!result.used || !(result.food > state.food || result.health > state.health)) return { status: 'food_unconfirmed' };
            continue;
          }
          await delay(125, undefined, { signal });
          continue;
        }
      }
      const creeper = mobs.find(mob => mob.name === 'creeper');
      const retreating = mobs.some(mob => mob.id === retreatFrom && mob.dist < 7.5);
      if (!retreating) retreatFrom = undefined;
      if (retreating || creeper?.dist < 2.8) {
        setMode('creeper_retreat');
        if (creeper) {
          retreatFrom ??= creeper.id;
          kitingTarget ??= creeper.id;
        }
        if (await retreat(state, mobs)) {
          creeperStalls = 0;
          continue;
        }
        if (creeperStalls >= 2) return blocked('creeper_escape_stalled');
        const next = await escape(terrain, pos, mobs, { depth: 3, preferCover: false });
        if (!next) return blocked('no_creeper_route');
        await move(pos, next, true);
        pendingCreeperStep = { from: pos, target: next };
        continue;
      }
      creeperStalls = 0;
      const nearbyMelee = mobs.filter(mob => !ranged.has(mob.name) && mob.dist <= 3.35);
      if (now < coverUntil && !nearbyMelee.length) {
        const next = await coverStep(terrain, pos, mobs);
        if (next) {
          setMode('taking_cover');
          await move(pos, next, true);
          continue;
        }
        coverUntil = 0;
      }
      let locked = mobs.find(mob => mob.id === targetId);
      if (short) {
        const inReach = mob => mob.name === 'creeper'
          ? mob.dist <= 5.5 || mob.id === kitingTarget && mob.dist <= 10 && space(origin, mob.pos) <= 10
          : ranged.has(mob.name)
            ? mob.dist <= 10 && space(origin, mob.pos) <= 12 && space(origin, pos) < 10
            : space(origin, mob.pos) <= 5 && space(origin, pos) < 5;
        if (locked && (!inReach(locked) || await terrain.line(pos, locked.pos, locked.name === 'spider' ? 0.5 : 1.5) !== 'clear')) locked = undefined;
        for (const mob of mobs) {
          if ((!locked || combatPriority(mob) < combatPriority(locked)) && inReach(mob) && await eligible(pos, mob)) {
            locked = mob;
          }
        }
        if (!locked) return { status: 'engagement_ended' };
      }
      if (!weapon && (short || mobs.length)) {
        setMode('unarmed_retreat');
        if (mobs.every(mob => !ranged.has(mob.name) && space(pos, mob.pos) >= 9)
          || await safeToLeaveRecovery(state, mobs, terrain.arrowCover)) return { status: 'unarmed_safe' };
        const closestMelee = mobs.filter(mob => !ranged.has(mob.name))
          .reduce((closest, mob) => {
            const range = mob.dist ?? space(pos, mob.pos);
            return !closest || range < closest.range ? { range } : closest;
          }, null);
        // A zombie already inside melee reach outruns the recorded-route search: move locally now.
        if (!closestMelee || closestMelee.range > 4.5) {
          if (await retreat(state, mobs, { preferDry: true })) continue;
        }
        // The local escape keeps the first step inland whenever a dry alternative exists; on a
        // shoreline the old route returned the body to the same waterside cell and drowned it.
        const next = await escape(terrain, pos, mobs, { depth: 3, avoidCells: new Set(recentEscapeCells),
          dryOnly: true, preferCover: true });
        if (next && await flee(state, next)) {
          const originCell = key(cell(pos));
          recentEscapeCells = [...recentEscapeCells.filter(entry => entry !== originCell), originCell].slice(-3);
          continue;
        }
        // No dry route: cut a sheltered pocket or climb out. Cover must actually break the
        // shooter ray; pillarStep is only safe without a shooter in the frame.
        const inventory = await call('inventory');
        const stock = availableBlocks(inventory.items, reservations);
        const shooters = mobs.filter(mob => ranged.has(mob.name));
        if (stock.length) {
          const sealed = await sealShelter(pos, inventory, stock);
          if (sealed) {
            if (sealed.status !== 'sealed') return sealed;
            continue;
          }
          const dug = await digInShelter(pos, inventory, stock, mobs);
          if (dug) {
            if (dug.status !== 'sealed') return dug;
            continue;
          }
          if (!shooters.length
            && await pillarStep(call, act, session.posture, terrain, state, stock[0].name, signal)) {
            blockedSince = undefined;
            await delay(180, undefined, { signal });
            continue;
          }
        }
        // Cornered with no route: one bare-hand knockback resets the spacing instead of standing still.
      }
      if (!mobs.length) {
        if (++emptySamples >= 4) return { status: 'area_clear' };
        await delay(125, undefined, { signal });
        continue;
      }
      emptySamples = 0;
      const closeRanged = mobs.filter(mob => ranged.has(mob.name) && mob.dist <= 10).sort((a, b) => a.dist - b.dist)[0];
      const target = short ? locked : (creeper?.dist <= 5.5 && creeper) || closeRanged || (locked?.dist <= 3.15 ? locked : mobs[0]);
      if (!nearbyMelee.some(mob => mob.name === 'creeper') && !ranged.has(target.name) && now - lastSwing < cooldown) {
        const next = nearbyMelee.length ? await escape(terrain, pos, mobs, { depth: 2, dryOnly: true }) : null;
        if (next && (!short || space(origin, next) <= 4.65)) await move(pos, next, true);
        else await delay(45, undefined, { signal });
        continue;
      }
      targetId = target.id;
      setMode('engaging');
      const height = target.name === 'spider' ? 0.5 : target.name === 'creeper' ? 1.35 : 1.5;
      const sight = () => terrain.line(pos, target.pos, height);
      if (target.dist <= (target.name === 'spider' ? 2.95 : 3.15) && await sight() === 'clear') {
        if (now - lastSwing < cooldown) {
          await delay(45, undefined, { signal });
          continue;
        }
        const result = await strike(target, state, pos);
        if (result === 'not_idle') return { status: 'action_not_idle' };
      } else {
        if (corneredFight) {
          const gap = space(pos, target.pos);
          if (target.id !== approachTargetId) {
            approachTargetId = target.id;
            approachDist = gap;
            lastCombatProgressAt = now;
          } else if (gap < approachDist - 0.25) {
            approachDist = gap;
            lastCombatProgressAt = now;
          }
          if (now - lastCombatProgressAt >= 2500) return { status: 'approach_blocked' };
        }
        if (target.name === 'creeper' && now - lastSwing < cooldown) {
          await delay(45, undefined, { signal });
          continue;
        }
        const next = await approach(terrain, pos, target, { dryOnly: true });
        if (next && (!short || space(origin, next) <= 4.65 || target.id === kitingTarget)) {
          await move(pos, next, ranged.has(target.name));
        }
        else await delay(70, undefined, { signal });
      }
    }
    return { status: 'deadline' };
  } catch (error) {
    if (signal?.aborted) return { status: 'cancelled' };
    if (error.code === 'deadline' || Date.now() >= deadline) return { status: 'deadline' };
    if (error.code === 'interrupted' && error.details?.cause === 'death') return { status: 'not_alive' };
    throw error;
  } finally {
    if (ownsLane) await execution.confirmStop();
  }
}
