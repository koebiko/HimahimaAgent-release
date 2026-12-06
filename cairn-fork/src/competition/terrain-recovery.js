const vector = value => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
const unitDirection = value => vector(value) && Math.abs(value[0]) + Math.abs(value[1]) + Math.abs(value[2]) === 1;
const posKey = pos => pos.join(',');
const SOLID_FOOTING = /^(stone|dirt|grass_block|cobblestone|deepslate|sandstone|wood|planks|netherrack|end_stone)(_|$)/;
const UNSAFE_FOOTING = /^(water|lava|sand|red_sand|gravel|anvil|scaffolding|air|cave_air|void_air)$/;
const DIGGABLE_STEP = /^(dirt|grass_block|rooted_dirt|coarse_dirt|grass|oak_leaves|birch_leaves|spruce_leaves|jungle_leaves|acacia_leaves|dark_oak_leaves|mangrove_leaves|cherry_leaves|azalea_leaves|flowering_azalea_leaves)$/;
const LEAVES = /(?:^|_)leaves$/;
const AIR = /^(air|cave_air|void_air)$/;
const DIRECTIONS = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]];
const MAX_DIG_REACH = 3.5;

async function block(client, pos, signal) {
  return client.call('get_block', { x: pos[0], y: pos[1], z: pos[2] }, { signal });
}

function safeFooting(name) {
  return typeof name === 'string' && SOLID_FOOTING.test(name) && !UNSAFE_FOOTING.test(name);
}

function inventoryCount(snapshot, item) {
  return (snapshot.inventory || []).filter(entry => entry.name === item).reduce((n, entry) => n + entry.count, 0);
}

