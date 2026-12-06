import minecraftData from 'minecraft-data';
import { distance } from './plan-ledger.js';

const mcData = minecraftData('1.21.11');
const RANGED_MOBS = new Set(['skeleton', 'stray', 'bogged', 'blaze', 'pillager', 'witch', 'ghast', 'breeze']);
const TOOL_RE = /_(?:pickaxe|sword|axe|shovel|hoe)$|^bow$|^crossbow$|^shield$/;
const FOOD_RE = /^(?:cooked_\w+|bread|baked_potato|carrot|apple|golden_carrot|sweet_berries|melon_slice|dried_kelp|beetroot|potato|beef|porkchop|mutton|rabbit|cod|salmon)$/;
const BUILDING_RE = /^(?:cobblestone|cobbled_deepslate|dirt|netherrack|oak_planks|spruce_planks|birch_planks|stone)$/;
const WEAPON_ORDER = ['netherite_sword', 'diamond_sword', 'iron_sword', 'stone_sword', 'wooden_sword',
  'netherite_axe', 'diamond_axe', 'iron_axe', 'stone_axe', 'wooden_axe'];

const round1 = value => Number.isFinite(value) ? Math.round(value * 10) / 10 : null;
const roundPos = pos => Array.isArray(pos) && pos.length === 3 ? pos.map(value => Math.round(value * 10) / 10) : null;
const chunkKey = (dim, pos) => `${dim ?? 'unknown'}:${Math.floor(pos[0] / 16)},${Math.floor(pos[2] / 16)}`;
const bare = value => typeof value === 'string' ? value.replace(/^minecraft:/, '') : 'unknown';

function compassBearing(from, to) {
  if (!Array.isArray(from) || !Array.isArray(to)) return 'unknown';
  const dx = to[0] - from[0];
  const dz = to[2] - from[2];
  if (Math.hypot(dx, dz) < 0.25) return 'here';
  const ns = Math.abs(dz) > Math.abs(dx) * 0.4 ? (dz < 0 ? 'north' : 'south') : '';
  const ew = Math.abs(dx) > Math.abs(dz) * 0.4 ? (dx > 0 ? 'east' : 'west') : '';
  return (ns + ew) || 'unknown';
}

function summarizeTools(items = []) {
  const summary = {};
  for (const stack of items) {
    const name = stack?.name;
    if (!name || !TOOL_RE.test(name)) continue;
    const max = mcData.itemsByName[name]?.maxDurability;
    const left = Number.isFinite(max) && Number.isFinite(stack.durability_used)
      ? Math.max(0, max - stack.durability_used)
      : Number.isFinite(max) ? max : 'unknown';
    const current = summary[name] ?? { count: 0, best_durability_left: left };
    current.count += stack.count ?? 1;
    if (left === 'unknown' || current.best_durability_left === 'unknown') {
      if (typeof left === 'number') current.best_durability_left = left;
    } else {
      current.best_durability_left = Math.max(current.best_durability_left, left);
    }
    summary[name] = current;
  }
  return summary;
}

function normalizeCounts(inventory, pack) {
  if (inventory && typeof inventory === 'object' && !Array.isArray(inventory)) return { ...inventory };
  const counts = {};
  for (const stack of pack?.items ?? []) {
    if (stack?.name && Number.isFinite(stack.count)) counts[stack.name] = (counts[stack.name] ?? 0) + stack.count;
  }
  return counts;
}

