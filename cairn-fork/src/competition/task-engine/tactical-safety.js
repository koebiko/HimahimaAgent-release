import minecraftData from 'minecraft-data';
import { distance } from './plan-ledger.js';
import { CARDINAL } from './smart-navigation.js';
import { isBodyClear, isTraversalHazard, isWaterCell, standSurface } from './traversal-geometry.js';

const mcData = minecraftData('1.21.11');
const isKnownBlock = block => typeof block?.name === 'string' && Boolean(mcData.blocksByName[block.name.replace(/^minecraft:/, '')]);
const dangerousFoot = new Set(['fire', 'soul_fire', 'magma_block', 'cactus', 'sweet_berry_bush']);
export const EDIBLE_ITEMS = ['cooked_beef', 'cooked_porkchop', 'cooked_mutton', 'cooked_chicken',
  'cooked_salmon', 'cooked_cod', 'bread', 'baked_potato', 'carrot', 'apple',
  'sweet_berries', 'melon_slice', 'dried_kelp', 'beetroot', 'potato',
  'beef', 'porkchop', 'mutton', 'rabbit', 'cod', 'salmon'];
export const foodIn = world => EDIBLE_ITEMS.find(item => world.inventory?.[item] > 0);
const surfacedWater = status => status?.submerged === false && (status?.oxygen ?? 20) >= 16;

export function assessHazard(status, { foot, head, hurtAt = -Infinity, now = Date.now(), creeper, includeCreeper = true, nearby = status?.nearest_hostile } = {}) {
  if (status?.alive === false) return 'dead';
  if (!status?.pos && !Number.isFinite(status?.health)) return null;
  if (standSurface(head) === 1) return 'in_wall';
  if (status.in_lava || status.on_fire || dangerousFoot.has(foot?.name)) return 'fire';
  // Wading with the air already dropping is a drowning risk too: seed 2 sat at hp 3.17 for
  // 5.9 minutes in a water trap before the submerged check ever fired.
  if ((status.submerged && status.oxygen <= 12) || (status.in_water && (status.oxygen ?? 20) <= 14)) return 'water';
  if (status.health <= 6 || (status.health <= 10 && (nearby?.dist <= 12 || now - hurtAt <= 4000 || status.on_fire))) {
    return 'low_health';
  }
  if (includeCreeper && creeper?.dist <= 5.5) return 'creeper';
  return null;
}

export async function observeHazard(client, status, { hurt = [], emergency, signal, entities, forceHeadCheck = false, ...context } = {}) {
  const [x, y, z] = status.pos.map(Math.floor);
  const get = level => client.call('get_block', { pos: [x, level, z] }, { signal, timeoutMs: 900 }).catch(() => null);
  const checkFire = hurt.length || status.on_fire || emergency?.hazard === 'fire';
  // A suffocation handoff re-runs the guard after the hurt event was consumed: the head must
  // still be read while the caller's in-wall window is open, else the emergency is swallowed.
  const checkHead = hurt.length || emergency?.hazard === 'in_wall' || forceHeadCheck;
  const [foot, support, head, nearbyCreepers] = await Promise.all([
    checkFire ? get(y) : null,
    checkFire ? get(y - 1) : null,
    checkHead ? get(Math.floor(status.pos[1] + 1.62)) : null,
    entities ? { entities } : client.call('get_entities', { radius: 8, types: ['creeper'] }, { signal, timeoutMs: 900 }).catch(() => null),
  ]);
  const creeper = nearbyCreepers?.entities?.filter(entity => entity.name === 'creeper')
    .reduce((nearest, next) => !nearest || next.dist < nearest.dist ? next : nearest, null);
  const fireUncertain = emergency?.hazard === 'fire' && (!foot?.name || !support?.name);
  const hazard = hurt.some(event => event.source === 'in_wall') ? 'in_wall'
    : fireUncertain ? 'fire' : assessHazard(status, {
      ...context, foot: support?.name === 'magma_block' ? support : foot, head, creeper,
      ...(entities ? { nearby: entities.find(entity => entity.name !== 'arrow' && entity.dist <= 12) ?? {} } : {}),
    });
  return { hazard, creeper, creeperKnown: Array.isArray(nearbyCreepers?.entities) };
}

export function updateEmergency(emergency, status, { hazard, food, creeper, creeperKnown = true }) {
  if (hazard) {
    if (!emergency || hazard !== emergency.hazard && (['water', 'fire', 'low_health', 'creeper'].includes(hazard)
      || (emergency.hazard === 'water' && surfacedWater(status)))) {
      return { hazard, safeReadings: 0, failed: new Set() };
    }
    emergency.safeReadings = 0;
    return emergency;
  }
  if (!emergency) return null;
  if (emergency.hazard === 'water') return surfacedWater(status) ? null : emergency;
  const far = (status.nearest_hostile?.dist ?? Infinity) >= 16;
  const stillCreeper = emergency.hazard === 'creeper' && (!creeperKnown || (creeper?.dist ?? Infinity) < 8);
  const sealed = emergency.sealed && status.health < 15;
  const safe = !stillCreeper && !sealed && (status.health >= 15 || (!food && far));
  emergency.safeReadings = safe ? emergency.safeReadings + 1 : 0;
  return emergency.safeReadings >= 2 ? null : emergency;
}