function feetPosition(snapshot) {
  const p = snapshot?.position;
  if (![p?.x, p?.y, p?.z].every(Number.isFinite)) return null;
  return { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
}

function blockDistance(position, pos) {
  return Math.hypot(position.x - (pos[0] + 0.5), position.y - (pos[1] + 0.5), position.z - (pos[2] + 0.5));
}

/** Find a neighboring raised surface from its support block and two clear body cells. */
export async function inferTerrainIssue(client, { signal } = {}) {
  if (!client || typeof client.call !== 'function' || typeof client.snapshot !== 'function')
    throw new TypeError('invalid_http_client');
  const snapshot = await client.snapshot({ signal });
  const feet = feetPosition(snapshot);
  if (!feet) return null;
  const ownSupport = await block(client, [feet.x, feet.y - 1, feet.z], signal);
  if (!safeFooting(ownSupport.name)) return null;
  for (const direction of DIRECTIONS) {
    const x = feet.x + direction[0]; const z = feet.z + direction[2];
    for (let supportY = feet.y; supportY <= feet.y + 3; supportY++) {
      const support = await block(client, [x, supportY, z], signal);
      if (!safeFooting(support.name)) continue;
      const feetCell = await block(client, [x, supportY + 1, z], signal);
      const headCell = await block(client, [x, supportY + 2, z], signal);
      const standY = supportY + 1;
      const depth = standY - feet.y;
      if (depth >= 1 && depth <= 3 && AIR.test(feetCell.name) && AIR.test(headCell.name))
        return { kind: 'pit', depth, direction: [...direction], standY };
    }
  }
  return null;
}

async function clearStepCell(client, pos, signal) {
  let current = await block(client, pos, signal);
  if (AIR.test(current.name)) return true;
  if (!DIGGABLE_STEP.test(current.name) || current.diggable === false) return false;
  for (const [dx,dy,dz] of [[1,0,0],[-1,0,0],[0,0,1],[0,0,-1],[0,1,0]]) {
    const adjacent = await block(client, [pos[0]+dx,pos[1]+dy,pos[2]+dz], signal);
    if (/^(water|flowing_water|lava|flowing_lava|sand|red_sand|gravel|anvil|chipped_anvil|damaged_anvil)$/.test(adjacent.name)) return false;
  }
  await client.call('dig', { x: pos[0], y: pos[1], z: pos[2], collect: true }, { signal });
  current = await block(client, pos, signal);
  return AIR.test(current.name);
}

async function recoverByStairs(client, start, issue, inferred, signal) {
  const direction = unitDirection(issue.direction) ? issue.direction : inferred.direction;
  if (!direction.every((v, i) => v === inferred.direction[i])) return null;
  let actual = await client.snapshot({ signal });
  for (let step = 1; step <= inferred.depth; step++) {
    const x = start.x + direction[0] * step;
    const z = start.z + direction[2] * step;
    const targetFeetY = start.y + step;
    const support = await block(client, [x, targetFeetY - 1, z], signal);
    if (!safeFooting(support.name)) return null;
    const target = [x, targetFeetY, z];
    const head = [x, targetFeetY + 1, z];
    if (!await clearStepCell(client, target, signal) || !await clearStepCell(client, head, signal)) return null;
    const moved = await client.call('move_to', { x: x + 0.5, y: targetFeetY, z: z + 0.5, range: 0.3 }, { signal }).catch(() => null);
    if (!moved) return null;
    actual = await client.snapshot({ signal });
    const feet = feetPosition(actual);
    if (!feet || feet.y < targetFeetY || feet.x !== x || feet.z !== z) return null;
  }
  const finalFeet = feetPosition(actual);
  return finalFeet?.y >= start.y + inferred.depth
    ? { recovered: true, method: 'dirt_stair', position: actual.position }
    : null;
}

async function recoverWithFootholds(client, start, depth, snapshot, signal) {
  const material = ['dirt', 'cobblestone'].find(item => inventoryCount(snapshot, item) > 0);
  if (!material) return null;
  let actual = await client.snapshot({ signal });
  for (let step = 0; step < depth; step++) {
    const current = feetPosition(actual);
    if (!current || current.x !== start.x || current.z !== start.z || current.y !== start.y + step) return null;
    const target = [start.x, current.y, start.z];
    const support = await block(client, [target[0], target[1] - 1, target[2]], signal);
    if (!safeFooting(support.name) || inventoryCount(actual, material) < 1) return null;
    // Place near the jump apex, before a full jump has already landed.
    await client.call('move', { jump: true, ms: 250 }, { signal });
    const airborne = await client.snapshot({ signal });
    if (!(airborne.position?.y > target[1] + 1)) return null;
    let placementError = null;
    try { await client.call('place', { item: material, x: target[0], y: target[1], z: target[2] }, { signal }); }
    catch (error) { placementError = error; }
    const placed = await block(client, target, signal);
    const afterPlace = await client.snapshot({ signal });
    if (placed.name !== material || inventoryCount(afterPlace, material) >= inventoryCount(actual, material)) {
      if (placementError && ['operation_aborted', 'not_connected', 'disconnected'].includes(placementError.code)) throw placementError;
      return null;
    }
    const moved = await client.call('move_to', { x: start.x + 0.5, y: target[1] + 1, z: start.z + 0.5, range: 0.3 }, { signal }).catch(() => null);
    if (!moved) return null;
    actual = await client.snapshot({ signal });
    if ((feetPosition(actual)?.y ?? -Infinity) < target[1] + 1) return null;
  }
  return feetPosition(actual)?.y >= start.y + depth
    ? { recovered: true, method: 'placed_footholds', material, position: actual.position }
    : null;
}

async function recoverPit(client, issue, options) {
  const { signal } = options;
  const snapshot = await client.snapshot({ signal });
  const start = feetPosition(snapshot);
  if (!start) return { recovered: false, reason: 'position_unavailable' };
  const inferred = await inferTerrainIssue(client, { signal });
  if (!inferred || (unitDirection(issue.direction) && !issue.direction.every((v, i) => v === inferred.direction[i])))
    return { recovered: false, reason: 'pit_geometry_not_confirmed' };
  const stairs = await recoverByStairs(client, start, issue, inferred, signal);
  if (stairs) return stairs;
  const footholds = await recoverWithFootholds(client, start, inferred.depth, snapshot, signal);
  return footholds || { recovered: false, reason: 'no_safe_stair_or_foothold' };
}

async function findLeaves(client, target, radius, support, signal) {
  const leaves = [];
  for (let dx = -radius; dx <= radius; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -radius; dz <= radius; dz++) {
    const pos = [target[0] + dx, target[1] + dy, target[2] + dz];
    if (posKey(pos) === posKey(target) || posKey(pos) === posKey(support)) continue;
    const found = await block(client, pos, signal);
    if (LEAVES.test(found.name)) leaves.push({ pos, distance: Math.abs(dx) + Math.abs(dy) + Math.abs(dz) });
  }
  return leaves.sort((a, b) => a.distance - b.distance);
}

function defaultApproaches(target) {
  return [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([dx, dz]) => [target[0] + dx + 0.5, target[1], target[2] + dz + 0.5]);
}

async function reachableLog(client, target, signal) {
  const snapshot = await client.snapshot({ signal });
  const log = await block(client, target, signal);
  return { snapshot, log, reachable: blockDistance(snapshot.position, target) <= MAX_DIG_REACH && log.harvest_tool_ok !== false };
}

async function recoverLeafBlockedLog(client, issue, options) {
  const { signal } = options;
  const target = issue.target;
  if (!vector(target)) return { recovered: false, reason: 'log_target_required' };
  const initial = await block(client, target, signal);
  if (!/_log$/.test(initial.name)) return { recovered: false, reason: 'target_is_not_log' };
  const current = await reachableLog(client, target, signal);
  if (current.reachable) return { recovered: true, method: 'log_exposed', log: current.log };
  let closeApproach = false;
  const approaches = Array.isArray(issue.approachPoints) ? issue.approachPoints.slice(0, 4) : defaultApproaches(target);
  for (const point of approaches) {
    if (!vector(point)) continue;
    const moved = await client.call('move_to', { x: point[0], y: point[1], z: point[2], range: 0.35 }, { signal }).catch(() => null);
    if (!moved) continue;
    const fresh = await reachableLog(client, target, signal);
    if (fresh.reachable) return { recovered: true, method: 'alternate_approach', log: fresh.log, position: fresh.snapshot.position };
    if (blockDistance(fresh.snapshot.position, target) <= MAX_DIG_REACH) closeApproach = true;
  }
  let fresh = await reachableLog(client, target, signal);
  if (!closeApproach && blockDistance(fresh.snapshot.position, target) > MAX_DIG_REACH)
    return { recovered: false, reason: 'log_unreachable' };
  const radius = Math.max(1, Math.min(3, issue.leafRadius ?? 2));
  const maxRemovals = Math.max(1, Math.min(6, issue.maxLeafRemovals ?? 4));
  const support = [Math.floor(fresh.snapshot.position.x), Math.floor(fresh.snapshot.position.y) - 1, Math.floor(fresh.snapshot.position.z)];
  const removed = [];
  for (let i = 0; i < maxRemovals && !fresh.reachable; i++) {
    const leaves = await findLeaves(client, target, radius, support, signal);
    const candidate = leaves.find(leaf => blockDistance(fresh.snapshot.position, leaf.pos) <= MAX_DIG_REACH);
    if (!candidate) return { recovered: false, reason: 'log_unreachable', cleared: removed };
    await client.call('dig', { x: candidate.pos[0], y: candidate.pos[1], z: candidate.pos[2], collect: false }, { signal });
    const after = await block(client, candidate.pos, signal);
    if (LEAVES.test(after.name)) break;
    removed.push(candidate.pos);
    fresh = await reachableLog(client, target, signal);
  }
  return fresh.reachable
    ? { recovered: true, method: 'cleared_leaves', log: fresh.log, cleared: removed }
    : { recovered: false, reason: 'log_still_blocked', cleared: removed };
}

/** Recover terrain failures using live public block observations and verified movement. */
export async function recoverTerrain(client, issue, options = {}) {
  if (!client || typeof client.call !== 'function' || typeof client.snapshot !== 'function')
    throw new TypeError('invalid_http_client');
  if (issue?.kind === 'pit') return recoverPit(client, issue, options);
  if (issue?.kind === 'leaf_blocked_log') return recoverLeafBlockedLog(client, issue, options);
  return { recovered: false, reason: 'unsupported_terrain_issue' };
}

export { recoverPit, recoverLeafBlockedLog };