/** Shared episodic & spatial memory backing task, nav, and combat projections. */
export function createJevMemory({ now = Date.now, snapshot = null } = {}) {
  const samples = [];
  const visitedChunks = new Map();
  const scannedChunks = new Map();
  const landmarkState = new Map();
  const attempts = [];
  const navFailures = [];
  const navFailureCounts = new Map();
  let latestStatus = null;
  let latestInventory = {};
  let latestPack = null;
  let statusAt = null;
  let inventoryAt = null;
  let latestScan = null;
  let lifecycleGen = 0;
  if (snapshot) {
    if (snapshot.schema !== 1) throw new Error('invalid_jev_memory_snapshot');
    const fill = (map, entries) => { for (const [key, value] of entries ?? []) map.set(key, value); };
    fill(visitedChunks, snapshot.visitedChunks); fill(scannedChunks, snapshot.scannedChunks);
    fill(landmarkState, snapshot.landmarkState); fill(navFailureCounts, snapshot.navFailureCounts);
    lifecycleGen = snapshot.lifecycleGen ?? 0;
  }

  function pruneSamples(currentAt) {
    const cutoff = currentAt - 95000;
    while (samples.length && samples[0].at < cutoff) samples.shift();
    while (samples.length > 320) samples.shift();
  }

  function recordChunk(map, dim, pos, at) {
    if (!Array.isArray(pos) || pos.length !== 3) return;
    const key = chunkKey(dim, pos);
    const entry = map.get(key);
    if (entry) {
      entry.lastAt = at;
      entry.visits++;
    } else {
      if (map.size >= 4096) map.delete(map.keys().next().value);
      map.set(key, { firstAt: at, lastAt: at, visits: 1 });
    }
  }

  function recordSnapshot({ status, inventory, pack, at = now() } = {}) {
    if (status && typeof status === 'object') {
      latestStatus = structuredClone(status);
      statusAt = at;
    }
    if (pack && typeof pack === 'object') {
      latestPack = structuredClone(pack);
      inventoryAt = at;
    }
    const counts = normalizeCounts(inventory, pack);
    if (inventory || pack) {
      latestInventory = counts;
      inventoryAt ??= at;
    }
    const activeStatus = status ?? latestStatus;
    if (!activeStatus?.pos) return;
    const dim = bare(activeStatus.dimension);
    recordChunk(visitedChunks, dim, activeStatus.pos, at);
    const last = samples.at(-1);
    const moved = last && last.dim === dim ? distance(last.pos, activeStatus.pos) : Infinity;
    const invChanged = !last || JSON.stringify(last.inventory) !== JSON.stringify(counts);
    const hpChanged = !last || last.hp !== (activeStatus.health ?? null);
    if (!last || moved >= 0.3 || at - last.at >= 1000 || invChanged || hpChanged) {
      samples.push({
        at,
        dim,
        pos: [...activeStatus.pos],
        hp: activeStatus.health ?? null,
        inventory: counts,
      });
    }
    pruneSamples(at);
  }

  function recordScan({ dimension, pos, radius = 48, limit = 64, blocks = [], caves = [], entities = [], at = now() } = {}) {
    const dim = bare(dimension ?? latestStatus?.dimension);
    if (Array.isArray(pos)) {
      recordChunk(scannedChunks, dim, pos, at);
      for (const block of blocks) {
        if (Array.isArray(block?.pos)) recordChunk(scannedChunks, dim, block.pos, at);
      }
      for (const cave of caves) {
        if (Array.isArray(cave?.pos)) recordChunk(scannedChunks, dim, cave.pos, at);
      }
    }
    latestScan = {
      dimension: dim,
      pos: pos ? [...pos] : null,
      radius,
      limit,
      blockCount: blocks.length,
      caveCount: caves.length,
      entityCount: entities.length,
      truncated: blocks.length >= limit,
      at,
    };
  }

  function recordAttempt(entry) {
    attempts.push({
      ...entry,
      endedAt: entry.endedAt ?? now(),
      lifecycleGen,
    });
    while (attempts.length > 12) attempts.shift();
  }

  function recordNavFailure(entry) {
    navFailures.push({
      ...entry,
      at: entry.at ?? now(),
      lifecycleGen,
    });
    while (navFailures.length > 6) navFailures.shift();
    if (Array.isArray(entry.dest) && entry.dest.length === 3) {
      const dest = entry.dest.map(Math.floor);
      const key = dest.join(',');
      const count = (navFailureCounts.get(key)?.count ?? 0) + 1;
      if (navFailureCounts.size >= 256 && !navFailureCounts.has(key)) {
        navFailureCounts.delete(navFailureCounts.keys().next().value);
      }
      navFailureCounts.set(key, { dest, count, lastAt: entry.at ?? now() });
    }
  }

  function recordNavSuccess(dest) {
    if (Array.isArray(dest) && dest.length === 3) navFailureCounts.delete(dest.map(Math.floor).join(','));
  }

  function noteLifecycle(kind, { dimension, at = now() } = {}) {
    lifecycleGen++;
    for (const record of landmarkState.values()) {
      record.needsRecheck = true;
    }
    if (kind === 'death' || kind === 'dimension_changed') {
      samples.length = 0;
      if (latestStatus?.pos) {
        samples.push({
          at,
          dim: bare(dimension ?? latestStatus.dimension),
          pos: [...latestStatus.pos],
          hp: latestStatus.health ?? null,
          inventory: { ...latestInventory },
        });
      }
    }
  }

  function markLandmarkVerified(key, at = now()) {
    const existing = landmarkState.get(key);
    landmarkState.set(key, {
      firstAt: existing?.firstAt ?? at,
      verifiedAt: at,
      verifiedGen: lifecycleGen,
      needsRecheck: false,
    });
    if (landmarkState.size > 256) landmarkState.delete(landmarkState.keys().next().value);
  }

  function summarizeWindow(windowMs, currentAt = now()) {
    const cutoff = currentAt - windowMs;
    const inWindow = samples.filter(sample => sample.at >= cutoff);
    if (!inWindow.length) {
      return {
        path_len: 0,
        net_disp: 0,
        new_chunks: 0,
        new_scan_chunks: 0,
        revisit_ratio: 0,
        damage_taken: 0,
        gained: {},
      };
    }
    let pathLen = 0;
    let damageTaken = 0;
    let revisitSamples = 0;
    const seenInWindow = new Set();
    const newChunks = new Set();
    let prevChunk = null;
    for (let index = 0; index < inWindow.length; index++) {
      const sample = inWindow[index];
      if (index > 0) {
        const prev = inWindow[index - 1];
        if (prev.dim === sample.dim) pathLen += distance(prev.pos, sample.pos);
        if (Number.isFinite(prev.hp) && Number.isFinite(sample.hp) && sample.hp < prev.hp) {
          damageTaken += prev.hp - sample.hp;
        }
      }
      const ck = chunkKey(sample.dim, sample.pos);
      const firstAt = visitedChunks.get(ck)?.firstAt ?? sample.at;
      if (firstAt >= cutoff) newChunks.add(ck);
      const returnedToSeen = prevChunk !== null && ck !== prevChunk && seenInWindow.has(ck);
      if (firstAt < cutoff || returnedToSeen) revisitSamples++;
      seenInWindow.add(ck);
      prevChunk = ck;
    }
    let newScanChunks = 0;
    for (const info of scannedChunks.values()) {
      if (info.firstAt >= cutoff) newScanChunks++;
    }
    const first = inWindow[0];
    const last = inWindow.at(-1);
    const netDisp = first.dim === last.dim ? distance(first.pos, last.pos) : 0;
    const gained = {};
    for (const [item, count] of Object.entries(last.inventory ?? {})) {
      const delta = count - (first.inventory?.[item] ?? 0);
      if (delta > 0) gained[item] = delta;
    }
    return {
      path_len: round1(pathLen),
      net_disp: round1(netDisp),
      new_chunks: newChunks.size,
      new_scan_chunks: newScanChunks,
      revisit_ratio: Math.round((revisitSamples / inWindow.length) * 100) / 100,
      damage_taken: round1(damageTaken),
      gained,
    };
  }

  return {
    recordSnapshot,
    recordScan,
    recordAttempt,
    recordNavFailure,
    recordNavSuccess,
    noteLifecycle,
    markLandmarkVerified,
    summarizeWindow,
    snapshot() {
      return { schema: 1, visitedChunks: [...visitedChunks], scannedChunks: [...scannedChunks],
        landmarkState: [...landmarkState], navFailureCounts: [...navFailureCounts], lifecycleGen };
    },
    getState() {
      return {
        latestStatus,
        latestInventory,
        latestPack,
        statusAt,
        inventoryAt,
        latestScan,
        lifecycleGen,
        landmarkState,
        attempts: attempts.slice(),
        navFailures: navFailures.slice(),
        navFailureCounts: [...navFailureCounts.values()],
      };
    },
  };
}