export function createPostureController(client) {
  const defaults = { sneak: false, shield: false, jump: false };
  let desired = defaults;
  let pending = Promise.resolve();
  return (patch = defaults) => {
    desired = { ...desired, ...patch };
    const snapshot = desired;
    const update = pending.catch(() => {}).then(() => client.call('posture', snapshot, { timeoutMs: 1000 }));
    pending = update;
    return update;
  };
}

export async function findReachableShore(read, originPos,
  { maxRadius = 12, maxNodes = 160, excluded = null, prefer = null } = {}) {
  const cache = new Map();
  const cached = pos => {
    const k = pos.join(',');
    if (!cache.has(k)) cache.set(k, Promise.resolve(read(pos)).catch(() => null));
    return cache.get(k);
  };
  const origin = [Math.floor(originPos[0]), Math.floor(originPos[1]), Math.floor(originPos[2])];
  let surface = null;
  for (let level = 0; level <= 4; level++) {
    const pos = [origin[0], origin[1] + level, origin[2]];
    const block = await cached(pos);
    if (!isKnownBlock(block)) return { status: 'no_shore', openDirections: [] };
    if (isWaterCell(block)) continue;
    if (isBodyClear(block)) {
      const headPos = [pos[0], pos[1] + 1, pos[2]];
      const head = await cached(headPos);
      if (!isKnownBlock(head)) return { status: 'no_shore', openDirections: [] };
      if (!isBodyClear(head)) return { status: 'ceiling_blocked', ceilingPos: headPos };
      surface = pos;
      break;
    }
    return { status: 'ceiling_blocked', ceilingPos: pos };
  }
  if (!surface) return { status: 'no_shore', openDirections: [] };

  const isDryStand = async (x, y, z) => {
    const [below, feet, head] = await Promise.all([
      cached([x, y - 1, z]), cached([x, y, z]), cached([x, y + 1, z]),
    ]);
    return standSurface(below) === 1 && !isWaterCell(below) && !isTraversalHazard(below)
      && isBodyClear(feet) && isBodyClear(head);
  };

  const [sx, sy, sz] = surface;
  const visited = new Set([surface.join(',')]);
  const queue = [{ pos: surface, steps: 0, firstStep: null }];
  const openDirections = new Set();
  let steepBank = null;
  let fallback = null;
  // A zombie on the landing or a landing that cannot step inland is rejected while a better
  // reachable shore exists; the first rejected one stays as the bounded fallback.
  const offer = async (pos, steps, firstStep) => {
    const found = { status: 'shore', pos, steps, firstStep };
    if (!fallback) fallback = found;
    if (prefer && !await prefer(found)) return null;
    return prefer ? { ...found, preferred: true } : found;
  };
  let expanded = 0;
  for (let index = 0; index < queue.length && expanded < maxNodes; index++) {
    const current = queue[index];
    expanded++;
    const [cx, cy, cz] = current.pos;
    for (const [dir, dx, dz] of CARDINAL) {
      const nx = cx + dx;
      const nz = cz + dz;
      if (Math.abs(nx - sx) > maxRadius || Math.abs(nz - sz) > maxRadius) continue;
      const stepDir = current.firstStep ?? dir;
      if (await isDryStand(nx, cy, nz)) {
        const pos = [nx + 0.5, cy, nz + 0.5];
        if (!excluded?.has(pos.join(','))) {
          const shore = await offer(pos, current.steps + 1, stepDir);
          if (shore) return shore;
        }
      }
      const [upperClear, midClear] = await Promise.all([cached([nx, cy + 1, nz]), cached([nx, cy, nz])]);
      if (isBodyClear(upperClear) && isBodyClear(midClear) && await isDryStand(nx, cy - 1, nz)) {
        const pos = [nx + 0.5, cy - 1, nz + 0.5];
        if (!excluded?.has(pos.join(','))) {
          const shore = await offer(pos, current.steps + 1, stepDir);
          if (shore) return shore;
        }
      }
      if (!steepBank && standSurface(midClear) === 1 && !isWaterCell(midClear) && !isTraversalHazard(midClear)) {
        const bankPos = [nx + 0.5, cy + 1, nz + 0.5];
        if (!excluded?.has(bankPos.join(','))) {
          const [waterCellBlock, wallSupport] = await Promise.all([
            cached([cx, cy - 1, cz]),
            cached([nx, cy - 1, nz]),
          ]);
          if (isWaterCell(waterCellBlock) && standSurface(wallSupport) === 1 && await isDryStand(nx, cy + 1, nz)) {
            steepBank = {
              waterCell: [cx, cy - 1, cz],
              supportWall: [nx, cy - 1, nz],
              standPos: [cx + 0.5, cy, cz + 0.5],
              bankPos,
              offset: [dx, dz],
            };
          }
        }
      }
      const [wBelow, wFeet, wHead] = await Promise.all([
        cached([nx, cy - 1, nz]), cached([nx, cy, nz]), cached([nx, cy + 1, nz]),
      ]);
      if (isWaterCell(wBelow) && isBodyClear(wFeet) && isBodyClear(wHead)) {
        openDirections.add(stepDir);
        const key = `${nx},${cy},${nz}`;
        if (!visited.has(key)) {
          visited.add(key);
          queue.push({ pos: [nx, cy, nz], steps: current.steps + 1, firstStep: stepDir });
        }
      }
    }
  }
  if (fallback) return fallback;
  return { status: 'no_shore', openDirections: [...openDirections], ...(steepBank ? { steepBank } : {}) };
}

