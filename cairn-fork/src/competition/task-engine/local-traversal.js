import { isBodyClear, isTraversalHazard, isWaterCell, standSurface } from './traversal-geometry.js';

const DIRECTIONS = [['north', 0, -1], ['east', 1, 0], ['south', 0, 1], ['west', -1, 0]];
const FEET_HEIGHT = 1.8;

export async function discoverLocalTraversal(client, from, { signal, toward } = {}) {
  const [x, y, z] = [from.x, from.y, from.z].map(Math.floor);
  if (![x, y, z].every(Number.isFinite)) return [];
  const observed = new Map();
  const read = (bx, by, bz) => {
    const key = `${bx},${by},${bz}`;
    if (!observed.has(key)) observed.set(key, client.call('get_block', { pos: [bx, by, bz] },
      { signal, timeoutMs: 750 }).catch(error => {
      if (signal?.aborted) throw error;
      return null;
    }));
    return observed.get(key);
  };
  const candidates = [];
  for (const [direction, dx, dz] of DIRECTIONS) {
    const bx = x + dx, bz = z + dz;
    const points = await Promise.all([-2, -1, 0, 1, 2, 3].map(dy => read(bx, y + dy, bz)));
    const at = by => points[by - y + 2];
    for (const supportY of [y, y - 1, y + 1, y - 2]) {
      const support = at(supportY);
      const water = isWaterCell(support);
      const surface = water ? 1 : standSurface(support);
      if (surface === null || isTraversalHazard(support)) continue;
      const below = at(supportY - 1);
      if (water && below && isTraversalHazard(below)) continue;
      const wading = water && standSurface(below) === 1;
      const height = wading ? supportY : supportY + surface;
      if (height - from.y > 1.25 || from.y - height > 1.5) continue;
      const ceiling = Math.ceil(height + FEET_HEIGHT);
      const clearance = points.slice(supportY + 1 - y + 2, ceiling - y + 2);
      if (ceiling > y + 4 || !clearance.every(isBodyClear)) continue;
      if (height - from.y > 0.4 && !isBodyClear(await read(x, y + 2, z))) continue;
      const mode = water ? (wading ? 'wade' : 'swim')
        : surface !== 1 || support.name === 'lily_pad' ? 'step' : 'walk';
      const pos = [bx + 0.5, height, bz + 0.5];
      const score = toward ? Math.hypot(toward.x - pos[0], toward.z - pos[2]) : 0;
      candidates.push({ direction, mode, pos, score, key: JSON.stringify([
        from.dimension, x, y, z, pos, mode, points.map(block => [block?.name, block?.properties]),
      ]) });
      break;
    }
  }
  return candidates.sort((left, right) => left.score - right.score);
}

export function movementPulse(from, target, { status, sprint = false, climb = true } = {}) {
  const [x, y, z] = target;
  const distance = Math.hypot(x - from.x, z - from.z);
  const inWater = status?.in_water === true;
  const jump = status?.submerged === true || inWater || (climb && y - from.y > 0.15);
  const baseMs = Math.max(jump ? 100 : 50, Math.min(650, Math.round(distance * (sprint ? 350 : 500))));
  const ms = inWater && distance > 0.12
    ? Math.max(350, Math.min(550, Math.round(distance * 420)))
    : baseMs;
  return {
    yaw: Math.atan2(from.x - x, from.z - z), pitch: 0,
    forward: !jump || distance > 0.12, jump,
    ms,
    ...(sprint ? { sprint: true } : {}),
  };
}

export async function traverseLocal(client, from, route, { signal, status } = {}) {
  const [x, y, z] = route.pos;
  if (route.mode === 'walk') {
    return client.call('move_to', { x, y, z, range: 0.3, timeout: 2500 }, { signal, timeoutMs: 3000 });
  }
  return client.call('control', movementPulse(from, route.pos, { status, climb: route.mode !== 'wade' }),
    { signal, timeoutMs: 1800 });
}

export function localTraversalProgress(from, to, route) {
  if (!to || from.dimension !== to.dimension) return false;
  const horizontal = Math.hypot(to.x - from.x, to.z - from.z);
  const [x, y, z] = route.pos;
  const before = Math.hypot(from.x - x, from.z - z);
  const after = Math.hypot(to.x - x, to.z - z);
  return (horizontal >= 0.45 || to.y - from.y > 0.4 || (before > 0.15 && after <= 0.15))
    && before - after >= Math.min(0.2, before / 2)
    && Math.abs(to.y - y) <= 1.5;
}