function computeDeficits(goal, world, work, expedition) {
  if (!goal) return {};
  const inventory = world?.inventory ?? {};
  const deficits = {};
  if (goal.kind === 'item') {
    deficits[goal.item] = Math.max(0, goal.quantity - (inventory[goal.item] ?? 0));
  } else if (goal.kind === 'kit') {
    for (const [item, qty] of Object.entries(goal.items ?? {})) {
      const missing = Math.max(0, qty - (inventory[item] ?? 0));
      if (missing > 0) deficits[item] = missing;
    }
    if (expedition) deficits.returned = expedition.returned === true ? 0 : 1;
  } else if (goal.kind === 'milestone') {
    deficits[goal.achievementId] = world?.advancements?.has(goal.achievementId) ? 0 : 1;
  } else if (goal.kind === 'dimension') {
    deficits[goal.dimension] = bare(world?.status?.dimension) === goal.dimension ? 0 : 1;
  }
  if (work?.needs?.length) deficits.prerequisites = work.needs.slice(0, 6);
  return deficits;
}

function formatFacilities(ledger, pos, dimension, currentAt) {
  const list = [];
  for (const facility of ledger?.facilities?.values() ?? []) {
    if (dimension && bare(facility.dimension) !== bare(dimension)) continue;
    const stock = (facility.stock ?? []).filter(entry => entry?.name && entry.count > 0)
      .map(entry => `${entry.name}:${entry.count}`);
    const outputReady = (facility.stock ?? []).find(entry => entry?.name === facility.output)?.count ?? 0;
    const burning = facility.state === 'burning' && Number.isFinite(facility.checkAt);
    const etaS = burning ? Math.max(0, Math.round((facility.checkAt - currentAt) / 1000)) : undefined;
    const readyToCheck = burning && facility.checkAt <= currentAt;
    const overdueS = readyToCheck ? Math.max(0, Math.round((currentAt - facility.checkAt) / 1000)) : undefined;
    list.push({
      type: facility.type,
      pos: facility.pos,
      dist: round1(distance(pos, facility.pos)),
      state: facility.state,
      ...(stock.length ? { stock } : {}),
      ...(outputReady > 0 ? { output_ready: outputReady } : {}),
      ...(facility.fuelStock?.name ? { fuel: `${facility.fuelStock.name}:${facility.fuelStock.count}` } : {}),
      ...(etaS !== undefined ? { eta_s: etaS } : {}),
      ...(readyToCheck ? { ready_to_check: true, overdue_s: overdueS } : {}),
    });
  }
  return list.sort((a, b) => (a.dist ?? Infinity) - (b.dist ?? Infinity));
}