// A submerged body under a capped column cannot climb its own column, but a neighbouring column
// connected through water may open into air. Search a small horizontal water neighbourhood and
// report the first column with an air pocket above it.
export async function findWaterAirPocket(read, originPos, { radius = 3, maxRise = 4 } = {}) {
  const cache = new Map();
  const cached = pos => {
    const key = pos.join(',');
    if (!cache.has(key)) cache.set(key, Promise.resolve(read(pos)).catch(() => null));
    return cache.get(key);
  };
  const origin = [Math.floor(originPos[0]), Math.floor(originPos[1]), Math.floor(originPos[2])];
  if (!isWaterCell(await cached(origin))) return null;
  const queue = [{ pos: origin, steps: 0, firstStep: null }];
  const seen = new Set([origin.join(',')]);
  for (let head = 0; head < queue.length; head++) {
    const current = queue[head];
    for (let rise = 1; rise <= maxRise; rise++) {
      const cell = [current.pos[0], current.pos[1] + rise, current.pos[2]];
      const block = await cached(cell);
      if (isWaterCell(block)) continue;
      if (isBodyClear(block)) {
        return { pos: [current.pos[0] + 0.5, origin[1], current.pos[2] + 0.5],
          column: current.pos, rise: cell[1], steps: current.steps, firstStep: current.firstStep };
      }
      break;
    }
    if (current.steps >= radius || queue.length >= 24) continue;
    for (const [dir, dx, dz] of CARDINAL) {
      const next = [current.pos[0] + dx, current.pos[1], current.pos[2] + dz];
      if (Math.abs(next[0] - origin[0]) > radius || Math.abs(next[2] - origin[2]) > radius) continue;
      const id = next.join(',');
      if (seen.has(id)) continue;
      const feet = await cached(next);
      if (!isWaterCell(feet)) continue;
      const head = await cached([next[0], next[1] + 1, next[2]]);
      if (!isWaterCell(head) && !isBodyClear(head)) continue;
      seen.add(id);
      queue.push({ pos: next, steps: current.steps + 1, firstStep: current.firstStep ?? dir });
    }
  }
  return null;
}

// Digging a ceiling while floating in water is 25x slower and is interrupted by the oxygen
// emergency before it finishes: only a grounded body may clear an overhead block.
export function canDigWaterCeiling(status, block) {
  return status?.on_ground === true && block?.diggable === true
    && !isBodyClear(block) && !isWaterCell(block);
}