function formatLandmarks(ledger, memoryState, expedition, pos, dimension, currentAt) {
  const out = [];
  const fullDim = dimension ?? '';
  if (expedition?.entry && bare(expedition.entry.dimension) === bare(fullDim)) {
    const key = `expedition_entry:${expedition.entry.pos.join(',')}`;
    const state = memoryState?.landmarkState?.get(key);
    out.push({
      kind: 'expedition_entry',
      pos: expedition.entry.pos,
      dist: round1(distance(pos, expedition.entry.pos)),
      verified_age_s: state?.verifiedAt ? Math.round((currentAt - state.verifiedAt) / 1000) : null,
      needs_recheck: Boolean(state && (state.needsRecheck || state.verifiedGen !== memoryState.lifecycleGen)),
    });
  }
  for (const [mapKey, entries] of ledger?.landmarks?.entries() ?? []) {
    const colon = mapKey.lastIndexOf(':');
    const entryDim = mapKey.slice(0, colon);
    const kind = mapKey.slice(colon + 1);
    if (bare(entryDim) !== bare(fullDim)) continue;
    for (const entry of (entries ?? []).slice(0, 3)) {
      const samplePos = Array.isArray(entry) ? entry : entry?.samples?.[0] ?? entry?.pos;
      if (!Array.isArray(samplePos)) continue;
      const lmKey = `${kind}:${samplePos.join(',')}`;
      const state = memoryState?.landmarkState?.get(lmKey);
      out.push({
        kind,
        pos: samplePos,
        dist: round1(distance(pos, samplePos)),
        ...(state?.verifiedAt ? { verified_age_s: Math.round((currentAt - state.verifiedAt) / 1000) } : {}),
        needs_recheck: Boolean(state && (state.needsRecheck || state.verifiedGen !== memoryState.lifecycleGen)),
      });
    }
  }
  return out.sort((a, b) => (a.dist ?? Infinity) - (b.dist ?? Infinity)).slice(0, 8);
}

/** Task-module context ordered from stable (goal/landmarks) to volatile (self). */
export function buildTaskContext({ world, ledger, memory, goal, work, scan, expedition, plannerHint = null, now = Date.now } = {}) {
  const currentAt = now();
  const memState = memory?.getState?.() ?? null;
  const status = world?.status ?? memState?.latestStatus ?? {};
  const inventory = world?.inventory ?? memState?.latestInventory ?? {};
  const pack = world?.pack ?? memState?.latestPack;
  const pos = status.pos;
  const dim = bare(status.dimension);
  const scanMeta = memState?.latestScan;
  const scanAt = scan?.at ?? scanMeta?.at ?? null;
  const scanAgeS = Number.isFinite(scanAt) ? round1((currentAt - scanAt) / 1000) : null;
  const rawEntities = scan?.entities ?? [];
  const drops = rawEntities.filter(entity => entity.name === 'item')
    .map(entity => ({ item: entity.item?.replace(/x\d+$/, '') ?? 'item', dist: round1(distance(pos, entity.pos)), pos: roundPos(entity.pos) }))
    .sort((a, b) => (a.dist ?? Infinity) - (b.dist ?? Infinity)).slice(0, 6);
  const hostiles = rawEntities.filter(entity => entity.type === 'hostile');
  const entities = rawEntities.filter(entity => entity.name !== 'item')
    .map(entity => ({
      name: entity.name,
      id: entity.id,
      dist: round1(distance(pos, entity.pos)),
      ...(Number.isFinite(entity.health) ? { hp: round1(entity.health) } : {}),
    }))
    .sort((a, b) => (a.dist ?? Infinity) - (b.dist ?? Infinity)).slice(0, 10);
  const relevantNames = new Set([
    ...(work?.blocks ?? []),
    ...(goal?.item ? [goal.item] : []),
  ]);
  const resources = (scan?.blocks ?? [])
    .map(block => ({
      name: block.name,
      pos: block.pos,
      dist: round1(distance(pos, block.pos)),
      reachability: block.reachability ?? 'unconfirmed',
      relevant: relevantNames.has(block.name) ? 0 : 1,
    }))
    .sort((a, b) => a.relevant - b.relevant || (a.dist ?? Infinity) - (b.dist ?? Infinity))
    .slice(0, 16)
    .map(({ relevant, ...rest }) => rest);

  const keyInventory = {};
  const prioritized = Object.entries(inventory)
    .filter(([, count]) => count > 0)
    .sort(([a, ca], [b, cb]) => {
      const score = item => (item === goal?.item ? 4 : TOOL_RE.test(item) ? 3 : FOOD_RE.test(item) ? 2 : BUILDING_RE.test(item) ? 1 : 0);
      return score(b) - score(a) || cb - ca;
    })
    .slice(0, 16);
  for (const [item, count] of prioritized) keyInventory[item] = count;

  const reserved = Object.fromEntries(Object.entries(world?.reservations ?? {}).filter(([, count]) => count > 0));
  const itemsForTools = pack?.items ?? world?.items ?? [];
  const statusTimestamp = world?.at ?? memState?.statusAt;
  const invTimestamp = memState?.inventoryAt ?? world?.at;

  return {
    module: 'task',
    goal: {
      final: ledger?.final?.key ?? 'unknown',
      active: goal?.key ?? ledger?.active?.key ?? 'none',
      method: goal?.method ?? 'none',
      phase: expedition?.phase ?? goal?.source ?? 'active',
      deficits: computeDeficits(goal, world, work, expedition),
      ...(plannerHint || goal?.hint ? { planner_hint: plannerHint ?? goal.hint } : {}),
    },
    facilities: formatFacilities(ledger, pos, status.dimension, currentAt),
    landmarks: formatLandmarks(ledger, memState, expedition, pos, status.dimension, currentAt),
    world: {
      scan_status: scan ? 'scanned' : (scanMeta ? 'cached' : 'unscanned'),
      scan_age_s: scanAgeS ?? 'unknown',
      scan_radius: scanMeta?.radius ?? (scan ? 48 : 'unknown'),
      truncated: scanMeta?.truncated ?? false,
      resources,
      entities,
      drops,
      hostiles_nearby: hostiles.length,
    },
    memory: {
      window_30s: memory ? memory.summarizeWindow(30000, currentAt) : null,
      window_90s: memory ? memory.summarizeWindow(90000, currentAt) : null,
      recent_attempts: (memState?.attempts ?? []).slice(-6).map(attempt => ({
        module: attempt.module ?? 'task',
        intent: attempt.intent,
        ...(attempt.target ? { target: attempt.target } : {}),
        outcome: attempt.outcome,
        ...(attempt.gained && Object.keys(attempt.gained).length ? { gained: attempt.gained } : {}),
        ...(attempt.interruption ? { interruption: attempt.interruption } : {}),
        age_s: round1((currentAt - attempt.endedAt) / 1000),
      })),
    },
    self: {
      dim,
      pos: roundPos(pos),
      hp: status.health ?? 'unknown',
      food: status.food ?? 'unknown',
      in_water: Boolean(status.in_water),
      oxygen: status.oxygen ?? 20,
      on_ground: Boolean(status.on_ground),
      tools: summarizeTools(itemsForTools),
      key_inventory: keyInventory,
      reserved,
      status_age_s: Number.isFinite(statusTimestamp) ? round1((currentAt - statusTimestamp) / 1000) : 'unknown',
      inventory_age_s: Number.isFinite(invTimestamp) ? round1((currentAt - invTimestamp) / 1000) : 'unknown',
    },
  };
}