export async function survivalChoices(client, world, emergency, signal, entities = []) {
  const { status } = world;
  const origin = status.pos.map(Math.floor);
  const [x, y, z] = origin;
  const read = pos => client.call('get_block', { pos }, { signal, timeoutMs: 750 }).catch(() => null);
  const choice = (id, label, extra = {}) => ({ kind: 'emergency_tactic', id, label, ...extra });
  if (emergency.hazard === 'in_wall') {
    const pos = [x, Math.floor(status.pos[1] + 1.62), z];
    const head = await read(pos);
    return head?.diggable && !isBodyClear(head) ? [choice('clear_head', 'Clear the obstructing block', { pos })] : [];
  }
  if (emergency.hazard === 'water') {
    const swim = (label, pos) => choice('surface_to_shore', label, { pos, swimPulse: true });
    const ceilingCuts = [];
    const rise = [];
    const escapeOverhang = [];
    const clear = block => isBodyClear(block) || isWaterCell(block);
    const headY = Math.floor(status.pos[1] + 1.62);
    // Suspended ceiling digs never finish before the oxygen tick: only a grounded body with
    // enough air left may clear its head.
    const mayDig = status.on_ground === true && (status.oxygen ?? 20) > 4;
    // A connected water column that opens into air beats clearing a capped ceiling.
    const pocket = await findWaterAirPocket(read, status.pos, { radius: 3, maxRise: 4 });
    const directPocket = Boolean(pocket && pocket.column[0] === x && pocket.column[2] === z);
    if (status.submerged) {
      const headPos = [x, headY, z];
      const overPos = [x, headY + 1, z];
      const [headBlock, overHead] = await Promise.all([read(headPos), read(overPos)]);
      if (mayDig && canDigWaterCeiling(status, headBlock)) {
        ceilingCuts.push(choice('clear_head', 'Clear obstructing block at head', { pos: headPos }));
      } else if (overHead && isBodyClear(overHead)
        || overHead && isWaterCell(overHead) && directPocket) {
        rise.push(swim('Swim straight up for air', [status.pos[0], status.pos[1] + 1, status.pos[2]]));
      } else if (mayDig && canDigWaterCeiling(status, overHead)) {
        ceilingCuts.push(choice('clear_head', 'Clear obstructing ceiling for air', { pos: overPos }));
      }
    }
    const shore = await findReachableShore(read, status.pos);
    const exits = [];
    if (shore.status === 'shore') {
      exits.push(choice('surface_to_shore', `Swim to stable footing at ${shore.pos}`, { pos: shore.pos }));
    } else if (shore.status === 'ceiling_blocked' && shore.ceilingPos) {
      const block = await read(shore.ceilingPos);
      if (mayDig && canDigWaterCeiling(status, block)) {
        ceilingCuts.push(choice('clear_head', 'Clear obstructing ceiling above water', { pos: shore.ceilingPos }));
      }
    }
    const dirs = shore.status === 'no_shore' && shore.openDirections.length
      ? shore.openDirections : [];
    for (const dir of dirs) {
      const entry = CARDINAL.find(([name]) => name === dir);
      if (!entry) continue;
      exits.push(swim(`Continue swimming ${dir} to look for footing`, [x + entry[1] + 0.5, y, z + entry[2] + 0.5]));
    }
    if (ceilingCuts.length || (!exits.length && !rise.length)) {
      for (const [dir, dx, dz] of CARDINAL) {
        const nx = x + dx;
        const nz = z + dz;
        const [feet, head] = await Promise.all([read([nx, y, nz]), read([nx, y + 1, nz])]);
        if (!clear(feet) || !clear(head)) continue;
        const target = [nx + 0.5, y, nz + 0.5];
        if (ceilingCuts.length) {
          const [up1, up2] = await Promise.all([read([nx, y + 2, nz]), read([nx, Math.max(y + 3, headY + 1), nz])]);
          if (clear(up1) && clear(up2)) {
            escapeOverhang.push(swim(`Swim ${dir} out from under overhang`, target));
            continue;
          }
        }
        if (!exits.some(candidate => candidate.pos[0] === target[0] && candidate.pos[2] === target[2])) {
          exits.push(swim(`Continue swimming ${dir} to look for footing`, target));
        }
      }
    }
    // A pocket only matters while actually underwater, and only when it is a different column:
    // a surfaced body's remaining problem is footing, left to the shore/drift exits.
    const pocketChoice = pocket && status.submerged && !rise.length
      && Math.hypot(status.pos[0] - pocket.pos[0], status.pos[2] - pocket.pos[2]) > 0.55
      ? swim(`Swim to the air pocket column at ${pocket.column.join(',')}`, pocket.pos) : null;
    // Order matters: rise, then a connected air pocket, then a horizontal escape from under an
    // overhang, then a grounded ceiling cut; open-water drift stays last as the old fallback.
    const viable = [...rise, ...(pocketChoice ? [pocketChoice] : []), ...escapeOverhang, ...ceilingCuts, ...exits]
      .filter(candidate => !emergency.failed.has(`${candidate.id}:${candidate.pos}`));
    return viable;
  }
  const threat = entities.find(entity => entity.name !== 'arrow' && entity.pos)?.pos;
  const directions = await Promise.all(CARDINAL.map(async ([name, dx, dz]) => {
    const adjacent = [x + dx, y, z + dz];
    const [floor, feet, head] = await Promise.all([[x + dx, y - 1, z + dz], adjacent, [x + dx, y + 1, z + dz]].map(read));
    const safe = standSurface(floor) === 1 && isBodyClear(feet) && isBodyClear(head);
    return safe ? choice('retreat_and_eat', 'Retreat ' + name, { pos: [adjacent[0] + 0.5, y, adjacent[2] + 0.5] }) : null;
  }));
  return directions.filter(candidate => candidate && !emergency.failed.has(candidate.id + ':' + candidate.pos))
    .sort((left, right) => threat ? distance(right.pos, threat) - distance(left.pos, threat) : 0);
}