/** Navigation-recovery context focused purely on local 3D geometry and recent nav failures. */
export function buildNavContext({ world, ledger, memory, objective = {}, localGeometry = {}, now = Date.now } = {}) {
  const currentAt = now();
  const memState = memory?.getState?.() ?? null;
  const status = world?.status ?? memState?.latestStatus ?? {};
  const inventory = world?.inventory ?? memState?.latestInventory ?? {};
  const pos = status.pos;
  const dest = objective.dest ?? null;
  const digTools = Object.keys(inventory).filter(name => /_(?:pickaxe|axe|shovel)$/.test(name) && inventory[name] > 0);
  const placeableBlocks = Object.fromEntries(
    Object.entries(inventory).filter(([name, count]) => count > 0 && BUILDING_RE.test(name)),
  );
  const lastSafe = localGeometry.last_safe_stand
    ?? (ledger?.safePositions?.length ? { pos: ledger.safePositions.at(-1), dist: round1(distance(pos, ledger.safePositions.at(-1))) } : null);

  return {
    module: 'nav',
    objective: {
      dest: roundPos(dest),
      dist: objective.dist !== undefined ? round1(objective.dist) : (dest && pos ? round1(distance(pos, dest)) : 'unknown'),
      bearing: objective.bearing ?? compassBearing(pos, dest),
      dy: objective.dy !== undefined ? round1(objective.dy) : (dest && pos ? round1(dest[1] - pos[1]) : 'unknown'),
      caller_intent: objective.caller_intent ?? 'navigate',
    },
    local_geometry: {
      cell: localGeometry.cell ?? (pos ? pos.map(Math.floor) : null),
      feet: localGeometry.feet ?? 'unknown',
      head: localGeometry.head ?? 'unknown',
      above_head: localGeometry.above_head ?? 'unknown',
      support_below: localGeometry.support_below ?? 'unknown',
      directions: localGeometry.directions ?? {},
      last_safe_stand: lastSafe,
    },
    recent_nav_failures: (memState?.navFailures ?? []).slice(-3).map(failure => ({
      mode: failure.mode,
      ...(failure.dest ? { dest: roundPos(failure.dest) } : {}),
      result: failure.result,
      ...(failure.reason ? { reason: failure.reason } : {}),
      ...(Number.isFinite(failure.movedM) ? { moved_m: round1(failure.movedM) } : {}),
      age_s: round1((currentAt - failure.at) / 1000),
    })),
    failed_targets: (memState?.navFailureCounts ?? [])
      .filter(entry => entry.count >= 2)
      .sort((left, right) => right.count - left.count)
      .slice(0, 4)
      .map(entry => ({ dest: entry.dest, count: entry.count, age_s: round1((currentAt - entry.lastAt) / 1000) })),
    self: {
      pos: roundPos(pos),
      vel: Array.isArray(status.vel) ? status.vel.map(v => Math.round(v * 100) / 100) : null,
      on_ground: Boolean(status.on_ground),
      in_water: Boolean(status.in_water),
      submerged: Boolean(status.submerged),
      oxygen: status.oxygen ?? 20,
      hp: status.health ?? 'unknown',
      dig_tools: digTools,
      placeable_blocks: placeableBlocks,
    },
  };
}

/** Combat-module context trimmed to immediate threats, cover, and combat gear. */
export function buildCombatContext({ state = {}, inventory = {}, reservations = {}, mobs = [], environment = {},
  currentMode = 'engaging', hurtAgoS = null, hurtSource = null } = {}) {
  const counts = normalizeCounts(inventory);
  const armorPieces = Object.keys(counts).filter(name => /_(?:helmet|chestplate|leggings|boots)$/.test(name) && counts[name] > 0).length;
  const weapon = WEAPON_ORDER.find(name => counts[name] > 0) ?? null;
  const foodItem = Object.keys(counts).find(name => FOOD_RE.test(name) && counts[name] > 0);
  const sealBlock = Object.keys(counts).find(name => BUILDING_RE.test(name) && (counts[name] - (reservations[name] ?? 0)) >= 2);
  const threats = [...mobs]
    .sort((a, b) => (a.name === 'creeper' ? 0 : 1) - (b.name === 'creeper' ? 0 : 1) || (a.dist ?? Infinity) - (b.dist ?? Infinity))
    .slice(0, 6)
    .map(mob => ({
      name: mob.name,
      id: mob.id,
      dist: round1(mob.dist),
      ...(Number.isFinite(mob.health) ? { hp: round1(mob.health) } : {}),
      los: mob.los ?? 'unknown',
      ranged: RANGED_MOBS.has(mob.name),
      ...(mob.approaching !== undefined ? { approaching: Boolean(mob.approaching) } : {}),
    }));

  return {
    module: 'combat',
    environment: {
      in_cave: Boolean(environment.in_cave),
      in_water: Boolean(state.in_water),
      ...(environment.ceiling_height !== undefined ? { ceiling_height: environment.ceiling_height } : {}),
      ...(environment.arrow_cover_step ? { arrow_cover_step: environment.arrow_cover_step } : {}),
      ...(environment.retreat_route ? { retreat_route: environment.retreat_route } : {}),
      ...(environment.can_seal_1x2_corridor ? { can_seal_1x2_corridor: environment.can_seal_1x2_corridor } : {}),
    },
    threats,
    self: {
      hp: state.health ?? 'unknown',
      food: state.food ?? 'unknown',
      hurt_ago_s: hurtAgoS !== null ? round1(hurtAgoS) : null,
      hurt_source: hurtSource ?? null,
      armor_pieces: armorPieces,
      weapon,
      has_shield: (counts.shield ?? 0) > 0,
      has_bow: (counts.bow ?? 0) > 0 && (counts.arrow ?? 0) > 0,
      food_ready: foodItem ? `${foodItem}:${counts[foodItem]}` : null,
      seal_blocks: sealBlock ? `${sealBlock}:${counts[sealBlock] - (reservations[sealBlock] ?? 0)}` : null,
      current_mode: currentMode,
    },
  };
}

function buildTrimmedTiers(context) {
  const tier0 = structuredClone(context);
  const trimmed1 = [];
  const tier1 = structuredClone(context);
  if (tier1.module === 'task') {
    if (tier1.world?.resources?.length > 6) {
      tier1.world.resources = tier1.world.resources.slice(0, 6);
      trimmed1.push('world.resources>6');
    }
    if (tier1.landmarks?.length > 3) {
      tier1.landmarks = tier1.landmarks.slice(0, 3);
      trimmed1.push('landmarks>3');
    }
    if (tier1.world?.entities?.length > 5) {
      tier1.world.entities = tier1.world.entities.slice(0, 5);
      trimmed1.push('world.entities>5');
    }
    if (tier1.memory?.recent_attempts?.length > 4) {
      tier1.memory.recent_attempts = tier1.memory.recent_attempts.slice(-4);
      trimmed1.push('memory.recent_attempts>4');
    }
  } else if (tier1.module === 'nav') {
    if (tier1.recent_nav_failures?.length > 2) {
      tier1.recent_nav_failures = tier1.recent_nav_failures.slice(-2);
      trimmed1.push('recent_nav_failures>2');
    }
  } else if (tier1.module === 'combat') {
    if (tier1.threats?.length > 4) {
      tier1.threats = tier1.threats.slice(0, 4);
      trimmed1.push('threats>4');
    }
  }

  const trimmed2 = [...trimmed1];
  const tier2 = structuredClone(tier1);
  if (tier2.module === 'task') {
    if (tier2.memory?.window_90s) {
      delete tier2.memory.window_90s;
      trimmed2.push('memory.window_90s');
    }
    if (tier2.memory?.recent_attempts?.length > 2) {
      tier2.memory.recent_attempts = tier2.memory.recent_attempts.slice(-2);
      trimmed2.push('memory.recent_attempts>2');
    }
    if (tier2.world?.resources?.length > 3) {
      tier2.world.resources = tier2.world.resources.slice(0, 3);
      trimmed2.push('world.resources>3');
    }
    if (tier2.world?.entities?.length > 3) {
      tier2.world.entities = tier2.world.entities.slice(0, 3);
      trimmed2.push('world.entities>3');
    }
    if (tier2.world?.drops?.length > 2) {
      tier2.world.drops = tier2.world.drops.slice(0, 2);
      trimmed2.push('world.drops>2');
    }
    if (tier2.landmarks?.length > 2) {
      tier2.landmarks = tier2.landmarks.slice(0, 2);
      trimmed2.push('landmarks>2');
    }
    const invEntries = Object.entries(tier2.self?.key_inventory ?? {});
    if (invEntries.length > 8) {
      tier2.self.key_inventory = Object.fromEntries(invEntries.slice(0, 8));
      trimmed2.push('self.key_inventory>8');
    }
  }

  const trimmed3 = [...trimmed2];
  const tier3 = structuredClone(tier2);
  if (tier3.module === 'task') {
    if (tier3.goal?.planner_hint) {
      delete tier3.goal.planner_hint;
      trimmed3.push('goal.planner_hint');
    }
    if (tier3.facilities?.length > 1) {
      const active = tier3.facilities.filter(facility => facility.state !== 'idle');
      tier3.facilities = (active.length ? active : tier3.facilities).slice(0, 1);
      trimmed3.push('facilities>1');
    }
    if (tier3.landmarks?.length > 1) {
      tier3.landmarks = tier3.landmarks.slice(0, 1);
      trimmed3.push('landmarks>1');
    }
    if (tier3.world?.resources?.length > 2) {
      tier3.world.resources = tier3.world.resources.slice(0, 2);
      trimmed3.push('world.resources>2');
    }
    if (tier3.world?.entities?.length > 1) {
      tier3.world.entities = tier3.world.entities.slice(0, 1);
      trimmed3.push('world.entities>1');
    }
    if (tier3.memory?.recent_attempts?.length) {
      tier3.memory.recent_attempts = [];
      trimmed3.push('memory.recent_attempts');
    }
    const invEntries = Object.entries(tier3.self?.key_inventory ?? {});
    if (invEntries.length > 5) {
      tier3.self.key_inventory = Object.fromEntries(invEntries.slice(0, 5));
      trimmed3.push('self.key_inventory>5');
    }
  } else if (tier3.module === 'nav') {
    if (tier3.recent_nav_failures?.length > 1) {
      tier3.recent_nav_failures = tier3.recent_nav_failures.slice(-1);
      trimmed3.push('recent_nav_failures>1');
    }
  } else if (tier3.module === 'combat') {
    if (tier3.threats?.length > 3) {
      tier3.threats = tier3.threats.slice(0, 3);
      trimmed3.push('threats>3');
    }
  }

  const candidates = [
    { context: tier0, trimmedFields: [] },
    { context: tier1, trimmedFields: trimmed1 },
    { context: tier2, trimmedFields: trimmed2 },
    { context: tier3, trimmedFields: trimmed3 },
  ];
  const unique = [];
  const seen = new Set();
  candidates.forEach((entry, tierIndex) => {
    const state = JSON.stringify(entry.context);
    if (seen.has(state)) return;
    seen.add(state);
    unique.push({ state, tierIndex, trimmedFields: entry.trimmedFields });
  });
  return unique;
}

const estimateTokens = body => Math.ceil(Buffer.byteLength(JSON.stringify(body), 'utf8') / 3);

/** Pack context under maxTokens using progressive trimming tiers and single-round batch token counting. */
export async function packContextForBudget({ context, questions, maxTokens = 3072, countTokens, signal, role = 'task' } = {}) {
  const tiers = buildTrimmedTiers(context);
  const requests = tiers.map(tier => ({ state: tier.state, questions }));
  let counts = null;
  if (typeof countTokens === 'function') {
    try {
      const response = await countTokens({ requests }, { signal, role });
      if (Array.isArray(response?.results) && response.results.length === requests.length
        && response.results.every(row => Number.isFinite(row?.input_tokens))) {
        counts = response.results.map(row => row.input_tokens);
      }
    } catch {
      counts = null;
    }
  }
  const tokenCounts = counts ?? requests.map(estimateTokens);
  for (let index = 0; index < requests.length; index++) {
    const inputTokens = tokenCounts[index];
    if (inputTokens <= maxTokens) {
      return {
        ok: true,
        body: requests[index],
        inputTokens,
        rawBytes: Buffer.byteLength(JSON.stringify(requests[index]), 'utf8'),
        tierIndex: tiers[index].tierIndex,
        trimmedFields: tiers[index].trimmedFields,
        countedBy: counts ? 'gateway' : 'estimate',
      };
    }
  }
  return {
    ok: false,
    reason: 'context_over_budget',
    inputTokens: tokenCounts.at(-1),
    maxTokens,
    trimmedFields: tiers.at(-1).trimmedFields,
    countedBy: counts ? 'gateway' : 'estimate',
  };
}
