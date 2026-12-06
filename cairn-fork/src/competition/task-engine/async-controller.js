import { setTimeout as pause } from 'node:timers/promises';
import { createAsyncPlanner, plannerMessages } from './async-planner.js';
import { callCompetitionAction, canClearNavigationBlock, canInteractFrom, createCompetitionActionBoundary, knownDryStand,
  knownSolidStand, navigationIdle, navigationReader, RETREAT_NAVIGATION, RETREAT_RADIUS, searchApiRoute } from './api-navigation.js';
import { clearHostiles, createTacticalTerrain, detectCombatThreat, safeToLeaveRecovery } from './tactical-combat.js';
import { aggregateInventory } from './facts.js';
import { selectTask } from './jev-task.js';
import { buildCombatContext, buildNavContext, buildTaskContext, createJevMemory } from './jev-context.js';
import { buildCombatCandidates, buildNavCandidates, buildTaskCandidates, selectJevAction } from './jev-policy.js';
import { availableMethods, caveReadiness, cellKey, createPlanLedger, distance, FOOD_SEARCH_RADIUS,
  goalSatisfied, isFoodGoal, isMinedItem,
  METHOD_RULES, opportunisticOreNeeds, ownsTool, parseGoal, stoneToolGate } from './plan-ledger.js';

import { inspectWork, makeAnchor, materialWork, orderPrerequisites, plannerWork, readyBoat, reconciledCraft,
  recordLandmarks, scanWork,
  taskCandidates, verifyGatherReachability, toolPreparation, preparationNeedsSurface, caveReader, caveFrontier, observedCaveSteps, surveyCave,
  observedSolidSteps,
  gatherAccessStands, CAVE_WALK, CAVE_DIG, surfaceGroundStand, columnRoofed, isHandCraft,
  NEARBY_TABLE_RADIUS } from './plan-work.js';
import { nextDemand } from './demand-graph.js';
import { buildingMaterial, CARDINAL, createSmartNavigation } from './smart-navigation.js';
import { canDigWaterCeiling, createPostureController, EDIBLE_ITEMS, findReachableShore, findWaterAirPocket,
  foodIn, observeHazard, survivalChoices } from './tactical-safety.js';
import { isBodyClear, isTraversalHazard, isWaterCell, standSurface } from './traversal-geometry.js';
import { captureRoute, createDropSite, DEATH_DROP_MAX_DISTANCE, DEATH_DROP_PICKUP, DEATH_DROP_ROUTE,
  DROP_SCAN_CAP, dropSiteDecision, estimateDropDistance, manhattan,
  missingGearItems, noteSiteOutcome, pickDropSite,
  planDeathDropRecovery, rankDropEntities, restoreDeathDrops, resumeDeferredSites, routeWaypoints,
  shouldDeferForPickaxe, siteExpired, snapshotDeathDrops, waypointKey } from './death-recovery.js';
import { createMainlineOperations } from './mainline-operations.js';
import { movementPulse } from './local-traversal.js';
import { BRANCH_DESCEND_LIMIT, BRANCH_LENGTH, BRANCH_MAIN_LIMIT, BRANCH_SPACING, BRANCH_STALL_EXHAUST, BRANCH_TORCH_EVERY,
  branchDescendLimit, branchTargetY, canReturnIronStep, coalOre, createIronExpedition, expeditionFood, expeditionIronNeeds,
  expeditionMealGoal, expeditionPickaxeUses, expeditionReservations, expeditionStanding, expeditionWood, ironCell, ironCenter,
  ironDirections, ironOre, ironSideSite, ironSlots, ironSupport, ironTierPickaxeUses, IRON_EXPEDITION_SUPPLIES,
  nextIronCaveStep, outdoorIronStand, pickaxeDurabilityKnown, proveIronBranchStep, proveIronStep, returnFood,
  snapshotIronExpedition, restoreIronExpedition, stableIronCut } from './iron-expedition.js';
import { cardinalToward, descendDirectionsToward, oreItemForBlock, pickNearbyLevelOreSighting, pickOreSighting }
  from './iron-sightings.js';
import { ACQUISITION_SOURCES, SMELTING_RULES } from './catalog.js';
import { claimCheckpointRequest, checkpointContract, writeCheckpoint, readCheckpoint, CHECKPOINT_KIND,
  snapshotExploration, restoreExploration } from './async-checkpoint.js';
import { createSectionCache } from './section-cache.js';

const terminalMove = new Set(['stalled', 'path_not_found', 'search_exhausted', 'deadline', 'missing_material']);
const rejectedStationSite = new Set(['occupied', 'no_support', 'blocked_by_self', 'protected_region', 'out_of_reach', 'place_failed']);
const SURFACE_NO_BRIDGE = Object.freeze({ edit: 'mine', place: true, bridge: false, shallow: true, swim: true, ascend: true, descend: true });
const WOOD_LOG_ITEM = /^(?:stripped_)?[a-z_]+_(?:log|stem)$/;
// A wood demand is species-agnostic in practice: the executor may gather any observed log and
// craft the matching planks. The graph names one species; these siblings feed materials/scan.
const WOOD_LOG_SOURCES = Object.freeze(Object.entries(ACQUISITION_SOURCES)
  .filter(([item]) => WOOD_LOG_ITEM.test(item) && !item.startsWith('stripped_'))
  .map(([item, sources]) => ({ item, block: sources[0]?.block }))
  .filter(entry => entry.block));
const SURFACE_AVOID_WATER = Object.freeze({ edit: 'mine', place: true, bridge: false, shallow: true, swim: false, ascend: true, descend: true });
// Canopy access must stay bounded: an unbounded route search over a tree spends the whole turn
// and still cannot reach a block that is six metres above the stand.
const ACCESS_NAV = Object.freeze({ ...SURFACE_AVOID_WATER, maxNodes: 64, maxRouteSteps: 6 });
const foodBody = item => ({ item, timeout: 2600 });
const FOOD_SOURCES = 'sweet_berries: break mature sweet_berry_bush (taiga); apple: oak/dark_oak leaves rarely drop it; '
  + 'melon_slice: break melon (jungle); meat: hunt cow/pig/sheep/chicken, cook when possible';
// Unknown biome has no berry bushes: the generic meat source leads unless a taiga biome or a
// mature bush observed by the scan proves berries exist.
const FOOD_GOAL_OPTIONS = Object.freeze([
  { goal: 'sweet_berries:2', methods: 'surface_gather, explore', berry: true },
  { goal: 'apple:1', methods: 'surface_gather' },
  { goal: 'beef:2', methods: 'hunt' },
  { goal: 'melon_slice:3', methods: 'surface_gather' },
]);
// A station action that names no route: exactly these ops run directly when nothing else is offered.
const LOCAL_FACILITY_OPS = new Set(['place', 'craft', 'load_furnace', 'check_furnace']);
const hungryForFood = status => (status.food ?? 20) <= 14 || ((status.health ?? 20) < 20 && (status.food ?? 20) <= 18);
// A ready station is already the next productive action: a food replan cannot finish before it.
export const shouldTriggerLowFood = ({ expedition, preparation, work, world } = {}) =>
  !expedition && !preparation && !work?.station && !foodIn(world) && hungryForFood(world?.status ?? {});
// Global stall watchdog: every main-loop iteration evaluates it before the night gate or any
// early continue, so local branch churn cannot bypass it.
export const WATCHDOG_L1_MS = 45000;
export const WATCHDOG_L2_MS = 105000;
export const WATCHDOG_L3_MS = 180000;
export const WATCHDOG_CELL_BLOCKS = 6;
export const WATCHDOG_CELL_WINDOW_MS = 180000;
export const WATCHDOG_CELL_CAPACITY = 32;
export const WATER_STALL_MS = 20000;
export const coarseWatchdogCell = pos => Array.isArray(pos) && pos.every(Number.isFinite)
  ? `${Math.floor(pos[0] / WATCHDOG_CELL_BLOCKS)},${Math.floor(pos[1] / WATCHDOG_CELL_BLOCKS)},${Math.floor(pos[2] / WATCHDOG_CELL_BLOCKS)}`
  : null;
// Only a furnace that is still burning before its own check time is legitimate waiting. A due
// check (checkAt <= now) and the reconcile_pending state are work the watchdog must time.
export function activeBurningBeforeCheckAt(facilities, items, at) {
  const wanted = new Set([...items ?? []].filter(Boolean));
  if (!wanted.size) return false;
  return [...(facilities?.values?.() ?? facilities ?? [])].some(facility => facility?.state === 'burning'
    && Number.isFinite(facility.checkAt) && facility.checkAt > at && wanted.has(facility.output));
}
export const watchdogPaused = ({ nightShelterHolding = false, status = null, lastStatusRefreshAt = -Infinity,
  nowMs = 0, waiting = false, facilities = null, items = [] } = {}) =>
  Boolean(nightShelterHolding && nightPhase(status) && nowMs - lastStatusRefreshAt < 10000)
  || Boolean(waiting && activeBurningBeforeCheckAt(facilities, items, nowMs));
const coordinates = ([x, y, z]) => ({ x, y, z });
const statusPoint = status => ({ ...coordinates(status.pos), dimension: status.dimension });
const codeOf = error => typeof error === 'string' ? error
  : String(error?.code ?? error?.message ?? 'unknown_error');
// Abort with a structured error: `AbortSignal.throwIfAborted()` rethrows the reason verbatim,
// and a bare string reason would make the outer catch classify the interruption as unknown.
export const interruptionError = reason => Object.assign(new Error('interrupted'), { code: 'interrupted', cause: reason });

// The competition server returns biome "" while a chunk is still resolving; never render an empty
// field into the planner prompt.
export const worldBiomeLabel = biome => biome || 'unknown biome';
export function interruptionDisposition({ aborted = false, finished = false, handoff: pending = false, code = null }) {
  if (aborted || finished) return 'stop';
  if (pending || ['interrupted', 'cancelled', 'operation_aborted'].includes(code)) return 'retry';
  return 'fatal';
}

// low_health escape_blocked: 1 s → 2 s → 4 s → 8 s. The flat 800 ms retry re-ran the full
// recovery fight every cycle and issued ~316 get_block/s in the 40 m night run.
export function lowHealthBackoffMs(blockedCount) {
  return Math.min(8000, 1000 * 2 ** Math.min(3, Math.max(0, blockedCount - 1)));
}

// Release a blocked low-health emergency only when the body has been safe for a while: no
// recent damage, no melee inside six blocks and no ranged mob with a clear line.
export function lowHealthShelterReady({ blockedCount, hurtAgoMs, closeMelee, exposedShooter }) {
  return blockedCount >= 2 && hurtAgoMs > 4000 && !closeMelee && !exposedShooter;
}

// The same navigation target repeatedly interrupted by low_health must be dropped: three
// interrupts inside 30 s count as a navigation failure. Returns true at the threshold.
export function noteNavigationInterrupt(entries, id, at, { windowMs = 30000, threshold = 3 } = {}) {
  const previous = entries.get(id);
  const window = previous && at - previous.firstAt <= windowMs ? previous : { count: 0, firstAt: at };
  window.count += 1;
  entries.set(id, window);
  if (window.count < threshold) return false;
  entries.delete(id);
  return true;
}

const rangedMobs = new Set(['skeleton', 'stray', 'bogged', 'witch', 'pillager']);

const normal = value => value.replace(/^minecraft:/, '');
const isDuskOrNight = tod => typeof tod === 'number' && tod >= 10500 && tod < 23000;
// Night is the shared window `10500`–`23000`. The reduced snapshot fallback (`!is_day`) only
// applies when the server omitted `time_of_day`; its 13000 flip is deliberately not the main gate.
export const nightPhase = status => (typeof status?.time_of_day === 'number'
  ? isDuskOrNight(status.time_of_day)
  : status?.is_day === false);
// Night audit counters survive a checkpoint restart so a split night still reports one story.
export function nightCounters(previous = {}) {
  return {
    startedAt: previous.startedAt ?? null,
    enteredAt: previous.enteredAt ?? null,
    surfaceActions: previous.surfaceActions ?? 0,
    rejectedUnknown: previous.rejectedUnknown ?? 0,
    entrySurfaceActions: previous.entrySurfaceActions ?? 0,
    emergencySurfaceActions: previous.emergencySurfaceActions ?? 0,
    lastTimeOfDay: previous.lastTimeOfDay ?? null,
  };
}

// Deep-branch admission: 320 combined iron-tier uses cover the round trip; 120 uses are enough
// for the descent and a few ore blocks. The earlier repair-material gate (3 ingots + 8 wood +
// a craftable spare) made every natural run spend 20-30 minutes stockpiling a second pickaxe
// and two 60-minute runs never reached the diamond layer: the spare demand replaced diamond:3
// as the demand root. A healthy pickaxe at >=120 uses now descends directly.
export function deepSupplyDecision({ uses = 0 } = {}) {
  if (uses >= 320) return { ready: true, descent: true, route: 'uses' };
  if (uses >= 120) return { ready: true, descent: true, route: 'repair', need: null };
  return { ready: false, descent: false, route: 'spare' };
}
// Underground corridor digging must not spend the iron pickaxe on ordinary stone: when a spare
// stone pickaxe is carried, hand it to /dig for the corridor blocks and keep the iron one for
// ore. Ores and obsidian never take the substitution.
const BRANCH_CORRIDOR_BLOCKS = new Set(['stone', 'deepslate', 'cobblestone', 'cobbled_deepslate', 'andesite',
  'diorite', 'granite', 'tuff', 'dripstone_block', 'calcite', 'smooth_basalt', 'basalt', 'blackstone',
  'netherrack']);
export function pickBranchCorridorTool(blockName, inventory) {
  const name = normal(String(blockName ?? ''));
  if (!name || /_ore$/.test(name) || name === 'obsidian') return undefined;
  if (!BRANCH_CORRIDOR_BLOCKS.has(name)) return undefined;
  return (inventory?.stone_pickaxe ?? 0) > 0 && (inventory?.iron_pickaxe ?? 0) > 0
    ? 'stone_pickaxe' : undefined;
}
// Only a completed search with no destination is a dead-end sample: the 2 s cooldown early
// return in exploreIron must never accumulate the escape counter.
export function noteIronIdle(state, { completedSearch = false } = {}) {
  if (!completedSearch) return state?.idleStreak ?? 0;
  state.idleStreak = (state.idleStreak ?? 0) + 1;
  return state.idleStreak;
}
export function ironDeadEndPending(state) {
  return Boolean(state && (state.escapeDeadEnd || (state.idleStreak ?? 0) >= 3));
}
// Watchdog L3 keeps the unexpired quarantine tables (branchBlocked / blockedDescendCells) and
// forces the next exploreIron turn into the dead-end escape instead of reopening the same hole.
export function resetExplorationForHardReset(exploration, pos, at = Date.now()) {
  if (!exploration) return null;
  const cell = ironCell(pos);
  const quarantined = (exploration.branchBlocked?.get(cell.join(',')) ?? 0) > at
    || (exploration.blockedDescendCells?.get(cell.join(',')) ?? 0) > at;
  const stuck = quarantined || (exploration.idleStreak ?? 0) > 0;
  exploration.idlePos = null;
  exploration.idleUntil = 0;
  exploration.idleStreak = 0;
  exploration.headingIndex = ((exploration.headingIndex ?? 0) + 1) % CARDINAL.length;
  if (stuck) exploration.escapeDeadEnd = true;
  return exploration;
}
// Surface-return progress is scoped to one return run: a new run starts its best height at the
// current body height, so a climb left over from an older (higher) run cannot mask the new one.
export function surfaceReturnStart(state, y) {
  state.active = true;
  state.bestY = y;
  state.stalls = 0;
  state.recentCells = [];
  return state;
}
export function surfaceReturnAdvance(state, y) {
  if (y > state.bestY + 0.5) {
    state.bestY = y;
    state.stalls = 0;
    return true;
  }
  state.stalls += 1;
  return state.stalls < 3;
}
// A descend edge that was geometrically proven and still failed stays closed for five minutes
// across adjacent branches: the next sighting must not retry the same from → to step.
export const descendEdgeKey = (from, to) => `${from.join(',')}>${to.join(',')}`;
export const descendEdgeActive = (edges, from, to, at) => (edges?.get(descendEdgeKey(from, to)) ?? 0) > at;
// A supply candidate must stay inside the round's fixed base radius. Candidates can each be
// inside 32 blocks of the previous step and still walk the round out of its original area;
// measuring from the base is what stops that drift.
export function supplyCandidateAllowed({ base = null, fallback, candidatePos, radius = 32 }) {
  if (!candidatePos) return true;
  return distance(candidatePos, base?.pos ?? fallback) <= radius;
}
const hasMeleeWeapon = inventory => Object.entries(inventory ?? {}).some(([name, count]) =>
  count > 0 && /_(?:sword|axe)$/.test(name));
const gridCell = ([x, y, z]) => [Math.floor(x), Math.round(y), Math.floor(z)];

// A sealed pocket may only be abandoned through a side ordinary navigation can actually open:
// skip the sealed doorway (solid here, open stand just outside) and accept a walkable stand or a
// diggable wall elsewhere.
export async function sealedExitAvailable(read, status, inventory) {
  const origin = gridCell(status.pos);
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const next = [origin[0] + dx, origin[1], origin[2] + dz];
    const beyond = [next[0] + dx, next[1], next[2] + dz];
    if (!await knownSolidStand(read, next) && await knownSolidStand(read, beyond)) continue;
    if (await knownSolidStand(read, next)) return true;
    if (await canClearNavigationBlock(read, next, 'mine', inventory)) return true;
  }
  return false;
}

// One release gate for every low-health exit: no clear-line melee, no close creeper, no exposed
// shooter, a quiet body, and (after a wall hole) a real non-entrance exit.
export async function lowHealthReleaseReady({ status, entities = [], sealed = false, blockedCount = 0,
  hurtAgoMs = Infinity, line = async () => 'unknown', shooterExposed = async () => false,
  exitAvailable = async () => false }) {
  const mobs = entities.filter(entity => entity.name !== 'arrow' && entity.pos);
  const gap = entity => distance(status.pos, entity.pos);
  if (mobs.some(entity => entity.name === 'creeper' && gap(entity) <= 4.5)) return false;
  for (const entity of mobs.filter(entity => !rangedMobs.has(entity.name) && gap(entity) <= 6)) {
    if (await line(status.pos, entity.pos, entity.name === 'spider' ? 0.5 : 1.5) === 'clear') return false;
  }
  if (await shooterExposed()) return false;
  if (hurtAgoMs <= 4000) return false;
  if (!sealed && blockedCount < 2) return false;
  if (sealed && !await exitAvailable()) return false;
  return true;
}
const standCenter = pos => gridCell(pos).map((value, axis) => value + (axis === 1 ? 0 : 0.5));
const sameStand = (left, right) => distance(left, right) < 0.45;
const horizDist = (a, b) => Math.hypot(a[0] - b[0], a[2] - b[2]);
const ironMilestones = ['raw_iron', 'iron_ingot', 'iron_pickaxe'];
const toolStone = new Set(['cobblestone', 'cobbled_deepslate', 'blackstone']);
const disconnectedErrors = new Set([
  'not_connected',
  'not_spawned',
  'not_ready',
  'wrong_server',
  'backend_unavailable',
  'unauthorized',
  'request_failed',
  'request_timeout',
  'gateway_request_failed',
]);
async function untilTurnEnds(work, signal) {
  if (signal.aborted) return { kind: 'interrupted' };
  let abort;
  const cancelled = new Promise(resolve => {
    abort = () => resolve({ kind: 'interrupted' });
    signal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([work, cancelled]); }
  finally { signal.removeEventListener('abort', abort); }
}
const uncertainAction = new Set(['cancelled', 'interrupted', 'reconcile_required', 'request_failed',
  'request_timeout', 'operation_aborted', 'dead', 'not_connected', 'gateway_request_failed']);

// A fight that ends without the bot being actionable must back off instead of being re-entered
// every guard tick while the backend is still spawning or reconnecting.
const combatUnavailable = new Set(['not_ready', 'state_unavailable', 'disconnected', 'not_alive', 'dead',
  'request_timeout', 'not_connected', 'gateway_request_failed']);
const SURVIVAL_DROP_ITEM = /^(?:.*_(?:pickaxe|sword|axe|shovel|hoe|helmet|chestplate|leggings|boots)|shield|bow|crossbow)$/;
// Missing snapshots keep legacy behavior; a known empty or junk-only drop (sand, rotten flesh)
// must not outrank the demand graph on every respawn.
export function hasSurvivalItem(items) {
  if (items == null) return true;
  return Object.entries(items).some(([item, count]) => count > 0 && SURVIVAL_DROP_ITEM.test(item));
}
export const METHOD_LOCK_MS = 30000;
export const COMMIT_THROTTLE_MS = 45000;
export const PERIODIC_IDLE_MS = 45000;

const asSet = value => value instanceof Set ? value : new Set(value ?? []);

// Only bag gains and equipment changes count as world progress. Movement (including a new
// region) must never refresh the gate: perpetual wandering would otherwise lock method changes
// and starve periodic reviews forever.
export function worldProgressed(previous, next) {
  const before = previous?.inventory ?? {};
  const after = next?.inventory ?? {};
  for (const [item, count] of Object.entries(after)) {
    if (count > (before[item] ?? 0)) return true;
  }
  const equippedBefore = asSet(previous?.equipped);
  const equippedAfter = asSet(next?.equipped);
  if (equippedAfter.size !== equippedBefore.size) return true;
  for (const item of equippedAfter) {
    if (!equippedBefore.has(item)) return true;
  }
  return false;
}

// Planner decision gate (pure): keep is always allowed; every other commit respects the
// per-goal throttle, and method changes additionally respect the progress lock.
export function shouldAllowPlannerDecision({ op, goalKey, method, now, lastWorldProgress,
  lastCommitAt, strategyCount = 0, jobRunning = false, recentFailures = [], waiting = false }) {
  if (op === 'keep') return { allow: true };
  if (waiting) return { allow: false, reason: 'wait_not_stalled' };
  if (now - (lastCommitAt ?? -Infinity) < COMMIT_THROTTLE_MS) return { allow: false, reason: 'commit_throttled' };
  if (op === 'switch_method') {
    if (strategyCount < 2) return { allow: false, reason: 'single_strategy' };
    if (jobRunning) return { allow: false, reason: 'job_running' };
    if (now - (lastWorldProgress ?? -Infinity) < METHOD_LOCK_MS && !recentFailures?.length) {
      return { allow: false, reason: 'method_locked' };
    }
  }
  return { allow: true };
}

function exploreDirectionsFor(goal, world, ledger, targetY = null) {
  const pos = world.status?.pos;
  if (!pos) return [];
  const [x, currentY, z] = pos.map(Math.floor);
  const dimension = world.status.dimension;
  const seen = point => ledger.visited.get(`${dimension}:${Math.floor(point[0] / 16)},${Math.floor(point[2] / 16)}`) ?? 0;
  return [
    ['north', 0, -1], ['east', 1, 0], ['south', 0, 1], ['west', -1, 0],
    ['northeast', 1, -1], ['southeast', 1, 1], ['southwest', -1, 1], ['northwest', -1, -1],
  ].map(([name, dx, dz]) => {
    const step = dx && dz ? 14 : 20;
    const y = Number.isFinite(targetY) ? targetY : currentY;
    const target = [x + dx * step + 0.5, y, z + dz * step + 0.5];
    return { name, pos: target, seenCount: seen(target), dist: distance(pos, target) };
  }).filter(entry => !ledger.blockedAnchor(dimension, 'explore', entry.pos))
    .sort((a, b) => a.seenCount - b.seenCount || a.dist - b.dist);
}

export async function runAsyncAchievementController({ client: api, task, scope, budget, signal, model, jev,
  jevActionPolicy = 'legacy', countMessages, truncateHint, now = Date.now, trace = () => {},
  directory = null, versions = null, checkpointIntervalMs = 300000, checkpointRestore = null }) {
  const actionPolicy = ['legacy', 'observe', 'active'].includes(jevActionPolicy) ? jevActionPolicy : 'legacy';
  let jevMemory = null;
  let getBlockCalls = 0, getBlockRemote = 0, getBlockCacheHits = 0, blockEpoch = 0;
  // Swim/wade entry checks re-probe the player's own block column on every
  // navigation retry (feet, head, ceiling, below). Cache only that column for
  // a short window; every other read stays fresh so world changes are visible.
  const BLOCK_CACHE_TTL_MS = 1000;
  const blockCache = new Map();
  const blockMutatingRoutes = new Set(['dig', 'place']);
  const invalidateBlocks = () => { blockEpoch++; blockCache.clear(); };
  let sectionCache = null;
  const client = { call(route, ...args) {
    if (route === 'get_block') {
      getBlockCalls++;
      const pos = args[0]?.pos;
      const own = world.status?.pos;
      if (Array.isArray(pos) && pos.length === 3 && pos.every(Number.isFinite)
        && own && pos[0] === Math.floor(own[0]) && pos[2] === Math.floor(own[2])) {
        const key = pos.join(',');
        const cached = blockCache.get(key);
        if (cached && cached.epoch === blockEpoch && now() - cached.at <= BLOCK_CACHE_TTL_MS) {
          getBlockCacheHits++;
          return cached.promise;
        }
        if (blockCache.size >= 64) blockCache.clear();
        const promise = Promise.resolve().then(() => { getBlockRemote++; return api.call(route, ...args); });
        const record = { epoch: blockEpoch, at: now(), promise };
        promise.catch(() => { if (blockCache.get(key) === record) blockCache.delete(key); });
        blockCache.set(key, record);
        return promise;
      }
    }
    if (blockMutatingRoutes.has(route)) sectionCache?.invalidateBody(args[0]);
    if (route === 'get_block') getBlockRemote++;
    const result = api.call(route, ...args);
    if (!blockMutatingRoutes.has(route)) return result;
    return Promise.resolve(result).then(value => {
      invalidateBlocks();
      sectionCache?.invalidateBody(args[0]);
      return value;
    }, error => {
      invalidateBlocks();
      sectionCache?.invalidateBody(args[0]);
      throw error;
    });
  } };
  // Narrow /get_section batch reads: bound to the observation client so fallbacks share the
  // logical/remote counters; dimension changes and respawns reset every cached section.
  sectionCache = createSectionCache({ now, signal,
    dimension: () => world.status?.dimension ?? 'overworld',
    call: (route, body, options) => client.call(route, body, options) });
  // Roof/water/ray scans accept buried `occluded` markers; true-name reads (dig safety, stand
  // proof, route verification) keep the single-block fallback.
  const scanReader = (observeSignal, limit, { allowOccluded = false } = {}) =>
    caveReader(client, observeSignal, limit, { sectionCache, allowOccluded });
  const scanBlock = pos => sectionCache.read(pos, { signal });
  const scanOccludedBlock = pos => sectionCache.read(pos, { signal, allowOccluded: true });
  const pathFailures = new Map();
  // The budget is paused while the gateway session is down: a disconnect must not eat the
  // task's 60 minutes. `budget` is mutated so the worker can re-arm its own abort timer.
  let deadlineAt = Math.min(budget.deadlineAt, budget.runDeadlineAt ?? Infinity);
  let disconnectedSince = null;
  let lastSessionReconnectAt = -Infinity;
  // A flapping session answers `status` between failed reconnects. Ending the pause on the first
  // ready status under-counted the outage fivefold (38 timeouts, 3.3 min credited), so the pause
  // now runs until a reconnect actually succeeds.
  let sessionRepairPending = false;
  let reconnectBackoffMs = 1000;
  const pauseBudget = ms => {
    if (!(ms > 0) || !Number.isFinite(ms)) return 0;
    deadlineAt += ms;
    if (Number.isFinite(budget.deadlineAt)) budget.deadlineAt += ms;
    if (Number.isFinite(budget.runDeadlineAt)) budget.runDeadlineAt += ms;
    return ms;
  };
  const noteDisconnected = () => { disconnectedSince ??= now(); };
  const noteReconnected = () => {
    if (disconnectedSince === null || sessionRepairPending) return;
    const paused = pauseBudget(now() - disconnectedSince);
    disconnectedSince = null;
    journal('budget_paused', { pausedMs: paused, deadlineAt });
  };
  // Re-establish the gateway session instead of only polling a dead one: `connect` is what
  // CompetitionClient.waitReady() uses, and the controller never called it.
  async function reconnectSession(observeSignal) {
    if (now() - lastSessionReconnectAt < reconnectBackoffMs) return false;
    lastSessionReconnectAt = now();
    noteDisconnected();
    try {
      await client.call('connect', {}, { signal: observeSignal, timeoutMs: 3000 });
      sessionRepairPending = false;
      reconnectBackoffMs = 1000;
      journal('session_reconnect', { ok: true });
      return true;
    } catch (error) {
      sessionRepairPending = true;
      reconnectBackoffMs = Math.min(8000, reconnectBackoffMs * 2);
      journal('session_reconnect', { ok: false, code: codeOf(error), backoffMs: reconnectBackoffMs });
      return false;
    }
  }
  const finalGoal = task.finalGoal ?? (task.target ? `${normal(task.target.item)}:${task.target.quantity}` : task.goal.id);
  const contract = checkpointContract({ task, finalGoal, versions });
  let saved = directory ? readCheckpoint(directory) : null;
  // A saved pair may come from an older commit. The caller must opt in and supply the code label
  // that produced the saved contract; the shape (goal, stages, target, requirements) still has to
  // match exactly, so an old ledger can never drive a different task.
  let restoredFrom = null;
  if (saved && saved.contract !== contract) {
    const expected = checkpointRestore?.expectedCode ?? null;
    const legacy = expected ? checkpointContract({ task, finalGoal, versions: { ...versions, code: expected } }) : null;
    if (checkpointRestore?.allowGoalChange === true) {
      // Continuing the same world with a NEW objective (e.g. a diamond-pickaxe save now runs the
      // boots/obsidian kit): keep the world, items and drops, but start a fresh goal ledger.
      restoredFrom = { code: expected, commit: checkpointRestore?.commit ?? null,
        sequence: checkpointRestore?.sequence ?? null, consumedMs: saved.consumedMs ?? null,
        goalChange: { from: saved.ledger?.finalKey ?? null, to: finalGoal } };
      saved = { schema: 1, kind: CHECKPOINT_KIND, contract, consumedMs: saved.consumedMs,
        world: saved.world, deathDrops: saved.deathDrops, night: saved.night };
    } else {
      if (!legacy || saved.contract !== legacy) throw new Error('checkpoint_contract_mismatch');
      restoredFrom = { code: expected, commit: checkpointRestore?.commit ?? null,
        sequence: checkpointRestore?.sequence ?? null, consumedMs: saved.consumedMs ?? null };
    }
  }
  let expedition = finalGoal === 'kit:iron_expedition'
    ? (saved?.expedition ? restoreIronExpedition(saved.expedition) : createIronExpedition()) : null;
  const requiresCraft = task.goal.completion?.conditions?.some(condition => condition.eventType === 'crafted');
  const smelted = task.requirements?.smeltedThisRun;
  const history = saved?.history ?? { crafted: {}, smelted: {} };
  const world = { status: null, inventory: {}, advancements: new Set(), equipped: new Set(), reservations: {}, at: now() };
  // Station access failures are counted per physical facility (dimension + type + block
  // coordinates), not per recipe: a furnace and a crafting table at the same block share
  // neither the counter nor the cooldown. The cooldown itself lives in the ledger anchor
  // table so plan-work filters the same entry the controller writes.
  const stationFailures = new Map();
  // Set when this run placed a crafting table; the next successful craft with an empty bag slot
  // breaks the nearest placed table back into the inventory. Kept outside `exploration`, which
  // is null for every surface craft.
  let placedTablePending = false;
  // A walk that fails while placing support blocks is still an access failure: the live run
  // retried a remembered table at 66,73,-100 once per second with place_failed.
  const stationAccessFailures = new Set(['path_not_found', 'search_exhausted', 'stalled', 'deadline',
    'place_failed']);
  const stationFacilityType = candidate => candidate?.op === 'craft' ? 'crafting_table'
    : candidate?.op === 'place' ? (candidate.item ?? candidate.type ?? 'crafting_table')
      : candidate?.type ?? 'furnace';
  const stationFailureKey = candidate => candidate?.pos
    ? `${candidate.dimension ?? world.status.dimension}:${stationFacilityType(candidate)}:${candidate.pos.map(Math.floor).join(',')}`
    : null;
  // One access failure per physical facility: an alternating furnace/pickaxe demand must not
  // earn each recipe its own three attempts against the same unreachable block.
  function noteStationAccessFailure(candidate, failure) {
    if (!candidate?.pos || !stationAccessFailures.has(failure)) return false;
    const key = stationFailureKey(candidate);
    if (!key) return false;
    const fails = (stationFailures.get(key) ?? 0) + 1;
    // A furnace that cannot be walked to twice is a bad site: seed 1 spent six furnace
    // search_exhausted failures on two neighbouring blocks before the third strike each.
    const strikes = /furnace$/.test(stationFacilityType(candidate)) ? 2 : 3;
    if (fails < strikes) {
      stationFailures.set(key, fails);
      if (stationFailures.size > 128) stationFailures.delete(stationFailures.keys().next().value);
      return false;
    }
    stationFailures.delete(key);
    const dimension = candidate.dimension ?? world.status.dimension;
    const type = stationFacilityType(candidate);
    ledger.blockAnchor(dimension, type, candidate.pos, 180000);
    journal('station_blocked', { candidate: candidate.id, facility: key, type, pos: candidate.pos,
      failures: fails, ttlMs: 180000 });
    return true;
  }
  if (expedition) world.ironFacilityAllowed = pos => localIronFacility({ pos, dimension: world.status.dimension });
  if (saved?.world) world.ironExplorationExhausted = Boolean(saved.world.ironExplorationExhausted);
  // Durability-bearing stacks must survive the restore, or every carried pickaxe reads as spent.
  if (Array.isArray(saved?.world?.items)) world.items = structuredClone(saved.world.items);
  jevMemory = actionPolicy !== 'legacy' ? createJevMemory({ now, snapshot: saved?.jevMemory }) : null;
  const ledger = createPlanLedger({ finalGoal, mode: task.mode, stages: task.stages, now, snapshot: saved?.ledger,
    isFinalSatisfied: (goal, view) => goalSatisfied(goal, view)
      && (!expedition || expedition.returned === true)
      && (!requiresCraft || goal.kind !== 'item' || (history.crafted[goal.item] ?? 0) >= goal.quantity)
      && (!smelted || (history.smelted[smelted.item] ?? 0) >= smelted.count) });
  // A kit/mainline objective is gated only by the pickaxe tier (see stoneToolGate).
  world.kitGoal = ledger.final?.kind !== 'item';
  let attempts = saved?.attempts ?? 0;
  let scan = null;
  let anchor = null;
  let handoff = null;
  let tacticalTurn = null;
  let stopWork = null;
  let routePoint;
  let resourceMob;
  let postureReset = false;
  let resumeNeeded = false;
  let lastGuard = null;
  let nextRecoveryAt = -Infinity;
  let lowHealthSheltered = false;
  let lowHealthGraceUntil = 0;
  // The low-health escape cycle and the same-target ping-pong are bounded here: a flat 800 ms
  // retry flooded get_block (~316 req/s) and a nav target re-entered four seconds after every
  // retreat was retried 24 times in the 40 m night run.
  const navInterrupts = new Map();
  const navInterruptBlocked = new Map();
  let failedSupply = null;
  let preparation;
  let prepareWorkbenchForMining = false;
  let gateReleased = false;
  let exploration = restoreExploration(saved?.exploration ?? null);
  // A restored branch keeps its cuts and path, but its stall clock came from the previous
  // process: without a fresh window the resumed y=-44 branch closed as `stalled` 0.4 s later.
  if (exploration?.branch) {
    exploration.branch.lastAdvanceAt = now();
    exploration.branch.lastBlocked = 0;
    exploration.branch.displacedSince = null;
  }
  // Stable per-dimension surface reference, recorded from an open (not roofed) column. The
  // fishbone branch exit used to overwrite the exploration surface, which made every later gate
  // compare against the exit y.
  let ground = null;
  let anchorTriedAt = -Infinity;
  let anchorOffset = 0;
  let ironWorkKey;
  let verifiedStand;
  let nextCombatAt = -Infinity;
  let threatAt;
  let explorationInterrupted = false;
  const milestones = new Set(saved?.milestones ?? []);
  let nextAction = 0;
  let nextEvent = 0;
  const journal = (event, data) => trace(event, { seq: ++nextEvent, monotonicMs: performance.now(), ...data });
  if (restoredFrom) journal('checkpoint_restored', { restoredFrom, consumedMs: saved?.consumedMs ?? null });
  let ordinaryTurn = null;
  let cachedScanAt = -Infinity;
  let oreScanKey = null;
  let rareOreScanKey = null;
  let nextOreRetryAt = 0;
  let nextRareOreRetryAt = 0;
  let lastPeriodic = now();
  let lastPlanCommit = -Infinity;
  let canopyAnchorPos = null;
  let canopyStallCount = 0;
  let lastMilestonePoll = -Infinity;
  // A "replan" selection clears the attempted set, so the same menu is re-offered and the same
  // policy choice repeats: the third run spent from 28 min to the end selecting replan twice a
  // second while a skeleton shot it. Keep replanning to a sparse retry, not a loop.
  let lastReplanAt = -Infinity;
  // No measured progress yet: the lock protects observed progress, not startup method choice.
  let lastWorldProgress = -Infinity;
  let progressBaseline = null;
  let focusedDemand = null;
  // Global watchdog clock. Progress is a new coarse cell, a demand-item high-water mark, a
  // completed/pushed subgoal, or new facilities/milestones; ping-pong and repeated
  // consume-refill cycles never refresh it.
  const watchdog = {
    lastProgressAt: now(),
    recentCells: new Map(),
    demandKey: null,
    demandHighWater: new Map(),
    facilityCount: 0,
    milestoneCount: milestones.size,
    levelTriggered: 0,
    lastStatusRefreshAt: -Infinity,
    nightShelterHolding: false,
    lastWorkWaiting: false,
    skipJevReplanOnce: false,
  };
  let statusReadSeq = 0;
  let statusAppliedSeq = 0;
  let waterEpisode = null;
  let foodSubgoalKey = null;
  let foodSubgoalSince = 0;

  function strategySummary(strategy) {
    if (!strategy) return null;
    if (strategy.kind === 'pickup') return { kind: 'pickup', siteId: strategy.site?.id, pos: strategy.site?.pos };
    if (strategy.kind === 'station') return { kind: 'station', op: strategy.station?.op,
      item: strategy.station?.item ?? strategy.station?.type, pos: strategy.station?.pos };
    return strategy;
  }
  function planState(demand = focusedDemand) {
    return {
      root: ledger.final?.key ?? null,
      active: ledger.active?.key ?? null,
      path: (demand?.path ?? []).slice(-8),
      strategy: strategySummary(demand?.strategy),
      progressMs: Number.isFinite(lastWorldProgress) ? now() - lastWorldProgress : null,
      blockers: demand?.strategy?.kind === 'blocked' ? demand.strategy.missing : [],
    };
  }
  // Food goal order is evidence-based: berries only lead in a taiga or when a mature bush was
  // actually observed. Cooled-down goals are never offered again before the cooldown lapses.
  function foodGoalOptions(snapshot) {
    const biome = String(snapshot?.status?.biome ?? '').toLowerCase();
    const berrySeen = (scan?.blocks ?? []).some(block => block.name === 'sweet_berry_bush'
      && Number(block.properties?.age ?? 0) >= 2);
    const preferred = biome.includes('taiga') || berrySeen;
    return FOOD_GOAL_OPTIONS
      .filter(option => !ledger.isSubgoalCooledDown(parseGoal(option.goal), world))
      .toSorted((left, right) => preferred ? 0 : Number(Boolean(left.berry)) - Number(Boolean(right.berry)));
  }
  let lastExploreTraceKey = null;
  let lastTorch = -Infinity;
  let latestEvent = 0;
  let guardEvent = 0;
  let hurtAt = -Infinity;
  let waterRecovery = null;
  let inWallSeenAt = -Infinity;
  let waterRecoveryCooldownUntil = 0;
  let exploreExhaustedRounds = saved?.world?.exploreExhaustedRounds ?? 0;
  let exploreOrigin = saved?.world?.exploreOrigin ?? null;
  let strandedCell = null;
  let strandedPathFails = 0;
  let skipIronWait = false;
  let dead = false;
  let pendingDeath = false;
  let disconnected = false;
  let terminal = null;
  let fatal = null;
  let dropSites = restoreDeathDrops(saved?.deathDrops);
  let deathDrops = null;
  let pendingDeathInventory = null;
  const dropSiteExclude = new Map();
  let nextDropId = dropSites.reduce((max, site) => Math.max(max, site.id ?? 0), 0) + 1;
  const dugCells = [];
  let lastAliveDimension = null;
  let lastDeathRequestT = null;
  let lastDeathRequestAt = -Infinity;
  const reopen = new Map();
  const pickupRetries = new Map();
  const stationSiteRetries = new Map();
  // Night: the shared 10500–23000 window. Counters go to night_activity_summary at dusk, shelter
  // entry, dawn and termination, and survive checkpoints so a resumed night reports one summary.
  let nightStats = nightCounters(saved?.night);
  let lastNightPhase = null;
  let nightUnderground = false;
  let nightShelterRetryAt = 0;
  let nightShelter = null;
  let pendingPitExit = null;
  let nightUnknownStep = false;
  const nightDropSkip = new Map();
  // A night underground turn with no actionable station or material idles in place instead of
  // re-planning the same filtered surface facility every tick. The same window is shared with
  // the surface-preparation hold: whichever branch starts it first sets the clock, target
  // aliases keep the start, and after 45 s the supply turn is released so the demand graph can
  // pick an underground step.
  let nightUndergroundHold = null;
  // Released supply windows per target: three in a row means the target cannot be satisfied
  // underground tonight, so the hold is abandoned instead of cycling until dawn.
  let nightHoldCycles = new Map();
  const nightHoldAbandoned = new Set();
  const NIGHT_SUPPLY_WINDOW_MS = 45000;
  function nightSupplyHold(reason, target = null) {
    nightUndergroundHold ??= { since: now(), target, reason, released: false, reasons: new Set() };
    nightUndergroundHold.target = target ?? nightUndergroundHold.target;
    nightUndergroundHold.reason = reason;
    return nightUndergroundHold;
  }
  const nightSupplyExpired = hold => Boolean(hold?.released
    || (hold && now() - hold.since >= NIGHT_SUPPLY_WINDOW_MS));
  // Cells the night walker proved surface this night. They feed `allowed` so the next search
  // plans the underground detour instead of retrying the same open cell.
  const nightSurfaceCells = new Map();
  // Rejected surface candidates are memoized for the night: re-reading and re-journaling the
  // same unroofed log every turn produced 18k rejections in one 8-minute freeze.
  const nightSurfaceRejected = new Set();
  // Supply rounds keep one fixed base (confirmed entrance/work point) instead of letting every
  // local 32-block candidate advance the search a little further from the start.
  let supplyBase = null;
  // returnToSurface used to accept any 0.25-cell nudge as progress and ping-ponged between two
  // adjacent cells for 45 minutes. Track the best height, the cells already visited, and a stall
  // cooldown so a run that never climbs hands control back to the main loop.
  const surfaceReturnState = { active: false, bestY: -Infinity, stalls: 0, cooldownUntil: 0, recentCells: [] };
  function resetSurfaceReturnState() {
    surfaceReturnState.active = false;
    surfaceReturnState.bestY = -Infinity;
    surfaceReturnState.stalls = 0;
    surfaceReturnState.cooldownUntil = 0;
    surfaceReturnState.recentCells = [];
  }
  function recordSurfaceCell(pos) {
    const cell = gridCell(pos).join(',');
    if (surfaceReturnState.recentCells.at(-1) !== cell) surfaceReturnState.recentCells.push(cell);
    while (surfaceReturnState.recentCells.length > 4) surfaceReturnState.recentCells.shift();
  }
  // A stand/anchor move only counts when it truly arrived, gained 0.75 blocks of height, or
  // displaced at least two blocks into a cell outside the recent ping-pong.
  function madeSurfaceProgress(from, to, outcome, recentCells) {
    if (outcome?.status === 'arrived') return true;
    if (to[1] >= from[1] + 0.75) return true;
    return distance(from, to) >= 2 && !recentCells.includes(gridCell(to).join(','));
  }
  // A failed hand craft is an inventory problem, not a place to blacklist: retry it after a
  // short cooldown so one transient rejection cannot stall sticks -> pickaxe forever.
  const handCraftCooldown = new Map();
  const planCommits = new Map();
  const seenResources = new Set();
  const posture = createPostureController(client);
  const actionScope = `resource-controller:${JSON.stringify([scope.worldId, scope.sessionId, scope.runId])}`;
  const effectKey = (kind, target, dimension = world.status.dimension) => JSON.stringify([kind, dimension, target]);
  const workFor = goal => {
    const work = inspectWork(goal, world, ledger, { smeltRequirement: smelted && goal.key === ledger.final.key && {
      item: smelted.item, remaining: smelted.count - (history.smelted[smelted.item] ?? 0),
    } });
    if (goal && !work.landmark) work.needs.push(...mainline.needs(goal));
    if (goal && WOOD_LOG_ITEM.test(goal.item ?? '') && !work.alternatives?.length) {
      work.alternatives = WOOD_LOG_SOURCES.filter(entry => entry.item !== goal.item)
        .map(entry => [`${entry.item}:${goal.quantity}`]);
    }
    return work;
  };

  async function refresh(observeSignal = signal) {
    const canReconcile = !boundary.actionInFlight;
    const statusSeq = ++statusReadSeq;
    let status, pack, events;
    try {
      [status, pack, events] = await Promise.all([
        client.call('status', undefined, { signal: observeSignal, timeoutMs: 2000 }),
        client.call('inventory', undefined, { signal: observeSignal, timeoutMs: 2000 }),
        client.call('events', { since: latestEvent, limit: 100 }, { signal: observeSignal, timeoutMs: 2000 }),
      ]);
    } catch (error) {
      if (observeSignal?.aborted || signal?.aborted) throw error;
      if (!disconnectedErrors.has(codeOf(error))) throw error;
      noteDisconnected();
      if (!disconnected) {
        disconnected = true;
        requestHandoff({ kind: 'lifecycle', reason: 'disconnected', priority: 3 });
      }
      await reconnectSession(observeSignal);
      return;
    }
    observeSignal?.throwIfAborted();
    // A slower status read must never overwrite the fresher one that already applied (the
    // daybreak refresh could otherwise be replaced by an in-flight night response).
    if (statusSeq < statusAppliedSeq) return;
    statusAppliedSeq = statusSeq;
    const previous = world.status;
    const previousWorld = { inventory: world.inventory, equipped: world.equipped };
    const inventory = aggregateInventory(pack);
    const gained = ledger.active?.kind === 'item' && inventory[ledger.active.item] > (world.inventory[ledger.active.item] ?? 0);
    const dimensionChanged = previous && status.dimension && previous.dimension
      && status.dimension !== previous.dimension;
    const equipment = [...Object.values(pack.armor ?? {}), pack.offhand].filter(Boolean);
    world.equipped = new Set(equipment.map(item => item.name));
    for (const stack of equipment) inventory[stack.name] = (inventory[stack.name] ?? 0) + stack.count;
    Object.assign(world, { status, inventory, items: pack.items ?? [], pack, at: now(), events: events.events ?? [] });
    watchdog.lastStatusRefreshAt = world.at;
    if (progressBaseline && worldProgressed(progressBaseline, world)) lastWorldProgress = world.at;
    progressBaseline = { inventory: world.inventory, equipped: world.equipped };
    const deathSeen = events.events?.some(event => event.type === 'death') ?? false;
    if (deathSeen) {
      pendingDeathInventory ??= { ...previousWorld.inventory };
      pendingDeath = true;
    } else if (status.alive && status.ready && status.dimension) lastAliveDimension = normal(status.dimension);
    jevMemory?.recordSnapshot({ status, inventory, pack, at: world.at });
    for (const item of ironMilestones) {
      if (inventory[item] > 0 && !milestones.has(item)) {
        milestones.add(item);
        journal('iron_milestone', { item, count: inventory[item], elapsedMs: now() - startedAt });
      }
    }
    latestEvent = events.last_seq ?? latestEvent;
    if (!status.pos || !status.alive) return;
    ledger.syncSafetyDimension(status.dimension);
    if (status.on_ground && !status.in_water && !status.in_vehicle && canReconcile) {
      const point = standCenter(status.pos);
      if (verifiedStand?.dimension !== status.dimension || !sameStand(verifiedStand?.pos, point)) {
        const { read } = scanReader(observeSignal, 3);
        if (await knownDryStand(read, gridCell(status.pos))) noteStand(status);
      }
      // Record the ground anchor the first time the session stands in an open column. Inside a
      // cave the probe is skipped, so a cave floor can never become the surface reference.
      const anchor = groundAnchor();
      if (!anchor) {
        if (now() - anchorTriedAt >= 30000) await ensureGroundAnchor(observeSignal);
      } else if (distance(status.pos, anchor) > 96) {
        const { read } = scanReader(observeSignal, 12);
        if (!await columnRoofed(read, status.pos, { depth: 8 })) {
          ground = null;
          anchorTriedAt = -Infinity;
        }
      }
    }
    if (canReconcile) await boundary.reconcilePrimitives({ status, inventory });
    const newRegion = ledger.recordPosition(status.dimension, status.pos);
    if (gained || newRegion && ledger.active?.method === 'explore') {
      ledger.progress();
      reopen.clear();
    }
    if (dimensionChanged) {
      invalidateBlocks();
      sectionCache?.reset();
      jevMemory?.noteLifecycle('dimension_changed', { dimension: status.dimension, at: world.at });
      prepareWorkbenchForMining = false;
      scan = null;
      rareOreScanKey = null;
      nextOreRetryAt = 0;
      nextRareOreRetryAt = 0;
      anchor = null;
      world.cave = null;
      world.ironExplorationExhausted = false;
      exploration = null;
      nightShelter = null;
      nightSurfaceCells.clear();
      nightSurfaceRejected.clear();
      supplyBase = null;
      waterRecovery = null;
      waterRecoveryCooldownUntil = 0;
      waterEpisode = null;
      pendingPitExit = null;
      exploreExhaustedRounds = 0;
      exploreOrigin = null;
      strandedCell = null;
      strandedPathFails = 0;
      if (expedition) expedition = createIronExpedition();
      gateReleased = false;
      triggerPlan('dimension_changed', { cooldownMs: 3000, invalidate: true });
      postureReset = true;
    }
    const milestoneIds = ledger.milestoneIds;
    if (milestoneIds.length && (ledger.active?.kind === 'milestone' || now() - lastMilestonePoll >= 5000)) {
      lastMilestonePoll = now();
      const result = await client.call('advancements', { ids: milestoneIds, status: 'completed' },
        { signal: observeSignal, timeoutMs: 2000 }).catch(() => null);
      for (const advancement of result?.advancements ?? []) world.advancements.add(advancement.id);
    }
    if (ledger.emergency || handoff || tacticalTurn) return;
    if (expedition) {
      if (goalSatisfied(ledger.final, world)) {
        const { read } = caveReader(client, observeSignal, 28);
        if (!expedition.entry) await expedition.recordEntrance(status, read);
        if (!expedition.returned && expedition.atEntrance(status) && await outdoorIronStand(read, expedition.entry.pos)) {
          expedition.returned = true;
          journal('iron_expedition_returned', { entry: expedition.entry.pos, pos: status.pos,
            dimension: status.dimension, inventory: { ...inventory }, equipped: [...world.equipped] });
        }
      }
      if (ledger.observe(world)) watchdogNoteProgress('expedition_subgoal');
      return;
    }
    if (!checkToolGate().released) return;
    const supply = ledger.active?.source === 'navigation' && ledger.active.key;
    if (ledger.observe(world)) {
      watchdogNoteProgress('subgoal_completed');
      if (!ledger.done) {
        if (supply) journal('navigation_supply_completed', { goal: supply, resumed: ledger.active.key });
        else if (!task.initialMethod) triggerPlan('subgoal_completed');
      }
    }
  }

  const boundary = createCompetitionActionBoundary(client, { laneKey: actionScope, now });
  let startedAt = now() - (saved?.consumedMs ?? 0);
  let lastCheckpointAt = -Infinity;
  const buildCheckpoint = () => ({ schema: 1, kind: CHECKPOINT_KIND, contract, savedAt: now(),
    consumedMs: now() - startedAt, attempts, modelCalls: model?.modelCalls ?? 0,
    ledger: ledger.snapshot(), expedition: expedition ? snapshotIronExpedition(expedition) : null,
    history, milestones: [...milestones],
    deathDrops: snapshotDeathDrops(dropSites),
    night: { ...nightStats },
    exploration: snapshotExploration(exploration),
    world: { ironExplorationExhausted: Boolean(world.ironExplorationExhausted), exploreExhaustedRounds, exploreOrigin,
      // Item stacks carry durability: without them a restored iron pickaxe looks fully used and
      // the spare-pickaxe demand hijacks the diamond root seconds after the restore.
      items: structuredClone(world.items ?? []) },
    jevMemory: jevMemory?.snapshot() ?? null });

  // 站点生命周期事件必须立刻落盘：死亡发生在 handoff 中，周期写盘条件此时不成立。
  function persistDropSites() {
    if (!directory) return;
    writeCheckpoint(directory, buildCheckpoint());
    lastCheckpointAt = now();
  }

  // f13fe302: the periodic write lived at the loop bottom, but every active branch
  // (explore, retreat, gather, interaction, mining, replan) `continue`s before it,
  // so 45 minutes produced zero checkpoints. Run it at the loop top and honour an
  // external checkpoint.request marker from the harness.
  function maybeWriteCheckpoint() {
    if (!directory || boundary.actionInFlight || planner.busy || handoff) return false;
    const requested = claimCheckpointRequest(directory);
    if (!requested && now() - lastCheckpointAt < checkpointIntervalMs) return false;
    writeCheckpoint(directory, buildCheckpoint());
    lastCheckpointAt = now();
    return true;
  }
  if (saved) trace('checkpoint_restored', { consumedMs: saved.consumedMs, attempts: saved.attempts,
    modelCalls: saved.modelCalls, planVersion: ledger.planVersion, finalKey: ledger.final.key });

  // Explicit deep-descent budget: never start a Y<0 branch on one half-worn pickaxe. Either a
  // spare iron-tier pickaxe covers 320 uses, or 120 uses plus 3 ingots and 8 wood cover a repair.
  // The item details are authoritative when present (including a fully used pickaxe at 0); only a
  // snapshot that carries no pickaxe stack at all falls back to the count-based estimate.
  function ironPickaxeSpareUses() {
    if (pickaxeDurabilityKnown(world.items)) return ironTierPickaxeUses(world.items);
    return (world.inventory.iron_pickaxe ?? 0) * 250
      + (world.inventory.diamond_pickaxe ?? 0) * 1561
      + (world.inventory.netherite_pickaxe ?? 0) * 2031;
  }
  // The read-only frontier leaf for the final goal. A deep-supply focus moves the active demand
  // away from diamond:3 (raw_iron:3, iron_ingot:3, ...), so the pending check must consult this
  // base leaf too or the supply gate would dissolve itself and oscillate back to diamond:3.
  let baseDemand = null;
  function deepBranchPending() {
    return [ledger.active, focusedDemand?.goal, baseDemand?.goal].some(goal => goal?.item
      && (branchTargetY(goal.item, world.inventory) ?? 0) < 0);
  }
  function sparePickaxeCraftable() {
    return (world.inventory.crafting_table ?? 0) > 0
      && (world.inventory.iron_ingot ?? 0) >= 3
      && (world.inventory.stick ?? 0) >= 2;
  }
  function deepSupplyState() {
    return deepSupplyDecision({ uses: ironPickaxeSpareUses(),
      ingots: world.inventory.iron_ingot ?? 0, wood: expeditionWood(world.inventory),
      spareCraftable: sparePickaxeCraftable(), pickaxes: world.inventory.iron_pickaxe ?? 0 });
  }
  // Entering the diamond layer also needs a repair that can actually happen underground.
  const deepDescentReady = () => deepSupplyState().descent;
  // Only surface/local materials may use the preparation gate: iron supply needs a Y=32 mine
  // and a furnace, which preparation would forbid by forcing surface_gather at radius 32.
  const surfaceDeepSupply = item => /^(?:stripped_)?[a-z_]+_(?:log|stem)$/.test(item ?? '')
    || item === 'stick' || item === 'crafting_table';
  // Wood is species-agnostic (`expeditionWood` units): name any held log, else oak, and top the
  // species count up to the missing 4-unit logs. workFor adds the other log species as alternatives.
  function woodSupplyTarget(units) {
    const logs = Math.ceil(units / 4);
    const held = Object.entries(world.inventory)
      .find(([name, count]) => count > 0 && /^(?:stripped_)?[a-z_]+_(?:log|stem)$/.test(name))?.[0];
    const item = held ?? 'oak_log';
    return `${item}:${(world.inventory[item] ?? 0) + Math.max(1, logs)}`;
  }
  const sparePickaxeTarget = () => `iron_pickaxe:${(world.inventory.iron_pickaxe ?? 0) + 1}`;
  function deepSupplyTarget() {
    if (!deepBranchPending()) return null;
    const state = deepSupplyState();
    if (state.descent) return null;
    // Two iron pickaxes already satisfy the spare rule: never ratchet to a third. Top up the
    // repair reserve (3 ingots + 8 wood) instead.
    if ((world.inventory.iron_pickaxe ?? 0) >= 2) {
      if (state.ready) return null;
      if (expeditionWood(world.inventory) < 8 && !(nightPhase(world.status) && nightUnderground)) {
        return woodSupplyTarget(8 - expeditionWood(world.inventory));
      }
      return `iron_ingot:${Math.max(3, world.inventory.iron_ingot ?? 0)}`;
    }
    // The spare pickaxe is the direct demand; its recipe expands ingots, sticks and the table.
    // Only a daytime surface shortfall is a preparation target, and its quantity is the actual
    // recipe deficit (one log), never a fixed eight-wood reserve.
    const spare = sparePickaxeTarget();
    if (!(nightPhase(world.status) && nightUnderground)
      && preparationNeedsSurface(world, ledger, spare)) return woodSupplyTarget(4);
    return spare;
  }
  // Ingots held for the repair corridor stay reserved so another demand cannot spend them.
  function deepSupplyReservations(held = {}) {
    const reserved = { ...held };
    if (!deepBranchPending() || deepSupplyState().ready) return reserved;
    if (ironPickaxeSpareUses() >= 120) reserved.iron_ingot = Math.max(reserved.iron_ingot ?? 0, 3);
    return reserved;
  }

  function checkToolGate() {
    const gate = toolPreparation(world);
    // A deep branch goal with an under-budgeted pickaxe turns the ordinary tool preparation into
    // an explicit supply chain. Iron targets (ingots/pickaxe) must NOT enter `preparation`:
    // the preparation branch forces a surface gather inside 32 blocks and disables surveying,
    // exploring and the fishbone branch, which froze every under-budgeted diamond run. They
    // instead become a read-only demand root so the demand graph expands raw_iron:3 (Y=32) →
    // iron_ingot:3 → the spare pickaxe/repair materials.
    const deep = deepSupplyTarget();
    let deepRoot = null;
    if (!gate.target && deep) {
      const deepGoal = parseGoal(deep);
      if (surfaceDeepSupply(deepGoal?.item)) {
        gate.target = deep;
        deepRoot = { ...parseGoal(sparePickaxeTarget()), deepSupply: true };
      } else if (deepGoal) deepRoot = { ...deepGoal, deepSupply: true };
    }
    // Night underground must not enter the surface gate for a tool target while the iron chain
    // can still advance in the cave: idle safely instead of locking the whole night on wood.
    if (gate.target && nightPhase(world.status) && nightUnderground) {
      const deepGoal = deep ? parseGoal(deep) : null;
      const tools = stoneToolGate(world.inventory, world.items).tools;
      const undergroundIron = deepGoal && !surfaceDeepSupply(deepGoal.item)
        && (tools.pickaxe || (world.inventory.iron_pickaxe ?? 0) > 0
          || ((world.inventory.raw_iron ?? 0) > 0
            && ((world.inventory.furnace ?? 0) > 0 || (world.inventory.cobblestone ?? 0) > 0)));
      if (undergroundIron) {
        gate.target = null;
        deepRoot = { ...parseGoal(sparePickaxeTarget()), deepSupply: true };
      }
    }
    const present = stoneToolGate(world.inventory, world.items);
    if (gate.target) gateReleased = false;
    else if (!gateReleased) {
      gateReleased = true;
      journal('tool_gate_released', { tools: present.tools, missing: gate.missing, durability: present.durability,
        dimension: world.status.dimension, elapsedMs: now() - startedAt });
    }
    return { ...gate, released: gateReleased, deepRoot };
  }

  // Audit summary: written at dusk, shelter entry, dawn and termination. `tick` is the server's
  // time_of_day; surface counters are incremented where the actions are actually dispatched.
  function nightSummary(reason, extra = {}) {
    const status = world.status ?? {};
    journal('night_activity_summary', {
      reason,
      tick: status.time_of_day ?? null,
      isDay: status.is_day ?? null,
      pos: status.pos ? [...status.pos] : null,
      surfaceActions: nightStats.surfaceActions,
      rejectedUnknown: nightStats.rejectedUnknown,
      entrySurfaceActions: nightStats.entrySurfaceActions,
      emergencySurfaceActions: nightStats.emergencySurfaceActions,
      shelterMs: nightStats.startedAt && nightStats.enteredAt
        ? Math.max(0, nightStats.enteredAt - nightStats.startedAt) : null,
      ...extra,
    });
  }
  const nightShelterConfirmed = () => Boolean(nightShelter)
    && sameStand(nightShelter.pos, standCenter(world.status.pos));
  // Underground needs all three: standable dry ground, a non-tree roof, and return evidence
  // (live branch/cave/expedition path or the verified stand record). A lone absolute height or a
  // canopy never qualifies.
  async function nightStandConfirmed(read) {
    if (!world.status?.pos || !world.status.on_ground || world.status.in_water) return false;
    const cell = gridCell(world.status.pos);
    if (!await knownDryStand(read, cell)) return false;
    return Boolean(await columnRoofed(read, cell, { depth: 12 }));
  }
  // A confirmed cave stand: dry supported ground, a non-tree roof, and return evidence. Used by
  // both the night gate and the surface-material gate, replacing the old `y < 50 || depth > 20`
  // shortcut (which called open valleys and bedrock "underground").
  async function caveStandConfirmed(read) {
    if (!await nightStandConfirmed(read)) return false;
    if (exploration?.branch) return true;
    if (exploration?.entry && !exploration.returning) return true;
    if (expedition && expedition.phase !== 'supplies') return true;
    return Boolean(verifiedStand && verifiedStand.dimension === world.status.dimension
      && sameStand(verifiedStand.pos, standCenter(world.status.pos)));
  }
  async function nightUndergroundConfirmed(read) {
    return nightShelterConfirmed() || caveStandConfirmed(read);
  }
  // Night ordinary tasks must finish along confirmed underground ground: drop every positional
  // candidate whose cell is not roofed. Unknown reads are counted and rejected, not retried.
  async function nightFilterChoices(candidates, observeSignal) {
    const read = scanReader(observeSignal, 480, { allowOccluded: true }).read;
    const kept = [];
    for (const candidate of candidates) {
      if (isHandCraft(candidate) || !candidate.pos) {
        kept.push(candidate);
        continue;
      }
      if (nightSurfaceRejected.has(candidate.id)) continue;
      const cell = gridCell(candidate.pos);
      if (!await read(cell)) {
        nightStats.rejectedUnknown++;
        continue;
      }
      if (await columnRoofed(read, cell, { depth: 12 })) {
        kept.push(candidate);
        continue;
      }
      nightSurfaceRejected.add(candidate.id);
      journal('night_target_rejected', { candidate: candidate.id, kind: candidate.kind,
        pos: candidate.pos, reason: 'surface' });
    }
    return kept;
  }

  // Every ordinary night turn underground is planned against the stations this dimension can
  // actually reach under a roof. The set is stored on the live world for the turn and deleted at
  // the next loop start, so no planning pass inherits a stale workstation view.
  async function updateNightWorkstationView(observeSignal) {
    if (!nightPhase(world.status) || !nightUnderground) {
      delete world.nightWorkstationPositions;
      return null;
    }
    const positions = new Set();
    const read = scanReader(observeSignal, 480, { allowOccluded: true }).read;
    const dimension = world.status.dimension;
    const candidates = [
      ...(ledger.landmarks.get(`${dimension}:crafting_table`) ?? []),
      ...[...ledger.facilities.values()]
        .filter(station => station.dimension === dimension
          && (station.type === 'furnace' || station.type === 'blast_furnace'))
        .map(station => station.pos),
    ];
    for (const pos of candidates) {
      const cell = gridCell(pos);
      const key = cell.join(',');
      if (positions.has(key)) continue;
      // Unknown reads are not roofed: keep the cell out of this planning pass. A later turn
      // re-observes it and adds the station once the block data is available.
      if (!await read(cell)) continue;
      if (await columnRoofed(read, cell, { depth: 12 })) positions.add(key);
    }
    world.nightWorkstationPositions = positions;
    return positions;
  }
  // Cut a 1x2 pocket into the nearest diggable wall, step in, and seal the old stand. Receipts
  // for the entry and both placements are required; a failed seal is reported, not assumed.
  async function digNightPocket(observeSignal) {
    if (!world.status.on_ground || world.status.in_water || world.status.in_vehicle) return false;
    const material = buildingMaterial(world);
    if (!material || (world.inventory[material] ?? 0) < 2) return false;
    const read = scanReader(observeSignal, 160).read;
    const origin = gridCell(world.status.pos);
    if (standSurface(await read([origin[0], origin[1] - 1, origin[2]])) !== 1) return false;
    for (const [direction, dx, dz] of CARDINAL) {
      const inside = [origin[0] + dx, origin[1], origin[2] + dz];
      const cells = [inside, [inside[0], inside[1] + 1, inside[2]]];
      const blocks = await Promise.all(cells.map(read));
      if (blocks.some(block => block && (isWaterCell(block) || isTraversalHazard(block)))) continue;
      if (standSurface(await read([inside[0], inside[1] - 1, inside[2]])) !== 1) continue;
      let clearable = true;
      for (const [index, point] of cells.entries()) {
        if (!isBodyClear(blocks[index]) && !await canClearNavigationBlock(read, point, 'mine', world.inventory)) {
          clearable = false;
          break;
        }
      }
      if (!clearable) continue;
      let dug = 0;
      let failed = false;
      for (const [index, point] of cells.entries()) {
        if (isBodyClear(blocks[index])) continue;
        try {
          await actions.call('dig', { ...coordinates(point), collect: false },
            { signal: observeSignal, timeoutMs: 8000, emergency: true });
        } catch {
          failed = true;
          break;
        }
        dug++;
      }
      if (failed) continue;
      const insideCenter = standCenter(inside);
      const goal = { key: 'night_shelter', method: 'explore' };
      let outcome;
      try {
        outcome = await move({ pos: insideCenter }, goal, { range: 0.4, rules: CAVE_DIG });
      } catch (error) {
        if (observeSignal.aborted || handoff) return false;
        outcome = { status: codeOf(error) };
      }
      if (observeSignal.aborted || handoff) return false;
      await refresh(observeSignal).catch(() => {});
      if (distance(world.status.pos, insideCenter) > 0.8) {
        journal('night_shelter_failed', { reason: outcome.status, direction, inside });
        continue;
      }
      const seals = [origin, [origin[0], origin[1] + 1, origin[2]]];
      const sealed = [];
      let sealFailure = null;
      for (const point of seals) {
        try {
          await actions.call('place', { ...coordinates(point), item: material },
            { signal: observeSignal, timeoutMs: 4000, emergency: true });
        } catch (error) {
          sealFailure = codeOf(error);
          break;
        }
        const placed = await read(point);
        if (placed?.name !== material) {
          sealFailure = 'place_unconfirmed';
          break;
        }
        sealed.push(point);
      }
      if (!sealFailure) {
        nightShelter = { pos: insideCenter, at: now() };
        nightStats.enteredAt = now();
        nightSummary('shelter_dig', { direction, inside, sealed, dug });
        return true;
      }
      journal('night_shelter_failed', { reason: sealFailure, direction, inside, sealed });
      return false;
    }
    return false;
  }
  // First-night vertical pit: an empty-handed surface body with no cover and no usable building
  // material sinks three non-gravity soil blocks, seals the ceiling with the dug soil, holds,
  // and climbs back out at dawn. Gravity blocks (sand/gravel) are refused: the shaft would fall.
  const PIT_SOIL = /^(?:grass_block|dirt|coarse_dirt|podzol|rooted_dirt|mud|clay)$/;
  const PIT_CAP_ITEMS = ['dirt', 'coarse_dirt', 'podzol', 'rooted_dirt', 'mud', 'clay', 'grass_block'];
  // One column is a legal pit site when the three blocks under the stand are non-gravity soil,
  // the fourth is solid, the stand/head are clear, and no side cell is water or a hazard.
  async function isVerticalPitColumn(read, cell) {
    const [x, y, z] = cell;
    const column = await Promise.all([1, 2, 3, 4].map(depth => read([x, y - depth, z])));
    if (column.slice(0, 3).some(block => !block || !PIT_SOIL.test(normal(block.name ?? '')))) return false;
    if (standSurface(column[3]) !== 1) return false;
    const [feet, head] = await Promise.all([read([x, y, z]), read([x, y + 1, z])]);
    if (!isBodyClear(feet) || !isBodyClear(head)) return false;
    const sides = await Promise.all(CARDINAL.flatMap(([, dx, dz]) => [0, 1].map(dy =>
      read([x + dx, y + dy, z + dz]))));
    return !sides.some(block => block && (isWaterCell(block) || isTraversalHazard(block)));
  }
  function markPitPending(surfaceY) {
    pendingPitExit = { surfaceY, capPos: null };
    journal('night_pit_pending', { surfaceY, pos: world.status.pos });
  }
  async function digVerticalNightPit(observeSignal) {
    if (!world.status.on_ground || world.status.in_water || world.status.in_vehicle
      || ledger.emergency || handoff) return false;
    // The pocket branch already covers a body with material; the pit is the empty-hand fallback.
    const material = buildingMaterial(world);
    if (material && (world.inventory[material] ?? 0) >= 2) return false;
    const origin = gridCell(world.status.pos);
    // The 1–4 ring scan needs ~12 reads per candidate; keep enough budget for a 4-block search.
    const read = scanReader(observeSignal, 1024).read;
    let site = origin;
    if (!await isVerticalPitColumn(read, site)) {
      // Taiga spawns stand on mossy-cobblestone boulders: search 1–4 blocks horizontally for
      // the nearest soil column instead of holding on the surface all night.
      site = null;
      const offsets = [];
      for (let dx = -4; dx <= 4; dx++) {
        for (let dz = -4; dz <= 4; dz++) {
          const ring = Math.max(Math.abs(dx), Math.abs(dz));
          if (ring > 0) offsets.push({ dx, dz, ring, dist: Math.hypot(dx, dz) });
        }
      }
      offsets.sort((left, right) => left.ring - right.ring || left.dist - right.dist);
      for (const { dx, dz } of offsets) {
        for (const dy of [0, -1, 1]) {
          const cell = [origin[0] + dx, origin[1] + dy, origin[2] + dz];
          if (await isVerticalPitColumn(read, cell)) { site = cell; break; }
        }
        if (site) break;
      }
      if (!site) return false;
      journal('night_pit_site_selected', { site, origin, radius: Math.max(
        Math.abs(site[0] - origin[0]), Math.abs(site[2] - origin[2])) });
      await move({ pos: standCenter(site) }, { key: 'night_pit_site', method: 'explore' },
        { range: 0.4, rules: CAVE_WALK, budgetMs: 4000 }).catch(() => null);
      if (observeSignal.aborted || handoff) return false;
      await refresh(observeSignal).catch(() => {});
      if (!sameStand(standCenter(site), standCenter(world.status.pos))) {
        journal('night_pit_site_failed', { site, pos: world.status.pos });
        return false;
      }
    }
    const surfaceY = site[1];
    for (let step = 1; step <= 3; step++) {
      if (observeSignal.aborted || handoff) {
        if (world.status.pos[1] < surfaceY) markPitPending(surfaceY);
        return false;
      }
      const cell = gridCell(world.status.pos);
      const below = [cell[0], cell[1] - 1, cell[2]];
      let dug = false;
      try {
        await actions.call('dig', { ...coordinates(below), collect: true },
          { signal: observeSignal, timeoutMs: 8000, emergency: true });
        dug = true;
      } catch {
        dug = false;
      }
      if (!dug || observeSignal.aborted || handoff) {
        if (world.status.pos[1] < surfaceY) markPitPending(surfaceY);
        return false;
      }
      // Falling into the freshly cut cell takes a physics tick; retry the observation briefly.
      for (let wait = 0; wait < 3 && Math.round(world.status.pos[1]) > surfaceY - step; wait++) {
        await pause(120, undefined, { signal: observeSignal }).catch(() => {});
        await refresh(observeSignal).catch(() => {});
        if (observeSignal.aborted || handoff) break;
      }
      if (Math.round(world.status.pos[1]) > surfaceY - step || !world.status.on_ground) {
        if (world.status.pos[1] < surfaceY) markPitPending(surfaceY);
        return false;
      }
    }
    const capItem = PIT_CAP_ITEMS.find(item => (world.inventory[item] ?? 0) > 0);
    if (!capItem) {
      markPitPending(surfaceY);
      return false;
    }
    const capPos = [site[0], surfaceY - 1, site[2]];
    try {
      await actions.call('place', { ...coordinates(capPos), item: capItem },
        { signal: observeSignal, timeoutMs: 4000, emergency: true });
    } catch {
      markPitPending(surfaceY);
      return false;
    }
    const placed = await read(capPos);
    if (standSurface(placed) !== 1) {
      markPitPending(surfaceY);
      return false;
    }
    nightShelter = { kind: 'pit', pos: standCenter(world.status.pos), surfaceY, capPos, at: now() };
    nightStats.enteredAt = now();
    nightSummary('shelter_pit', { capPos, capItem, pos: world.status.pos, depth: 3 });
    return true;
  }
  // Dawn or a safe interruption: reopen the ceiling path and climb back to the surface stand.
  async function exitVerticalNightPit(observeSignal) {
    const pit = pendingPitExit ?? (nightShelter?.kind === 'pit'
      ? { surfaceY: nightShelter.surfaceY, capPos: nightShelter.capPos } : null);
    if (!pit) return false;
    const { surfaceY } = pit;
    const settle = () => {
      pendingPitExit = null;
      nightShelter = null;
    };
    if (world.status.on_ground && Math.round(world.status.pos[1]) >= surfaceY) {
      settle();
      journal('night_pit_exited', { pos: world.status.pos, surfaceY, method: 'already_out' });
      return true;
    }
    const goal = { key: 'night_pit_exit', method: 'explore' };
    const read = scanReader(observeSignal, 64).read;
    const cell = gridCell(world.status.pos);
    // Open the cap and every solid block in the head column (the cap may have been dropped back
    // into the shaft); collect so the soil is available for the climb.
    for (let y = cell[1] + 1; y <= surfaceY + 1; y++) {
      const point = [cell[0], y, cell[2]];
      const block = await read(point);
      if (isBodyClear(block)) continue;
      try {
        await actions.call('dig', { ...coordinates(point), collect: true },
          { signal: observeSignal, timeoutMs: 8000, emergency: true });
      } catch {
        pendingPitExit = { surfaceY, capPos: pit.capPos ?? null };
        return false;
      }
      if (observeSignal.aborted || handoff) {
        pendingPitExit = { surfaceY, capPos: pit.capPos ?? null };
        return false;
      }
      await refresh(observeSignal).catch(() => {});
    }
    let placed = 0;
    if (world.status.on_ground) {
      const climb = await pillarUp(surfaceY, observeSignal);
      placed = climb.placed;
    }
    if (!world.status.on_ground || Math.round(world.status.pos[1]) < surfaceY) {
      try {
        await move({ pos: [cell[0] + 0.5, surfaceY, cell[2] + 0.5] }, goal,
          { range: 0.5, rules: CAVE_DIG, budgetMs: 12000 });
      } catch {
        // The stair fallback is bounded; a real failure keeps the pending exit for the next turn.
      }
      await refresh(observeSignal).catch(() => {});
    }
    if (!world.status.on_ground || Math.round(world.status.pos[1]) < surfaceY) {
      pendingPitExit = { surfaceY, capPos: pit.capPos ?? null };
      return false;
    }
    settle();
    journal('night_pit_exited', { pos: world.status.pos, surfaceY, placed });
    return true;
  }
  // Night surface rule: reach a confirmed cave entrance, or dig into a nearby pocket. Nothing
  // else is dispatched; a failed attempt waits a bound before retrying the same station.
  async function nightSeekShelter(observeSignal) {
    if (now() < nightShelterRetryAt) {
      await pause(Math.min(500, nightShelterRetryAt - now()), undefined, { signal: observeSignal }).catch(() => {});
      return false;
    }
    const read = scanReader(observeSignal, 480).read;
    // The first night turn can arrive before any scan recorded a cave entrance. Probe once and
    // feed the shared landmark memory; surveyCave then owns the geometry/route proof.
    if (!(ledger.landmarks.get(`${world.status.dimension}:cave_entrance`) ?? []).length) {
      const found = await client.call('find_blocks', { types: ['cave_air'], radius: 24, limit: 48 },
        { signal: observeSignal, timeoutMs: 1800 }).catch(() => null);
      if (found?.blocks?.length) recordLandmarks(ledger, world, found.blocks);
    }
    const entry = await surveyCave(world, ledger, read, observeSignal);
    if (entry) {
      const goal = { key: 'night_entry', method: 'explore' };
      const rules = entry.type === 'chamber' ? CAVE_DIG : CAVE_WALK;
      nightStats.entrySurfaceActions++;
      journal('night_entry_started', { type: entry.type, pos: entry.pos, route: entry.route?.length ?? 0 });
      let outcome;
      try {
        outcome = await move({ pos: entry.pos }, goal, { range: 0.6, rules });
      } catch (error) {
        if (observeSignal.aborted || handoff) return false;
        outcome = { status: codeOf(error) };
      }
      if (observeSignal.aborted || handoff) return false;
      await refresh(observeSignal).catch(() => {});
      const fresh = scanReader(observeSignal, 48, { allowOccluded: true }).read;
      if (outcome.status === 'arrived' || await nightStandConfirmed(fresh)) {
        ledger.rememberCave(entry.id, { state: 'entered', pos: entry.pos });
        nightStats.enteredAt = now();
        nightSummary('shelter_entered', { method: 'cave', target: entry.pos });
        return true;
      }
      nightShelterRetryAt = now() + 1500;
      journal('night_entry_failed', { reason: outcome.status, pos: world.status.pos, target: entry.pos });
      return false;
    }
    if (await digNightPocket(observeSignal)) return true;
    if (await digVerticalNightPit(observeSignal)) return true;
    nightShelterRetryAt = now() + 2000;
    journal('night_shelter_hold', { pos: world.status.pos, health: world.status.health,
      time_of_day: world.status.time_of_day ?? null,
      shelterBlocks: Object.entries(world.inventory).filter(([name, count]) => count > 0
        && /_(?:planks|log|cobblestone|cobbled_deepslate|dirt)$/.test(name)).length });
    // Lower the gaze while exposed: a level stare at a spawning enderman provokes it. /look has
    // no keys and no hit, so /control would answer bad_args; negative pitch looks down.
    await actions.call('look', { pitch: -0.8 }, { signal: observeSignal, timeoutMs: 2000, emergency: true })
      .catch(() => {});
    await runGuard();
    return false;
  }
  const groundAnchor = () => ground?.dimension === world.status.dimension ? ground.pos : null;
  // Bounded downward column probe on an open column. Two columns per attempt: the current one and
  // a rotating offset, all inside one 96-read budget.
  async function ensureGroundAnchor(observeSignal) {
    if (groundAnchor()) return groundAnchor();
    if (now() - anchorTriedAt < 30000) return null;
    anchorTriedAt = now();
    const { read } = scanReader(observeSignal, 96);
    const from = [...world.status.pos];
    if (await columnRoofed(read, from, { depth: 8 })) return null;
    const offsets = [[0, 0], [8, 0], [-8, 0], [0, 8], [0, -8]];
    const offset = offsets[anchorOffset++ % offsets.length];
    const columns = offset[0] === 0 && offset[1] === 0 ? [[0, 0]] : [[0, 0], offset];
    for (const [dx, dz] of columns) {
      const stand = await surfaceGroundStand(read, from[0] + dx, from[2] + dz,
        { startY: Math.round(from[1]) + 2, depth: 40 });
      if (!stand) continue;
      if (await columnRoofed(read, stand, { depth: 8 })) continue;
      ground = { dimension: world.status.dimension, pos: stand };
      trace('surface_anchor', { pos: stand, from, column: [dx, dz] });
      return stand;
    }
    return null;
  }

  function noteStand(status) {
    const point = standCenter(status.pos);
    const changed = verifiedStand?.dimension !== status.dimension || !sameStand(verifiedStand?.pos, point);
    verifiedStand = { dimension: status.dimension, pos: point };
    if (changed) {
      ledger.recordSafePosition(status.dimension, point);
      jevMemory?.markLandmarkVerified(`stand:${point.join(',')}`, now());
    }
    if (exploration?.entry && !exploration.returning) {
      const index = exploration.crumbs.findIndex(pos => sameStand(pos, point));
      if (index >= 0) exploration.crumbs.length = index + 1;
      else if (exploration.crumbs.length < 64) exploration.crumbs.push(point);
    }
  }

  const currentGeneration = () => ({
    planVersion: ledger.planVersion,
    dimension: world.status?.dimension ?? null,
    deathCount: ledger.deathCount,
    emergency: Boolean(ledger.emergency),
  });

  const isGenerationCurrent = generation => Boolean(
    generation
    && !handoff
    && !terminal
    && !ledger.emergency
    && generation.planVersion === ledger.planVersion
    && generation.dimension === (world.status?.dimension ?? null)
    && generation.deathCount === ledger.deathCount
    && generation.emergency === Boolean(ledger.emergency),
  );

  const isCombatGenerationCurrent = generation => Boolean(
    generation
    && !handoff
    && !terminal
    && generation.planVersion === ledger.planVersion
    && generation.dimension === (world.status?.dimension ?? null)
    && generation.deathCount === ledger.deathCount,
  );

  function durableEffect(route, body, target) {
    const kind = route === 'craft' ? 'craft' : target?.kind === 'gather' ? 'collect'
      : target?.kind === 'hunt' ? 'kill' : null;
    if (!kind) return undefined;
    const { dimension } = world.status;
    const before = world.inventory;
    const deathCount = ledger.deathCount;
    const subject = kind === 'craft' ? body.item : kind === 'collect' ? target.pos : target.entityId;
    const key = effectKey(kind, subject, dimension);
    return { key, async reconcile(current) {
      let outcome;
      const gain = (current.inventory[target?.item] ?? 0) - (before[target?.item] ?? 0);
      if (deathCount !== ledger.deathCount) outcome = 'lost_on_death';
      else if (current.status.dimension !== dimension) return false;
      else if (kind === 'craft') {
        const quantity = reconciledCraft(body.item, before, current.inventory);
        if (quantity === null) return false;
        if (quantity > 0) history.crafted[body.item] = (history.crafted[body.item] ?? 0) + quantity;
        outcome = quantity ? 'completed' : 'no_effect';
      } else if (distance(current.status.pos, target.pos) <= 16) {
        if (kind === 'collect') {
          const block = await client.call('get_block', { pos: target.pos }, { signal, timeoutMs: 1800 }).catch(() => null);
          if (!block?.name) return false;
          if (block.name === target.name && gain <= 0) outcome = 'no_effect';
          else if (block.name !== target.name) {
            const nearby = gain > 0 ? null : await client.call('get_entities', { radius: 16, types: ['item'] },
              { signal, timeoutMs: 1800 }).catch(() => null);
            const drop = nearby?.entities?.some(entity => entity.item?.replace(/x\d+$/, '') === target.item
              && distance(entity.pos, target.pos) <= 4);
            outcome = gain > 0 ? 'completed' : drop ? 'drop_pending' : 'block_changed';
          }
        } else {
          const nearby = await client.call('get_entities', { radius: 16, types: [target.name, 'item'] },
            { signal, timeoutMs: 1800 }).catch(() => null);
          const entity = nearby?.entities?.find(entry => entry.id === target.entityId && entry.name === target.name);
          if (entity) {
            outcome = Number.isFinite(entity.health) && Number.isFinite(target.health) && entity.health < target.health
              ? 'damaged' : 'target_alive';
          } else if (nearby?.entities && gain > 0) outcome = 'inventory_gain';
        }
      }
      if (!outcome) return false;
      trace('operation_reconciled', { kind, dimension, subject, outcome });
      return true;
    } };
  }

  const actions = {
    posture,
    async call(route, body, { signal: requestSignal, timeoutMs = 5000, emergency = false, target, version = ledger.planVersion, light = false } = {}) {
      const actionSignal = requestSignal ?? (emergency ? signal : ordinaryTurn?.signal ?? signal);
      const check = () => {
        if (actionSignal?.aborted || handoff || version !== ledger.planVersion || !emergency && ledger.emergency) {
          throw Object.assign(new Error('interrupted'), { code: 'interrupted' });
        }
      };
      let actionId;
      let receipt;
      let dispatched = false;
      try {
        receipt = await callCompetitionAction({ boundary, client: { call(endpoint, args, options) {
          dispatched = true;
          actionId = ++nextAction;
          journal('action_dispatched', { actionId, route, body: args, version });
          return client.call(endpoint, args, options);
        } }, route, body, deadlineAt: Math.min(deadlineAt, now() + timeoutMs),
        signal: actionSignal, effect: durableEffect(route, body, target), check });
        if (route === 'dig') {
          const pos = Array.isArray(body?.pos) ? body.pos
            : [body?.x, body?.y, body?.z].every(Number.isFinite) ? [body.x, body.y, body.z] : null;
          if (pos) {
            dugCells.push({ dimension: world.status?.dimension ?? null, pos: [...pos] });
            if (dugCells.length > 128) dugCells.shift();
          }
        }
        if (route === 'craft' && receipt?.crafted === body.item && receipt.gained > 0) {
          history.crafted[body.item] = (history.crafted[body.item] ?? 0) + receipt.gained;
        }
        if (route === 'window/act') {
          for (const step of receipt?.done ?? []) {
            if (step.from !== 'output' || !step.took || receipt.window?.window !== 'blast_furnace') continue;
            for (const [item, count] of Object.entries(step.took)) history.smelted[item] = (history.smelted[item] ?? 0) + count;
          }
        }
        return receipt;
      } finally {
        if (dispatched && !actionSignal?.aborted && !handoff) {
          await (light ? refreshStatus(actionSignal) : refresh(actionSignal)).catch(error => {
            if (world.status) trace('step_observation_failed', { code: codeOf(error) });
            else throw error;
          });
          if (!emergency && !ledger.emergency && !tacticalTurn && !handoff
            && world.status?.submerged && (world.status.oxygen ?? 20) <= 12) {
            await runGuard();
          }
        }
        if (dispatched) journal('step_receipt', { actionId, route, version, pos: world.status?.pos,
          planVersion: ledger.planVersion, acknowledged: receipt !== undefined, receipt });
        if (!preparation && !ledger.emergency && !handoff && !tacticalTurn && ledger.active?.source !== 'navigation') {
          planner.tick({ actionInFlight: boundary.actionInFlight });
        }
      }
    },
  };

  async function refreshStatus(observeSignal = signal) {
    const statusSeq = ++statusReadSeq;
    const status = await navigationReader(client, { signal: observeSignal })('status');
    if (statusSeq < statusAppliedSeq) return world.status;
    statusAppliedSeq = statusSeq;
    world.status = status;
    watchdog.lastStatusRefreshAt = now();
    jevMemory?.recordSnapshot({ status: world.status, at: now() });
    return world.status;
  }

  const smartMoveTo = createSmartNavigation({ client, actions, ledger, getWorld: () => world,
    remaining: () => deadlineAt - now(), scanBlock: scanOccludedBlock,
    onStand: noteStand,
    onStep: step => {
      trace('navigation_step', step);
      if (step.failure || !step.physicalSuccess) {
        const failure = step.failure ?? 'no_motion';
        jevMemory?.recordNavFailure({
          mode: step.mode,
          dest: step.destination,
          result: step.failure ? 'failed' : 'stalled',
          reason: failure,
          movedM: step.from && step.to ? distance(step.from, step.to) : 0,
        });
      }
      if (step.failure === 'path_not_found') {
        const key = `${world.status.dimension}:${step.destination.join(',')}`;
        if (pathFailures.size < 256 || pathFailures.has(key)) pathFailures.set(key, (pathFailures.get(key) ?? 0) + 1);
      }
      if (step.cutsConfirmed > 0 && step.dispatchedPlanVersion === step.planVersion
        && ['underground_mine', 'cave_mine', 'explore'].includes(ledger.active?.method)) ledger.progress();
    },
    onRebasedProgress: step => {
      ledger.progress();
      reopen.clear();
      trace('goal_progress', { goal: ledger.active?.key, ...step, carried: true });
    },
  });
  const mainline = createMainlineOperations({ client, actions, ledger, world, signal, now, trace });
  const planBasis = goal => ({ version: ledger.planVersion, dimension: world.status.dimension,
    deathCount: ledger.deathCount, key: goal.key, inventory: { ...world.inventory } });
  const planner = createAsyncPlanner({
    complete: model?.complete, now,
    async build(triggers, feedback) {
      const goal = ledger.active;
      if (!goal || !world.status?.alive) throw new Error('world_unavailable');
      const basis = planBasis(goal);
      // The planner may only choose a strategy for the graph's current leaf (or the interrupt
      // goal when the graph has no leaf). Root-level prerequisites are never offered.
      const demand = nextDemand(ledger.final, world, ledger, {
        surfaceY: groundAnchor()?.[1] ?? null,
        dropSites: liveDropSites(),
        exclude: excludedDropSites(),
      });
      const leaf = demand?.goal ?? goal;
      const work = workFor(leaf);
      const snapshot = { ...world, inventory: basis.inventory };
      const localBlocks = scan?.blocks.filter(block => work.blocks?.includes(block.name)) ?? [];
      const needs = orderPrerequisites(work.needs, scan?.blocks ?? []);
      const related = new Set([...needs.map(key => parseGoal(key)?.item), leaf.item, goal.item, ledger.final.item,
        ...Object.keys(leaf.items ?? {}), ...Object.keys(work.held ?? {})]);
      const counts = Object.entries(snapshot.inventory).filter(([item, count]) => count > 0
        && (related.has(item) || /_(?:pickaxe|sword|axe|bucket)$/.test(item) || item === 'shield' || item === foodIn(snapshot)));
      basis.keyInventory = counts;
      const hungry = hungryForFood(snapshot.status);
      const foodGoals = hungry && !foodIn(snapshot) ? foodGoalOptions(snapshot) : [];
      const verified = await verifyGatherReachability(client, snapshot, localBlocks.slice(0, 8).map(block =>
        ({ ...block, kind: 'gather', distance: distance(snapshot.status.pos, block.pos) })), signal);
      const observed = [...new Set(localBlocks.map(block => block.name))].slice(0, 4).map(name => {
        const matches = localBlocks.filter(block => block.name === name);
        const nearest = Math.round(Math.min(...matches.map(block => distance(snapshot.status.pos, block.pos))));
        return `${name} ${matches.length} seen, nearest ${nearest}m, reachability ${
          verified.some(block => block.name === name && block.reachability === 'confirmed') ? 'confirmed' : 'unconfirmed'}`;
      });
      const messages = await plannerMessages([
        `Trigger: ${triggers.join('+')}. Time left: ${Math.max(0, Math.floor((deadlineAt - now()) / 1000))}s.`,
        `Final goal: ${ledger.final.key}. Mode: ${task.mode ?? 'task'}. Active goal: ${goal.key}. Current method: ${goal.method ?? 'none'}. Plan age: ${
          Math.floor((now() - lastPlanCommit) / 1000)}s.`,
        `Inventory: ${counts.map(([item, count]) => `${item}:${count}`).join(', ') || 'empty'}.`,
        hungry && `Food: hunger ${snapshot.status.food ?? 20}/20, health ${Math.round(snapshot.status.health ?? 20)}/20; edible in bag: ${
          EDIBLE_ITEMS.filter(item => (snapshot.inventory[item] ?? 0) > 0).join(', ') || 'none'}. Sources: ${FOOD_SOURCES}${
          foodGoals.length ? ` Push one of: ${foodGoals.map(option => `${option.goal} [${option.methods}]`).join(', ')}.` : ''}`,
        demand && `Demand: ${demand.path.join(' -> ')}. Leaf: ${leaf.key} [${availableMethods(leaf, snapshot).join(', ')}]; strategy: ${
          demand.strategy.kind}${demand.strategy.station ? ` ${demand.strategy.station.op} ${demand.strategy.station.item ?? ''}` : ''}.`,
        ...plannerWork(leaf, { ...work, needs: needs.slice(0, 8) }, snapshot),
        feedback && `Previous answer rejected: ${feedback}.`,
        `World: ${snapshot.status.dimension} Y=${Math.floor(snapshot.status.pos[1])}; ${worldBiomeLabel(snapshot.status.biome)}; ${
          snapshot.status.in_water ? 'currently in water; ' : ''}${observed.join('; ') || 'no matching resource observed'}.`,
        `Landmarks: ${[...ledger.landmarks.keys()].filter(key => key.startsWith(`${basis.dimension}:`)).join(', ') || 'none'}.`,
        ledger.failures.length && `Recent failures: ${ledger.failures.map(({ method, reason }) => `${method} ${reason}`).join('; ')}.`,
      ], countMessages);
      return { basis, messages, snapshot, leaf: demand,
        // Food is a survival interrupt, not a graph leaf: the hungry planner may still push it.
        needs: [...needs.slice(0, 8), ...foodGoals.map(option => option.goal)],
        alternatives: work.alternatives ?? [], hasAlternatives: !!work.alternatives?.length, active: goal };
    },
    isCurrent(basis, decision) {
      if (!(basis.version === ledger.planVersion && world.status.alive && basis.dimension === world.status.dimension
        && basis.deathCount === ledger.deathCount
        && !preparation
        && basis.keyInventory.every(([name, count]) => (world.inventory[name] ?? 0) >= count)
        && (!decision || decision.active.key === basis.key || !goalSatisfied(decision.active, world)))) return false;
      // A proposal computed before the world moved must not commit now: a low_food push that
      // arrives after eating/respawning, a cooled-down goal, or an abandon whose target left
      // the stack top is dropped instead of applied.
      if (decision?.op === 'push_subgoal') {
        if (ledger.isSubgoalCooledDown(decision.active, world)) return false;
        if (isFoodGoal(decision.active) && !(hungryForFood(world.status) && !foodIn(world))) return false;
        // Once all three diamonds are in the bag the final craft is terminal: a low_food push
        // must not replace it (seed 1 pushed sweet_berries over diamond:3 at 51 min).
        if (isFoodGoal(decision.active) && ledger.final?.item === 'diamond_pickaxe'
          && (world.inventory.diamond ?? 0) >= 3) return false;
      }
      if (decision?.op === 'abandon_subgoal'
        && (ledger.active?.key !== decision.active.key || ledger.active?.source !== '4b')) return false;
      return true;
    },
    async validate(answer, { snapshot, needs, alternatives = [], active, leaf }) {
      const decision = ledger.validate(answer, snapshot);
      if (decision.op === 'push_subgoal' && goalSatisfied(decision.active, snapshot)) {
        throw new Error('subgoal_already_satisfied');
      }
      // No exemption for empty offers: an off-graph push may not bootstrap a 4b bypass.
      const offeredKeys = [...needs, ...alternatives.flat()];
      if (decision.op === 'push_subgoal' && !offeredKeys.some(key => {
        const offered = parseGoal(key);
        return offered?.key === decision.active.key || (offered?.item && offered.item === decision.active.item);
      })) {
        throw new Error('subgoal_not_offered');
      }
      const gate = shouldAllowPlannerDecision({
        op: decision.op,
        goalKey: decision.active.key,
        method: decision.active.method,
        now: now(),
        lastWorldProgress,
        lastCommitAt: planCommits.get(decision.active.key) ?? -Infinity,
        strategyCount: availableMethods(decision.active, snapshot).length,
        jobRunning: Boolean(exploration?.branch),
        recentFailures: ledger.failures.filter(entry => entry.method === decision.active.method),
        waiting: leaf?.strategy?.kind === 'wait',
      });
      if (!gate.allow) {
        journal('planner_gated', { reason: gate.reason, goal: decision.active.key, method: decision.active.method,
          sinceProgressMs: Number.isFinite(lastWorldProgress) ? now() - lastWorldProgress : null });
        journal('plan_state', planState(leaf));
        throw new Error(gate.reason);
      }
      if (truncateHint) decision.active.hint = await truncateHint(decision.active.hint, 48);
      else {
        let hint = '';
        for (const character of decision.active.hint.trim()) {
          if (Buffer.byteLength(hint + character, 'utf8') > 48) break;
          hint += character;
        }
        decision.active.hint = hint;
      }
      return decision;
    },
    apply(decision) {
      ledger.apply(decision);
      if (decision.op !== 'keep') {
        failedSupply = null;
        lastPlanCommit = now();
        planCommits.set(decision.active.key, lastPlanCommit);
        if (planCommits.size > 128) planCommits.delete(planCommits.keys().next().value);
        scan = null;
        anchor = null;
        postureReset = true;
        pickupRetries.clear();
      }
    },
    fallback: () => ledger.active ? { op: 'keep', final: ledger.final, active: { ...ledger.active } } : null,
    report: trace,
  });

  function triggerPlan(reason, options) {
    if (!expedition) planner.trigger(reason, options);
  }

  function replan(reason, { cooldownMs, invalidate } = {}) {
    if (ledger.active?.source === 'navigation') {
      journal('navigation_supply_failed', { goal: ledger.active.key, reason });
      ledger.abandonNavigationSupply();
      failedSupply = ledger.active;
      scan = null;
      anchor = null;
      reason = 'navigation_supply_' + reason;
    }
    const key = `${ledger.active?.key}:${ledger.active?.method}:${reason}`;
    const repeats = reopen.get(key) ?? 0;
    if (repeats >= 2 && !invalidate) return;
    reopen.set(key, repeats + 1);
    if (reopen.size > 128) reopen.delete(reopen.keys().next().value);
    ledger.rememberFailure(ledger.active?.method ?? 'unassigned', reason);
    triggerPlan(reason, { cooldownMs, invalidate });
  }

  function requestHandoff(request) {
    if (request.kind === 'lifecycle' && request.reason === 'death') {
      const deathT = Number.isFinite(request.status?.last_death?.t) ? request.status.last_death.t : null;
      if (deathT !== null) {
        if (deathT === lastDeathRequestT) return;
        lastDeathRequestT = deathT;
      } else {
        if (now() - lastDeathRequestAt < 1500) return;
      }
      lastDeathRequestAt = now();
    }
    if (handoff && handoff.priority >= request.priority) return;
    handoff = request;
    ordinaryTurn?.abort(interruptionError(request.reason));
    tacticalTurn?.abort(interruptionError(request.reason));
    if (request.priority > 1) planner.cancel();
    if (request.kind !== 'lifecycle') {
      threatAt ??= performance.now();
      explorationInterrupted ||= ledger.active?.item === 'raw_iron' || Boolean(exploration?.entry);
    }
    journal('threat_detected', { kind: request.kind, reason: request.reason, target: request.target?.id,
      position: request.status?.pos });
    journal('stop_requested', { reason: request.reason, actionId: nextAction });
    stopWork ??= boundary.interrupt({ reason: request.reason });
  }

  async function guard() {
    if (signal?.aborted || terminal) return;
    let status;
    try { status = await client.call('status', undefined, { signal, timeoutMs: 1000 }); }
    catch (error) {
      if (!signal?.aborted && disconnectedErrors.has(codeOf(error))) {
        noteDisconnected();
        if (!disconnected) {
          disconnected = true;
          requestHandoff({ kind: 'lifecycle', reason: 'disconnected', priority: 3 });
        }
        await reconnectSession(signal);
      }
      throw error;
    }
    if (status.alive === false) {
      if (!dead) {
        dead = true;
        pendingDeath = false;
        const droppedItems = { ...(pendingDeathInventory ?? world.inventory) };
        pendingDeathInventory = null;
        requestHandoff({ kind: 'lifecycle', reason: 'death', priority: 4, status,
          deathDimension: normal(status.dimension), droppedItems });
      }
      // 直接返回会让 guardEvent 停在死亡事件之前；复活后同一条 death 事件会被当成
      // 新死亡再次 handoff。这里顺手消费一次事件流，只推进游标。
      const seen = await client.call('events', { since: guardEvent, limit: 50 }, { signal, timeoutMs: 1000 })
        .catch(() => null);
      if (seen) guardEvent = seen.last_seq ?? guardEvent;
      return;
    }
    if (!status.ready || !status.pos || (status.gamemode && String(status.gamemode).toLowerCase() !== 'survival')) return;
    if (dead || disconnected) {
      dead = false;
      disconnected = false;
      noteReconnected();
      if (!handoff) requestHandoff({ kind: 'lifecycle', reason: 'reconnected', priority: 3, status });
    }
    // Dusk/daybreak detection: abort the in-flight ordinary turn so a surface route crossing the
    // boundary stops and the next turn decides from the new light level.
    const night = nightPhase(status);
    if (lastNightPhase === null) lastNightPhase = night;
    else if (night !== lastNightPhase) {
      lastNightPhase = night;
      journal(night ? 'nightfall' : 'daybreak', { time_of_day: status.time_of_day ?? null,
        is_day: status.is_day ?? null, pos: status.pos });
      ordinaryTurn?.abort(interruptionError(night ? 'nightfall' : 'daybreak'));
      if (night) {
        nightStats.startedAt = now();
        nightStats.enteredAt = null;
        nightStats.lastTimeOfDay = status.time_of_day ?? null;
      } else {
        nightUnderground = false;
        nightShelterRetryAt = 0;
        nightSurfaceCells.clear();
        nightSurfaceRejected.clear();
        nightSummary('dawn');
        nightStats = nightCounters({ lastTimeOfDay: status.time_of_day ?? null });
      }
    }
    const [events, nearby] = await Promise.all([
      client.call('events', { since: guardEvent, limit: 50 }, { signal, timeoutMs: 1000 }),
      // A timed-out hostile probe must not swallow a hurt event: the next 250ms poll retries it.
      client.call('get_entities', { radius: 28, types: ['hostile', 'arrow'] }, { signal, timeoutMs: 900 })
        .catch(() => ({ entities: [] })),
    ]);
    guardEvent = events.last_seq ?? guardEvent;
    const hurt = events.events?.filter(event => event.type === 'hurt') ?? [];
    if (hurt.length) {
      hurtAt = now();
      lowHealthGraceUntil = 0;
      lowHealthSheltered = false;
    }
    const died = pendingDeath || (events.events?.some(event => event.type === 'death') ?? false);
    if (died && !dead) {
      const droppedItems = { ...(pendingDeathInventory ?? world.inventory) };
      pendingDeath = false;
      pendingDeathInventory = null;
      if (handoff?.reason === 'death') return;
      dead = true;
      requestHandoff({ kind: 'lifecycle', reason: 'death', priority: 4, status, deathDimension: lastAliveDimension,
        droppedItems });
      return;
    }
    if (status.dimension) lastAliveDimension = normal(status.dimension);
    const entities = (nearby.entities ?? []).filter(entity => entity.type === 'hostile' || entity.name === 'arrow');
    const get = (route, body) => client.call(route, body, { signal, timeoutMs: 900 });
    // handover() re-runs the guard after the suffocation hurt event was consumed; the recent
    // in-wall observation (or the pending handoff reason) keeps the head read alive.
    const forceHeadCheck = handoff?.reason === 'in_wall' || now() - inWallSeenAt <= 1500;
    const observed = await observeHazard(client, status, { hurt, emergency: ledger.emergency,
      signal, hurtAt, now: now(), entities, includeCreeper: false, forceHeadCheck });
    let { hazard } = observed;
    if (hazard === 'in_wall') inWallSeenAt = now();
    if (lowHealthSheltered && hazard === 'low_health' && !hurt.length) {
      const mobs = entities.filter(entity => entity.name !== 'arrow');
      const inGrace = now() < lowHealthGraceUntil;
      const freshShooter = inGrace && mobs.some(entity => rangedMobs.has(entity.name)
        && (entity.dist ?? distance(status.pos, entity.pos)) <= 18)
        ? await exposedShooter(status, mobs) : false;
      if (inGrace && !freshShooter) hazard = null;
      else {
        const terrain = createTacticalTerrain(get, { maxReads: 64, rayReadBlock: scanOccludedBlock });
        if (await safeToLeaveRecovery(status, mobs, terrain.arrowCover)) hazard = null;
        else {
          lowHealthSheltered = false;
          lowHealthGraceUntil = 0;
        }
      }
    }
    const target = !hazard && await detectCombatThreat(get, status, entities, routePoint, {
      recentHurt: hurt.length > 0 || now() - hurtAt <= 2500, readBlock: scanBlock,
      rayReadBlock: scanOccludedBlock,
    });
    lastGuard = { status, entities, hazard, target, at: performance.now() };
    if (hazard && hazard !== ledger.emergency?.hazard) {
      requestHandoff({ kind: 'emergency', reason: hazard, priority: 2, status });
    } else if (target && !ledger.emergency && !tacticalTurn && target.name !== resourceMob
      && !(waterRecovery && status.in_water) && performance.now() >= nextCombatAt) {
      requestHandoff({ kind: 'combat', reason: target.name, priority: 1, target, status, routePoint });
    }
  }

  function runGuard() {
    if (guardWork) return guardWork;
    guardWork = guard().catch(error => {
      if (!signal?.aborted) trace('hazard_observation_failed', { code: codeOf(error) });
    }).finally(() => { guardWork = null; });
    return guardWork;
  }

  function beginWaterRecovery() {
    const episode = ensureWaterEpisode();
    waterRecovery ??= { shore: null, driftDir: null,
      failedShores: episode?.failedShores ?? new Set(),
      failedBanks: episode?.failedBanks ?? new Set(),
      backedOffBanks: episode?.backedOffBanks ?? new Set(),
      pluggedSources: episode?.pluggedSources ?? new Set(),
      dugExits: episode?.dugExits ?? new Set(),
      stage: episode?.stage ?? 1,
      lastPos: [...world.status.pos], stallCount: 0, driftSteps: 0, driftCycles: 0, startedAt: now(), lastProgressAt: now() };
    if (episode) waterRecovery.stage = episode.stage;
    return waterRecovery;
  }

  // Night ordinary movement only walks cells under a non-tree roof. Unknown reads are not a
  // rejection retry: the caller pauses and re-plans next turn with a fresh reader.
  function nightStepOptions() {
    if (!nightPhase(world.status) || !nightUnderground) return {};
    const read = scanReader(ordinaryTurn?.signal ?? signal, 240, { allowOccluded: true }).read;
    if (nightSurfaceCells.size > 512) nightSurfaceCells.clear();
    const surface = new Set();
    const blocked = pos => surface.has(pos.join(','))
      || (nightSurfaceCells.get(pos.join(',')) ?? 0) > now();
    return {
      allowed: pos => !blocked(pos),
      validateStep: async (state, point) => {
        const cell = gridCell(point);
        if (!await read(cell)) {
          nightUnknownStep = true;
          return false;
        }
        if (await columnRoofed(read, cell, { depth: 12 })) return true;
        surface.add(cell.join(','));
        nightSurfaceCells.set(cell.join(','), now() + 60000);
        return false;
      },
    };
  }
  async function move(candidate, goal, { range = 3.2, avoidWater = false, rules, budgetMs,
    allowed, validateStep, validateCut } = {}) {
    const before = world.status.pos;
    routePoint = candidate.pos;
    const nightOptions = nightStepOptions();
    const outcome = await smartMoveTo(candidate.pos, { range, avoidWater, rules, budgetMs,
      signal: ordinaryTurn?.signal ?? signal, allowed: allowed ?? nightOptions.allowed,
      validateStep: validateStep ?? nightOptions.validateStep, validateCut });
    if (nightUnknownStep) {
      nightUnknownStep = false;
      await pause(300, undefined, { signal: ordinaryTurn?.signal ?? signal }).catch(() => {});
    }
    if (outcome.status === 'arrived') jevMemory?.recordNavSuccess(candidate.pos);
    if (outcome.progressed) trace('goal_progress', { goal: goal.key, target: candidate.pos });
    if (outcome.progressed && (goal.method === 'hunt' && candidate.kind === 'hunt'
      || goal.method === 'surface_gather' && distance(before, candidate.pos) > 8 && distance(world.status.pos, candidate.pos) <= 8
      || goal.method === 'underground_mine' && Math.abs(before[1] - candidate.pos[1]) - Math.abs(world.status.pos[1] - candidate.pos[1]) >= 0.5)) {
      ledger.progress();
      reopen.clear();
    }
    if (terminalMove.has(outcome.status) && world.status.in_water && now() >= waterRecoveryCooldownUntil) {
      beginWaterRecovery();
    }
    return outcome;
  }
  function moveSegment(pos, rules, localRadius, options = {}) {
    routePoint = pos;
    const nightOptions = nightStepOptions();
    return smartMoveTo.segment(pos, { range: 0.38, rules, localRadius,
      signal: ordinaryTurn?.signal ?? signal, ...nightOptions, ...options });
  }

  async function eat(item, emergency = false) {
    const { food, health } = world.status;
    await actions.call('use_item', foodBody(item), { emergency });
    if (!(world.status.food > food || world.status.health > health)) throw new Error('food_effect_unconfirmed');
  }

  function foodForOrdinaryTurn() {
    return hungryForFood(world.status) && (world.status.nearest_hostile?.dist ?? Infinity) > 5
      ? foodIn(world) : undefined;
  }

  async function handover() {
    let request = handoff;
    if (!request) return;
    let confirmed = false;
    for (let attempt = 0; attempt < 3 && !signal?.aborted && now() < deadlineAt; attempt++) {
      const stopped = stopWork ? await stopWork : null;
      stopWork = null;
      confirmed = stopped ? stopped.status !== 'reconcile_required' : await boundary.confirmStop({ onlyIfNeeded: true });
      if (confirmed) break;
      journal('stop_unconfirmed', { reason: request.reason, attempt: attempt + 1, actionId: nextAction });
      await pause(125, undefined, { signal });
    }
    while (!confirmed && !signal?.aborted && now() < deadlineAt) {
      confirmed = await boundary.confirmIdle();
      if (confirmed) break;
      else await pause(350, undefined, { signal });
    }
    if (!confirmed || signal?.aborted || now() >= deadlineAt) return;
    const observed = await refreshStatus().catch(() => null);
    if (!navigationIdle(observed)) {
      await pause(250, undefined, { signal });
      return;
    }
    await runGuard();
    request = handoff;
    handoff = null;
    journal('stop_confirmed', { reason: request.reason, actionId: nextAction });
    if (request.kind === 'lifecycle') {
      if (request.reason === 'death') {
        const lastDeath = request.status?.last_death ?? world.status?.last_death ?? null;
        const deathDimension = request.deathDimension ?? lastAliveDimension;
        const plan = planDeathDropRecovery(lastDeath, { deathDimension });
        const route = plan.action === 'recover'
          ? captureRoute({ safePositions: ledger.safePositions, crumbs: exploration?.crumbs ?? [], dugCells,
            dimension: deathDimension, dropPos: plan.pos })
          : null;
        ledger.noteDeath();
        sectionCache?.reset();
        rareOreScanKey = null;
        nextOreRetryAt = 0;
        nextRareOreRetryAt = 0;
        jevMemory?.noteLifecycle('death', { at: now() });
        prepareWorkbenchForMining = false;
        ground = null;
        anchorTriedAt = -Infinity;
        if (exploration) {
          exploration.entry = null;
          exploration.surveyed = null;
          exploration.returning = false;
          exploration.crumbs = [];
          if (exploration.branch) {
            exploration.branch.pending = null;
            exploration.branch.displacedSince = null;
            exploration.branch.lastAdvanceAt = now();
          }
        }
        if (expedition) expedition = createIronExpedition();
        verifiedStand = undefined;
        gateReleased = false;
        ledger.emergency = null;
        waterRecovery = null;
        waterRecoveryCooldownUntil = 0;
        waterEpisode = null;
        pendingPitExit = null;
        foodSubgoalKey = null;
        foodSubgoalSince = 0;
        watchdog.lastProgressAt = now();
        watchdog.levelTriggered = 0;
        watchdog.demandKey = null;
        watchdog.demandHighWater.clear();
        watchdog.recentCells.clear();
        exploreExhaustedRounds = 0;
        exploreOrigin = null;
        strandedCell = null;
        strandedPathFails = 0;
        scan = null;
        anchor = null;
        pickupRetries.clear();
        stationSiteRetries.clear();
        // A respawn starts a fresh night segment: the audit restarts if it is still night.
        nightStats = nightCounters({ startedAt: nightPhase(world.status) ? now() : null,
          lastTimeOfDay: world.status?.time_of_day ?? null });
        nightUnderground = false;
        nightShelter = null;
        nightDropSkip.clear();
        supplyBase = null;
        if (plan.action === 'recover') {
          const site = createDropSite(plan, { at: now(), id: nextDropId++, route,
            items: request.droppedItems ?? world.inventory });
          dropSites.push(site);
          // Tools/gear are recovered immediately; other sites wait for the demand graph.
          deathDrops = hasSurvivalItem(site.items) ? site : null;
          trace('death_drops_planned', { siteId: site.id, pos: plan.pos, dimension: plan.dimension,
            cause: plan.cause, stands: route.stands.length, dugCells: route.dugCells.length,
            items: Object.keys(site.items).length });
        } else {
          trace('death_drops_skipped', { reason: plan.reason, cause: plan.cause ?? null });
        }
        persistDropSites();
        // The consumed death snapshot must never leak into a later death: until the next
        // refresh the world holds no inventory, so a queued second death plans empty drops.
        pendingDeathInventory = null;
        world.inventory = {};
        world.items = [];
      }
      if (world.status.ready && world.status.alive) {
        await refresh();
        if (!task.initialMethod) triggerPlan('reconnected', { invalidate: true });
      }
      return;
    }
    if (!world.status.alive || !world.status.ready || !lastGuard) return;
    if (lastGuard.hazard) {
      ledger.emergency = { hazard: lastGuard.hazard, safeSince: null, failed: new Set(), started: performance.now() };
      nextRecoveryAt = -Infinity;
      resumeNeeded = true;
    } else if (request.kind === 'combat' && lastGuard.target) {
      resumeNeeded = true;
      await fight({ short: true, routePoint: request.routePoint });
    } else {
      resumeNeeded = true;
    }
  }

  async function fight({ short, routePoint, forceRecovery = false, maxBlockReads = 640,
    corneredFight = false, budgetMs } = {}) {
    // An emergency fight on an open surface at night is the one allowed surface action besides
    // shelter entry; count it for the night summary.
    if (nightPhase(world.status) && !nightUnderground) nightStats.emergencySurfaceActions++;
    const turn = new AbortController();
    tacticalTurn = turn;
    const combatSignal = signal ? AbortSignal.any([signal, turn.signal]) : turn.signal;
    const selectTactic = actionPolicy === 'legacy' ? null : async ({
      state, items, mobs, environment, currentMode, hasFood, canSeal, hasRetreat, hasCover, weapon, hurtAgoS,
    }) => {
      const counts = aggregateInventory({ items });
      const context = buildCombatContext({
        state,
        inventory: counts,
        reservations: world.reservations,
        mobs,
        environment,
        currentMode,
        hurtAgoS,
      });
      const candidates = buildCombatCandidates({ mobs, hasFood, canSeal, hasRetreat, hasCover, weapon });
      return selectJevAction({
        module: 'combat',
        mode: actionPolicy,
        jev,
        context,
        candidates,
        generation: currentGeneration(),
        isCurrent: isCombatGenerationCurrent,
        signal: combatSignal,
        trace: journal,
        now,
      });
    };
    let outcome;
    try {
      outcome = await clearHostiles({
        call(route, body, options) {
          if (route === 'get_block' || route === 'get_section' || route === 'status'
            || route === 'get_entities' || route === 'events' || route === 'inventory') {
            return client.call(route, body, options);
          }
          if (combatSignal.aborted) throw new Error('interrupted');
          const actionId = ++nextAction;
          journal('action_dispatched', { actionId, route, body, tactical: true });
          return client.call(route, body, options);
        },
      }, {
        short, routePoint, signal: combatSignal, boundary, posture, forceRecovery, alreadyStopped: true,
        maxBlockReads, blockedMs: 2250, corneredFight, readBlock: scanBlock,
        rayReadBlock: scanOccludedBlock,
        budgetMs: Math.min(budgetMs ?? (short ? 14000 : 35000), deadlineAt - now()), reservations: world.reservations,
        threatAt, selectTactic,
        retreatPositions: dimension => dimension === world.status.dimension
          ? [...ledger.safePositions, ...exploration?.crumbs ?? [], ...expedition?.path.map(ironCenter) ?? []] : [],
        onState: mode => journal('combat_state', { mode, actionId: nextAction }),
        onEvidence: (event, data) => journal(event, { ...data, actionId: nextAction }),
      });
    } catch (error) {
      outcome = { status: codeOf(error) };
    } finally {
      tacticalTurn = null;
    }
    if (outcome.status === 'escape_blocked') nextCombatAt = performance.now() + 1000;
    else if (outcome.status === 'in_water') {
      // Water combat is unwinnable: hand the body to the shore recovery instead of letting the
      // guard pull the same fight back while we are still swimming.
      nextCombatAt = performance.now() + 800;
      threatAt = undefined;
      await refreshStatus().catch(() => {});
      if (world.status?.in_water) beginWaterRecovery();
    } else if (outcome.status === 'airborne_stalled') {
      nextCombatAt = performance.now() + 750;
      threatAt = undefined;
    } else if (combatUnavailable.has(outcome.status)) {
      nextCombatAt = performance.now() + 750;
      await refreshStatus().catch(() => {});
    } else if (outcome.status !== 'cancelled') threatAt = undefined;
    journal('combat_ended', { reason: outcome.status, actionId: nextAction });
    return outcome;
  }

  // A ranged mob with a clear line can still hurt the agent from the shelter, so a blocked
  // low-health escape may only release when every nearby shooter is behind cover.
  async function exposedShooter(status, mobs) {
    const shooters = mobs.filter(entity => rangedMobs.has(entity.name) && entity.pos
      && (entity.dist ?? distance(status.pos, entity.pos)) <= 18);
    if (!shooters.length) return false;
    const terrain = createTacticalTerrain((route, body) =>
      client.call(route, body, { signal, timeoutMs: 1800 }), { maxReads: 32, readBlock: scanBlock,
        rayReadBlock: scanOccludedBlock });
    for (const shooter of shooters) {
      if (await terrain.arrowCover(status.pos, shooter.pos) !== 'blocked') return true;
    }
    return false;
  }
  // Re-read the live body before any release: a guard snapshot taken before a 14 s fight may
  // still name threats that are gone (and miss new ones). `fresh:false` means the observation
  // failed and the fallback snapshot must never be treated as proof of safety.
  async function refreshCombatWorld(fallbackStatus, fallbackEntities) {
    try {
      const [status, scan] = await Promise.all([
        client.call('status', undefined, { signal, timeoutMs: 1800 }),
        client.call('get_entities', { radius: 28, types: ['hostile'] }, { signal, timeoutMs: 1800 }),
      ]);
      world.status = status;
      return { status, entities: scan.entities ?? [], fresh: true };
    } catch {
      return { status: fallbackStatus, entities: fallbackEntities, fresh: false };
    }
  }
  // One release gate shared by the normal low-health exit and the L3 watchdog. Only a fresh,
  // fully safe observation clears the emergency; an observation failure keeps it alive and
  // lengthens the backoff instead of releasing blind.
  async function tryReleaseLowHealthEmergency(emergency, { status: guardStatus, entities = [],
    blockedCount = 1, sealed = false } = {}) {
    const blocked = Math.max(1, blockedCount);
    // Release needs two independent safe frames 125 ms apart: a single sample let a skeleton
    // that re-exposed its ray between the guard poll and the release clear the emergency.
    const sample = async () => {
      const fresh = await refreshCombatWorld(guardStatus, entities);
      if (!fresh.fresh) return { fresh: false, ready: false, status: null };
      const freshMobs = fresh.entities.filter(entity => entity.name !== 'arrow');
      const terrain = createTacticalTerrain((route, body) =>
        client.call(route, body, { signal, timeoutMs: 1800 }), { maxReads: 96, readBlock: scanBlock,
          rayReadBlock: scanOccludedBlock });
      const ready = await lowHealthReleaseReady({
        status: fresh.status, entities: fresh.entities, sealed, blockedCount: blocked,
        hurtAgoMs: now() - hurtAt,
        line: (from, to, height) => terrain.line(from, to, height),
        shooterExposed: () => exposedShooter(fresh.status, freshMobs),
        exitAvailable: () => sealedExitAvailable(terrain.read, fresh.status, world.inventory),
      });
      return { fresh: true, ready, status: fresh.status };
    };
    const first = await sample();
    let ready = first.fresh && first.ready;
    let fresh = first.fresh;
    let damaged = false;
    if (ready) {
      await pause(125, undefined, { signal }).catch(() => {});
      if (signal?.aborted) return { released: false, fresh };
      const second = await sample();
      fresh = second.fresh;
      damaged = Boolean(second.status && first.status
        && (second.status.health ?? 0) < (first.status.health ?? 0));
      ready = second.fresh && second.ready && !damaged;
    }
    if (!ready) {
      if (emergency) {
        emergency.blockedCount = blocked;
        nextRecoveryAt = performance.now() + lowHealthBackoffMs(blocked);
      }
      if (damaged) journal('low_health_release_damaged', { blocks: blocked, actionId: nextAction });
      return { released: false, fresh };
    }
    journal(sealed ? 'low_health_sealed_escape' : 'low_health_cornered_released',
      { blocks: blocked, actionId: nextAction });
    if (emergency) emergency.blockedCount = 0;
    lowHealthSheltered = true;
    lowHealthGraceUntil = now() + 8000;
    ledger.emergency = null;
    nextRecoveryAt = performance.now() + 100;
    return { released: true, fresh: true };
  }

  async function executeEmergency(emergency) {
    if (performance.now() < nextRecoveryAt || handoff) return;
    if (!lastGuard || performance.now() - lastGuard.at > 500) await runGuard();
    if (!lastGuard || handoff) return;
    const { hazard, status, at, entities } = lastGuard;
    world.status = status;
    if (emergency.hazard === 'water' && !hazard && !lastGuard.target && navigationIdle(status)
      && !status.submerged && (status.oxygen ?? 20) >= 16) {
      ledger.emergency = null;
      if (status.in_water) beginWaterRecovery();
      return;
    }
    if (!hazard && !lastGuard.target && navigationIdle(status) && status.on_ground && !status.submerged) {
      emergency.safeSince ??= at;
      if (at - emergency.safeSince >= 100) ledger.emergency = null;
      return;
    }
    emergency.safeSince = null;
    if (hazard && hazard !== emergency.hazard) return;
    if (emergency.hazard === 'low_health') {
      // A boxed-in escape re-ran the whole fight on a flat 800 ms timer: back off exponentially
      // and shrink the block-read budget once the same emergency keeps blocking (40 m night run:
      // ~30 escape_blocked cycles and ~32k get_block in 103 s).
      const blockedCount = emergency.blockedCount ?? 0;
      const nextBlocked = blockedCount + 1;
      const mobs = entities.filter(entity => entity.name !== 'arrow');
      const mobDist = entity => entity.dist ?? (entity.pos ? distance(status.pos, entity.pos) : Infinity);
      const noFood = !foodIn(world) && (world.status?.food ?? status.food ?? 20) < 18;
      const creeperClose = mobs.some(entity => entity.name === 'creeper' && mobDist(entity) < 3.5);
      const cornered = nextBlocked >= 2 && noFood && hasMeleeWeapon(world.inventory)
        && (status.health ?? 0) > 6 && !creeperClose;
      // Placement failures are blocked recovery cycles, not fatal errors: the two shelter paths
      // report seal_place_failed instead of throwing, and every one of them backs off and goes
      // through the shared release gate (fresh safe observation required).
      const placementBlocked = ['seal_place_failed', 'place_failed', 'shelter_unconfirmed',
        'shelter_entry_unconfirmed'];
      const shelterBlocked = ['approach_blocked', 'no_engagement', 'deadline', ...placementBlocked];
      const release = outcomeStatus => tryReleaseLowHealthEmergency(emergency, {
        status, entities, blockedCount: nextBlocked,
        sealed: outcomeStatus === 'low_health_sealed_escape' || Boolean(emergency.dugIn),
      });
      let outcome;
      if (cornered) {
        journal('low_health_cornered_engage', { health: status.health, blocks: blockedCount, actionId: nextAction });
        outcome = await fight({ short: true, forceRecovery: false, corneredFight: true, budgetMs: 14000 });
      } else {
        outcome = await fight({ short: false, forceRecovery: true,
          maxBlockReads: blockedCount > 0 ? 160 : 640 });
      }
      if (shelterBlocked.includes(outcome.status)) {
        if ((await release(outcome.status)).released) return;
        if (!emergency.dugIn) {
          // One forced-recovery round now owns digInShelter(): cut in, seal, and report the hole.
          emergency.dugIn = true;
          journal('low_health_shelter_retry', { reason: outcome.status, actionId: nextAction });
          outcome = await fight({ short: false, forceRecovery: true, maxBlockReads: 320, budgetMs: 14000 });
        }
      }
      if (outcome.status === 'low_health_safe') {
        // The fight itself proved no nearby threat remains (no melee in 16, shooters covered).
        emergency.blockedCount = 0;
        lowHealthSheltered = true;
        lowHealthGraceUntil = now() + 8000;
        ledger.emergency = null;
        nextRecoveryAt = performance.now() + 100;
        return;
      }
      if (outcome.status === 'low_health_sealed_escape') {
        await release(outcome.status);
        return;
      }
      if (['escape_blocked', 'in_water', ...shelterBlocked].includes(outcome.status)) {
        emergency.blockedCount = nextBlocked;
        nextRecoveryAt = performance.now() + lowHealthBackoffMs(nextBlocked);
        await release(outcome.status);
        return;
      }
      if (combatUnavailable.has(outcome.status)) {
        nextRecoveryAt = performance.now() + 750;
        await refreshStatus().catch(() => {});
        if (!world.status?.alive || !world.status?.ready) ledger.emergency = null;
      } else {
        // Any other terminal fight status must not re-enter the fight at once (read storm).
        nextRecoveryAt = performance.now() + 750;
      }
      return;
    }
    let tactic;
    try {
      [tactic] = await survivalChoices(client, world, emergency, signal, entities);
      if (!tactic) {
        if (performance.now() - emergency.started >= 2700) {
          // 3283 identical escape_blocked events in one hour: no tactic means the same retry
          // every 750 ms. Cap the spin, hand the problem to the planner, then back off hard.
          emergency.escapeSpins = (emergency.escapeSpins ?? 0) + 1;
          if (emergency.escapeSpins <= 3) {
            journal('combat_ended', { reason: 'escape_blocked', spins: emergency.escapeSpins, actionId: nextAction });
          }
          if (emergency.escapeSpins === 3) {
            journal('combat_escape_stalled', { pos: status.pos, hazard: emergency.hazard, actionId: nextAction });
            triggerPlan('combat_escape_blocked');
          }
          nextRecoveryAt = performance.now() + (emergency.escapeSpins >= 3 ? 8000 : 750);
        }
        return;
      }
      emergency.escapeSpins = 0;
      const options = { emergency: true, light: true, signal };
      if (tactic.id === 'clear_head') {
        await actions.call('dig', { pos: tactic.pos, collect: false },
          { ...options, timeoutMs: status.in_water || status.submerged ? 12000 : 7000 });
      } else if (tactic.pos && (tactic.id === 'surface_to_shore' || tactic.id === 'retreat_and_eat')) {
        const { pos } = status;
        const pulse = movementPulse(statusPoint(status), tactic.pos, { status });
        await actions.call('control', { ...pulse, ms: Math.max(400, pulse.ms) }, options);
        if (distance(world.status.pos, pos) < 0.15 && !(world.status.oxygen > status.oxygen)) {
          emergency.failed.add(tactic.id + ':' + tactic.pos);
        } else emergency.failed.clear();
      }
      await runGuard();
    } catch (error) {
      if (signal?.aborted || handoff) return;
      if (tactic?.id === 'clear_head' && tactic.pos) {
        emergency.failed.add(`${tactic.id}:${tactic.pos}`);
      }
      trace('emergency_tactic_failed', { tactic: emergency.hazard, code: codeOf(error) });
      if (combatUnavailable.has(codeOf(error))) {
        nextRecoveryAt = performance.now() + 750;
        await refreshStatus().catch(() => {});
        if (!world.status?.alive || !world.status?.ready) ledger.emergency = null;
      } else {
        nextRecoveryAt = performance.now() + 125;
      }
    }
  }

  async function escapeEnclosedWaterPit(_sharedRead, observeSignal) {
    // The shared recovery reader may already have spent its whole budget on the shore search;
    // every probe returning null silently skipped both the plug and the wall cut. Give the
    // forced escape its own bounded reader.
    const read = caveReader(client, observeSignal, 400).read;
    const freshBlock = pos => client.call('get_block', { pos }, { signal: observeSignal, timeoutMs: 1800 }).catch(() => null);
    const [x, y, z] = world.status.pos.map(Math.floor);
    // A connected air pocket is a complete exit: no plug and no wall cut are needed.
    const pocket = await waterAirPocket(read);
    if (observeSignal.aborted || handoff || urgentElsewhere()) return false;
    if (pocket && await swimToWaterPocket(pocket, observeSignal)) return true;
    const material = buildingMaterial(world);
    if (material) {
      const offsets = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]];
      const rawCandidates = [];
      for (const dy of [1, 0]) {
        for (const [dx, dz] of offsets) {
          if (dy === 0 && dx === 0 && dz === 0) continue;
          const pos = [x + dx, y + dy, z + dz];
          if (waterRecovery.pluggedSources.has(pos.join(','))) continue;
          const block = await read(pos);
          if (!isWaterCell(block)) continue;
          const level = Number(block.properties?.level);
          const priority = (level === 0 ? 0 : 2) + (dy === 1 ? 0 : 1);
          rawCandidates.push({ pos, priority });
        }
      }
      if (!rawCandidates.length && !waterRecovery.pluggedSources.has(`${x},${y},${z}`)) {
        const selfWater = await read([x, y, z]);
        if (isWaterCell(selfWater)) rawCandidates.push({ pos: [x, y, z], priority: 4 });
      }

      for (const { pos } of rawCandidates) {
        waterRecovery.pluggedSources.add(pos.join(','));
        try {
          if (pos[0] === x && pos[1] === y && pos[2] === z) {
            await actions.call('control', { jump: true, ms: 250 }, { light: true, signal: observeSignal, emergency: true }).catch(() => {});
            if (observeSignal.aborted || handoff || urgentElsewhere()) return false;
          }
          await actions.call('place', { ...coordinates(pos), item: material }, { light: true, signal: observeSignal, emergency: true });
          if (observeSignal.aborted || handoff || urgentElsewhere()) return false;
          if (standSurface(await freshBlock(pos)) === 1) {
            waterRecovery.driftCycles = 0;
            waterRecovery.stallCount = 0;
            await refresh(observeSignal).catch(() => {});
            return true;
          }
        } catch {
          if (observeSignal.aborted || handoff || urgentElsewhere()) return false;
        }
      }
    }
    for (const [dir, dx, dz] of CARDINAL) {
      const nx = x + dx;
      const nz = z + dz;
      for (const stepY of [y - 1, y]) {
        const standY = stepY + 1;
        const exitKey = `${dir}:${nx},${stepY},${nz}`;
        if (waterRecovery.dugExits.has(exitKey)) continue;
        const floorPos = [nx, stepY, nz];
        const feetPos = [nx, standY, nz];
        const headPos = [nx, standY + 1, nz];
        const aboveHead = [nx, standY + 2, nz];
        const jumpClear = standY > y ? [x, y + 2, z] : null;
        const probe = [floorPos, feetPos, headPos, aboveHead, ...(jumpClear ? [jumpClear] : [])];
        const [floor, feet, head, top, jumpBlock] = await Promise.all(probe.map(read));
        if (standSurface(floor) !== 1 || isWaterCell(floor) || isTraversalHazard(floor)
          || isWaterCell(top) || isTraversalHazard(top)) continue;
        const cuts = [
          ...(jumpClear ? [[jumpBlock, jumpClear]] : []),
          [head, headPos],
          [feet, feetPos],
        ].filter(([block]) => !isBodyClear(block)).map(([, pos]) => pos);
        if (!cuts.length) continue;
        const clearable = await Promise.all(cuts.map(pos => canClearNavigationBlock(read, pos, 'mine', world.inventory)));
        if (!clearable.every(Boolean)) continue;
        waterRecovery.dugExits.add(exitKey);
        let dug = false;
        for (const cutPos of cuts) {
          try {
            await actions.call('dig', { ...coordinates(cutPos), collect: false },
              { light: true, signal: observeSignal, timeoutMs: 12000, emergency: true });
            dug = true;
          } catch {
            if (observeSignal.aborted || handoff || urgentElsewhere()) return false;
            dug = false;
            break;
          }
        }
        if (dug && isBodyClear(await freshBlock(feetPos)) && isBodyClear(await freshBlock(headPos))) {
          waterRecovery.shore = [nx + 0.5, standY, nz + 0.5];
          waterRecovery.driftDir = null;
          waterRecovery.driftCycles = 0;
          waterRecovery.stallCount = 0;
          waterRecovery.bestDist = horizDist(world.status.pos, waterRecovery.shore);
          return true;
        }
      }
    }
    return false;
  }

  function finishDeathDrops(reason, extra = {}) {
    const drops = deathDrops;
    if (!drops) return;
    const totalPicked = dropSites.reduce((sum, site) => sum + site.picked, 0);
    trace('death_drops_done', { reason, siteId: drops.id, picked: drops.picked, totalPicked, ...extra });
    dropSites = dropSites.filter(site => site !== drops);
    deathDrops = null;
    persistDropSites();
  }

  function sweepDropSites() {
    const resumed = resumeDeferredSites(dropSites, { pickaxe: stoneToolGate(world.inventory).tools.pickaxe });
    for (const site of resumed) trace('death_drops_resumed', { siteId: site.id, pos: site.pos });
    if (resumed.length) persistDropSites();
    const expired = dropSites.filter(site => siteExpired(site, now()));
    if (!expired.length) return;
    for (const site of expired) trace('death_drops_expired', { siteId: site.id, pos: site.pos, picked: site.picked });
    dropSites = dropSites.filter(site => !siteExpired(site, now()));
    if (deathDrops && !dropSites.includes(deathDrops)) deathDrops = null;
    persistDropSites();
  }

  const liveDropSites = () => dropSites.filter(site => !siteExpired(site, now()) && !site.defer);
  function excludedDropSites() {
    const excluded = new Set();
    for (const [id, until] of dropSiteExclude) {
      if (until > now()) excluded.add(id); else dropSiteExclude.delete(id);
    }
    return excluded;
  }

  const demandOptions = () => ({
    surfaceY: exploration?.surface?.[0]?.[1] ?? null,
    dropSites: liveDropSites(),
    exclude: excludedDropSites(),
  });

  // Night drop access: the site itself must be roofed, and the captured route stands near it
  // must be roofed too. The captured route is the path evidence; no second search is issued.
  async function nightDropAccess(site, observeSignal) {
    const read = scanReader(observeSignal, 32, { allowOccluded: true }).read;
    if (!await columnRoofed(read, site.pos, { depth: 12 })) return { ok: false, reason: 'night_surface' };
    if (manhattan(world.status.pos, site.pos) <= 12) return { ok: true };
    const stands = (site.route?.stands ?? []).filter(stand => stand.dimension === normal(world.status.dimension)
      && manhattan(stand.pos, site.pos) <= 12).slice(-3);
    if (!stands.length) return { ok: false, reason: 'night_no_route' };
    for (const stand of stands) {
      if (!await columnRoofed(read, stand.pos, { depth: 12 })) {
        return { ok: false, reason: 'night_surface_route' };
      }
    }
    return { ok: true };
  }
  async function survivalDropSite(observeSignal) {
    const candidates = liveDropSites().filter(site => hasSurvivalItem(site.items));
    if (!nightPhase(world.status)) {
      return pickDropSite(candidates, { now: now(), pos: world.status.pos, dimension: normal(world.status.dimension) });
    }
    const checked = [];
    for (const site of candidates) {
      const decision = dropSiteDecision({ site, pos: world.status.pos, night: true });
      if (!decision.dispatch) {
        if (nightDropSkip.get(site.id) !== nightStats.startedAt) {
          nightDropSkip.set(site.id, nightStats.startedAt);
          journal('death_drops_abandoned', { siteId: site.id, pos: site.pos, reason: decision.reason,
            distance: Math.round(decision.distance) });
        }
        continue;
      }
      const access = await nightDropAccess(site, observeSignal);
      if (!access.ok) {
        if (nightDropSkip.get(site.id) !== nightStats.startedAt) {
          nightDropSkip.set(site.id, nightStats.startedAt);
          journal('death_drops_abandoned', { siteId: site.id, pos: site.pos, reason: access.reason,
            distance: Math.round(manhattan(world.status.pos, site.pos)) });
        }
        continue;
      }
      checked.push(site);
    }
    return pickDropSite(checked, { now: now(), pos: world.status.pos, dimension: normal(world.status.dimension) });
  }

  function noteDropProgress(drops, outcome, targetKind = null) {
    const after = manhattan(world.status.pos, drops.pos);
    const failuresBefore = drops.zeroProgressFailures;
    const exhausted = noteSiteOutcome(drops, outcome, { now: now(), distance: after, targetKind });
    if (drops.zeroProgressFailures > failuresBefore) {
      trace('death_drops_approach_failed', { siteId: drops.id,
        reason: targetKind === 'waypoint' && outcome.status === 'arrived' ? 'waypoint_arrived' : outcome.status,
        failures: drops.zeroProgressFailures, distance: Math.round(after) });
    }
    if (!exhausted) return;
    if (needsDropPickaxe(drops)) {
      drops.defer = { reason: 'needs_pickaxe' };
      deathDrops = null;
      trace('death_drops_deferred', { siteId: drops.id, reason: 'needs_pickaxe', distance: Math.round(after) });
      persistDropSites();
      return;
    }
    finishDeathDrops('approach_failed');
  }

  function needsDropPickaxe(drops) {
    return shouldDeferForPickaxe(drops, { pos: world.status.pos,
      pickaxe: stoneToolGate(world.inventory).tools.pickaxe });
  }

  async function findDeathPortal(observeSignal, radius) {
    const found = await client.call('find_blocks', { types: ['nether_portal'], radius, limit: 12 },
      { signal: observeSignal, timeoutMs: 2500 }).catch(() => null);
    const lowest = new Map();
    for (const block of found?.blocks ?? []) {
      if (!Array.isArray(block.pos) || block.pos.length !== 3 || !block.pos.every(Number.isFinite)) continue;
      const key = `${block.pos[0]},${block.pos[2]}`;
      const kept = lowest.get(key);
      if (!kept || block.pos[1] < kept[1]) lowest.set(key, block.pos);
    }
    return [...lowest.values()]
      .map(pos => ({ pos, distance: manhattan(world.status.pos, pos) }))
      .sort((left, right) => left.distance - right.distance)
      .map(entry => entry.pos)[0] ?? null;
  }

  // 站进传送门等待维度切换；切换后进入拾取，或在回程时结束。
  async function enterDeathPortal(observeSignal, targetDimension, next) {
    const drops = deathDrops;
    if (!drops) return;
    if (!drops.portal || drops.portalFor !== targetDimension) {
      const portal = next === 'finish'
        ? drops.returnPortal ?? await findDeathPortal(observeSignal, 48)
        : await findDeathPortal(observeSignal, 128);
      if (observeSignal.aborted || handoff) return;
      if (!portal) return finishDeathDrops('portal_unavailable', { targetDimension });
      drops.portal = portal;
      drops.portalFor = targetDimension;
    }
    const from = normal(world.status.dimension);
    const transition = async () => {
      await refreshStatus(observeSignal).catch(() => {});
      const current = normal(world.status.dimension);
      if (!current || current === from) return false;
      drops.portal = null;
      drops.portalFor = null;
      drops.failures = 0;
      if (current !== drops.originDimension) drops.crossed = true;
      trace('death_drops_portal', { from, to: current, next });
      if (next === 'collect') {
        drops.phase = 'collect';
        drops.returnPortal = await findDeathPortal(observeSignal, 16);
      } else {
        finishDeathDrops('recovered_returned', { dimension: current });
      }
      return true;
    };
    if (distance(world.status.pos, drops.portal) > 1.5) {
      let outcome;
      try {
        outcome = await smartMoveTo(drops.portal, { range: 1, rules: DEATH_DROP_ROUTE, budgetMs: 12000, signal: observeSignal });
      } catch (error) {
        if (observeSignal.aborted || handoff) return;
        if (!['path_not_found', 'search_exhausted', 'stalled'].includes(codeOf(error))) throw error;
        drops.failures++;
        trace('death_drops_portal_failed', { phase: 'approach', reason: codeOf(error), failures: drops.failures });
        if (drops.failures >= 3) finishDeathDrops('portal_failed', { targetDimension });
        return;
      }
      if (observeSignal.aborted || handoff) return;
      if (await transition()) return;
      if (['path_not_found', 'search_exhausted', 'stalled', 'missing_material'].includes(outcome.status)) {
        drops.failures++;
        trace('death_drops_portal_failed', { phase: 'approach', reason: outcome.status, failures: drops.failures });
        if (drops.failures >= 3) finishDeathDrops('portal_failed', { targetDimension });
      }
      return;
    }
    const until = now() + 15000;
    while (now() < until && !observeSignal.aborted && !handoff) {
      try { await pause(500, undefined, { signal: observeSignal }); } catch { return; }
      if (await transition()) return;
    }
    if (observeSignal.aborted || handoff) return;
    drops.failures++;
    trace('death_drops_portal_failed', { phase: 'wait', failures: drops.failures, targetDimension });
    if (drops.failures >= 3) finishDeathDrops('portal_failed', { targetDimension });
  }

  // 掉落物是实体，会落到有地板处；死亡坐标可能是自己挖空的洞。优先导航到实体，其次回放路线落脚点。
  // Bag gains are the receipt: an entity can despawn or fall out of the 40-entity scan while the
  // item is already in the inventory. Decrement the site's remaining counts from the delta.
  function noteDropGains(drops, before, after) {
    const gains = {};
    for (const [item, count] of Object.entries(after ?? {})) {
      const delta = count - (before?.[item] ?? 0);
      if (delta > 0) gains[item] = delta;
    }
    for (const [item, count] of Object.entries(gains)) {
      if (drops.items && drops.items[item] != null) drops.items[item] = Math.max(0, drops.items[item] - count);
    }
    return gains;
  }
  async function dropApproachTarget(drops, observeSignal) {
    // Widen the scan so the whole 12-block pickup radius around the death point is visible from
    // up to 16 blocks away; a failed scan must never be mistaken for an empty site.
    const away = manhattan(world.status.pos, drops.pos);
    const radius = Math.max(16, Math.min(32, Math.ceil(away) + 12));
    const found = await client.call('get_entities', { radius, types: ['item'] },
      { signal: observeSignal, timeoutMs: 1200 }).catch(() => null);
    const scanned = found?.entities ?? [];
    const present = scanned.filter(entity => Array.isArray(entity.pos) && distance(entity.pos, drops.pos) <= 12);
    const near = present.filter(entity => !drops.ignored.has(entity.id));
    const missing = missingGearItems(drops.items, world.inventory);
    const ranked = rankDropEntities(near, { siteItems: drops.items, inventory: world.inventory,
      pos: world.status.pos });
    // The server returns the nearest 40 entities. A full reply without the missing key gear
    // proves nothing about the drop pile: approach the recorded route and scan from closer.
    const truncated = scanned.length >= DROP_SCAN_CAP;
    const gearSeen = missing.length > 0 && ranked.some(entry => missing.includes(entry.item));
    const [waypoint] = routeWaypoints(drops, { pos: world.status.pos,
      dimension: normal(world.status.dimension), limit: 1, skip: drops.skippedWaypoints });
    if (ranked.length && (!truncated || !missing.length || gearSeen || !waypoint)) {
      const best = ranked[0];
      return { pos: [...best.entity.pos], kind: 'item', id: best.entity.id, item: best.entity.item ?? null };
    }
    if (waypoint) return { pos: waypoint, kind: 'waypoint' };
    return { pos: [...drops.pos], kind: 'site', scanned: Boolean(found), present: present.length };
  }

  // 死亡掉落回收：跨维度先走最近的传送门；同维度走回掉落点逐个拾取。
  // 战斗/危险中断由主循环重入，这里每次只推进一步。
  async function recoverDeathDrops(observeSignal) {
    const drops = deathDrops;
    if (!drops) return;
    if (siteExpired(drops, now())) return finishDeathDrops('expired', { items: Object.keys(drops.items ?? {}) });
    if (!world.status?.pos) return;
    const current = normal(world.status.dimension);
    if (!drops.originDimension) drops.originDimension = current;
    if (drops.dimension && current && drops.dimension !== current) {
      if (!drops.crossChecked) {
        const portal = await findDeathPortal(observeSignal, 128);
        if (observeSignal.aborted || handoff) return;
        const estimate = estimateDropDistance({ respawn: world.status.pos, respawnDimension: current,
          dropPos: drops.pos, dropDimension: drops.dimension, portal });
        if (!estimate) return finishDeathDrops('cross_dimension_unavailable', { dimension: drops.dimension });
        if (estimate.distance > DEATH_DROP_MAX_DISTANCE) {
          return finishDeathDrops('cross_dimension_too_far', { distance: Math.round(estimate.distance),
            legs: estimate.legs.map(Math.round) });
        }
        drops.crossChecked = true;
        drops.portal = portal;
        drops.portalFor = drops.dimension;
        trace('death_drops_cross_dimension', { distance: Math.round(estimate.distance), legs: estimate.legs.map(Math.round) });
      }
      return enterDeathPortal(observeSignal, drops.dimension, 'collect');
    }
    const dist = manhattan(world.status.pos, drops.pos);
    // 拾取扫描只看当前位置 16 格内的实体；退远后必须重新接近，否则会把未捡完的站点当成 cleared。
    if (drops.arrived && dist > 12) drops.arrived = false;
    if (!drops.arrived && dist > DEATH_DROP_MAX_DISTANCE) {
      journal('death_drops_abandoned', { siteId: drops.id, pos: drops.pos, reason: 'too_far',
        distance: Math.round(dist) });
      return finishDeathDrops('too_far', { distance: Math.round(dist) });
    }
    // A site only counts as cleared when the recorded key-gear gap is empty: a full 40-entity
    // scan or a despawned entity is not proof by itself. Budget three retries before giving up.
    const complete = reason => {
      const remaining = missingGearItems(drops.items, world.inventory);
      if (reason === 'cleared' && remaining.length) {
        drops.failures = (drops.failures ?? 0) + 1;
        trace('death_drops_gear_remaining', { siteId: drops.id, remaining, failures: drops.failures });
        if (drops.failures < 3) {
          drops.arrived = false;
          drops.nextAttemptAt = now() + 1500;
          return;
        }
        return finishDeathDrops('gear_unrecovered', { remaining });
      }
      if (drops.crossed && drops.originDimension && normal(world.status.dimension) !== drops.originDimension) {
        drops.phase = 'return';
        return enterDeathPortal(observeSignal, drops.originDimension, 'finish');
      }
      return finishDeathDrops(reason);
    };
    if (!drops.arrived && dist > 2.5) {
      if (now() < (drops.nextAttemptAt ?? 0)) {
        await pause(200, undefined, { signal: observeSignal }).catch(() => {});
        return;
      }
      const target = await dropApproachTarget(drops, observeSignal);
      if (observeSignal.aborted || handoff) return;
      const beforeMove = { ...world.inventory };
      // The item scan already found no drop entity within 12 blocks of the death point: walking
      // into a submerged or excavated cell for despawned drops only burns the route budget.
      if (target.kind === 'site' && target.scanned && !target.present && dist <= 16) {
        return complete('cleared');
      }
      let outcome;
      try {
        outcome = await smartMoveTo(target.pos, { range: target.kind === 'item' ? 0.6 : 2,
          rules: DEATH_DROP_ROUTE, budgetMs: target.kind === 'waypoint' ? 6000 : 18000,
          signal: observeSignal, validateStep: nightStepOptions().validateStep });
      } catch (error) {
        if (observeSignal.aborted || handoff) return;
        if (!['path_not_found', 'search_exhausted', 'stalled'].includes(codeOf(error))) throw error;
        outcome = { status: codeOf(error) };
      }
      if (observeSignal.aborted || handoff) return;
      if (outcome.status === 'arrived' && target.kind === 'waypoint') {
        // A waypoint in reach reports "arrived" without moving: consume it so the next turn picks
        // the next stop (or the site itself) instead of re-selecting the same cell forever.
        drops.skippedWaypoints ??= new Set();
        const key = waypointKey(target.pos);
        if (!drops.skippedWaypoints.has(key)) {
          drops.skippedWaypoints.add(key);
          trace('death_drops_waypoint_skipped', { siteId: drops.id, pos: target.pos,
            distance: Math.round(manhattan(world.status.pos, drops.pos)) });
        }
      }
      if (outcome.status === 'arrived' && target.kind !== 'waypoint') {
        drops.arrived = true;
        // 走到实体 0.6 格内时物品已自动进包，这里补记 picked，否则计数永远是 0。
        if (target.kind === 'item') {
          await refresh(observeSignal).catch(() => {});
          const gains = noteDropGains(drops, beforeMove, world.inventory);
          const after = await client.call('get_entities', { radius: 16, types: ['item'] },
            { signal: observeSignal, timeoutMs: 1200 }).catch(() => null);
          const gone = after && !(after.entities ?? []).some(entity => entity.id === target.id);
          if (gone || Object.keys(gains).length) {
            drops.picked++;
            trace('death_drops_pickup', { siteId: drops.id, item: target.item, pos: target.pos, gains });
          }
        }
        trace('death_drops_arrived', { siteId: drops.id, target: target.kind,
          distance: Math.round(manhattan(world.status.pos, drops.pos)) });
        persistDropSites();
      }
      noteDropProgress(drops, outcome, target.kind);
      return;
    }
    drops.arrived = true;
    const { entities } = await client.call('get_entities', { radius: 16, types: ['item'] },
      { signal: observeSignal, timeoutMs: 1200 }).catch(() => ({ entities: [] }));
    const near = (entities ?? []).filter(entity => Array.isArray(entity.pos)
      && distance(entity.pos, drops.pos) <= 12 && !drops.ignored.has(entity.id));
    const ranked = rankDropEntities(near, { siteItems: drops.items, inventory: world.inventory,
      pos: world.status.pos }).slice(0, 3).map(entry => entry.entity);
    if (!ranked.length) return complete('cleared');
    for (const target of ranked) {
      if (observeSignal.aborted || handoff) return;
      const before = { ...world.inventory };
      let outcome;
      try {
        outcome = await smartMoveTo(target.pos, { range: 0.6, rules: DEATH_DROP_PICKUP, budgetMs: 6000,
          signal: observeSignal, maxSteps: 3, validateStep: nightStepOptions().validateStep });
      } catch (error) {
        if (observeSignal.aborted || handoff) return;
        drops.ignored.add(target.id);
        trace('death_drops_pickup_failed', { item: target.item ?? null, reason: codeOf(error) });
        continue;
      }
      if (observeSignal.aborted || handoff) return;
      try { await pause(120, undefined, { signal: observeSignal }); await refresh(observeSignal); }
      catch { return; }
      const gains = noteDropGains(drops, before, world.inventory);
      const after = await client.call('get_entities', { radius: 16, types: ['item'] },
        { signal: observeSignal, timeoutMs: 1200 }).catch(() => null);
      const still = (after?.entities ?? []).some(entity => entity.id === target.id);
      if (!still || Object.keys(gains).length) {
        drops.picked++;
        drops.stuck = 0;
        trace('death_drops_pickup', { item: target.item ?? null, pos: target.pos, gains });
        persistDropSites();
      } else {
        drops.ignored.add(target.id);
        drops.stuck++;
        trace('death_drops_pickup_stuck', { item: target.item ?? null, status: outcome.status, pos: target.pos });
        if (drops.stuck >= 6) return complete('stuck');
      }
    }
  }
  // Water recovery outranks the low-health emergency it escaped from, but not a new lethal
  // hazard (creeper/fire/in_wall) that must preempt navigation.
  const urgentElsewhere = () => Boolean(ledger.emergency && !['low_health', 'water'].includes(ledger.emergency.hazard));
  // water to a neighbouring column whose top is air. Cache the probe for a second so the
  // per-tick recovery loop does not re-read the whole neighbourhood.
  async function waterAirPocket(read) {
    const at = now();
    const key = gridCell(world.status.pos).join(',');
    if (waterRecovery.airPocket && waterRecovery.airPocketKey === key) return waterRecovery.airPocket;
    if (at - (waterRecovery.airPocketSearchedAt ?? -Infinity) < 1000) return waterRecovery.airPocket ?? null;
    waterRecovery.airPocketSearchedAt = at;
    const pocket = await findWaterAirPocket(read, world.status.pos, { radius: 3, maxRise: 4 });
    waterRecovery.airPocket = pocket;
    waterRecovery.airPocketKey = key;
    if (pocket) journal('water_air_pocket', { pos: world.status.pos, column: pocket.column,
      rise: pocket.rise, steps: pocket.steps });
    return pocket;
  }
  async function swimToWaterPocket(pocket, observeSignal) {
    const before = [...world.status.pos];
    const horizontal = horizDist(before, pocket.pos);
    const [px, , pz] = gridCell(before);
    const onColumn = px === pocket.column[0] && pz === pocket.column[2];
    const rising = horizontal <= 0.55 || onColumn;
    // A head already above water needs no air pocket: the remaining problem is footing, and the
    // plug/dig escape must own that decision. Only a submerged body swims for air.
    if (rising && !world.status.submerged) return false;
    const target = rising ? [before[0], before[1] + 1.2, before[2]] : pocket.pos;
    const pulse = movementPulse(statusPoint(world.status), target, { status: world.status });
    await actions.call('control', { ...pulse, jump: rising, forward: !rising, ms: Math.max(260, Math.min(pulse.ms, 480)) },
      { light: true, signal: observeSignal, emergency: true }).catch(() => {});
    if (observeSignal.aborted || handoff || urgentElsewhere()) return false;
    if (world.status.submerged && (world.status.oxygen ?? 20) <= 12) {
      await runGuard();
      return false;
    }
    const after = world.status.pos;
    const reached = rising
      ? after[1] > before[1] + 0.1 || !world.status.submerged
      : horizDist(before, after) > 0.1;
    if (!reached) return false;
    waterRecovery.stallCount = 0;
    waterRecovery.lastProgressAt = now();
    if (waterEpisode) waterEpisode.lastProgressAt = waterRecovery.lastProgressAt;
    return true;
  }
  // No pocket and no floor: place a block into the water under/next to the body so the body has
  // a support to stand on before any ceiling cut.
  async function placeWaterSupport(observeSignal) {
    const material = buildingMaterial(world);
    if (!material) return false;
    // Feet cell: floor, not round (a body at y=72.7 stands in cell 72).
    const [x, y, z] = world.status.pos.map(Math.floor);
    const freshBlock = pos => client.call('get_block', { pos }, { signal: observeSignal, timeoutMs: 1800 })
      .catch(() => null);
    const candidates = [[x, y, z], ...[...CARDINAL].flatMap(([, dx, dz]) =>
      [[x + dx, y, z + dz], [x + dx, y - 1, z + dz]])];
    for (const pos of candidates) {
      if (!isWaterCell(await freshBlock(pos))) continue;
      try {
        if (pos[0] === x && pos[1] === y && pos[2] === z) {
          await actions.call('control', { jump: true, ms: 250 },
            { light: true, signal: observeSignal, emergency: true });
          if (observeSignal.aborted || handoff || urgentElsewhere()) return false;
        }
        await actions.call('place', { ...coordinates(pos), item: material },
          { light: true, signal: observeSignal, emergency: true });
      } catch {
        if (observeSignal.aborted || handoff || urgentElsewhere()) return false;
        continue;
      }
      if (standSurface(await freshBlock(pos)) === 1) {
        waterRecovery.stallCount = 0;
        waterRecovery.lastProgressAt = now();
        await refresh(observeSignal).catch(() => {});
        return true;
      }
    }
    return false;
  }

  // Shore selection uses the live hostile positions the combat module would see: a landing is
  // only preferred when no zombie stands on it and its dry exits can open distance from the
  // closest one. The cache keeps a 2 s recovery cadence from re-reading entities every tick.
  async function waterThreats(observeSignal) {
    const at = now();
    if (waterRecovery?.threats && at - (waterRecovery.threatsAt ?? -Infinity) < 600) {
      return waterRecovery.threats;
    }
    const scan = await client.call('get_entities', { radius: 32, types: ['hostile'] },
      { signal: observeSignal, timeoutMs: 1200 }).catch(() => null);
    if (!scan?.entities) return waterRecovery?.threats ?? [];
    const threats = scan.entities.filter(entity => entity.name !== 'arrow' && entity.pos);
    if (waterRecovery) {
      waterRecovery.threats = threats;
      waterRecovery.threatsAt = at;
    }
    return threats;
  }
  const threatOnCell = (threats, pos) => threats.some(threat =>
    horizDist(threat.pos, pos) < 0.9 && Math.abs(threat.pos[1] - pos[1]) <= 1.5);
  // A landing only helps when the body can step off it on dry ground and that step is farther
  // from the closest zombie. An occupied exit is the same dead end as an occupied landing.
  async function shoreHasDryExit(shore, threats, read) {
    const cell = [Math.floor(shore[0]), Math.round(shore[1]), Math.floor(shore[2])];
    const nearest = threats.toSorted((left, right) => horizDist(shore, left.pos) - horizDist(shore, right.pos))[0];
    for (const [, dx, dz] of CARDINAL) {
      const stand = [cell[0] + dx, cell[1], cell[2] + dz];
      const center = [stand[0] + 0.5, stand[1], stand[2] + 0.5];
      if (threatOnCell(threats, stand)) continue;
      if (!await knownDryStand(read, stand)) continue;
      if (!nearest || horizDist(center, nearest.pos) > horizDist(shore, nearest.pos) + 0.25) return true;
    }
    return false;
  }
  // The chosen shore is re-checked before every decision: a blocked landing is a reselect, but
  // only a real movement failure ever reaches failedShores.
  async function waterShoreInvalid(shore, read, threats) {
    if (!Array.isArray(shore) || shore.length !== 3) return 'unreachable';
    const cell = [Math.floor(shore[0]), Math.round(shore[1]), Math.floor(shore[2])];
    if (threatOnCell(threats, cell)) return 'occupied';
    if (!await knownDryStand(read, cell)) return 'unreachable';
    const exits = await Promise.all(CARDINAL.map(async ([, dx, dz]) => {
      const stand = [cell[0] + dx, cell[1], cell[2] + dz];
      const [feet, head] = await Promise.all([read(stand), read([stand[0], stand[1] + 1, stand[2]])]);
      return isBodyClear(feet) || isWaterCell(feet) || isBodyClear(head);
    }));
    return exits.some(Boolean) ? null : 'blocked';
  }
  async function searchWaterShore(read, observeSignal) {
    const threats = await waterThreats(observeSignal);
    const prefer = threats.length
      ? found => !threatOnCell(threats, found.pos)
        && shoreHasDryExit(found.pos, threats, read)
      : null;
    const result = await findReachableShore(read, world.status.pos,
      { excluded: waterRecovery.failedShores, ...(prefer ? { prefer } : {}) });
    if (result.status === 'shore' && prefer) {
      result.preferred = !threatOnCell(threats, result.pos) && await shoreHasDryExit(result.pos, threats, read);
    }
    return result;
  }
  // Every adopted shore is journalled once: a switch keeps the trigger (occupied, unreachable,
  // blocked) so a later replay can separate reselection from a real movement failure.
  function adoptWaterShore(pos, { reason = 'search', from = null, preferred = null } = {}) {
    if (!pos) return false;
    const previous = from ?? waterRecovery.shore ?? null;
    const changed = !previous || previous.join(',') !== pos.join(',');
    waterRecovery.shore = pos;
    waterRecovery.driftDir = null;
    waterRecovery.driftCycles = 0;
    waterRecovery.stallCount = 0;
    waterRecovery.bestDist = horizDist(world.status.pos, pos);
    if (changed) {
      journal(previous ? 'water_shore_switch' : 'water_shore_selected', {
        from: previous, to: pos, shore: pos, reason, preferred, pos: world.status.pos,
        failedShores: [...waterRecovery.failedShores],
      });
    }
    return changed;
  }
  const finishWaterRecovery = () => {
    if (waterRecovery?.shore) journal('water_shore_landed', { pos: world.status.pos, shore: waterRecovery.shore });
    waterRecovery = null;
    clearWaterEpisode();
  };
  async function recoverFromWater(observeSignal) {
    if (!waterRecovery) return;

    if (!world.status.in_water && world.status.on_ground) {
      finishWaterRecovery();
      return;
    }
    const { read } = caveReader(client, observeSignal, 400);
    const episode = ensureWaterEpisode();
    if (episode) {
      // The episode owns the memory; a rebuilt waterRecovery reuses the same sets and stage.
      waterRecovery.failedShores = episode.failedShores;
      waterRecovery.failedBanks = episode.failedBanks;
      waterRecovery.backedOffBanks = episode.backedOffBanks;
      waterRecovery.pluggedSources = episode.pluggedSources;
      waterRecovery.dugExits = episode.dugExits;
      waterRecovery.stage = episode.stage;
    }
    let stage = waterRecovery.stage ?? episode?.stage ?? 1;
    waterRecovery.driftCycles ??= 0;
    waterRecovery.driftSteps = (waterRecovery.driftSteps ?? 0) + 1;
    let found = null;
    // Stage 3 no longer searches for shores: the forced pit escape already failed and the
    // directional drift is the only remaining tactic.
    if (stage < 3) {
      // A shore already under way is validated, never replaced by a better-looking search
      // result: only a moved zombie, blocked terrain or a real movement failure ends it.
      if (waterRecovery.shore) {
        const threats = await waterThreats(observeSignal);
        const reason = await waterShoreInvalid(waterRecovery.shore, read, threats);
        if (observeSignal.aborted || handoff || urgentElsewhere()) return;
        if (reason) {
          const previous = waterRecovery.shore;
          waterRecovery.shore = null;
          waterRecovery.bestDist = null;
          journal('water_shore_switch', { from: previous, to: null, reason, pos: world.status.pos,
            failedShores: [...waterRecovery.failedShores] });
          found = await searchWaterShore(read, observeSignal);
          if (observeSignal.aborted || handoff || urgentElsewhere()) return;
        }
      } else if (!waterRecovery.driftDir || waterRecovery.driftSteps % 4 === 0
        || actionPolicy !== 'legacy'
          && (!waterRecovery.lastNavDecisionAt || now() - waterRecovery.lastNavDecisionAt >= 2000)) {
        found = await searchWaterShore(read, observeSignal);
        if (observeSignal.aborted || handoff || urgentElsewhere()) return;
      }
    }
    // No dry shore this turn: a connected air pocket is the next way out, and without one a
    // floating body must create support or sink; suspended ceiling digs never finish. A steep
    // bank is excluded here: its plug-and-step path owns the landing.
    if (stage < 3 && !waterRecovery.shore && found && found.status !== 'shore') {
      const pocket = await waterAirPocket(read);
      if (observeSignal.aborted || handoff || urgentElsewhere()) return;
      if (pocket && await swimToWaterPocket(pocket, observeSignal)) return;
      const steepBank = found?.status === 'no_shore' && Boolean(found.steepBank);
      if (!steepBank && !world.status.on_ground) {
        if (await placeWaterSupport(observeSignal)) {
          waterRecovery.sinkTries = 0;
          return;
        }
        // Stop swimming for a bounded number of turns: the body settles onto the floor where a
        // ceiling cut can finish. Without a floor the normal drift search resumes.
        waterRecovery.sinkTries = (waterRecovery.sinkTries ?? 0) + 1;
        if (waterRecovery.sinkTries <= 6) {
          await pause(250, undefined, { signal: observeSignal }).catch(() => {});
          return;
        }
        waterRecovery.sinkTries = 0;
      }
    } else {
      waterRecovery.sinkTries = 0;
    }

    let navApplied = false;
    if (stage < 3 && actionPolicy !== 'legacy' && (!waterRecovery.lastNavDecisionAt || now() - waterRecovery.lastNavDecisionAt >= 2000 || found)) {
      const [px, py, pz] = gridCell(world.status.pos);
      const [feetBlock, headBlock, aboveBlock, belowBlock] = await Promise.all([
        read([px, py, pz]), read([px, py + 1, pz]), read([px, py + 2, pz]), read([px, py - 1, pz]),
      ]);
      if (observeSignal.aborted || handoff || urgentElsewhere()) return;
      const shore = waterRecovery.shore
        ? { pos: waterRecovery.shore, dist: horizDist(world.status.pos, waterRecovery.shore) }
        : found?.status === 'shore'
          ? { pos: found.pos, dist: horizDist(world.status.pos, found.pos) }
          : null;
      const clearCuts = [];
      if (found?.status === 'ceiling_blocked' && found.ceilingPos) {
        const block = await read(found.ceilingPos);
        if (canDigWaterCeiling(world.status, block)) {
          clearCuts.push({ pos: found.ceilingPos, name: block.name, role: 'ceiling' });
        }
      }
      let placeSupport = null;
      if (found?.status === 'no_shore' && found.steepBank) {
        const { waterCell: W } = found.steepBank;
        const material = buildingMaterial(world);
        if (material && !waterRecovery.failedBanks.has(W.join(','))) {
          const wCenter = [W[0] + 0.5, W[1] + 0.5, W[2] + 0.5];
          placeSupport = {
            pos: W,
            item: material,
            reason: 'steep_bank',
            shorePos: found.steepBank.bankPos,
            offset: found.steepBank.offset,
            jump: horizDist(world.status.pos, wCenter) < 0.85,
          };
        }
      }
      const openDirections = (found?.openDirections ?? []).map(name => {
        const card = CARDINAL.find(([dir]) => dir === name);
        return card
          ? { name, pos: [world.status.pos[0] + card[1] * 4, world.status.pos[1], world.status.pos[2] + card[2] * 4] }
          : { name };
      });
      const failedNavKeys = new Set((jevMemory?.getState().navFailureCounts ?? [])
        .filter(entry => entry.count >= 3).map(entry => entry.dest.join(',')));
      const retreatStand = [...ledger.safePositions].reverse().find(pos => distance(world.status.pos, pos) <= 16
        && !waterRecovery.failedShores.has(pos.map(Math.floor).join(','))
        && !failedNavKeys.has(pos.map(Math.floor).join(','))) ?? null;
      const navContext = buildNavContext({
        world,
        ledger,
        memory: jevMemory,
        objective: {
          dest: routePoint ?? shore?.pos ?? null,
          caller_intent: ledger.active?.key ?? 'water_recovery',
          allowAbandon: stage < 2,
        },
        localGeometry: {
          cell: [px, py, pz],
          feet: feetBlock?.name ?? 'unknown',
          head: headBlock?.name ?? 'unknown',
          above_head: aboveBlock?.name ?? 'unknown',
          support_below: belowBlock?.name ?? 'unknown',
          directions: {
            status: found?.status ?? (waterRecovery.shore ? 'shore' : 'drifting'),
            open: found?.openDirections ?? [],
          },
          last_safe_stand: retreatStand ? { pos: retreatStand, dist: distance(world.status.pos, retreatStand) } : null,
        },
        now,
      });
      const navCandidates = buildNavCandidates({
        objective: { allowAbandon: stage < 2 },
        shore,
        openDirections,
        clearCuts,
        placeSupport,
        retreatStand,
        canContinue: Boolean(waterRecovery.shore && waterRecovery.stallCount === 0),
        failedTargets: [...failedNavKeys].map(key => key.split(',').map(Number)),
      });
      if (navCandidates.length) {
        waterRecovery.lastNavDecisionAt = now();
        const navDecision = await untilTurnEnds(selectJevAction({
          module: 'nav',
          mode: actionPolicy,
          jev,
          context: navContext,
          candidates: navCandidates,
          generation: currentGeneration(),
          isCurrent: isGenerationCurrent,
          signal: observeSignal,
          trace: journal,
          now,
        }), observeSignal);
        if (observeSignal.aborted || handoff || urgentElsewhere()) return;
        if (actionPolicy === 'active' && navDecision?.kind === 'selected' && navDecision.value) {
          const chosen = navDecision.value;
          if (chosen.kind === 'continue_move' || chosen.kind === 'move_to_shore') {
            adoptWaterShore(chosen.params.pos, { reason: 'nav' });
            navApplied = true;
          } else if (chosen.kind === 'drift_direction') {
            waterRecovery.shore = null;
            waterRecovery.driftDir = CARDINAL.find(([name]) => name === chosen.params.direction) ?? CARDINAL[0];
            waterRecovery.stallCount = 0;
            navApplied = true;
          } else if (chosen.kind === 'clear_obstacle') {
            const actStart = nextAction;
            await actions.call('dig', { ...coordinates(chosen.params.pos), collect: false },
              { light: true, signal: observeSignal, emergency: true }).catch(() => {});
            jevMemory?.recordAttempt({
              decisionId: navDecision.decisionId,
              module: 'nav',
              intent: 'clear_obstacle',
              target: chosen.params.pos,
              outcome: 'attempted',
              actionIds: nextAction > actStart ? [actStart + 1, nextAction] : [],
            });
            return;
          } else if (chosen.kind === 'place_support') {
            const { pos: W, item: material, shorePos } = chosen.params;
            const bankKey = W.join(',');
            const wCenter = [W[0] + 0.5, W[1] + 0.5, W[2] + 0.5];
            const offset = placeSupport?.offset ?? [Math.sign(W[0] - px), Math.sign(W[2] - pz)];
            if (horizDist(world.status.pos, wCenter) < 0.85 && !waterRecovery.backedOffBanks.has(bankKey)) {
              waterRecovery.backedOffBanks.add(bankKey);
              const backTarget = [world.status.pos[0] - offset[0] * 2, world.status.pos[1], world.status.pos[2] - offset[1] * 2];
              const pulse = movementPulse(statusPoint(world.status), backTarget, { status: world.status });
              await actions.call('control', { ...pulse, jump: true, ms: 350 }, { light: true, signal: observeSignal, emergency: true }).catch(() => {});
              if (observeSignal.aborted || handoff || urgentElsewhere()) return;
              if (world.status.submerged && (world.status.oxygen ?? 20) <= 12) {
                await runGuard();
                return;
              }
            }
            const hDist = horizDist(world.status.pos, wCenter);
            let placedSolid = false;
            if (hDist >= 0.85 && hDist <= 3.6 && Math.abs(world.status.pos[1] - W[1]) <= 3) {
              try {
                await actions.call('place', { ...coordinates(W), item: material }, { light: true, signal: observeSignal, emergency: true });
                if (observeSignal.aborted || handoff || urgentElsewhere()) return;
                placedSolid = standSurface(await client.call('get_block', { pos: W }, { signal: observeSignal, timeoutMs: 1800 }).catch(() => null)) === 1;
              } catch {
                if (observeSignal.aborted || handoff || urgentElsewhere()) return;
              }
            }
            if (placedSolid && shorePos) {
              waterRecovery.shore = shorePos;
              waterRecovery.driftDir = null;
              waterRecovery.driftCycles = 0;
              waterRecovery.stallCount = 0;
              waterRecovery.bestDist = horizDist(world.status.pos, waterRecovery.shore);
            } else {
              waterRecovery.failedBanks.add(bankKey);
            }
            jevMemory?.recordAttempt({
              decisionId: navDecision.decisionId,
              module: 'nav',
              intent: 'place_support',
              target: W,
              outcome: placedSolid ? 'placed' : 'failed',
              actionIds: [],
            });
            return;
          } else if (chosen.kind === 'retreat_stand') {
            const retreatKey = chosen.params.pos.map(Math.floor).join(',');
            await smartMoveTo.segment(chosen.params.pos, { range: 0.45, localRadius: 12, maxSteps: 6,
              signal: observeSignal, ignoreEmergency: true }).catch(() => null);
            const landed = !world.status.in_water && world.status.on_ground;
            if (landed) {
              jevMemory?.recordNavSuccess(chosen.params.pos);
              waterRecovery.retreatFails?.delete(retreatKey);
              waterRecovery.lastProgressAt = now();
            } else {
              waterRecovery.retreatFails ??= new Map();
              const fails = (waterRecovery.retreatFails.get(retreatKey) ?? 0) + 1;
              waterRecovery.retreatFails.set(retreatKey, fails);
              if (fails >= 3) waterRecovery.failedShores.add(retreatKey);
            }
            jevMemory?.recordAttempt({
              decisionId: navDecision.decisionId,
              module: 'nav',
              intent: 'retreat_stand',
              target: chosen.params.pos,
              outcome: landed ? 'landed' : 'in_water',
              actionIds: [],
            });
            if (landed) return;
          } else if (chosen.kind === 'abandon_target') {
            waterRecovery = null;
            waterRecoveryCooldownUntil = now() + 5000;
            ledger.activeTargetLock = null;
            jevMemory?.recordAttempt({
              decisionId: navDecision.decisionId,
              module: 'nav',
              intent: 'abandon_target',
              outcome: 'abandoned',
              actionIds: [],
            });
            return;
          }
        }
      }
    }

    if (!navApplied && found && !waterRecovery.shore) {
      if (found.status === 'shore') {
        adoptWaterShore(found.pos, { preferred: found.preferred ?? null });
      } else if (found.status === 'ceiling_blocked' && found.ceilingPos) {
        const block = await read(found.ceilingPos);
        if (canDigWaterCeiling(world.status, block)) {
          await actions.call('dig', { ...coordinates(found.ceilingPos), collect: false }, { light: true, signal: observeSignal, emergency: true }).catch(() => {});
          return;
        }
      } else if (found.status === 'no_shore' && found.steepBank) {
        const { waterCell: W, offset } = found.steepBank;
        const bankKey = W.join(',');
        const material = buildingMaterial(world);
        if (material && !waterRecovery.failedBanks.has(bankKey)) {
          const wCenter = [W[0] + 0.5, W[1] + 0.5, W[2] + 0.5];
          if (horizDist(world.status.pos, wCenter) < 0.85 && !waterRecovery.backedOffBanks.has(bankKey)) {
            waterRecovery.backedOffBanks.add(bankKey);
            const backTarget = [world.status.pos[0] - offset[0] * 2, world.status.pos[1], world.status.pos[2] - offset[1] * 2];
            const pulse = movementPulse(statusPoint(world.status), backTarget, { status: world.status });
            await actions.call('control', { ...pulse, jump: true, ms: 350 }, { light: true, signal: observeSignal, emergency: true }).catch(() => {});
            if (observeSignal.aborted || handoff || urgentElsewhere()) return;
            if (world.status.submerged && (world.status.oxygen ?? 20) <= 12) {
              await runGuard();
              return;
            }
          }
          const hDist = horizDist(world.status.pos, wCenter);
          if (hDist >= 0.85 && hDist <= 3.6 && Math.abs(world.status.pos[1] - W[1]) <= 3) {
            let placedSolid = false;
            try {
              await actions.call('place', { ...coordinates(W), item: material }, { light: true, signal: observeSignal, emergency: true });
              if (observeSignal.aborted || handoff || urgentElsewhere()) return;
              placedSolid = standSurface(await client.call('get_block', { pos: W }, { signal: observeSignal, timeoutMs: 1800 }).catch(() => null)) === 1;
            } catch {
              if (observeSignal.aborted || handoff || urgentElsewhere()) return;
            }
            if (placedSolid) {
              waterRecovery.shore = [W[0] + 0.5, W[1] + 1, W[2] + 0.5];
              waterRecovery.driftDir = null;
              waterRecovery.driftCycles = 0;
              waterRecovery.stallCount = 0;
              waterRecovery.bestDist = horizDist(world.status.pos, waterRecovery.shore);
              return;
            }
            waterRecovery.failedBanks.add(bankKey);
          } else if (hDist < 0.85) {
            waterRecovery.failedBanks.add(bankKey);
          }
        }
      }
    }
    // Drift must not depend on a fresh shore probe: after the failed shore list empties the
    // candidate set, the body still needs a direction instead of idling until the 20 s stall.
    if (!waterRecovery.shore && !waterRecovery.driftDir) {
      if (stage >= 3) {
        // Stage 3: drift away from the failed shores instead of re-searching them.
        waterRecovery.driftDir = waterDriftDirection();
      } else {
        const open = found?.openDirections ?? [];
        let dirName = open[0] ?? 'north';
        if (routePoint && open.length > 1) {
          dirName = open.map(name => CARDINAL.find(([d]) => d === name)).filter(Boolean)
            .sort((a, b) => Math.hypot((world.status.pos[0] + a[1]) - routePoint[0], (world.status.pos[2] + a[2]) - routePoint[2])
              - Math.hypot((world.status.pos[0] + b[1]) - routePoint[0], (world.status.pos[2] + b[2]) - routePoint[2]))[0]?.[0] ?? dirName;
        }
        waterRecovery.driftDir = CARDINAL.find(([name]) => name === dirName) ?? CARDINAL[0];
      }
      waterRecovery.stallCount = 0;
    }
    const stalledMs = now() - (episode?.lastProgressAt ?? waterRecovery.lastProgressAt ?? waterRecovery.startedAt);
    if (!waterRecovery.shore && stalledMs >= WATER_STALL_MS) {
      if (stage < 2) {
        // The single allowed cooldown bypass: stage 2 keeps the failed shores and runs the
        // enclosed-pit escape directly.
        escalateWaterStage('stall_20s');
        if (await escapeEnclosedWaterPit(read, observeSignal)) return;
        if (observeSignal.aborted || handoff || urgentElsewhere()) return;
        escalateWaterStage('forced_escape_failed');
        stage = waterRecovery.stage ?? episode?.stage ?? 3;
      }
      const liveStage = waterRecovery.stage ?? episode?.stage ?? stage;
      if (liveStage >= 3
        && (now() - waterRecovery.startedAt >= 45000 || waterRecovery.driftCycles >= 8 || stalledMs >= 40000)) {
        trace('water_recovery_exhausted', { pos: world.status.pos, driftCycles: waterRecovery.driftCycles,
          stage: liveStage, keptShores: episode?.failedShores?.size ?? 0 });
        // Twenty drift retries in the same trap is the failure mode: cut out of the pocket once
        // more before the cooldown hands the body back to the same water.
        if (!waterRecovery.escapeRetried) {
          waterRecovery.escapeRetried = true;
          if (await escapeEnclosedWaterPit(read, observeSignal)) return;
          if (observeSignal.aborted || handoff || urgentElsewhere()) return;
        }
        waterRecovery = null;
        // Stage 3 respects the bounded backoff and keeps the episode; the next recovery resumes
        // its failed shores and directional drift instead of clearing the cooldown.
        waterRecoveryCooldownUntil = now() + 15000;
        return;
      }
    }
    if (waterRecovery.shore) {
      const beforeDist = horizDist(world.status.pos, waterRecovery.shore);
      const seg = await smartMoveTo.segment(waterRecovery.shore, {
        range: 0.45, localRadius: 12, maxSteps: 6, signal: observeSignal, ignoreEmergency: true,
        // Drowning mid-swim must stop the segment so the water emergency can take over.
        validateStep: async current => !(current.submerged && (current.oxygen ?? 20) <= 12),
      }).catch(error => {
        if (observeSignal.aborted || handoff || urgentElsewhere()) return { status: 'interrupted' };
        return { status: 'path_not_found', reason: codeOf(error) };
      });

      if (observeSignal.aborted || handoff || urgentElsewhere()) return;
      if (world.status.submerged && (world.status.oxygen ?? 20) <= 12) {
        await runGuard();
        return;
      }
      if (!world.status.in_water && world.status.on_ground) {
        finishWaterRecovery();
        ledger.progress();
        scan = null;
        return;
      }
      const afterDist = horizDist(world.status.pos, waterRecovery.shore);
      const best = waterRecovery.bestDist ?? beforeDist;
      if (afterDist <= best - 0.25) {
        waterRecovery.bestDist = afterDist;
        waterRecovery.stallCount = 0;
        waterRecovery.lastProgressAt = now();
        if (episode) episode.lastProgressAt = waterRecovery.lastProgressAt;
      } else {
        if (seg.reason === 'water_ceiling_blocked' || seg.reason === 'water_surface_unconfirmed'
          || terminalMove.has(seg.status)) {
          const pulse = movementPulse(statusPoint(world.status), waterRecovery.shore, { status: world.status });
          await actions.call('control', { ...pulse, ms: Math.max(400, pulse.ms) }, { light: true, signal: observeSignal, emergency: true }).catch(() => {});
          if (observeSignal.aborted || handoff || urgentElsewhere()) return;
          if (world.status.submerged && (world.status.oxygen ?? 20) <= 12) {
            await runGuard();
            return;
          }
          const postDist = horizDist(world.status.pos, waterRecovery.shore);
          if (postDist <= best - 0.25) {
            waterRecovery.bestDist = postDist;
            waterRecovery.stallCount = 0;
            waterRecovery.lastProgressAt = now();
            if (episode) episode.lastProgressAt = waterRecovery.lastProgressAt;
          } else {
            waterRecovery.stallCount++;
          }
        } else {
          waterRecovery.stallCount++;
        }
        if (waterRecovery.stallCount >= 3) {
          waterRecovery.failedShores.add(waterRecovery.shore.join(','));
          waterRecovery.shore = null;
          waterRecovery.stallCount = 0;
        }
      }
    } else if (waterRecovery.driftDir) {
      const [dirName, dx, dz] = waterRecovery.driftDir;
      const beforePos = [...world.status.pos];
      const target = [beforePos[0] + dx * 4, beforePos[1], beforePos[2] + dz * 4];
      const pulse = movementPulse(statusPoint(world.status), target, { status: world.status });
      await actions.call('control', { ...pulse, ms: Math.max(400, pulse.ms) }, { light: true, signal: observeSignal, emergency: true }).catch(() => {});
      if (observeSignal.aborted || handoff || urgentElsewhere()) return;
      if (world.status.submerged && (world.status.oxygen ?? 20) <= 12) {
        await runGuard();
        return;
      }
      const moved = Math.hypot(world.status.pos[0] - beforePos[0], world.status.pos[2] - beforePos[2]);
      if (moved < 0.2) waterRecovery.stallCount++;
      else {
        waterRecovery.stallCount = 0;
        waterRecovery.lastProgressAt = now();
        if (episode) episode.lastProgressAt = waterRecovery.lastProgressAt;
      }
      if (waterRecovery.stallCount >= 3) {
        const index = CARDINAL.findIndex(([name]) => name === dirName);
        waterRecovery.driftDir = stage >= 3
          ? waterDriftDirection()
          : CARDINAL[(index + 1) % CARDINAL.length];
        waterRecovery.stallCount = 0;
        waterRecovery.driftCycles++;
      }
    }
    if (!world.status.in_water && world.status.on_ground) {
      finishWaterRecovery();
      ledger.progress();
      scan = null;
    }
  }

  function supply(outcome) {
    if (outcome.status !== 'missing_material') return false;
    if (preparation) return false;
    if (ledger.active.key === failedSupply?.key && ledger.active.method === failedSupply.method) return false;
    const previous = ledger.active.key;
    const goal = ledger.pushNavigationSupply(world, outcome.deficit);
    if (!goal) {
      replan('missing_material');
      return true;
    }
    planner.cancel();
    scan = null;
    anchor = null;
    journal('navigation_supply_requested', { goal: goal.key, suspended: previous, usage: outcome.usage, deficit: outcome.deficit });
    return true;
  }
  // Dead-end escape for the fishbone exploration loop. `state.surface` may be non-empty (it
  // always contains the current point), so emptiness is not a trigger: the escape is reachable
  // displacement, then a lateral CAVE_DIG step, then a daytime surface return. Every attempt is
  // measured by the actual body displacement; a walk that does not move the body is not an escape.
  async function escapeIronDeadEnd(goal, read, observeSignal) {
    const state = exploration;
    if (!state) return;
    // Water owns the body: a dead-end replan or surface return while swimming caused the
    // baseline's 261 replans and 211 aborted model calls in one flooded shaft.
    if (world.status.in_water) return;
    const from = [...world.status.pos];
    const point = standCenter(from);
    state.escapeDeadEnd = false;
    state.idleStreak = 0;
    state.idlePos = null;
    state.idleUntil = 0;
    const retreats = [...(state.surface ?? [])]
      .filter(candidate => distance(candidate, point) > 12)
      .toSorted((left, right) => distance(left, point) - distance(right, point));
    for (const retreat of retreats.slice(0, 2)) {
      await move({ pos: retreat }, goal, { range: 0.8, rules: CAVE_WALK }).catch(() => null);
      if (observeSignal.aborted || handoff) return;
      await refresh(observeSignal).catch(() => {});
      if (distance(world.status.pos, from) >= 2) {
        ledger.progress();
        scan = null;
        journal('iron_dead_end_retreat', { from, to: world.status.pos, target: retreat });
        return;
      }
    }
    // No far breadcrumb (or the walk did not move the body): cut a lateral step out of the pocket.
    const lateral = (await observedCaveSteps(read, ironCell(world.status.pos))).map(standCenter)
      .filter(candidate => !sameStand(candidate, world.status.pos))
      .toSorted((left, right) => distance(right, from) - distance(left, from));
    for (const target of lateral.slice(0, 2)) {
      const result = await moveSegment(target, CAVE_DIG, 7).catch(() => null);
      if (observeSignal.aborted || handoff) return;
      if (result && (result.progressed || result.status === 'arrived')
        && distance(world.status.pos, from) >= 2) {
        ledger.progress();
        scan = null;
        journal('iron_dead_end_breakout', { from, to: world.status.pos, target });
        return;
      }
    }
    // Still boxed in and underground in daylight: change the mine point from the surface.
    const underground = from[1] < (groundAnchor()?.[1] ?? 56) - 6;
    if (!nightPhase(world.status.time_of_day) && underground) {
      const anchor = groundAnchor() ?? await ensureGroundAnchor(observeSignal);
      if (anchor && await returnToSurface(observeSignal, anchor)) {
        journal('iron_dead_end_surface_return', { from, to: world.status.pos, anchor });
      }
    }
    world.ironExplorationExhausted = true;
    journal('iron_dead_end_replan', { from, to: world.status.pos, surface: state.surface.length,
      lateral: lateral.length });
    replan('iron_branch_descent_blocked', { invalidate: true });
  }


  async function exploreIron(goal, read, observeSignal) {
    if (world.status.in_water) return 'in_water';
    const point = standCenter(world.status.pos);
    if (exploration?.dimension !== world.status.dimension) {
      exploration = { dimension: world.status.dimension, surface: [point], visited: new Set(), tested: 0, crumbs: [],
        branchBlocked: new Map(), blockedDescendCells: new Map(), headingIndex: 0,
        idlePos: null, idleUntil: 0, idleBlockUntil: Infinity };
    }
    const state = exploration;
    const key = pos => pos.join(',');
    const remember = pos => state.visited.add(key(pos));
    const known = points => state.visited.has(key(points));
    remember(point);
    // A hard reset or a three-search dead end demands an actual escape before any new search.
    if (ironDeadEndPending(state)) {
      await escapeIronDeadEnd(goal, read, observeSignal);
      return;
    }
    // A station with nowhere to go must not re-read its whole neighbourhood every 80 ms: a silent
    // two-second window keeps the retry cadence for a branch that becomes available again, while
    // a boxed-in run stops flooding get_block (~230 req/s in the 40 m night run). This early
    // return is a cooldown, never a completed search: it must not advance the idle streak.
    if (!state.branch && !state.entry && !state.next && state.idlePos === key(point)
      && now() < (state.idleUntil ?? 0) && now() < (state.idleBlockUntil ?? Infinity)) return 'idle';
    // Fishbone branch mining: starts as soon as the pickaxe and target depth exist (day or night).
    const dusk = isDuskOrNight(world.status.time_of_day);
    const targetY = branchTargetY(goal.item, world.inventory);
    if (state.branch) {
      if (!state.branch.exiting && branchGoalDone()) beginBranchExit('complete');
      await advanceBranch(read, observeSignal);
      return;
    }
    const branchReady = targetY != null && !state.returning && !state.entry;
    if (branchReady && (state.consecutiveDescendBlocks ?? 0) >= 3) {
      // Three zero-step descend_blocked exits in a row: this pocket cannot be branched. The
      // shared dead-end escape walks/digs the body out before the replan; walking to one
      // recorded breadcrumb is not enough (both stands of the pocket sit inside 12 blocks).
      state.consecutiveDescendBlocks = 0;
      journal('iron_branch_area_abandoned', { pos: point, stands: state.visited.size });
      state.escapeDeadEnd = true;
      await escapeIronDeadEnd(goal, read, observeSignal);
      return;
    }
    if (!branchReady) {
      const exhausted = state.visited.size >= 64 || state.tested >= 32;
      if (exhausted && state.entry) state.returning = true;
      if (exhausted && !state.entry) {
        world.ironExplorationExhausted = true;
        journal('iron_exploration_exhausted', { stations: state.visited.size, surveys: state.tested });
        replan('iron_exploration_exhausted', { invalidate: true });
        return;
      }
    }
    if (!state.entry && !state.next && state.surveyed !== key(point)) {
      state.surveyed = key(point);
      state.tested++;
      const entry = await surveyCave(world, ledger, read, observeSignal);
      observeSignal.throwIfAborted();
      if (entry) {
        await refresh(observeSignal);
        if (!checkToolGate().released) {
          state.surveyed = null;
          return;
        }
        state.entry = { ...entry, origin: point };
        state.idlePos = null;
        state.idleUntil = 0;
        state.crumbs = [point];
        state.entranceStep = 1;
        state.returning = false;
        state.entered = false;
        state.advanced = false;
        ledger.rememberCave(entry.id, { state: 'entering', pos: entry.pos });
      }
    }

    // Cave entrances still win when discovered at the current station; otherwise start
    // the fishbone branch on the same turn instead of waiting for a stall.
    if (branchReady && !state.entry && now() >= (state.branchCooldownUntil ?? 0)) {
      const start = ironCell(world.status.pos);
      if ((state.branchBlocked?.get(ironKey(start)) ?? 0) > now()) {
        // This cell just failed to descend; survey instead of reopening the same hole.
      } else if (!await knownSolidStand(read, start)) {
        // A fishbone branch starts by digging straight down: a blocked head (or a slab) cannot.
        // A gravel/sand stand can, hence knownSolidStand instead of knownDryStand.
        const onGround = world.status.on_ground && !world.status.in_water;
        const dry = onGround ? await observedCaveSteps(read, start) : [];
        const steps = dry.length || !onGround ? dry : await observedSolidSteps(read, start);
        const target = steps.map(standCenter).find(point => !sameStand(point, world.status.pos));
        if (target) {
          await move({ pos: target }, goal, { range: 0.4, rules: CAVE_WALK }).catch(() => null);
          if (!observeSignal.aborted && !handoff) await refresh(observeSignal);
          return;
        }
      } else {
        if (targetY < 0 && !deepDescentReady()) {
          // Never enter the diamond layer on one half-worn pickaxe, even at night: the demand
          // graph/tool gate tops up a spare iron pickaxe (or ingots + wood + a carried table) first.
          journal('iron_branch_deep_supply_required', { targetY, pos: world.status.pos,
            pickaxeUses: ironPickaxeSpareUses(), ingots: world.inventory.iron_ingot ?? 0,
            wood: expeditionWood(world.inventory), spareCraftable: sparePickaxeCraftable(), night: dusk });
          return 'supply';
        }
        const reserveLog = takeBranchWoodReserve(state, dusk);
        if (reserveLog) {
          journal('iron_branch_wood_reserved', { wood: expeditionWood(world.inventory),
            log: reserveLog.pos, name: reserveLog.name });
          try {
            await execute({ kind: 'gather', name: reserveLog.name, pos: reserveLog.pos,
              reachability: 'unconfirmed', tier: 0, distance: distance(world.status.pos, reserveLog.pos) },
              { key: 'branch_wood_reserve', item: reserveLog.name, quantity: 1 });
          } catch (error) {
            if (!observeSignal.aborted) trace('iron_branch_wood_failed', { reason: codeOf(error) });
          }
          if (!observeSignal.aborted && !handoff) await refresh(observeSignal);
          return;
        }
        const sighting = pickOreSighting(ledger.oreSightings(), { item: goal.item, pos: world.status.pos,
          dimension: world.status.dimension, now: now() });
        startBranch(goal, dusk, sighting);
        await advanceBranch(read, observeSignal);
        return;
      }
    }
    let destination = state.next;
    let rules = CAVE_WALK;
    if (state.returning) {
      destination = [...state.crumbs].reverse().find(pos => !sameStand(pos, point) && distance(pos, point) <= 7
        && !(state.failedReturns?.get(key(pos)) > now()));
      rules = RETREAT_NAVIGATION;
    } else if (state.entry && !state.entered) {
      destination = state.entry.route?.[state.entranceStep] ?? state.entry.pos;
      if (state.entry.type === 'chamber') rules = CAVE_DIG;
    } else if (!destination && state.entry?.resume?.length) {
      destination = state.entry.resume[0];
    } else if (!destination) {
      const frontier = await caveFrontier(world, read, []);
      destination = frontier.find(step => !known(step.pos) && (!state.entry || step.inside))?.pos
        ?? frontier.find(step => !known(step.pos) && state.entry && step.pos[1] <= state.entry.pos[1])?.pos;
      // Consecutive cave-less frontier surveys: the frontier still yields surface air steps
      // (so the agent wanders), but no cave progress. This gradual counter is the stall signal;
      // the exhausted frontier forces a replan well before survey exhaustion (32).
      if (!state.entry && !frontier.some(step => step.inside)) {
        state.emptyFrontier = (state.emptyFrontier ?? 0) + 1;
        if (state.emptyFrontier >= BRANCH_STALL_EXHAUST) state.tested = 32;
      } else {
        state.emptyFrontier = 0;
      }
      if (!destination && state.entry) {
        if (state.crumbs.length > 2) destination = state.crumbs.at(-2);
        else state.returning = true;
      } else if (!destination && state.surface.length > 1) {
        state.surface.pop();
        destination = state.surface.at(-1);
      }
    }
    // Boxed in by falling blocks: climb out over solid stands (gravel/sand included) instead of
    // idling inside the pocket. Normal route planning stays dry-only via observedCaveSteps.
    if (!destination && !state.entry && world.status.on_ground && !world.status.in_water) {
      const candidates = (await observedSolidSteps(read, ironCell(world.status.pos)))
        .map(standCenter).filter(point => !known(point) && !sameStand(point, world.status.pos));
      destination = candidates.find(point =>
        (state.branchBlocked?.get(ironKey(ironCell(point))) ?? 0) <= now()) ?? candidates[0];
    }
    if (state.returning && (sameStand(point, state.entry.origin) || !destination && state.crumbs.length <= 1)) {
      ledger.rememberCave(state.entry.id, { state: 'exhausted', pos: state.entry.pos });
      journal('iron_cave_exited', { ...state.entry, pos: point, reachedEntrance: sameStand(point, state.entry.origin) });
      state.entry = null;
      state.crumbs = [];
      state.returning = false;
      state.next = null;
      return;
    }
    if (!destination) {
      // A completed search with nowhere to go is the dead-end signal (the 2 s cooldown return
      // above never reaches this line). Three of them, a hard reset or an abandoned pocket force
      // the escape: far breadcrumb → lateral CAVE_DIG → daytime surface return + replan.
      if (noteIronIdle(state, { completedSearch: true }) >= 3) {
        await escapeIronDeadEnd(goal, read, observeSignal);
        return;
      }
      // Nothing to walk to and no branch to reopen: idle on a virtual-clock TTL instead of
      // re-reading the region at 10 Hz. Waking up when the quarantine expires keeps the retry
      // of a fresh start cell prompt.
      const blockUntil = Math.max(state.branchCooldownUntil ?? 0,
        state.branchBlocked?.get(ironKey(ironCell(world.status.pos))) ?? 0);
      state.idlePos = key(point);
      state.idleUntil = now() + 2000;
      state.idleBlockUntil = blockUntil > now() ? blockUntil : Infinity;
      return 'idle';
    }
    state.next = destination;
    const result = await moveSegment(destination, rules, 10);
    if (observeSignal.aborted || handoff) return;
    const arrived = result.status === 'arrived';
    if (result.progressed || arrived) {
      const from = point;
      state.idleStreak = 0;
      state.escapeDeadEnd = false;
      await refresh(observeSignal);
      ledger.progress();
      if (explorationInterrupted) {
        explorationInterrupted = false;
        journal('iron_exploration_resumed', { goal: goal.key, pos: world.status.pos });
      }
      if (rules === CAVE_DIG) journal('iron_cave_excavation', { from, target: destination, to: world.status.pos, arrived });
    }
    if (arrived) {
      state.next = null;
      state.idlePos = null;
      state.idleUntil = 0;
      if (state.returning) {
        state.crumbs.length = state.crumbs.lastIndexOf(destination) + 1;
        return;
      }
      if (!known(destination)) scan = null;
      if (state.entry && !state.entered) {
        if (sameStand(destination, state.entry.pos)) {
          state.entered = true;
          const resume = state.entry.resume ?? [];
          const entryIndex = resume.findIndex(pos => sameStand(pos, destination));
          state.entry.resume = entryIndex === -1 ? [] : resume.slice(entryIndex + 1);
          ledger.rememberCave(state.entry.id, { state: 'entered', pos: destination });
          journal('iron_cave_entered', { type: state.entry.type, pos: destination, elapsedMs: now() - startedAt });
        } else state.entranceStep++;
      } else if (state.entry?.resume?.length) {
        state.entry.resume.shift();
        if (!state.entry.resume.length) state.advanced = true;
        scan = null;
      } else if (state.entry && !state.advanced && !known(destination)) {
        state.advanced = true;
        journal('iron_cave_advanced', { pos: destination, elapsedMs: now() - startedAt });
      } else if (!state.entry && !known(destination)) state.surface.push(destination);
      remember(destination);
    } else if (terminalMove.has(result.status)) {
      state.next = null;
      state.tested++;
      remember(destination);
      if (state.entry && !state.entered) state.returning = true;
      if (state.entry?.resume?.length) state.entry.resume = [];
      if (state.returning) {
        state.failedReturns ??= new Map();
        state.failedReturns.set(key(destination), now() + 1500);
      }
      if (state.returning) await pause(200, undefined, { signal: observeSignal });
    }
  }

  async function retreatForTools(observeSignal) {
    if (!exploration?.entry) return false;
    const { entry, crumbs } = exploration;
    entry.interruptedPath ??= [...crumbs];
    if (sameStand(standCenter(world.status.pos), entry.origin)) {
      ledger.rememberCave(entry.id, { state: 'paused_for_tools', pos: entry.pos, resume: entry.interruptedPath });
      exploration.entry = null;
      exploration.crumbs = [];
      exploration.next = null;
      exploration.surveyed = null;
      exploration.failedReturns = undefined;
      return false;
    }
    const point = standCenter(world.status.pos);
    const candidates = [...crumbs].reverse().filter(pos => !sameStand(pos, point) && distance(pos, point) <= 7);
    exploration.returning = true;
    for (const pos of candidates.slice(0, 3)) {
      const outcome = await moveSegment(pos, RETREAT_NAVIGATION, 7);
      if (observeSignal.aborted || handoff) return true;
      if (outcome.status === 'arrived' || outcome.progressed) {
        if (outcome.status === 'arrived') crumbs.length = crumbs.lastIndexOf(pos) + 1;
        journal('tool_gate_retreat', { from: point, to: world.status.pos, target: pos });
        await refresh(observeSignal);
        return true;
      }
    }
    await pause(200, undefined, { signal: observeSignal });
    // Every crumb failed: let the caller try the surface recovery instead of retrying here.
    return false;
  }

  // A run that never breaks the best height three times in a row is not recovering: cool the gate
  // for 30 s so the main loop can plan, craft, and checkpoint instead of re-entering this loop.
  function settleSurfaceReturn(anchor) {
    if (world.status.pos[1] >= anchor[1] - 1) {
      journal('surface_return_complete', { pos: world.status.pos, anchor,
        bestY: surfaceReturnState.bestY });
      surfaceReturnState.active = false;
      return true;
    }
    if (surfaceReturnAdvance(surfaceReturnState, world.status.pos[1])) return true;
    journal('surface_return_stalled', { pos: world.status.pos, anchor,
      bestY: surfaceReturnState.bestY, stalls: surfaceReturnState.stalls });
    surfaceReturnState.cooldownUntil = now() + 30000;
    surfaceReturnState.stalls = 0;
    return false;
  }

  async function returnToSurface(observeSignal, anchor) {
    if (observeSignal?.aborted || handoff || ledger.emergency || terminal) return false;
    const from = [...world.status.pos];
    // A new return run starts its best height at the body, not at the height a previous run
    // reached: the old 67 masked a real 37 → 43 → 49 → 55 climb and triggered the stall cooldown.
    if (!surfaceReturnState.active) {
      surfaceReturnStart(surfaceReturnState, from[1]);
      journal('surface_return_started', { from, anchor, bestY: from[1] });
    }
    recordSurfaceCell(from);
    const goal = ledger.active ?? { key: 'surface_return', method: 'surface_gather' };
    // Prefer the anchor's own layer: a canopy or pillar stand is surface-ish but useless as a
    // wood source, and the anchor is a dry stand by construction.
    const anchorStand = [anchor[0] + 0.5, anchor[1], anchor[2] + 0.5];
    const stands = [anchorStand, ...ledger.safePositions.filter(point =>
      point[1] >= anchor[1] - 2 && !sameStand(point, anchorStand))]
      .toSorted((left, right) => Math.abs(left[1] - anchor[1]) - Math.abs(right[1] - anchor[1])
        || distance(world.status.pos, left) - distance(world.status.pos, right))
      .slice(0, 3);
    for (const point of stands) {
      const outcome = await move({ pos: point }, goal, { range: 0.5, budgetMs: 12000 })
        .catch(error => ({ status: 'path_not_found', reason: codeOf(error) }));
      if (observeSignal?.aborted || handoff) return true;
      await refresh(observeSignal).catch(() => {});
      const to = [...world.status.pos];
      const progressed = madeSurfaceProgress(from, to, outcome, surfaceReturnState.recentCells);
      recordSurfaceCell(to);
      if (progressed) {
        trace('surface_return', { method: 'stand', from, to, anchor });
        return settleSurfaceReturn(anchor);
      }
    }
    const read = scanReader(observeSignal, 96).read;
    const explored = await advanceExploreAnchor(goal, observeSignal, read, anchor[1]);
    if (observeSignal?.aborted || handoff || terminal) return false;
    await refresh(observeSignal).catch(() => {});
    const anchoredAt = [...world.status.pos];
    const anchored = Boolean(explored)
      && madeSurfaceProgress(from, anchoredAt, explored, surfaceReturnState.recentCells);
    recordSurfaceCell(anchoredAt);
    if (anchored) {
      trace('surface_return', { method: 'anchor', from, to: anchoredAt, anchor });
      return settleSurfaceReturn(anchor);
    }
    const climb = await pillarUp(anchor[1], observeSignal);
    if (climb.placed > 0) {
      trace('surface_return', { method: 'pillar', placed: climb.placed, from: climb.from, to: climb.to, anchor });
      return settleSurfaceReturn(anchor);
    }
    return settleSurfaceReturn(anchor);
  }

  // Jump out of the current cell, fill it behind us, and repeat. Each successful placement raises
  // the agent one block; a blocked head (or an empty hand) ends the segment, and the gate retries
  // on the next turn so a tall shaft is climbed over several bounded segments.
  async function pillarUp(targetY, observeSignal) {
    const origin = [...world.status.pos];
    const none = { placed: 0, from: origin, to: [...world.status.pos] };
    if (observeSignal?.aborted || handoff || ledger.emergency || terminal) return none;
    if (!world.status.on_ground || world.status.in_water || world.status.in_vehicle) return none;
    const material = buildingMaterial(world);
    if (!material || (world.inventory[material] ?? 0) <= 0) return none;
    const limit = Math.min(12, Math.max(0, Math.ceil(targetY - world.status.pos[1])));
    if (!limit) return none;
    const from = [...world.status.pos];
    const read = caveReader(client, observeSignal, 12).read;
    let placed = 0;
    for (let step = 0; step < limit; step++) {
      const cell = gridCell(world.status.pos);
      const [feet, head] = await Promise.all([read(cell), read([cell[0], cell[1] + 1, cell[2]])]);
      const above = await read([cell[0], cell[1] + 2, cell[2]]);
      if (!isBodyClear(head) || !isBodyClear(above) || !isBodyClear(feet)) break;
      const beforeY = cell[1];
      const beforeMaterial = world.inventory[material] ?? 0;
      try {
        await actions.call('control', { jump: true, ms: 250 }, { light: true, signal: observeSignal });
        await actions.call('place', { ...coordinates(cell), item: material }, { light: true, signal: observeSignal });
      } catch {
        break;
      }
      if (observeSignal?.aborted || handoff || ledger.emergency) return { placed, from, to: [...world.status.pos] };
      await refresh(observeSignal).catch(() => {});
      if (Math.round(world.status.pos[1]) <= beforeY) break;
      if ((world.inventory[material] ?? 0) >= beforeMaterial) break;
      placed++;
    }
    return { placed, from, to: [...world.status.pos] };
  }

  const expeditionGoal = (item, quantity = 1) => ({ ...parseGoal(item + ':' + quantity),
    source: 'iron_expedition', method: 'surface_gather' });
  const ironKey = point => point.join(',');
  const currentIronCell = () => ironCell(world.status.pos);
  const isAtIronCell = point => expeditionStanding(world.status) && sameStand(world.status.pos, ironCenter(point));
  const isAdjacentIronStep = (from, target) =>
    Math.abs(from[0] - target[0]) + Math.abs(from[2] - target[2]) === 1
    && Math.abs(from[1] - target[1]) <= 1;

  async function walkIron(point, observeSignal, proof) {
    const from = currentIronCell();
    routePoint = ironCenter(point);
    const selectedCuts = new Map(proof?.cuts.map(({ pos, block }) => [ironKey(pos), block.name]) ?? []);
    const nightOptions = nightStepOptions();
    const result = await smartMoveTo.segment(routePoint, { range: 0.4, signal: observeSignal,
      maxSteps: 1, localRadius: 3, rules: proof ? CAVE_DIG : CAVE_WALK,
      allowed: pos => ironKey(pos) === ironKey(from) || ironKey(pos) === ironKey(point),
      validateStep: nightOptions.validateStep,
      cutTool: (_pos, block, inventory) => pickBranchCorridorTool(block?.name, inventory),
      validateCut: proof ? (pos, block, overhead) => selectedCuts.get(ironKey(pos)) === block?.name
        && stableIronCut(block) && stableIronCut(overhead)
        && !ironOre.test(block.name) && (!coalOre.test(block.name) || (world.inventory.coal ?? 0) >= 4) : undefined,
    });
    if (nightUnknownStep) {
      nightUnknownStep = false;
      await pause(300, undefined, { signal: observeSignal }).catch(() => {});
    }
    if (!handoff && !observeSignal.aborted) await refresh(observeSignal);
    if (result.progressed || result.status === 'arrived') {
      ledger.progress();
      scan = null;
      ledger.attempted.clear();
    }
    return result;
  }

  function exploreAnchorBlockTtl(method, status) {
    if (method !== 'explore') {
      return status === 'path_not_found' || status === 'stalled' || status === 'search_exhausted' ? 90000 : null;
    }
    if (status === 'path_not_found' || status === 'stalled') return 25000;
    if (status === 'search_exhausted') return 10000;
    return null;
  }

  async function descendTreePillar(read, observeSignal, { allowNonIsolated = false } = {}) {
    if (!world.status.on_ground || world.status.in_water || world.status.in_vehicle
      || handoff || observeSignal?.aborted) return false;
    const cell = gridCell(world.status.pos);
    const steps = await observedCaveSteps(read, cell);
    // A tree top usually has neighbouring pads, so the isolated-pillar rule refused every
    // canopy escape (random-4 spent 40 minutes on one leaf pad). The canopy path opts in to
    // dropping through the leaves/logs; the dig and landing checks stay the same.
    if (steps.length > 0 && !allowNonIsolated) return false;
    const below = [cell[0], cell[1] - 1, cell[2]];
    const belowBlock = await read(below);
    if (!belowBlock || belowBlock.diggable === false || !/_(?:log|leaves|wood)$/.test(normal(belowBlock.name ?? ''))) {
      return false;
    }
    let landing = null;
    for (let offset = 2; offset <= 7; offset++) {
      const block = await read([cell[0], cell[1] - offset, cell[2]]);
      if (!isBodyClear(block)) {
        landing = block;
        break;
      }
    }
    if (!landing || isTraversalHazard(landing) || (!isWaterCell(landing) && standSurface(landing) !== 1)) {
      return false;
    }
    try {
      await actions.call('dig', { ...coordinates(below), collect: false },
        { signal: observeSignal, timeoutMs: 8000 });
    } catch {
      return false;
    }
    if (observeSignal?.aborted || handoff) return false;
    await refresh(observeSignal).catch(() => {});
    exploreExhaustedRounds = 0;
    strandedPathFails = 0;
    ledger.attempted.clear();
    scan = null;
    journal('tree_pillar_descended', { from: cell, below, block: belowBlock.name, pos: world.status.pos });
    return true;
  }

  // random-4 lived on a 2x2 spruce top: every log access failed with no_stand/path_not_found and
  // the first failure cooled the whole trunk cluster for 300 s, so the third failure never came.
  // Measure net displacement from the canopy anchor first: two fruitless log attempts (or a log
  // more than two blocks below) drop through the leaves/logs. A non-tree bluff steps downhill.
  async function escapeCanopyStall(candidate, observeSignal, failure = null) {
    if (candidate?.kind !== 'gather' || !/_log$/.test(candidate.name ?? '')) return false;
    const anchored = canopyAnchorPos && distance(canopyAnchorPos, world.status.pos) < 2;
    if (!anchored) {
      canopyAnchorPos = [...world.status.pos];
      canopyStallCount = 0;
    }
    if (failure) canopyStallCount++;
    const below = world.status.pos[1] - candidate.pos[1] > 2;
    if (!below && canopyStallCount < 2) return false;
    const read = caveReader(client, observeSignal, 64).read;
    if (await descendTreePillar(read, observeSignal, { allowNonIsolated: true })) {
      canopyStallCount = 0;
      canopyAnchorPos = [...world.status.pos];
      ledger.attempted.clear();
      scan = null;
      journal('canopy_escape_descended', { target: candidate.pos, pos: world.status.pos });
      return true;
    }
    // Not a tree canopy: a stone bluff. Cool the bluff anchor and step down a known slope
    // instead of cooling every trunk cluster around it.
    ledger.blockAnchor(world.status.dimension, 'explore', world.status.pos, 30000);
    const result = await advanceExploreAnchor({ key: 'canopy_escape', method: 'explore' },
      observeSignal, read).catch(() => null);
    if (observeSignal?.aborted || handoff || terminal) return false;
    const moved = Boolean(result && (result.status === 'arrived' || result.progressed));
    if (moved) {
      canopyStallCount = 0;
      canopyAnchorPos = [...world.status.pos];
      ledger.attempted.clear();
      scan = null;
      journal('canopy_escape_slope', { target: candidate.pos, pos: world.status.pos, status: result.status });
    }
    return moved;
  }

  async function advanceExploreAnchor(goal, observeSignal, read, surfaceY = null) {
    // No land explore while the body is in water: the water episode owns that state.
    if (world.status.in_water) {
      if (now() >= waterRecoveryCooldownUntil) beginWaterRecovery();
      return { status: 'water_recovery' };
    }
    if (observeSignal?.aborted || handoff || ledger.emergency || terminal) return { status: 'interrupted' };
    exploreOrigin ??= [...world.status.pos];
    const pos = makeAnchor({ method: 'explore' }, world, ledger, world.status.pos, surfaceY);
    if (pos) {
      let result;
      try {
        result = await move({ pos }, goal, { range: 1.1, avoidWater: true, rules: SURFACE_AVOID_WATER });
      } catch (error) {
        const reason = codeOf(error);
        result = { status: uncertainAction.has(reason) ? 'interrupted' : 'path_not_found', reason };
      }
      if (observeSignal?.aborted || handoff || ledger.emergency) return { status: 'interrupted' };
      if (!expedition && supply(result)) return result;
      const ttl = exploreAnchorBlockTtl('explore', result.status);
      if (ttl !== null) ledger.blockAnchor(world.status.dimension, 'explore', pos, ttl);
      if ((result.status === 'arrived' || result.progressed) && distance(world.status.pos, exploreOrigin) >= 4) {
        exploreExhaustedRounds = 0;
        exploreOrigin = [...world.status.pos];
      }
      if (result.status === 'arrived') {
        ledger.progress();
        scan = null;
      }
      return result;
    }
    if (world.status.in_water && now() >= waterRecoveryCooldownUntil) {
      waterRecovery ??= { shore: null, driftDir: null, failedShores: new Set(),
        lastPos: [...world.status.pos], stallCount: 0, driftSteps: 0, driftCycles: 0, startedAt: now() };
      return { status: 'water_recovery' };
    }
    const steps = world.status.on_ground && !world.status.in_water
      ? await observedCaveSteps(read, gridCell(world.status.pos)) : [];
    const candidateStep = steps
      .map(standCenter)
      .filter(target => !ledger.trail.some(key => key.endsWith(`:${target.map(Math.floor).join(',')}`)))
      .sort((a, b) => distance(b, exploreOrigin) - distance(a, exploreOrigin))[0]
      ?? (steps[0] ? standCenter(steps[0]) : null);
    if (candidateStep && !observeSignal?.aborted && !handoff) {
      await move({ pos: candidateStep }, goal, { range: 0.45, avoidWater: true, rules: SURFACE_AVOID_WATER }).catch(() => null);
      if (observeSignal?.aborted || handoff || ledger.emergency) return { status: 'interrupted' };
    } else if (!steps.length && await descendTreePillar(read, observeSignal)) {
      return { status: 'local_step', descendedTree: true };
    }
    const displaced = distance(world.status.pos, exploreOrigin);
    if (displaced >= 4) {
      exploreExhaustedRounds = 0;
      exploreOrigin = [...world.status.pos];
      ledger.clearAnchors(world.status.dimension, 'explore');
      return { status: 'local_step', displaced };
    }
    exploreExhaustedRounds++;
    journal('explore_anchors_exhausted', {
      phase: expedition?.phase ?? goal.method,
      round: exploreExhaustedRounds,
      pos: world.status.pos,
      displacement: +displaced.toFixed(2),
    });
    ledger.clearAnchors(world.status.dimension, 'explore');
    if (exploreExhaustedRounds < 3) {
      await pause(500, undefined, { signal: observeSignal }).catch(() => {});
      return { status: 'exhausted_retry', displaced };
    }
    if (expedition) {
      terminal = 'exploration_blocked';
      journal('iron_expedition_exploration_blocked', {
        phase: expedition.phase,
        pos: world.status.pos,
        displacement: +displaced.toFixed(2),
      });
      return { status: 'exploration_blocked', displaced };
    }
    replan('candidates_exhausted', { invalidate: true });
    return { status: 'candidates_exhausted', displaced };
  }

  async function findIronEntrance(read, observeSignal) {
    if (await expedition.recordEntrance(world.status, read)) {
      expedition.phase = 'dig';
      exploreExhaustedRounds = 0;
      exploreOrigin = null;
      journal('iron_expedition_departed', { pos: expedition.entry.pos, dimension: expedition.entry.dimension });
      return;
    }
    const nearby = await observedCaveSteps(read, currentIronCell());
    for (const point of nearby) {
      if (expedition.canUseEntrance(point) && await outdoorIronStand(read, point)) {
        await move({ pos: ironCenter(point) }, ledger.final, { range: 0.4 });
        return;
      }
    }
    const exploreResult = await advanceExploreAnchor(ledger.final, observeSignal, read);
    if (exploreResult && exploreResult.status !== 'arrived' && exploreResult.status !== 'local_step') {
      skipIronWait = true;
    }
  }

  async function traverseIronPath(observeSignal) {
    const returning = expedition.phase === 'return';
    const path = returning ? expedition.path : expedition.resumePath;
    const index = path.findLastIndex(isAtIronCell);
    const end = returning ? 0 : path.length - 1;
    if (index === end) {
      if (!returning) {
        expedition.phase = 'dig';
        expedition.resumePath = [];
        journal('iron_resupply_resumed', { pos: world.status.pos });
      } else if (['supplies', 'facility'].includes(expedition.returnReason)) {
        expedition.phase = 'supplies';
      } else if (expedition.returnReason === 'new_entrance') {
        expedition.resetRoute();
      } else await refresh(observeSignal);
      return;
    }
    if (expedition.lastBlocked > now()) return;
    const target = path[index < 0 ? path.findLastIndex(point => distance(ironCenter(point), world.status.pos) <= 7)
      : index + (returning ? -1 : 1)];
    if (!target) {
      expedition.lastBlocked = now() + 600;
      return;
    }
    const adjacent = isAdjacentIronStep(currentIronCell(), target);
    const result = adjacent
      ? await walkIron(target, observeSignal)
      : await moveSegment(ironCenter(target), RETREAT_NAVIGATION, 7);
    if (!adjacent && !observeSignal.aborted && !handoff) await refresh(observeSignal).catch(() => {});
    if (returning && expedition.cavePath.length && index === expedition.stairPath.length
      && isAtIronCell(target)) journal('iron_cave_exited', { pos: target, junction: target });
    if (isAtIronCell(target) || result.progressed || observeSignal.aborted || handoff) return;
    const alternatives = index < 0 ? path.toReversed() : returning ? path.slice(0, index).reverse() : path.slice(index + 1);
    for (const point of alternatives.filter(pos => distance(ironCenter(pos), world.status.pos) <= 7).slice(0, 3)) {
      const moved = await moveSegment(ironCenter(point), RETREAT_NAVIGATION, 7);
      if (observeSignal.aborted || handoff) return;
      await refresh(observeSignal);
      if (isAtIronCell(point) || moved.progressed) return;
    }
    expedition.lastBlocked = now() + 600;
  }

  async function advanceIron(read, observeSignal) {
    const from = currentIronCell();
    if (!expeditionStanding(world.status) || expedition.lastBlocked > now()) return;
    if (expedition.pending?.to && await confirmIronAdvance(observeSignal)) return;
    if (expedition.path.length >= IRON_EXPEDITION_SUPPLIES.routeSteps) {
      expedition.beginReturn('new_entrance');
      return;
    }
    const last = expedition.path.at(-1);
    if (ironKey(last) !== ironKey(from)) {
      const result = await moveSegment(ironCenter(last), RETREAT_NAVIGATION, 7);
      if (!result.progressed) expedition.lastBlocked = now() + 600;
      return;
    }
    if (expedition.stairPath.length > 1 && expedition.pending?.kind !== 'stair') {
      const next = expedition.pending?.kind === 'enter_cave' ? expedition.pending.to : await nextIronCaveStep(expedition, read, from);
      if (next) {
        expedition.pending = { kind: 'enter_cave', from, to: next };
        const result = await walkIron(next, observeSignal);
        if (!await confirmIronAdvance(observeSignal) && !result.progressed && !observeSignal.aborted && !handoff) {
          expedition.visitedCave.add(ironKey(next));
          expedition.pending = null;
        }
        return;
      }
      if (expedition.cavePath.length) {
        const previous = expedition.path.at(-2);
        expedition.pending = { kind: 'leave_cave', from, to: previous };
        const result = await walkIron(previous, observeSignal);
        if (!await confirmIronAdvance(observeSignal) && !result.progressed) expedition.lastBlocked = now() + 600;
        return;
      }
    }
    const [x, y, z] = from;
    for (const [direction, dx, dz] of ironDirections(expedition.pending?.direction ?? expedition.direction)) {
      const to = [x + dx, y - 1, z + dz];
      const edge = ironKey(from) + ':' + direction;
      if (expedition.rejected.has(edge)) continue;
      const proof = await proveIronStep({ from, to, read, inventory: world.inventory,
        protectedSupports: expedition.protectedSupports, signal: observeSignal });
      if (!proof) { expedition.rejected.add(edge); continue; }
      expedition.pending = { kind: 'stair', from, to, direction };
      for (const { pos, block } of proof.cuts) {
        const item = ironOre.test(block.name) ? 'raw_iron'
          : coalOre.test(block.name) && (world.inventory.coal ?? 0) < 4 ? 'coal' : null;
        if (!item || !await canInteractFrom(read, from, pos, 3.2)) continue;
        try {
          await execute({ kind: 'gather', name: block.name, pos, reachability: 'confirmed' }, expeditionGoal(item));
        } catch (error) {
          if (!observeSignal.aborted && !handoff && !uncertainAction.has(codeOf(error))) {
            expedition.rejected.add(edge);
            expedition.pending = null;
          }
          throw error;
        }
        scan = null;
        return;
      }
      const result = await walkIron(to, observeSignal, proof);
      if (observeSignal.aborted || handoff) return;
      if (!await confirmIronAdvance(observeSignal) && !result.progressed && result.status !== 'interrupted') {
        expedition.pending = null;
        if (result.status !== 'path_changed' || expedition.changedEdges.has(edge)) expedition.rejected.add(edge);
        else expedition.changedEdges.add(edge);
      }
      return;
    }
    expedition.beginReturn('new_entrance');
  }

  async function confirmIronAdvance(observeSignal) {
    const pending = expedition.pending;
    if (!pending || observeSignal.aborted || handoff || !isAtIronCell(pending.to)) return false;
    const { from, to, kind, direction } = pending;
    const fresh = scanReader(observeSignal, 64).read;
    if (!await canReturnIronStep(fresh, to, from)) return false;
    if (kind === 'stair') {
      expedition.stairPath.push(to);
      expedition.direction = direction;
      journal('iron_stair_advanced', { from, to, direction, steps: expedition.stairPath.length - 1 });
    } else if (kind === 'enter_cave') {
      if (!expedition.cavePath.length) {
        expedition.nextTorch = expedition.path.length + 1;
        journal('iron_cave_entered', { pos: to, junction: expedition.stairPath.at(-1) });
      }
      expedition.cavePath.push(to);
      expedition.visitedCave.add(ironKey(to));
    } else {
      expedition.cavePath.pop();
      if (!expedition.cavePath.length) journal('iron_cave_exited', { pos: to, junction: to });
    }
    expedition.pending = null;
    return true;
  }

  // Fishbone branch mining on the ordinary exploreIron path (iron-only). The expedition
  // (kit:iron_expedition) keeps its own advanceIron; this state machine is independent.
  const branchProtectedSupports = () => new Set((exploration?.branch?.path ?? []).map(point => ironKey(ironSupport(point))));
  // Failure memory for a proven descend edge; it lives on the exploration state (not the branch)
  // so it survives a switch to horizontal tunnelling and an adjacent ore's fresh branch.
  function rememberBlockedDescendEdge(from, to) {
    exploration.blockedDescendEdges ??= new Map();
    exploration.blockedDescendEdges.set(descendEdgeKey(from, to), now() + 300000);
    if (exploration.blockedDescendEdges.size > 256) {
      exploration.blockedDescendEdges.delete(exploration.blockedDescendEdges.keys().next().value);
    }
  }
  const branchSide = (heading, turn) => {
    const index = CARDINAL.findIndex(([name]) => name === heading);
    return CARDINAL[(index + (turn % 2 === 0 ? 1 : 3)) % CARDINAL.length][0];
  };
  const branchGoalDone = () => {
    const branch = exploration?.branch;
    if (!branch) return false;
    const goal = parseGoal(branch.goalKey);
    return Boolean(goal) && goalSatisfied(goal, world);
  };

  // Starting a surface branch with less than two logs of wood sends the first tool repair back to
  // the surface (S8/S9 spent three minutes on that round trip). Only an already scanned, nearby log
  // counts here: the check never issues a find_blocks call, so tree-less starts open the branch now.
  const BRANCH_WOOD_RESERVE_UNITS = 8;
  function takeBranchWoodReserve(state, dusk) {
    if (dusk || expeditionWood(world.inventory) >= BRANCH_WOOD_RESERVE_UNITS) return null;
    if (world.status.pos[1] < (groundAnchor()?.[1] ?? 56) - 6) return null;
    if (now() - (state.woodReserveAt ?? -Infinity) < 120000) return null;
    const log = (scan?.blocks ?? [])
      .filter(block => WOOD_LOG_ITEM.test(block.name) && distance(block.pos, world.status.pos) <= 24)
      .sort((left, right) => distance(left.pos, world.status.pos) - distance(right.pos, world.status.pos))[0];
    if (!log) return null;
    state.woodReserveAt = now();
    return log;
  }

  function startBranch(goal, forcedByDusk, target = null) {
    const point = ironCell(world.status.pos);
    const layer = branchTargetY(goal.item, world.inventory);
    const heading = target ? cardinalToward(point, target.pos)
      : CARDINAL[(exploration.headingIndex ?? 0) % CARDINAL.length][0];
    // A deep target reaches its own layer; an iron/gold target keeps the historic stand above
    // the ore so the first main tunnel cuts into it.
    const y = target && layer != null
      ? Math.max(layer, Math.min(target.pos[1] + (layer < 0 ? 0 : 1), world.status.pos[1])) : layer;
    exploration.branch = {
      item: goal.item, y, cuts: 0,
      heading, junction: null, sinceBranch: 0, side: null, sideTurn: 0, depth: 0,
      phase: 'descend', path: [point], rejected: new Set(), forcedByDusk,
      descendSteps: 0, mainSteps: 0, pending: null, exiting: false, exitReason: null,
      lastBlocked: 0, nextTorch: BRANCH_TORCH_EVERY, goalKey: goal.key, ironTarget: goal.quantity ?? 1,
      exitFailures: 0, backFailures: 0,
      descendLimit: branchDescendLimit(point[1], y ?? point[1]),
      displacedSince: null, lastAdvanceAt: now(),
      target: target ? { key: target.key, name: target.name, pos: [...target.pos] } : null,
    };
    // After a supply exit a deep branch resumes along its own excavated tunnel instead of
    // digging a second staircase from the surface.
    const resume = exploration.deepResume;
    exploration.deepResume = null;
    if (resume && y != null && y < 0 && resume.path?.length
      && resume.dimension === world.status.dimension && resume.path[0]
      && distance(ironCenter(resume.path[0]), world.status.pos) <= 8) {
      const branch = exploration.branch;
      branch.path = [...resume.path];
      branch.y = resume.y ?? y;
      branch.phase = branch.path.length > 1 ? 'main' : 'descend';
      branch.heading = resume.heading ?? heading;
      branch.descendSteps = resume.descendSteps ?? 0;
      branch.descendLimit = branchDescendLimit(branch.path[0][1], branch.y);
      branch.resume = true;
      branch.resumeIndex = branch.path.findIndex(pos => !isAtIronCell(pos));
      if (branch.resumeIndex < 0) branch.resumeIndex = branch.path.length - 1;
      journal('iron_branch_resume_planned', { path: branch.path.length, index: branch.resumeIndex, y: branch.y });
    }
    exploration.idlePos = null;
    exploration.idleUntil = 0;
    exploration.idleStreak = 0;
    exploration.escapeDeadEnd = false;
    exploration.idleBlockUntil = Infinity;
    journal('iron_branch_started', { item: goal.item, y: exploration.branch.y, forcedByDusk,
      pos: point, heading: exploration.branch.heading, target: exploration.branch.target?.pos ?? null,
      timeOfDay: world.status.time_of_day ?? null });
  }
  function beginBranchExit(reason) {
    const branch = exploration?.branch;
    if (!branch || branch.exiting) return;
    branch.exiting = true;
    branch.exitReason = reason;
    branch.pending = null;
    branch.bestExitDist = null;
    branch.bestExitLen = null;
    journal('iron_branch_exit_requested', { reason, pos: world.status.pos });
  }

  function quarantineBranchStart(state, cell, ttlMs, reason) {
    const until = now() + ttlMs;
    state.branchBlocked ??= new Map();
    // The vertical neighbourhood matters: a stand one step up/down is only the 30 s branch
    // cooldown away, and a horizontal-only 3x3 quarantine ping-ponged two adjacent steps for
    // 25 minutes in the 40 m night run.
    for (const dx of [-1, 0, 1]) {
      for (const dy of [-1, 0, 1]) {
        for (const dz of [-1, 0, 1]) {
          state.branchBlocked.set(ironKey([cell[0] + dx, cell[1] + dy, cell[2] + dz]), until);
        }
      }
    }
    journal('iron_branch_cell_blocked', { cell, radius: 1, until, reason });
  }

  // Consecutive zero-step descend_blocked exits: the first keeps the historical 60 s TTL (the
  // branch-start 40x clock test retries after it), later ones quarantine longer so the same
  // pocket cannot be reopened every cooldown.
  function branchBlockTtl(state) {
    const failures = state.consecutiveDescendBlocks ?? 0;
    return failures >= 3 ? 300000 : failures === 2 ? 180000 : 60000;
  }

  function finishBranchExit() {
    const branch = exploration.branch;
    if ((branch.cuts ?? 0) > 0 || (branch.descendSteps ?? 0) > 0) exploration.consecutiveDescendBlocks = 0;
    else if (branch.exitReason === 'descend_blocked') {
      exploration.consecutiveDescendBlocks = (exploration.consecutiveDescendBlocks ?? 0) + 1;
    }
    journal('iron_branch_exited', { reason: branch.exitReason, pos: world.status.pos,
      steps: branch.path.length, mainSteps: branch.mainSteps, cuts: branch.cuts, forcedByDusk: branch.forcedByDusk,
      descendBlocks: exploration.consecutiveDescendBlocks ?? 0 });
    const failureReasons = ['supplies', 'main_blocked', 'descend_blocked', 'descend_limit', 'displaced', 'stalled'];
    const failed = failureReasons.includes(branch.exitReason);
    // An ore target that could not be reached must not be re-picked by the next scan. A complete
    // exit that never got near the target (goal already met, main limit) never mined it either;
    // a proximity exit leaves the ore to the ordinary gather flow instead of blacklisting it.
    const unmined = branch.exitReason === 'complete' && !branch.targetReached && Boolean(branch.target)
      && ledger.ironSightings().some(entry => entry.key === branch.target.key);
    if (branch.target && (failed || unmined)) {
      ledger.blockIronSighting(branch.target.key, 300000);
      journal('iron_sighting_blocked', { key: branch.target.key, pos: branch.target.pos, reason: branch.exitReason });
    }
    if (failed) {
      // A blocked descent/main must not reopen the same cell a few seconds later: the branch
      // re-entry loop at y=79 ran 165 times in the online run before the session expired.
      exploration.branchCooldownUntil = now() + (branch.exitReason === 'descend_blocked'
        || branch.exitReason === 'main_blocked' ? 30000
        : isDuskOrNight(world.status.time_of_day) ? 3000 : 20000);
    }
    if (branch.exitReason === 'main_blocked') {
      exploration.headingIndex = ((exploration.headingIndex ?? 0) + 1) % CARDINAL.length;
      // A main phase that cut nothing followed an existing stair/void into the same dead end;
      // quarantine the whole start patch so the next branch cannot reopen it.
      if ((branch.cuts ?? 0) === 0 && branch.path[0]) {
        quarantineBranchStart(exploration, branch.path[0], 120000, 'main_blocked');
      }
    }
    if (branch.y < 0 && branch.exitReason === 'supplies' && branch.path.length > 1) {
      exploration.deepResume = { dimension: world.status.dimension, path: [...branch.path], y: branch.y,
        descendSteps: branch.descendSteps, heading: branch.heading };
      journal('iron_branch_resume_saved', { path: branch.path.length, y: branch.y });
    }
    exploration.branch = null;
    exploration.tested = 0;
    exploration.emptyFrontier = 0;
    exploration.surveyed = null;
    // `exploration.surface` stays a breadcrumb stack for cave returns; it is no longer the
    // surface reference, so the exit y cannot leak into later tool gates.
  }

  async function confirmBranchAdvance(observeSignal) {
    const branch = exploration.branch;
    const pending = branch.pending;
    if (!pending || observeSignal.aborted || handoff || !isAtIronCell(pending.to)) return false;
    const { from, to, kind, direction } = pending;
    const fresh = scanReader(observeSignal, 64).read;
    if (!await canReturnIronStep(fresh, to, from)) return false;
    branch.path.push(to);
    if (kind === 'descend') {
      branch.descendSteps++;
      // A targeted descent zig-zags toward the ore: folding the last step direction into the
      // branch heading made the main tunnel point away from the target (39 blocks off in S2).
      if (!branch.target) branch.heading = direction;
      if (to[1] <= branch.y) { branch.phase = 'main'; branch.sinceBranch = 0; }
      // An independent descent ends any older surface-return session: its best height belongs
      // to that climb, not to the next one.
      surfaceReturnState.active = false;
    } else if (kind === 'main') {
      branch.mainSteps++;
      branch.sinceBranch++;
      // Keep the real main-tunnel heading: a stale descent heading made the side branch walk
      // back along the freshly dug tunnel (12 cells) in the online run.
      branch.heading = direction;
      // A targeted main tunnel drives straight at the ore: the 12-cell fishbone side branch only
      // exists for blind exploration, else it turns away right before the target.
      if (!branch.target && branch.sinceBranch >= BRANCH_SPACING) {
        branch.junction = to;
        branch.phase = 'out';
        branch.depth = 0;
        branch.side = branchSide(branch.heading, branch.sideTurn);
      }
    } else if (kind === 'out') {
      branch.depth++;
      if (branch.depth >= BRANCH_LENGTH) branch.phase = 'back';
    }
    journal('iron_branch_advanced', { kind, phase: branch.phase, from, to,
      steps: branch.path.length, depth: branch.depth, sinceBranch: branch.sinceBranch });
    branch.pending = null;
    branch.lastAdvanceAt = now();
    branch.displacedSince = null;
    if (exploration) {
      exploration.idleStreak = 0;
      exploration.escapeDeadEnd = false;
    }
    return true;
  }

  function branchOreNeeded(item) {
    if (!item) return false;
    const sources = ACQUISITION_SOURCES[item] ?? [];
    if (sources.length && !sources.some(source => ownsTool(world.inventory, source.requiredTool))) return false;
    if (item === exploration.branch?.item) return true;
    const cap = { coal: 16, lapis_lazuli: 4, redstone: 4, raw_gold: 4 }[item];
    return cap != null && (world.inventory[item] ?? 0) < cap;
  }

  async function branchGatherCuts(read, observeSignal, proof, from) {
    const branch = exploration.branch;
    for (const { pos, block } of proof.cuts) {
      const item = oreItemForBlock(block.name);
      if (!branchOreNeeded(item) || !await canInteractFrom(read, from, pos, 3.2)) continue;
      try {
        await execute({ kind: 'gather', name: block.name, pos, reachability: 'confirmed' }, expeditionGoal(item));
      } catch (error) {
        if (!observeSignal.aborted && !handoff && !uncertainAction.has(codeOf(error))) branch.pending = null;
        throw error;
      }
      ledger.forgetOreSighting(`${world.status.dimension}:${pos.join(',')}`);
      scan = null;
      return true;
    }
    return false;
  }
  async function branchDigStep(read, observeSignal, kind, to, direction) {
    const branch = exploration.branch;
    const from = currentIronCell();
    const prove = kind === 'descend' ? proveIronStep : proveIronBranchStep;
    const proof = await prove({ from, to, read, inventory: world.inventory,
      protectedSupports: branchProtectedSupports(), signal: observeSignal });
    const edge = ironKey(from) + ':' + kind + ':' + direction;
    if (!proof) { branch.rejected.add(edge); return false; }
    branch.pending = { kind, from, to, direction };
    if (await branchGatherCuts(read, observeSignal, proof, from)) {
      branch.cuts += 1;
      return true;
    }
    const result = await walkIron(to, observeSignal, proof);
    if (proof.cuts.length && (result.progressed || result.status === 'arrived')) {
      branch.cuts += proof.cuts.length;
    }
    if (observeSignal.aborted || handoff) return true;
    if (!await confirmBranchAdvance(observeSignal) && !result.progressed && result.status !== 'interrupted') {
      branch.pending = null;
      branch.rejected.add(edge);
      if (kind === 'descend') rememberBlockedDescendEdge(from, to);
    }
    return true;
  }

  // A side branch that cannot walk back (a cave changed behind it) must not spin until the 90 s
  // stall timeout: six fruitless steps abandon the side tunnel and the main tunnel digs on.
  async function walkBranchBack(observeSignal) {
    const branch = exploration.branch;
    const from = currentIronCell();
    const index = branch.path.findLastIndex(point => ironKey(point) === ironKey(from));
    const giveUp = () => {
      if ((branch.backFailures ?? 0) < 6) return false;
      if (branch.junctionMode === 'main_blocked') {
        // The backtrack to a main-tunnel junction also failed: this branch cannot continue, and
        // the ordinary side-tunnel fallback (dig the main tunnel on) does not apply here.
        journal('iron_branch_backtrack_failed', { pos: from, junction: branch.junction,
          failures: branch.backFailures });
        branch.junction = null;
        branch.junctionMode = null;
        branch.backFailures = 0;
        beginBranchExit('main_blocked');
        return true;
      }
      branch.junction = null;
      branch.depth = 0;
      branch.sinceBranch = 0;
      branch.sideTurn++;
      branch.backFailures = 0;
      branch.phase = 'main';
      journal('iron_branch_back_abandoned', { pos: from });
      return true;
    };
    if (index < 0) {
      const result = await moveSegment(ironCenter(branch.path.at(-1)), RETREAT_NAVIGATION, 7);
      if (observeSignal.aborted || handoff) return;
      if (result.progressed) { branch.backFailures = 0; return; }
      branch.lastBlocked = now() + 600;
      branch.backFailures = (branch.backFailures ?? 0) + 1;
      giveUp();
      return;
    }
    if (branch.junction && ironKey(from) === ironKey(branch.junction)) {
      // The main-tunnel junction backtrack owns the edge back toward the abandoned dead end:
      // once the path is truncated the ordinary direction loop would otherwise re-dig it.
      if (branch.junctionMode === 'main_blocked') {
        const abandoned = branch.path[index + 1];
        const direction = abandoned && CARDINAL.find(([, dx, dz]) =>
          branch.junction[0] + dx === abandoned[0] && branch.junction[2] + dz === abandoned[2])?.[0];
        if (direction) branch.rejected.add(`${ironKey(branch.junction)}:main:${direction}`);
      }
      branch.path.length = index + 1;
      branch.lastAdvanceAt = now();
      branch.phase = 'main';
      branch.sinceBranch = 0;
      branch.sideTurn++;
      branch.depth = 0;
      branch.junction = null;
      branch.junctionMode = null;
      branch.backFailures = 0;
      journal('iron_branch_advanced', { kind: 'back', phase: 'main', pos: from, steps: branch.path.length });
      return;
    }
    const target = branch.path[index - 1];
    if (!target) { branch.phase = 'main'; branch.junction = null; branch.junctionMode = null; return; }

    const adjacent = isAdjacentIronStep(currentIronCell(), target);
    const result = adjacent
      ? await walkIron(target, observeSignal)
      : await moveSegment(ironCenter(target), RETREAT_NAVIGATION, 7);
    if (!adjacent && !observeSignal.aborted && !handoff) await refresh(observeSignal).catch(() => {});
    if (observeSignal.aborted || handoff) return;
    if (isAtIronCell(target)) {
      branch.path.length = index;
      branch.lastAdvanceAt = now();
      branch.backFailures = 0;
      return;
    }
    if (result.progressed) { branch.backFailures = 0; return; }
    branch.lastBlocked = now() + 600;
    branch.backFailures = (branch.backFailures ?? 0) + 1;
    giveUp();
  }
  // A dead main tunnel first looks for a nearby walked stand with a provably safe side step:
  // backtracking a few cells is cheaper than climbing out, and the plan only spends the exit
  // after four edges of the walked path have no new opening.
  async function findBranchJunction(read, observeSignal) {
    const branch = exploration.branch;
    const end = branch.path.length - 1;
    const pathCells = new Set(branch.path.map(ironKey));
    const protectedSupports = branchProtectedSupports();
    for (let back = 1; back <= 4; back++) {
      const index = end - back;
      if (index < 0) break;
      const junction = branch.path[index];
      for (const [direction, dx, dz] of CARDINAL) {
        const to = [junction[0] + dx, junction[1], junction[2] + dz];
        if (pathCells.has(ironKey(to))) continue;
        if (branch.rejected.has(`${ironKey(junction)}:main:${direction}`)) continue;
        if (observeSignal.aborted) return null;
        const proof = await proveIronBranchStep({ from: junction, to, read, inventory: world.inventory,
          protectedSupports, signal: observeSignal });
        if (proof) return { junction, index, direction, edges: back };
      }
    }
    return null;
  }

  // The exit walk must never wait out the 90 s stall timeout: a lost path point is re-acquired
  // within 7 cells (mirroring traverseIronPath) and six fruitless steps release the branch.
  async function walkBranchExit(observeSignal) {
    const branch = exploration.branch;
    const from = currentIronCell();
    const surface = branch.path[0];
    if (!surface || distance(from, surface) <= 3) { finishBranchExit(); return; }
    let index = branch.path.findLastIndex(point => ironKey(point) === ironKey(from));
    const onPath = index >= 0;
    let target;
    if (!onPath) {
      target = branch.path.findLast(point => distance(ironCenter(point), world.status.pos) <= 7);
      if (!target) { finishBranchExit(); return; }
      index = branch.path.indexOf(target);
    } else {
      target = index > 0 ? branch.path[index - 1] : surface;
    }
    const surfaceCenter = ironCenter(surface);
    branch.bestExitDist ??= distance(world.status.pos, surfaceCenter);
    branch.bestExitLen ??= branch.path.length;
    const adjacent = isAdjacentIronStep(from, target);
    const result = adjacent
      ? await walkIron(target, observeSignal)
      : await moveSegment(ironCenter(target), RETREAT_NAVIGATION, 7);
    if (observeSignal.aborted || handoff) return;
    if (!adjacent) await refresh(observeSignal).catch(() => {});
    if (observeSignal.aborted || handoff) return;
    const afterDist = distance(world.status.pos, surfaceCenter);
    const closer = afterDist < branch.bestExitDist - 0.5;
    if (isAtIronCell(target)) {
      branch.path.length = onPath ? Math.max(1, index) : Math.min(branch.path.length, index + 1);
      const shortened = branch.path.length < branch.bestExitLen;
      if (shortened) branch.bestExitLen = branch.path.length;
      if (closer) branch.bestExitDist = afterDist;
      if (shortened || closer) {
        branch.lastAdvanceAt = now();
        branch.exitFailures = 0;
      }
      if (ironKey(target) === ironKey(surface)) finishBranchExit();
      return;
    }
    if (result.progressed && closer) {
      branch.bestExitDist = afterDist;
      branch.lastAdvanceAt = now();
      branch.exitFailures = 0;
      return;
    }
    branch.lastBlocked = now() + 600;
    branch.exitFailures = (branch.exitFailures ?? 0) + 1;
    if (adjacent) {
      const moved = await moveSegment(ironCenter(target), RETREAT_NAVIGATION, 7);
      if (observeSignal.aborted || handoff) return;
      await refresh(observeSignal).catch(() => {});
      const fallbackDist = distance(world.status.pos, surfaceCenter);
      if (moved.progressed && fallbackDist < branch.bestExitDist - 0.5) {
        branch.bestExitDist = fallbackDist;
        branch.lastAdvanceAt = now();
        branch.exitFailures = 0;
        return;
      }
    }
    if (branch.exitFailures >= 6) {
      finishBranchExit();
    }
  }

  // The blocked-ore record is deliberately geometric: the same stand and unchanged target and
  // occluder readings keep the sighting deferred. A changed stand or reading re-runs the real
  // ray check; only then may the sighting be selected again.
  const recordBranchTargetBlocked = (branch, target, stand, targetRead, occlusion) => {
    branch.targetFailures ??= new Map();
    const record = { stand: [...stand], target: [...target.pos], targetRead: targetRead?.name ?? null,
      occluder: occlusion?.occluder ?? null, occluderRead: occlusion?.occluderRead ?? null, at: now() };
    branch.targetFailures.set(target.key, record);
    return record;
  };
  // Replay the ray with a recording reader so a blocked interaction keeps the last sample that
  // actually stopped it. A distance failure has no ray samples and therefore no occluder.
  async function branchOcclusion(read, stand, targetPos) {
    const samples = [];
    const recorder = pos => {
      const promise = Promise.resolve(read(pos));
      samples.push({ pos, promise });
      return promise;
    };
    if (await canInteractFrom(recorder, stand, targetPos, 3.2)) {
      return { clear: true, occluder: null, occluderRead: null };
    }
    const last = samples.at(-1);
    if (!last) return { clear: false, occluder: null, occluderRead: null };
    const block = await last.promise;
    return { clear: false, occluder: [...last.pos], occluderRead: block?.name ?? null };
  }
  // A deferred sighting is rechecked only when its stand, ore block or occluder read changed.
  // Unknown reads keep the record (and its coordinates) intact for a later observation.
  async function revalidateBranchTargetBlocks(read) {
    const branch = exploration?.branch;
    if (!branch?.targetFailures?.size) return;
    const stand = currentIronCell();
    for (const [key, record] of [...branch.targetFailures]) {
      const standChanged = ironKey(record.stand) !== ironKey(stand);
      const targetBlock = await read(record.target);
      const targetRead = targetBlock?.name ?? null;
      const targetChanged = targetRead !== null && targetRead !== record.targetRead;
      const occluderBlock = record.occluder ? await read(record.occluder) : null;
      const occluderRead = record.occluder ? occluderBlock?.name ?? null : null;
      const occluderChanged = record.occluderRead !== null && occluderRead !== null
        && occluderRead !== record.occluderRead;
      if (!standChanged && !targetChanged && !occluderChanged) continue;
      if (targetRead !== null && !oreItemForBlock(targetRead)) {
        ledger.forgetOreSighting(key);
        branch.targetFailures.delete(key);
        if (branch.target?.key === key) branch.target = null;
        journal('iron_branch_target_missing', { key, target: record.target, stand });
        continue;
      }
      if (await canInteractFrom(read, stand, record.target, 3.2)) {
        branch.targetFailures.delete(key);
        if (branch.target?.key === key) branch.target = null;
        journal('iron_branch_target_accessible', { key, target: record.target, stand });
        continue;
      }
      record.stand = [...stand];
      record.targetRead = targetRead ?? record.targetRead;
      if (record.occluder) record.occluderRead = occluderRead;
      record.at = now();
      journal('iron_branch_target_still_blocked', { key, target: record.target, stand,
        targetRead: record.targetRead, occluder: record.occluder, occluderRead: record.occluderRead });
    }
  }
  // The ore is blocked from the current stand: try a same-level neighbour the branch can prove,
  // then keep digging the tunnel. Only an observed mine or a vanished block clears the target.
  async function tryBranchTargetStand(read, observeSignal, target) {
    const branch = exploration.branch;
    const from = currentIronCell();
    const stands = await gatherAccessStands(target.pos, { read, playerPos: world.status.pos, range: 3.2, limit: 6 });
    for (const stand of stands) {
      const cell = ironCell(stand);
      if (ironKey(cell) === ironKey(from) || cell[1] !== from[1]) continue;
      const direction = CARDINAL.find(([, dx, dz]) => from[0] + dx === cell[0] && from[2] + dz === cell[2])?.[0];
      if (!direction || branch.rejected.has(`${ironKey(from)}:main:${direction}`)) continue;
      await branchDigStep(read, observeSignal, 'main', cell, direction);
      if (observeSignal.aborted || handoff) return false;
      if (!isAtIronCell(cell)) continue;
      return true;
    }
    return false;
  }

  // Reaching a sighting only pays off once the ore is in the bag: the same-chunk scan that found
  // it is cached, so the ordinary gather menu may not offer the block again. Cut it from the
  // tunnel when it is already within reach.
  async function harvestBranchTarget(read, observeSignal) {
    const branch = exploration?.branch;
    const target = branch?.target;
    if (!target) return { status: 'missing', gained: 0 };
    const block = await read(target.pos);
    const item = oreItemForBlock(block?.name);
    if (!item || item !== branch.item) {
      ledger.forgetOreSighting(target.key);
      ledger.forgetOreSighting(`${world.status.dimension}:${target.pos.join(',')}`);
      branch.targetFailures?.delete(target.key);
      branch.targetStrikes?.delete(target.key);
      branch.target = null;
      journal('iron_branch_target_missing', { key: target.key, pos: target.pos, stand: currentIronCell() });
      return { status: 'missing', gained: 0 };
    }
    if (!await canInteractFrom(read, currentIronCell(), target.pos, 3.2)) {
      return { status: 'blocked', gained: 0 };
    }
    const before = world.inventory[item] ?? 0;
    try {
      await execute({ kind: 'gather', name: block.name, pos: [...target.pos], reachability: 'confirmed' },
        expeditionGoal(item));
    } catch (error) {
      if (observeSignal.aborted || handoff) return { status: 'failed', gained: 0 };
      const reason = codeOf(error);
      // A dig that the server cannot confirm is retried from a new stand at most twice; the
      // third failure blocks the sighting for five minutes. Other errors keep the old path.
      branch.targetStrikes ??= new Map();
      const strikes = reason === 'dig_unconfirmed'
        ? (branch.targetStrikes.get(target.key) ?? 0) + 1 : 0;
      if (strikes) branch.targetStrikes.set(target.key, strikes);
      trace('iron_branch_target_failed', { reason, pos: target.pos, strikes });
      if (reason !== 'dig_unconfirmed' || strikes >= 3) {
        ledger.blockOreSighting(target.key, 300000);
        branch.targetFailures?.delete(target.key);
        branch.targetStrikes?.delete(target.key);
        branch.target = null;
      } else {
        branch.targetFailures ??= new Map();
        branch.targetFailures.set(target.key, { stand: currentIronCell(), target: [...target.pos],
          targetRead: block.name, occluder: null, occluderRead: null, reason, strikes, at: now() });
      }
      return { status: 'failed', gained: 0 };
    }
    const gained = (world.inventory[item] ?? 0) - before;
    ledger.forgetOreSighting(`${world.status.dimension}:${target.pos.join(',')}`);
    branch.targetFailures?.delete(target.key);
    branch.targetStrikes?.delete(target.key);
    if (gained > 0) branch.cuts += 1;
    scan = null;
    journal('iron_branch_target_mined', { key: target.key, item, pos: target.pos, gained });
    return { status: 'mined', gained };
  }

  // A branch that could not descend has to leave the cell before it retries: drop through the
  // tree when the start is a canopy, else walk one known stand away. The start patch is always
  // quarantined, because one step sideways still leaves the same undiggable spot: the online run
  // reopened the same surface cell every 30 s (steps=2) for the whole session.
  async function recoverBlockedDescent(observeSignal, start = null) {
    const state = exploration;
    if (!state) return;
    const cell = ironCell(start ?? world.status.pos);
    const from = ironCell(world.status.pos);
    const read = scanReader(observeSignal, 32).read;
    if (await descendTreePillar(read, observeSignal)) return;
    const onGround = world.status.on_ground && !world.status.in_water;
    // A quarantined or freshly dead-ended cell is not an escape: walking there only feeds the
    // next start back into the same wall.
    const blockedAt = point => (state.branchBlocked?.get(ironKey(ironCell(point))) ?? 0) > now()
      || (state.blockedDescendCells?.get(ironKey(ironCell(point))) ?? 0) > now();
    const usable = points => points.map(standCenter).filter(point => !sameStand(point, world.status.pos)
      && ironKey(ironCell(point)) !== ironKey(cell) && !blockedAt(point));
    // Prefer a fresh stand that climbs out of the pocket over one already walked this session.
    const rank = point => (point[1] > world.status.pos[1] ? 0 : 2)
      + (state.visited?.has(point.join(',')) ? 1 : 0);
    // The quarantined start cell does not count as an escape, so a dry neighbour that is only the
    // start cell must still fall through to the solid sweep.
    let steps = usable(onGround ? await observedCaveSteps(read, from) : []);
    // An all-gravel pocket has no usable dry neighbour at all: climb out over solid stands (the
    // gravel steppes are walkable even though they are never a landing target).
    if (onGround && !steps.length) steps = usable(await observedSolidSteps(read, from));
    steps = steps.toSorted((left, right) => rank(left) - rank(right));
    const target = steps[0];
    if (target && !observeSignal.aborted && !handoff) {
      const goal = { key: 'branch_start', method: 'explore' };
      await move({ pos: target }, goal, { range: 0.4, rules: CAVE_WALK })
        .catch(error => ({ status: 'path_not_found', reason: codeOf(error) }));
    }
    if (observeSignal.aborted || handoff) return;
    quarantineBranchStart(state, cell, branchBlockTtl(state), 'descend_blocked');
  }

  // A finished tool gate cancels a pending "climb back for tools" exit: S3/S7 had already crafted
  // the stone pickaxe underground and still spent four minutes climbing to the branch start.
  function cancelToolsExit() {
    const branch = exploration?.branch;
    if (!branch?.exiting || branch.exitReason !== 'tools') return false;
    if (!checkToolGate().released) return false;
    if (preparation && preparationNeedsSurface(world, ledger, preparation)) return false;
    branch.exiting = false;
    branch.exitReason = null;
    branch.exitFailures = 0;
    branch.bestExitDist = null;
    branch.bestExitLen = null;
    journal('iron_branch_exit_cancelled', { reason: 'tools', pos: world.status.pos });
    return true;
  }

  // Deep-branch pickaxe repair: use a neighbouring table, else place the carried one on a
  // proven dry side stand; a body with no stand exits for supplies along the tunnel.
  async function repairBranchPickaxe(observeSignal = ordinaryTurn?.signal ?? signal) {
    if ((world.inventory.iron_ingot ?? 0) < 3 || (world.inventory.stick ?? 0) < 2) return false;
    const before = world.inventory.iron_pickaxe ?? 0;
    const dimension = world.status.dimension;
    let table = (ledger.landmarks.get(`${dimension}:crafting_table`) ?? [])
      .find(pos => distance(pos, world.status.pos) <= 4
        && !ledger.blockedAnchor(dimension, 'crafting_table', pos));
    // No neighbouring table: place the carried one on an observed dry stand beside the tunnel.
    if (!table && (world.inventory.crafting_table ?? 0) > 0) {
      const branch = exploration.branch;
      const read = caveReader(client, observeSignal, 48).read;
      const site = await ironSideSite({ path: branch.path ?? [], direction: branch.heading ?? 'north' },
        world, read, 'crafting_table', pos => ledger.blockedAnchor(dimension, 'place:crafting_table', pos));
      const placePos = site?.pos ?? site?.cut;
      if (placePos) {
        if (site.cut) {
          await actions.call('dig', { ...coordinates(site.cut), collect: false },
            { signal: observeSignal }).catch(() => null);
          await refresh().catch(() => {});
        }
        const placed = await actions.call('place', { ...coordinates(placePos), item: 'crafting_table' },
          { signal: observeSignal }).catch(() => null);
        if (placed) {
          recordLandmarks(ledger, world, [{ name: 'crafting_table', pos: placePos }]);
          table = placePos;
        }
      }
    }
    if (!table) return false;
    try {
      await actions.call('craft', { item: 'iron_pickaxe', count: 1 });
    } catch {
      return false;
    }
    await refresh().catch(() => {});
    const gained = (world.inventory.iron_pickaxe ?? 0) > before;
    journal('iron_branch_pickaxe_repaired', { pos: world.status.pos, table, gained });
    return gained;
  }

  async function advanceBranch(read, observeSignal) {
    const branch = exploration?.branch;
    if (!branch || branch.lastBlocked > now()) return;
    if (now() - branch.lastAdvanceAt >= 90000) {
      if (branch.exiting) finishBranchExit(); else beginBranchExit('stalled');
      return;
    }
    if (!expeditionStanding(world.status)) {
      const start = branch.path[0];
      if (!start) return;
      const result = await moveSegment(ironCenter(start), RETREAT_NAVIGATION, 7);
      if (result.progressed) branch.lastAdvanceAt = now();
      else branch.lastBlocked = now() + 600;
      return;
    }
    if (branch.pending?.to && await confirmBranchAdvance(observeSignal)) return;
    if (branch.exiting) cancelToolsExit();
    if (branch.exiting) {
      const reason = branch.exitReason;
      const start = branch.path[0] ?? null;
      await walkBranchExit(observeSignal);
      if (!exploration?.branch && reason === 'descend_blocked' && !observeSignal.aborted && !handoff) {
        await recoverBlockedDescent(observeSignal, start);
      }
      return;
    }
    // Resuming a deep tunnel after a supply exit walks the old coordinates instead of digging a
    // second staircase from the surface.
    if (branch.resume) {
      const next = branch.path[branch.resumeIndex];
      if (!next || isAtIronCell(next)) {
        while (branch.resumeIndex < branch.path.length && isAtIronCell(branch.path[branch.resumeIndex])) {
          branch.resumeIndex++;
        }
        if (branch.resumeIndex >= branch.path.length) {
          branch.resume = false;
          branch.lastAdvanceAt = now();
          journal('iron_branch_resumed', { pos: world.status.pos, steps: branch.path.length, y: branch.y });
        }
        return;
      }
      const result = await walkIron(next, observeSignal);
      if (observeSignal.aborted || handoff) return;
      if (isAtIronCell(next)) {
        branch.resumeIndex++;
        branch.lastAdvanceAt = now();
      } else if (!result.progressed) branch.lastBlocked = now() + 800;
      return;
    }
    if (branch.phase === 'back') { await walkBranchBack(observeSignal); return; }
    const from = currentIronCell();
    const last = branch.path.at(-1);
    if (last && ironKey(last) !== ironKey(from)) {
      const tailRead = scanReader(observeSignal, 64).read;
      const dry = point => knownDryStand(tailRead, point);
      const noteStandProgress = async progressed => {
        if (!progressed) return false;
        branch.lastAdvanceAt = now();
        const stoodIndex = branch.path.findLastIndex(point => ironKey(point) === ironKey(from));
        if (stoodIndex >= 0 && await dry(from)) branch.displacedSince = null;
        return true;
      };
      // 1) The recorded tail is the proven route: return to it first.
      if (await dry(last)) {
        const result = await moveSegment(ironCenter(last), RETREAT_NAVIGATION, 7);
        if (observeSignal.aborted || handoff) return;
        if (isAtIronCell(last)) {
          branch.displacedSince = null;
          branch.lastAdvanceAt = now();
          return;
        }
        await noteStandProgress(Boolean(result.progressed));
        if (!result.progressed) branch.lastBlocked = now() + 600;
        branch.displacedSince ??= now();
        if (now() - branch.displacedSince >= 15000) { beginBranchExit('displaced'); return; }
        return;
      }
      // 2) The tail floor is gone (a mined ore): walk back to the nearest reachable recorded dry
      // cell. The path is truncated only after the body actually stands on that cell; failed or
      // interrupted attempts keep the old path intact for the next turn.
      let joined = false;
      let attempts = 0;
      let rejoinIndex = -1;
      for (let cursor = branch.path.length - 1; cursor >= 0 && attempts < 4; cursor--) {
        const cell = branch.path[cursor];
        if (ironKey(cell) === ironKey(from) && await dry(from)) {
          joined = true;
          rejoinIndex = cursor;
          break;
        }
        if (!await dry(cell)) continue;
        attempts++;
        const result = await moveSegment(ironCenter(cell), RETREAT_NAVIGATION, 7);
        if (observeSignal.aborted || handoff) return;
        await noteStandProgress(Boolean(result.progressed));
        if (isAtIronCell(cell)) {
          joined = true;
          rejoinIndex = cursor;
          break;
        }
        if (!result.progressed) branch.lastBlocked = now() + 600;
      }
      if (joined && rejoinIndex >= 0) {
        const dropped = branch.path.length - rejoinIndex - 1;
        branch.path.length = rejoinIndex + 1;
        branch.displacedSince = null;
        branch.lastAdvanceAt = now();
        journal('iron_branch_rejoined', { pos: from, path: branch.path.length, dropped });
        return;
      }
      // The body stands on a verified dry cell that is no longer on the recorded path (an ore was
      // mined under it). Adopting the cell as the new tail keeps the tunnel alive instead of
      // abandoning a diamond branch after 42 cuts (seed 2 at 33:01).
      if (await dry(from)) {
        branch.path.push([...from]);
        branch.displacedSince = null;
        branch.lastAdvanceAt = now();
        journal('iron_branch_path_extended', { pos: from, path: branch.path.length });
        return;
      }
      branch.displacedSince ??= now();
      if (now() - branch.displacedSince >= 15000) { beginBranchExit('displaced'); return; }
      branch.lastBlocked = now() + 600;
      return;
    }
    branch.displacedSince = null;
    // Pickaxe safety floor: repair in place when the repair materials are actually carried,
    // else keep mining a shallow tunnel; a deep branch still exits for supplies before the last
    // pickaxe breaks. Exiting every shallow branch without materials started a start/exit loop
    // (four zero-cut supply exits in ten seconds at 44:09).
    const ironTierCarried = (world.inventory.iron_pickaxe ?? 0)
      + (world.inventory.diamond_pickaxe ?? 0) + (world.inventory.netherite_pickaxe ?? 0) > 0;
    const repairReady = (world.inventory.iron_ingot ?? 0) >= 3 && (world.inventory.stick ?? 0) >= 2;
    if (ironTierCarried && ironPickaxeSpareUses() < 40 && (repairReady || branch.y < 0)) {
      if (await repairBranchPickaxe()) return;
      beginBranchExit('supplies');
      return;
    }
    if (branchGoalDone() || branch.mainSteps >= BRANCH_MAIN_LIMIT) { beginBranchExit('complete'); return; }
    // A fresh scan can reveal an ore right beside the tunnel: take it over instead of walking the
    // full fishbone pattern past it (S9 left the ore six blocks away and mined nothing). A sighting
    // deferred by a blocked ray is filtered before the picker scores the rest.
    if (branch.phase !== 'descend') {
      await revalidateBranchTargetBlocks(read);
      if (observeSignal.aborted || handoff) return;
      const deferredTarget = branch.target && branch.targetFailures?.has(branch.target.key);
      const nearby = pickNearbyLevelOreSighting(ledger.oreSightings(), { item: branch.item, pos: from,
        dimension: world.status.dimension, now: now(),
        currentTarget: deferredTarget ? null : branch.target?.pos ?? null,
        skip: entry => Boolean(branch.targetFailures?.has(entry.key)) });
      if (nearby && nearby.key !== branch.target?.key) {
        branch.target = { key: nearby.key, name: nearby.name, pos: [...nearby.pos] };
        branch.phase = 'main';
        branch.junction = null;
        branch.depth = 0;
        branch.sinceBranch = 0;
        journal('iron_branch_target_acquired', { key: nearby.key, name: nearby.name, pos: nearby.pos,
          reason: 'nearby_sighting' });
      }
    }
    if ((world.inventory.torch ?? 0) > 0 && branch.path.length >= branch.nextTorch) {
      branch.nextTorch = branch.path.length + BRANCH_TORCH_EVERY;
      const site = await ironSideSite({ ...branch, direction: branch.heading }, world, read, 'torch');
      if (site?.pos) await actions.call('place', { ...coordinates(site.pos), item: 'torch' }).catch(() => null);
      return;
    }
    const [x, y, z] = from;
    if (branch.phase === 'descend') {
      if (branch.descendSteps >= (branch.descendLimit ?? BRANCH_DESCEND_LIMIT)) {
        beginBranchExit('descend_limit');
        return;
      }
      const pathCells = new Set(branch.path.map(ironKey));
      const directions = branch.target
        ? descendDirectionsToward(from, branch.target.pos, branch.heading)
        : ironDirections(branch.heading);
      for (const [direction, dx, dz] of directions) {
        if (branch.rejected.has(ironKey(from) + ':descend:' + direction)) continue;
        const next = [x + dx, y - 1, z + dz];
        // A targeted descent folds back toward the ore; never step onto its own stair again.
        if (pathCells.has(ironKey(next))) continue;
        // A proven descend edge that failed stays closed for five minutes, including from the
        // next branch an adjacent ore opens at the same stand.
        if (descendEdgeActive(exploration.blockedDescendEdges, from, next, now())) continue;
        if ((exploration.blockedDescendCells?.get(ironKey(next)) ?? 0) > now()) continue;
        if (await branchDigStep(read, observeSignal, 'descend', next, direction)) return;
      }
      // At the branch layer a blocked descent is a wall, not a bad start: mine sideways instead
      // of climbing out and reopening the same stair (S4-S6 hit the same wall three times).
      if (y <= branch.y + 16 && branch.descendSteps >= 12) {
        if (branch.target) {
          ledger.blockOreSighting(branch.target.key, 300000);
          journal('iron_sighting_blocked', { key: branch.target.key, pos: branch.target.pos,
            reason: 'descend_blocked' });
          branch.target = null;
        }
        branch.phase = 'main';
        branch.sinceBranch = 0;
        branch.lastAdvanceAt = now();
        journal('iron_branch_descend_blocked', { pos: from, switchTo: 'main' });
        return;
      }
      // A deep targeted descent that blocks on its first wall used to climb all the way out and
      // restart from the surface (seed 2: y=5 -> surface, 57 blocks, 5.2 min). Rotate the column
      // a bounded number of times; shallow branches keep the existing wall/main/exit behavior.
      if (branch.y < 0 && branch.target && (branch.descendRetries ?? 0) < 3) {
        branch.descendRetries = (branch.descendRetries ?? 0) + 1;
        branch.heading = branchSide(branch.heading, 1);
        branch.descendSteps = 0;
        branch.lastBlocked = now() + 500;
        journal('iron_branch_descend_rotate', { pos: from, retries: branch.descendRetries,
          heading: branch.heading, target: branch.target.pos });
        return;
      }
      const blockedCells = [from, ...branch.path.slice(-2)];
      const until = now() + 300000;
      exploration.blockedDescendCells ??= new Map();
      for (const cell of blockedCells) exploration.blockedDescendCells.set(ironKey(cell), until);
      journal('iron_branch_descend_blocked', { pos: from, switchTo: 'exit', cells: blockedCells });
      beginBranchExit('descend_blocked');
    } else if (branch.phase === 'main') {
      if (branch.target && Math.abs(x - branch.target.pos[0]) <= 1
        && Math.abs(y - branch.target.pos[1]) <= 2 && Math.abs(z - branch.target.pos[2]) <= 1) {
        const target = branch.target;
        let outcome = await harvestBranchTarget(read, observeSignal);
        if (observeSignal.aborted || handoff) return;
        let moved = false;
        let retryRead = null;
        if (outcome.status === 'blocked') {
          moved = await tryBranchTargetStand(read, observeSignal, target);
          if (observeSignal.aborted || handoff) return;
          if (moved) {
            retryRead = scanReader(observeSignal, 32).read;
            outcome = await harvestBranchTarget(retryRead, observeSignal);
            if (observeSignal.aborted || handoff) return;
          }
        }
        if (outcome.status === 'blocked') {
          const source = retryRead ?? read;
          const targetBlock = await source(target.pos);
          const occlusion = await branchOcclusion(source, currentIronCell(), target.pos);
          // Three blocked approaches on the same sighting: dig the one block in the way instead of
          // deferring it for five minutes and walking back later (seed 1 lost 37.5 min this way).
          branch.blockedStrikes ??= new Map();
          const strikes = (branch.blockedStrikes.get(target.key) ?? 0) + 1;
          branch.blockedStrikes.set(target.key, strikes);
          if (strikes >= 3 && occlusion.occluder && occlusion.occluderRead
            && !oreItemForBlock(occlusion.occluderRead)
            && !['air', 'water', 'lava', 'bedrock'].includes(occlusion.occluderRead)) {
            const occluderKey = occlusion.occluder.join(',');
            branch.occluderDug ??= new Set();
            if (!branch.occluderDug.has(occluderKey)) {
              branch.occluderDug.add(occluderKey);
              await actions.call('dig', { ...coordinates(occlusion.occluder), collect: false },
                { signal: observeSignal }).catch(() => null);
              await refresh(observeSignal).catch(() => {});
              journal('iron_branch_occluder_dig', { target: target.pos, occluder: occlusion.occluder,
                occluderRead: occlusion.occluderRead, strikes });
              return;
            }
          }
          const record = recordBranchTargetBlocked(branch, target, currentIronCell(), targetBlock, occlusion);
          journal('iron_branch_target_blocked', { key: target.key, target: target.pos,
            stand: record.stand, targetRead: record.targetRead, occluder: record.occluder,
            occluderRead: record.occluderRead, action: moved ? 'stand' : 'advance' });
        }
        if (outcome.status === 'mined') {
          branch.targetReached = true;
          if (branchGoalDone()) { beginBranchExit('complete'); return; }
          branch.target = null;
          branch.sinceBranch = 0;
          // Clearing the target continues with the tunnel directions in this same turn.
          if (moved) return;
        } else if (outcome.status === 'missing' || outcome.status === 'failed') {
          branch.sinceBranch = 0;
          if (moved) return;
        } else if (moved) {
          return;
        }
        // Collecting a broken ore can pull the body off the old stand (the online run mined
        // [109,-11,-82] from [109,-11,-83] and ended on [108,-11,-83]). The four directions
        // below all belong to the pre-dig cell; end the turn and let the next one re-verify the
        // stand and rejoin branch.path instead of blacklisting edges from a stale origin.
        if (!expeditionStanding(world.status) || ironKey(currentIronCell()) !== ironKey(from)) return;
      }
      const pathCells = new Set(branch.path.map(ironKey));
      const tryMainDirection = async direction => {
        if (branch.rejected.has(`${ironKey(from)}:main:${direction}`)) return false;
        const [, dx, dz] = CARDINAL.find(([name]) => name === direction) ?? [];
        if (dx === undefined) return false;
        const next = [x + dx, y, z + dz];
        // Never dig back into the tunnel just walked: the online loop walked 12 cells back
        // along the main path because the out branch used a stale descent heading.
        if (pathCells.has(ironKey(next))) return false;
        return branchDigStep(read, observeSignal, 'main', next, direction);
      };
      if (branch.target && !branch.targetFailures?.has(branch.target.key)) {
        const dx = branch.target.pos[0] - x;
        const dz = branch.target.pos[2] - z;
        const primary = cardinalToward(from, branch.target.pos);
        const secondary = Math.abs(dx) >= Math.abs(dz)
          ? (dz === 0 ? null : dz > 0 ? 'south' : 'north')
          : (dx === 0 ? null : dx > 0 ? 'east' : 'west');
        for (const direction of [primary, secondary]) {
          if (direction && await tryMainDirection(direction)) return;
        }
        if (branch.targetFailures?.has(branch.target.key)) {
          // The ore is still behind the old occlusion: keep the deferral and continue the
          // tunnel instead of blacklisting a sighting that may reopen its ray.
          journal('iron_branch_target_deferred', { key: branch.target.key, pos: branch.target.pos,
            reason: 'main_blocked', stand: from });
          branch.target = null;
        } else {
          // The sighted ore is not reachable along either axis: blacklist it across scans and
          // resume the default descent instead of orbiting the same shallow target.
          ledger.blockOreSighting(branch.target.key, 300000);
          journal('iron_sighting_blocked', { key: branch.target.key, pos: branch.target.pos,
            reason: 'main_blocked' });
          branch.target = null;
          const defaultY = branchTargetY(branch.item, world.inventory);
          if (defaultY != null && y > defaultY) {
            branch.descendLimit = branchDescendLimit(y, defaultY);
            branch.y = defaultY;
            branch.phase = 'descend';
            branch.sinceBranch = 0;
            return;
          }
        }
      }
      for (const [direction] of ironDirections(branch.heading)) {
        if (await tryMainDirection(direction)) return;
      }
      const junction = await findBranchJunction(read, observeSignal);
      if (junction) {
        branch.junction = junction.junction;
        branch.junctionMode = 'main_blocked';
        branch.phase = 'back';
        branch.side = null;
        branch.lastAdvanceAt = now();
        // The junction's edge back toward the abandoned end must stay closed after the path is
        // truncated; capture it now, while the old path still names the next cell.
        const abandoned = branch.path[junction.index + 1];
        const abandonedDir = abandoned && CARDINAL.find(([, dx, dz]) =>
          junction.junction[0] + dx === abandoned[0] && junction.junction[2] + dz === abandoned[2])?.[0];
        if (abandonedDir) branch.rejected.add(`${ironKey(junction.junction)}:main:${abandonedDir}`);
        journal('iron_branch_backtrack', { from, junction: junction.junction, edges: junction.edges,
          direction: junction.direction, abandoned: abandoned ?? null, steps: branch.path.length });
        return;
      }
      beginBranchExit('main_blocked');
    } else if (branch.phase === 'out') {
      const [, dx, dz] = CARDINAL.find(([name]) => name === branch.side);
      if (!await branchDigStep(read, observeSignal, 'out', [x + dx, y, z + dz], branch.side)) {
        branch.phase = 'back';
      }
    }
  }

  async function selectIronWork(read, observeSignal) {
    const { inventory } = world;
    if (expedition.phase === 'return' || expedition.phase === 'resume') {
      await traverseIronPath(observeSignal);
      return null;
    }
    if (expedition.phase === 'supplies') {
      if (expedition.groundJob) {
        if (!goalSatisfied(expedition.groundJob, world)) return expedition.groundJob;
        expedition.groundJob = null;
      }
      if (!inventory.crafting_table && !expedition.entry) return expeditionGoal('crafting_table');
      if (!expedition.foodCapped && expeditionFood(inventory) < expedition.foodTarget) {
        expedition.foodSearchStartedAt ??= now();
        const cookingFood = [...ledger.facilities.values()].some(station =>
          station.dimension === world.status.dimension && station.state !== 'idle'
          && ['cooked_beef', 'cooked_porkchop', 'cooked_chicken', 'cooked_mutton'].includes(station.output));
        const tod = world.status.time_of_day;
        const duskOrNight = isDuskOrNight(tod);
        const timedOut = now() - expedition.foodSearchStartedAt >= 90000;
        if ((duskOrNight || timedOut) && !cookingFood) {
          expedition.foodCapped = true;
          expedition.lowFoodDescent = expeditionFood(inventory) <= returnFood(0);
          journal('iron_food_search_capped', {
            reason: duskOrNight ? 'dusk' : 'timeout',
            food: expeditionFood(inventory),
            timeOfDay: tod ?? null,
          });
        } else {
          const meal = await expeditionMealGoal(client, world, expedition.foodTarget, observeSignal,
            id => (expedition.unreachableAnimals.get(id) ?? 0) <= now());
          if (meal) return expeditionGoal(...meal);
          return expeditionGoal('cooked_beef');
        }
      } else {
        expedition.foodSearchStartedAt = null;
      }
      if (expeditionWood(inventory) < IRON_EXPEDITION_SUPPLIES.wood) {
        const types = ['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove', 'cherry', 'pale_oak']
          .map(wood => wood + '_log');
        const primary = await client.call('find_blocks', { types, radius: 48, limit: 24 },
          { signal: observeSignal, timeoutMs: 2000 });
        let wood = primary.blocks ?? [];
        if (!wood.some(block => types.includes(block.name))) {
          const wide = await client.call('find_blocks', { types, radius: 80, limit: 32 },
            { signal: observeSignal, timeoutMs: 3500 }).catch(() => null);
          wood = [...wood, ...(wide?.blocks ?? [])];
        }
        const item = wood.filter(block => types.includes(block.name))
          .sort((first, second) => distance(first.pos, world.status.pos) - distance(second.pos, world.status.pos))[0]?.name;
        return expeditionGoal(item ?? 'oak_log', (inventory[item] ?? 0) + 1);
      }
      if (expeditionPickaxeUses(world.items) < IRON_EXPEDITION_SUPPLIES.pickaxeUses) {
        return expeditionGoal('stone_pickaxe', (inventory.stone_pickaxe ?? 0) + 1);
      }
      if (expedition.resumePath.length) expedition.phase = 'resume';
      else await findIronEntrance(read, observeSignal);
      return null;
    }
    if (!expeditionStanding(world.status)) return null;
    if (expedition.pending?.to) await confirmIronAdvance(observeSignal);
    if (ironKey(currentIronCell()) !== ironKey(expedition.path.at(-1))) {
      await advanceIron(read, observeSignal);
      return null;
    }
    if (goalSatisfied(ledger.final, world)) {
      expedition.beginReturn('complete');
      return null;
    }
    const needFoodResupply = expedition.lowFoodDescent
      ? expeditionFood(inventory) <= 0 && (world.status.food ?? 20) <= 10
      : expeditionFood(inventory) <= returnFood(expedition.path.length - 1);
    if (expedition.lowFoodDescent && expeditionFood(inventory) > returnFood(expedition.path.length - 1)) {
      expedition.lowFoodDescent = false;
    }
    if (needFoodResupply) {
      expedition.beginReturn('supplies');
      journal('iron_resupply_started', { pos: world.status.pos, foodTarget: expedition.foodTarget });
      return null;
    }
    const armor = Object.keys(ironSlots).find(item => inventory[item] && !world.equipped.has(item));
    if (armor) return { ...expeditionGoal(armor), expeditionStation: { op: 'equip', item: armor, slot: ironSlots[armor] } };
    const furnaces = [...ledger.facilities.values()].filter(localIronFacility);
    const ironInFurnaces = furnaces.reduce((count, furnace) => count + (furnace.stock ?? [])
      .filter(item => ['raw_iron', 'iron_ore', 'iron_ingot'].includes(item.name)).reduce((total, item) => total + item.count, 0), 0);
    const needs = expeditionIronNeeds(inventory, ironInFurnaces);
    if (needs.craftable) return expeditionGoal(needs.craftable);
    if (needs.stickTarget) return expeditionGoal('stick', needs.stickTarget);
    if (expeditionPickaxeUses(world.items) < IRON_EXPEDITION_SUPPLIES.pickaxeUses) {
      if ((inventory.cobblestone ?? 0) < 3 || expeditionWood(inventory) < 2 && (inventory.stick ?? 0) < 2) {
        expedition.beginReturn('supplies');
        journal('iron_resupply_started', { pos: world.status.pos, reason: 'pickaxe' });
        return null;
      }
      return expeditionGoal('stone_pickaxe', (inventory.stone_pickaxe ?? 0) + 1);
    }
    if (needs.nextIngotTarget) return { ...expeditionGoal('iron_ingot', needs.nextIngotTarget),
      spareIronTarget: (inventory.raw_iron ?? 0) + needs.oreToGather };
    if ((inventory.torch ?? 0) && expedition.path.length >= expedition.nextTorch) {
      expedition.nextTorch = expedition.path.length + 8;
      const site = await ironSideSite(expedition, world, read, 'torch');
      if (site?.pos) return { ...expeditionGoal('torch'), expeditionStation: { op: 'place', item: 'torch', pos: site.pos } };
    }
    return expeditionGoal('raw_iron', Math.max(1, (inventory.raw_iron ?? 0) + needs.oreToGather));
  }

  function localIronFacility(facility) {
    return facility.dimension === world.status.dimension && distance(facility.pos, world.status.pos) <= 4
      && (!expedition.entry || world.status.pos[1] >= expedition.entry.pos[1] || facility.pos[1] < expedition.entry.pos[1]);
  }

  function materialsFor(goal, work, includeNeeds) {
    const materials = materialWork(goal, work, world, ledger, { includeNeeds });
    if (work.waiting && !work.station && goal.spareIronTarget > (world.inventory.raw_iron ?? 0)) {
      const rawIron = expeditionGoal('raw_iron', goal.spareIronTarget);
      materials.push({ goal: rawIron, work: workFor(rawIron), cost: 0 });
    }
    return materials;
  }

  // Break the table this run placed back into the bag after a successful craft: seed 2 left one
  // at [137,66,52] at 9:00 and then spent 26.7 min making planks for another one.
  async function recoverPlacedTable() {
    if (!placedTablePending || (world.inventory.crafting_table ?? 0) > 0) return;
    const near = (ledger.landmarks.get(`${world.status.dimension}:crafting_table`) ?? [])
      .filter(pos => distance(pos, world.status.pos) <= 5)
      .toSorted((a, b) => distance(world.status.pos, a) - distance(world.status.pos, b))[0];
    placedTablePending = false;
    if (!near) return;
    // Recovering a table in a 1-wide tunnel leaves nowhere to put it again and the next craft
    // fails with no_station_site: keep it placed when no neighbour cell is free.
    const read = scanReader(signal, 16).read;
    const free = await Promise.all([[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]].map(([dx, , dz]) =>
      read([near[0] + dx, near[1], near[2] + dz]).then(block => isBodyClear(block)).catch(() => false)));
    if (!free.some(Boolean)) {
      journal('crafting_table_left_placed', { pos: near });
      return;
    }
    await actions.call('dig', { ...coordinates(near), collect: true }, { signal }).catch(() => null);
    await refresh(signal).catch(() => {});
    // The landmark is stale once the block is gone: leaving it made every later craft select a
    // table that no longer exists (1901 need_crafting_table failures in run 28515b1d).
    const key = `${world.status.dimension}:crafting_table`;
    const remaining = (ledger.landmarks.get(key) ?? []).filter(pos => pos.join(',') !== near.join(','));
    if (remaining.length) ledger.landmarks.set(key, remaining);
    else ledger.landmarks.delete(key);
    journal('crafting_table_recovered', { pos: near, count: world.inventory.crafting_table ?? 0 });
  }

  async function station(candidate) {
    if (candidate.op === 'craft') {
      const crafted = await actions.call('craft', { item: candidate.item, count: candidate.quantity });
      await recoverPlacedTable();
      return crafted;
    }
    if (candidate.op === 'equip') return actions.call('equip', { item: candidate.item, slot: candidate.slot });
    if (candidate.op === 'place') {
      const [x, y, z] = world.status.pos.map(Math.floor);
      // In-place placement at night must keep the same geometry rule as the candidate filter:
      // the new station's own cell has to be observed and roofed, not just body-clear.
      const nightPlacementRead = nightPhase(world.status) && nightUnderground
        ? scanReader(signal, 480, { allowOccluded: true }).read : null;
      const nightSiteOk = async pos => {
        if (!nightPlacementRead) return true;
        if (!await nightPlacementRead(pos)) return false;
        return columnRoofed(nightPlacementRead, pos, { depth: 12 });
      };
      const tryPlaceAt = async pos => {
        try {
          await actions.call('place', { ...coordinates(pos), item: candidate.item });
        } catch (error) {
          if (!rejectedStationSite.has(codeOf(error))) throw error;
          return false;
        }
        const placed = await client.call('get_block', { pos }, { signal, timeoutMs: 1800 });
        if (placed?.name !== candidate.item && !(candidate.item === 'torch' && placed?.name === 'wall_torch')) {
          if (!candidate.pos) return false;
          throw new Error('place_unconfirmed');
        }
        recordLandmarks(ledger, world, [{ name: candidate.item, pos }]);
        return true;
      };
      const sites = candidate.pos ? [candidate.pos] : [
        [x + 1, y, z], [x - 1, y, z], [x, y, z + 1], [x, y, z - 1],
        [x + 1, y, z + 1], [x + 1, y, z - 1], [x - 1, y, z + 1], [x - 1, y, z - 1],
        [x + 1, y + 1, z], [x - 1, y + 1, z], [x, y + 1, z + 1], [x, y + 1, z - 1],
        [x + 1, y - 1, z], [x - 1, y - 1, z], [x, y - 1, z + 1], [x, y - 1, z - 1],
      ];
      for (const pos of sites) {
        const block = await client.call('get_block', { pos }, { signal, timeoutMs: 1800 });
        if (!isBodyClear(block)) continue;
        if (!await nightSiteOk(pos)) continue;
        if (await tryPlaceAt(pos)) return;
      }
      if (!candidate.pos) {
        const softSite = /(?:_leaves|grass|fern|vine|snow|bush|leaf_litter|flower|dandelion|poppy|tulip|sapling|sugar_cane)$/;
        for (const [ox, oz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const pos = [x + ox, y, z + oz];
          const [block, below] = await Promise.all([
            client.call('get_block', { pos }, { signal, timeoutMs: 1800 }),
            client.call('get_block', { pos: [pos[0], pos[1] - 1, pos[2]] }, { signal, timeoutMs: 1800 }),
          ]);
          if (!block?.diggable || !softSite.test(normal(block.name ?? '')) || standSurface(below) !== 1) continue;
          await actions.call('dig', { ...coordinates(pos), collect: false });
          const cleared = await client.call('get_block', { pos }, { signal, timeoutMs: 1800 });
          if (!isBodyClear(cleared) || !await nightSiteOk(pos)) continue;
          if (await tryPlaceAt(pos)) return;
        }
      }
      throw new Error('no_station_site');
    }
    const facility = ledger.facilities.get(`${candidate.dimension}:${candidate.pos.join(',')}`);
    if (!facility) throw new Error('unknown_facility');
    const view = await actions.call('window/view', { pos: candidate.pos });
    const { input = [], output = [], fuel = [] } = view.sections ?? {};
    Object.assign(facility, { stock: [...input, ...output], fuelStock: fuel[0] });
    if (facility.pendingTake) {
      const { item, before, quantity } = facility.pendingTake;
      const gained = (world.inventory[item] ?? 0) - before;
      const withdrawn = Math.min(gained, quantity - (output[0]?.name === item ? output[0].count : 0));
      if (withdrawn > 0 && facility.type === 'blast_furnace') {
        history.smelted[item] = (history.smelted[item] ?? 0) + withdrawn;
      }
      trace('operation_reconciled', { kind: 'smelt', dimension: facility.dimension, subject: facility.pos,
        outcome: withdrawn > 0 ? 'completed' : 'no_verified_withdrawal' });
      delete facility.pendingTake;
    }
    if (output[0]?.name === candidate.output) {
      Object.assign(facility, { state: 'reconcile_pending', checkAt: now() + 1000,
        pendingTake: { item: candidate.output, before: world.inventory[candidate.output] ?? 0, quantity: output[0].count } });
      await actions.call('window/act', { pos: candidate.pos,
        ops: [{ op: 'take', from: 'output', item: candidate.output }] });
      delete facility.pendingTake;
      facility.state = input.length ? 'burning' : 'idle';
      facility.checkAt = now() + 10000;
      facility.stock = input;
    } else if (candidate.op === 'load_furnace' && !input.length && !output.length
      && (expedition || !fuel.length || fuel[0]?.name === candidate.fuel)) {
      Object.assign(facility, { state: 'reconcile_pending', output: candidate.output, checkAt: now() + 1000 });
      const matchingFuel = fuel[0]?.name === candidate.fuel ? fuel[0].count : 0;
      const neededFuel = Math.max(0, candidate.fuelCount - matchingFuel);
      await actions.call('window/act', { pos: candidate.pos, ops: [
        ...(fuel.length && !matchingFuel ? [{ op: 'take', from: 'fuel', item: fuel[0].name }] : []),
        ...(neededFuel ? [{ op: 'put', to: 'fuel', item: candidate.fuel, count: neededFuel }] : []),
        { op: 'put', to: 'input', item: candidate.input, count: candidate.quantity },
      ] });
      Object.assign(facility, { state: 'burning', checkAt: now() + 10000 });
      Object.assign(facility, { stock: [{ name: candidate.input, count: candidate.quantity }],
        fuelStock: { name: candidate.fuel, count: neededFuel + matchingFuel } });
    } else if (!input.length && !output.length) {
      facility.state = 'idle';
    } else {
      facility.state = 'reconcile_pending';
      facility.checkAt = now() + 5000;
    }
  }
  // Three low-health interrupts of the same target inside 30 s mean the route keeps walking
  // into the same fight: count it as a navigation failure and let the plan choose elsewhere.
  function noteLowHealthInterrupt(candidate) {
    if (!candidate?.pos) return;
    const hit = noteNavigationInterrupt(navInterrupts, candidate.id, now());
    if (navInterrupts.size > 128 && navInterrupts.keys().next().value !== candidate.id) {
      navInterrupts.delete(navInterrupts.keys().next().value);
    }
    if (!hit) return;
    navInterruptBlocked.set(candidate.id, now() + 120000);
    if (navInterruptBlocked.size > 128) navInterruptBlocked.delete(navInterruptBlocked.keys().next().value);
    if (candidate.kind === 'gather') {
      ledger.failCluster(world.status.dimension, candidate.name, candidate.pos,
        { tier: candidate.tier, dist: candidate.distance, stalled: true, ttlMs: 120000 });
    }
    ledger.activeTargetLock = null;
    scan = null;
    journal('target_low_health_abandoned', { candidate: candidate.id, kind: candidate.kind,
      pos: candidate.pos, actionId: nextAction });
  }

  async function execute(candidate, goal) {
    const pickup = candidate.kind === 'pickup' && { count: world.inventory[candidate.item] ?? 0, since: latestEvent };
    const projectileWeapon = candidate.kind === 'hunt' && distance(world.status.pos, candidate.pos) >= 5
      && ['blaze', 'skeleton', 'ghast'].includes(candidate.name) && world.inventory.arrow > 0
      && (world.inventory.bow > 0 ? 'bow' : world.inventory.crossbow > 0 ? 'crossbow' : null);
    const portalEntry = candidate.op === 'visit' && ['nether_portal', 'end_portal'].includes(candidate.type);
    const range = candidate.kind === 'pickup' || portalEntry || candidate.type === 'pearl_shelter' ? 0.5
      : projectileWeapon ? 14 : 3.2;
    const gatherAccess = candidate.kind === 'gather';
    // Crafting-table/furnace actions are block interactions with the same arrival geometry as a
    // gather target: measure to the block center and dig/use from a stand that can see it.
    const stationInteract = candidate.kind === 'station' && Boolean(candidate.pos)
      && ['craft', 'load_furnace', 'check_furnace'].includes(candidate.op);
    const blockInteract = gatherAccess || stationInteract;
    const targetPos = stationInteract ? standCenter(candidate.pos) : candidate.pos;
    if (candidate.pos && !candidate.sheltered && (distance(world.status.pos, targetPos) > range
      || gatherAccess && candidate.reachability === 'unconfirmed')) {
      const observeSignal = ordinaryTurn?.signal ?? signal;
      // A block target can be used from a stand that already sees it, without walking onto it.
      const direct = blockInteract && await canInteractFrom(scanReader(observeSignal, 16).read,
        gridCell(world.status.pos), candidate.pos.map(Math.floor), range);
      let outcome = direct ? { status: 'arrived', progressed: false }
        : await move({ ...candidate, pos: targetPos }, goal, {
          range,
          ...(candidate.kind === 'hunt' || candidate.kind === 'pickup' ? { rules: SURFACE_NO_BRIDGE } : {}),
        });
      let reached = outcome.status === 'arrived';
      // A climb that already made ground is worth continuing on the same target: the canopy target
      // is above the agent and each bounded segment digs a few more blocks of the route.
      for (let attempt = 0; !direct && !reached && outcome.progressed && attempt < 2 && gatherAccess
        && candidate.pos[1] > world.status.pos[1] + 1; attempt++) {
        if (observeSignal.aborted || handoff || ledger.emergency) break;
        await refresh(observeSignal).catch(() => {});
        const from = [...world.status.pos];
        outcome = await move(candidate, goal, { range: Math.min(range, 1.2), rules: ACCESS_NAV, budgetMs: 3000 });
        reached = outcome.status === 'arrived';
        trace('gather_ascent', { target: candidate.pos, attempt: attempt + 1, from, to: world.status.pos });
      }
      // Budget exhaustion and a missing route are not proof of unreachability: approach a stand
      // inside a short climb, then pillar or drop out of the tree as the last bounded resorts.
      if (!reached && blockInteract && ['search_exhausted', 'path_not_found', 'stalled'].includes(outcome.status)) {
        let progressed = Boolean(outcome.progressed);
        const { read } = caveReader(client, observeSignal, 96);
        const stands = await gatherAccessStands(candidate.pos, { read, playerPos: world.status.pos, range: 3.2 });
        let stand = null;
        for (const point of stands) {
          if (observeSignal.aborted || handoff || ledger.emergency) break;
          const access = await move({ ...candidate, pos: standCenter(point) }, goal,
            { range: 0.5, rules: ACCESS_NAV, budgetMs: 2500 });
          if (access.status === 'arrived' || access.progressed) {
            stand = point;
            progressed ||= Boolean(access.progressed);
            break;
          }
        }
        if (stand) {
          await refresh(observeSignal).catch(() => {});
          outcome = await move({ ...candidate, pos: targetPos }, goal, { range, rules: ACCESS_NAV, budgetMs: 3000 });
          progressed ||= Boolean(outcome.progressed);
          reached = outcome.status === 'arrived';
        }
        let placed = 0;
        if (gatherAccess && !reached && candidate.pos[1] > world.status.pos[1] + 4) {
          const climb = await pillarUp(candidate.pos[1] + 1, observeSignal);
          placed = climb.placed;
          progressed ||= placed > 0;
          if (placed > 0) {
            await refresh(observeSignal).catch(() => {});
            outcome = await move(candidate, goal, { range, rules: ACCESS_NAV, budgetMs: 3000 });
            reached = outcome.status === 'arrived';
          }
        }
        // Standing on the canopy above the log: drop down the trunk and collect from the ground
        // next turn instead of climbing up to a target that is below the agent.
        if (!reached && /_log$/.test(candidate.name ?? '') && world.status.pos[1] > candidate.pos[1] + 2
          && await descendTreePillar(caveReader(client, observeSignal, 32).read, observeSignal)) {
          trace('gather_access', { target: candidate.pos, stand, method: 'tree', placed,
            outcome: 'access_descend' });
          trace('gather_tree_descend', { target: candidate.pos, pos: world.status.pos });
          return { status: 'moving', progressed: true, reason: 'tree_descend' };
        }
        trace(gatherAccess ? 'gather_access' : 'station_access',
          { target: candidate.pos, stand, method: placed ? 'pillar' : stand ? 'stand' : null,
            placed, outcome: reached ? 'access_ok' : stands.length ? 'access_failed' : 'no_stand' });
        if (gatherAccess && !reached && !progressed) {
          // Escape the canopy/bluff before the cluster cooldown: one failed access used to cool
          // every trunk within 300 s, so the "third failure" canopy path could never trigger.
          if (await escapeCanopyStall(candidate, observeSignal, outcome.status ?? 'no_stand')) {
            return { status: 'moving', progressed: true, reason: 'canopy_escape' };
          }
          // Nothing moved and nothing was placed: the cluster is genuinely unreachable this way.
          // Any progress keeps the cluster open for the next bounded attempt.
          ledger.failCluster(world.status.dimension, candidate.name, candidate.pos,
            { tier: candidate.tier, dist: candidate.distance, stalled: true, ttlMs: 300000 });
        }
      }
      if (!reached) return outcome;
    }
    switch (candidate.kind) {
      case 'pickup': {
        const version = ledger.planVersion;
        const collected = () => world.inventory[candidate.item] > pickup.count || world.events.some(event =>
          event.seq > pickup.since && event.type === 'pickup' && event.item === candidate.item);
        const confirmCollected = () => {
          if (!collected()) return false;
          if (version === ledger.planVersion) {
            ledger.progress();
            reopen.clear();
          }
          return true;
        };
        if (confirmCollected()) break;
        await pause(250, undefined, { signal });
        await refresh();
        if (confirmCollected()) break;
        const nearbyDrops = await client.call('get_entities', { radius: 8, types: ['item'] }, { signal, timeoutMs: 2000 })
          .catch(() => null);
        const drop = (nearbyDrops?.entities ?? [])
          .filter(entity => entity.name === 'item' && entity.pos
            && entity.item?.replace(/x\d+$/, '') === candidate.item
            && distance(world.status.pos, entity.pos) <= 4)
          .sort((a, b) => distance(world.status.pos, a.pos) - distance(world.status.pos, b.pos))[0];
        if (drop) {
          const nudge = await move({ ...candidate, pos: drop.pos }, goal, { range: 0.2 });
          if (nudge.status === 'interrupted') return nudge;
          await pause(200, undefined, { signal });
        }
        await refresh();
        if (confirmCollected()) break;
        throw new Error('pickup_unconfirmed');
      }
      case 'gather': {
        const observeSignal = ordinaryTurn?.signal ?? signal;
        const targetUnderFeet = () => {
          const [fx, fy, fz] = gridCell(world.status.pos);
          return candidate.pos[0] === fx && candidate.pos[2] === fz
            && Math.floor(candidate.pos[1]) === fy - 1;
        };
        // Digging the block the body stands on drops the body. If the block below it is not a
        // confirmed solid, step to a different column first; otherwise skip the dig entirely.
        if (targetUnderFeet()) {
          const { read } = caveReader(client, observeSignal, 160);
          const stands = [
            ...(await gatherAccessStands(candidate.pos, { read, playerPos: world.status.pos, range: 3.2 })),
            ...(await observedCaveSteps(read, gridCell(world.status.pos))),
          ].filter(point => point[0] !== candidate.pos[0] || point[2] !== candidate.pos[2])
            .sort((left, right) => distance(left, world.status.pos) - distance(right, world.status.pos));
          for (const point of stands.slice(0, 3)) {
            if (observeSignal.aborted || handoff || ledger.emergency) break;
            await move({ ...candidate, pos: standCenter(point) }, goal,
              { range: 0.5, rules: CAVE_WALK, budgetMs: 2500 }).catch(() => null);
            if (observeSignal.aborted || handoff) return { status: 'interrupted' };
            await refresh(observeSignal).catch(() => {});
            if (!targetUnderFeet()) break;
          }
        }
        if (targetUnderFeet()) {
          const below = await client.call('get_block', { pos: [candidate.pos[0], candidate.pos[1] - 1, candidate.pos[2]] },
            { signal, timeoutMs: 1800 }).catch(() => null);
          if (standSurface(below) !== 1 || isWaterCell(below) || isTraversalHazard(below)) {
            throw new Error('foot_target_unsafe');
          }
        }
        const block = await client.call('get_block', { pos: candidate.pos }, { signal, timeoutMs: 2000 });
        if (block?.name !== candidate.name) throw new Error('target_disappeared');
        const before = world.inventory[goal.item] ?? 0;
        const version = ledger.planVersion;
        await actions.call('dig', { ...coordinates(candidate.pos), collect: true },
          { target: { ...candidate, item: goal.item },
            timeoutMs: world.status.in_water || world.status.submerged ? 16000 : 12000 });
        const remaining = await client.call('get_block', { pos: candidate.pos }, { signal, timeoutMs: 2000 });
        if (!isBodyClear(remaining)) throw new Error('dig_unconfirmed');
        if (version === ledger.planVersion) {
          ledger.progress();
          reopen.clear();
        }
        if (world.inventory[goal.item] > before) break;
        const drops = await client.call('get_entities', { radius: 8, types: ['item'] }, { signal, timeoutMs: 2000 });
        if (!drops.entities?.some(entity => entity.item?.replace(/x\d+$/, '') === goal.item
          && distance(entity.pos, candidate.pos) <= 4)) throw new Error('gather_yield_unconfirmed');
        break;
      }
      case 'hunt': {
        const target = { ...candidate, item: goal.item };
        const version = ledger.planVersion;
        try {
          const before = world.inventory[goal.item] ?? 0;
          let receipt;
          if (candidate.sheltered) {
            const [px, py, pz] = world.status.pos;
            const roof = [Math.floor(px), Math.floor(py) + 2, Math.floor(pz)];
            if (!standSurface(await client.call('get_block', { pos: roof }, { signal, timeoutMs: 1800 }))) {
              throw new Error('pearl_shelter_changed');
            }
            const [x, y, z] = target.pos;
            const horizontal = Math.hypot(x - px, z - pz);
            const reach = Math.hypot(horizontal, y - py);
            const sword = Object.keys(world.inventory).find(item => item.endsWith('_sword') && world.inventory[item] > 0);
            if (reach <= 3 && sword && world.status.held?.name !== sword) {
              await actions.call('equip', { item: sword, slot: 'hand' });
              if (ledger.planVersion !== version) return { status: 'interrupted' };
            }
            const hit = reach <= 3;
            receipt = await actions.call('control', {
              yaw: Math.atan2(px - x, pz - z),
              pitch: Math.atan2(y + (hit ? 1.4 : 2.6) - (py + 1.62), horizontal),
              ms: 400, ...(hit ? { hit: 1 } : {}),
            }, { target: hit ? target : undefined });
          } else if (projectileWeapon) {
            receipt = await actions.call('shoot', { entity_id: candidate.entityId, weapon: projectileWeapon, charge_ms: 1000 }, { target });
          } else {
            receipt = await actions.call('attack', { entity_id: candidate.entityId, max_hits: 2, timeout: 3000 },
              { timeoutMs: 4500, target });
          }
          const observed = await client.call('get_entities', { radius: 16, types: [target.name, 'item'] }, { signal, timeoutMs: 2000 });
          const entity = observed.entities?.find(entry => entry.id === target.entityId);
          const findNearDrop = list => list?.find(entry => entry.name === 'item' && entry.pos
            && entry.item?.replace(/x\d+$/, '') === goal.item
            && (distance(entry.pos, target.pos) <= 6 || distance(entry.pos, world.status.pos) <= 6));
          if (version === ledger.planVersion && (world.inventory[goal.item] ?? 0) > before) {
            ledger.progress();
            reopen.clear();
          } else if (entity) {
            if (version === ledger.planVersion && (entity.health < target.health
              || receipt?.target_health_after < receipt?.target_health_before)) {
              ledger.progress();
              reopen.clear();
            }
          } else {
            let drop = findNearDrop(observed.entities);
            if (!drop && !signal?.aborted && !handoff && ledger.planVersion === version) {
              await pause(350, undefined, { signal });
              await refresh();
              if ((world.inventory[goal.item] ?? 0) === before) {
                const retryDrops = await client.call('get_entities', { radius: 16, types: ['item'] },
                  { signal, timeoutMs: 2000 }).catch(() => null);
                drop = findNearDrop(retryDrops?.entities);
              }
            }
            if (version === ledger.planVersion && ((world.inventory[goal.item] ?? 0) > before || drop)) {
              ledger.progress();
              reopen.clear();
            }
            scan = null;
          }
        } catch (error) {
          if (candidate.sheltered || !['path_not_found', 'stalled', 'out_of_reach'].includes(error.code)) throw error;
          const [x, y, z] = candidate.pos;
          const [px, py, pz] = world.status.pos;
          await actions.call('control', { yaw: Math.atan2(px - x, pz - z),
            pitch: Math.atan2(y - py, Math.hypot(x - px, z - pz)), hit: 1, ms: 350 }, { target });
        }
        break;
      }
      case 'station':
        await station(candidate);
        if (candidate.item === 'torch') lastTorch = now();
        break;
      case 'landmark':
        if (candidate.op === 'mainline') await mainline.execute(candidate);
        else if (goal.kind === 'milestone' && ['fortress', 'stronghold'].includes(candidate.type)) {
          const block = await client.call('get_block', { pos: candidate.pos }, { signal, timeoutMs: 2000 });
          if (block?.name === (candidate.type === 'fortress' ? 'nether_bricks' : 'end_portal_frame')) {
            world.advancements.add(goal.achievementId);
            if (ledger.observe(world) && !ledger.done) triggerPlan('subgoal_completed');
          }
        } else {
          await pause(450, undefined, { signal });
          await refresh();
        }
        break;
    }
    return { status: 'done' };
  }

  // ---- Global stall watchdog ------------------------------------------------------------
  // The clock only moves on evidence that the run advanced: a never-seen coarse cell, a demand
  // item/tool high-water mark, a completed subgoal, or a new facility/milestone. Walking back and
  // forth between known cells and re-gathering consumed material must not refresh it.
  function watchdogNoteProgress(reason) {
    watchdog.lastProgressAt = now();
    watchdog.levelTriggered = 0;
    // Real progress re-times the shared night supply window; a released hold otherwise stays
    // released until the next condition change.
    if (nightUndergroundHold) nightUndergroundHold = null;
    // Progress means the shortfall is being resolved: give the target its windows back.
    if (nightHoldCycles.size) { nightHoldCycles = new Map(); nightHoldAbandoned.clear(); }
    if (reason) watchdog.lastProgressReason = reason;
  }
  function watchdogDemandItems() {
    const items = new Set();
    for (const key of focusedDemand?.path ?? []) {
      const goal = parseGoal(key);
      if (goal?.item) items.add(goal.item);
    }
    if (ledger.active?.item) items.add(ledger.active.item);
    for (const name of Object.keys(world.inventory)) {
      if (/^(?:wooden|stone|iron|diamond|netherite)_(?:pickaxe|sword|axe|shovel)$/.test(name)) items.add(name);
    }
    return items;
  }
  const watchdogDemandKey = () =>
    `${ledger.final?.key ?? ''}|${ledger.active?.key ?? ''}|${focusedDemand?.goal?.key ?? ''}`;

  function resetTransientContext(reason) {
    if (exploration?.branch) {
      journal('branch_discarded', { reason, branch: exploration.branch.mode ?? null, pos: world.status.pos });
      exploration.branch = null;
    }
    if (exploration) {
      exploration.entry = null;
      exploration.surveyed = null;
      exploration.returning = false;
      exploration.crumbs = [];
      // The quarantine tables (branchBlocked / blockedDescendCells) survive on purpose: the
      // same cell must not be reopened right after the hard reset. A cell that is still
      // quarantined (or an idle streak in progress) forces the next exploreIron turn straight
      // into the dead-end escape instead of another reopen.
      resetExplorationForHardReset(exploration, world.status.pos, now());
    }
    ledger.activeTargetLock = null;
    ledger.attempted.clear();
    ledger.clearAllAnchors();
    ledger.resetSpatialBlocks();
    handCraftCooldown.clear();
    stationFailures.clear();
    stationSiteRetries.clear();
    navInterrupts.clear();
    navInterruptBlocked.clear();
    reopen.clear();
    pathFailures.clear();
    scan = null;
    anchor = null;
    supplyBase = null;
    focusedDemand = null;
    nightShelterRetryAt = 0;
    resetSurfaceReturnState();
    waterRecovery = null;
    waterRecoveryCooldownUntil = 0;
    pendingPitExit = null;
    planner.cancel();
  }

  async function evaluateWatchdog() {
    const at = now();
    // The shelter flag covers exactly the surface night-hold branch of the previous iteration;
    // every other branch leaves it false, so underground night work never pauses the clock.
    const holding = watchdog.nightShelterHolding;
    watchdog.nightShelterHolding = false;
    const paused = watchdogPaused({
      nightShelterHolding: holding,
      status: world.status,
      lastStatusRefreshAt: watchdog.lastStatusRefreshAt,
      nowMs: at,
      waiting: watchdog.lastWorkWaiting,
      facilities: ledger.facilities,
      items: [ledger.active?.item, focusedDemand?.goal?.item],
    });
    if (paused) {
      watchdog.lastProgressAt = at;
      return;
    }
    const cell = coarseWatchdogCell(world.status?.pos);
    if (cell) {
      // Staying in the current cell keeps it recent; only a cell not visited for the whole
      // window (or never seen) counts as new progress.
      if (watchdog.recentCells.has(cell)) watchdog.recentCells.set(cell, at);
      for (const [key, seenAt] of watchdog.recentCells) {
        if (at - seenAt > WATCHDOG_CELL_WINDOW_MS) watchdog.recentCells.delete(key);
      }
      if (!watchdog.recentCells.has(cell)) {
        watchdog.recentCells.set(cell, at);
        while (watchdog.recentCells.size > WATCHDOG_CELL_CAPACITY) {
          watchdog.recentCells.delete(watchdog.recentCells.keys().next().value);
        }
        watchdogNoteProgress('new_cell');
      }
    }
    const demandKey = watchdogDemandKey();
    const demandItems = watchdogDemandItems();
    if (demandKey !== watchdog.demandKey) {
      // Goal switch / pop / death: rebaseline the high-water marks without counting progress.
      watchdog.demandKey = demandKey;
      watchdog.demandHighWater.clear();
      for (const item of demandItems) watchdog.demandHighWater.set(item, world.inventory[item] ?? 0);
    } else {
      for (const item of demandItems) {
        const count = world.inventory[item] ?? 0;
        if (count > (watchdog.demandHighWater.get(item) ?? -Infinity)) {
          watchdog.demandHighWater.set(item, count);
          watchdogNoteProgress('demand_high_water');
        }
      }
    }
    if (ledger.facilities.size > watchdog.facilityCount || milestones.size > watchdog.milestoneCount) {
      watchdog.facilityCount = ledger.facilities.size;
      watchdog.milestoneCount = milestones.size;
      watchdogNoteProgress('facility_or_milestone');
    }
    const stalled = at - watchdog.lastProgressAt;
    if (watchdog.levelTriggered < 1 && stalled >= WATCHDOG_L1_MS) {
      watchdog.levelTriggered = 1;
      watchdog.skipJevReplanOnce = true;
      await refresh(signal).catch(() => {});
      ledger.attempted.clear();
      ledger.activeTargetLock = null;
      ledger.clearExpiredAnchors();
      scan = null;
      journal('watchdog_l1_reset', { stalledMs: stalled, pos: world.status?.pos ?? null,
        goal: ledger.active?.key ?? null, progressReason: watchdog.lastProgressReason ?? null });
      return;
    }
    if (watchdog.levelTriggered < 2 && stalled >= WATCHDOG_L2_MS) {
      watchdog.levelTriggered = 2;
      let escaped = null;
      if (ledger.active?.source === '4b') escaped = ledger.abandonTopSubgoal('watchdog_l2_escape')?.key ?? null;
      else if (ledger.active?.source === 'navigation') {
        escaped = ledger.active.key;
        ledger.abandonNavigationSupply();
      }
      if (world.status?.in_water) escalateWaterStage('watchdog_l2_escape');
      scan = null;
      anchor = null;
      journal('watchdog_l2_escape', { stalledMs: stalled, goal: escaped, pos: world.status?.pos ?? null });
      if (escaped) triggerPlan('watchdog_l2_escape', { invalidate: true });
      return;
    }
    if (watchdog.levelTriggered < 3 && stalled >= WATCHDOG_L3_MS) {
      watchdog.levelTriggered = 3;
      watchdog.lastProgressAt = at;
      watchdog.levelTriggered = 0;
      if (ledger.emergency?.hazard === 'low_health') {
        // A stuck low-health emergency must not be "reset" while the body is still unsafe:
        // share the release gate with the ordinary path. A fresh safe observation writes the
        // grace window (runGuard cannot recreate the emergency next tick); an observation
        // failure keeps ledger.emergency and lengthens the backoff.
        const result = await tryReleaseLowHealthEmergency(ledger.emergency, {
          status: world.status, entities: lastGuard?.entities ?? [],
          blockedCount: (ledger.emergency.blockedCount ?? 0) + 1,
          sealed: Boolean(ledger.emergency.dugIn),
        });
        journal('watchdog_l3_low_health_release', { released: result.released, fresh: result.fresh,
          blocked: ledger.emergency?.blockedCount ?? 0, pos: world.status?.pos ?? null });
        return;
      }
      resetTransientContext('watchdog_l3_hard_reset');
      journal('watchdog_l3_hard_reset', { stalledMs: stalled, goal: ledger.active?.key ?? null,
        pos: world.status?.pos ?? null });
      triggerPlan('watchdog_l3_hard_reset', { invalidate: true });
    }
  }

  // ---- Cross-recovery water episode ------------------------------------------------------
  // failed shores/banks and the escape stage survive a waterRecovery rebuild; only a real dry
  // landing clears the episode, so a forced retry never starts the same search from scratch.
  function ensureWaterEpisode() {
    if (!world.status?.in_water) return null;
    waterEpisode ??= {
      failedShores: new Set(),
      failedBanks: new Set(),
      pluggedSources: new Set(),
      dugExits: new Set(),
      backedOffBanks: new Set(),
      stage: 1,
      forcedRetries: 0,
      startedAt: now(),
      lastProgressAt: now(),
    };
    return waterEpisode;
  }
  function clearWaterEpisode() { waterEpisode = null; }
  function escalateWaterStage(reason) {
    const episode = ensureWaterEpisode();
    if (!episode || episode.stage >= 3) return false;
    episode.stage += 1;
    episode.lastProgressAt = now();
    if (waterRecovery) waterRecovery.stage = episode.stage;
    if (episode.stage === 2 && episode.forcedRetries < 1) {
      episode.forcedRetries = 1;
      // The single allowed cooldown bypass: stage 2 runs regardless of the old recovery backoff.
      waterRecoveryCooldownUntil = 0;
    }
    journal('water_stage_upgraded', { stage: episode.stage, reason, pos: world.status.pos });
    return true;
  }
  function waterDriftDirection() {
    const failed = [...(waterEpisode?.failedShores ?? [])]
      .map(key => String(key).split(',').map(Number))
      .filter(point => point.length === 3 && point.every(Number.isFinite));
    const [px, , pz] = world.status.pos;
    return [...CARDINAL].map(([name, dx, dz]) => {
      const tx = px + dx * 4;
      const tz = pz + dz * 4;
      const clearance = failed.length
        ? Math.min(...failed.map(point => Math.hypot(point[0] + 0.5 - tx, point[2] + 0.5 - tz))) : Infinity;
      return { dir: [name, dx, dz], clearance };
    }).sort((left, right) => right.clearance - left.clearance)
      .find(entry => entry.dir !== waterRecovery?.driftDir)?.dir ?? CARDINAL[0];
  }

  // Auto-abandon a 4B food subgoal once the body no longer needs it or it made no progress for
  // 90 s. The ledger cools the goal so the same prerequisite cannot re-push it immediately.
  function maybeAbandonFoodSubgoal() {
    const top = ledger.active;
    if (!top || top.source !== '4b' || !isFoodGoal(top)) {
      foodSubgoalKey = null;
      foodSubgoalSince = 0;
      return false;
    }
    if (foodSubgoalKey !== top.key) {
      foodSubgoalKey = top.key;
      foodSubgoalSince = now();
    }
    const inBag = foodIn(world);
    const recovered = !hungryForFood(world.status) || Boolean(inBag);
    const stalled = now() - foodSubgoalSince >= 90000;

    if (!recovered && !stalled) return false;
    const reason = recovered ? (inBag ? 'food_in_bag' : 'food_recovered') : 'food_stalled';
    // A stalled search is a regional fact: cool the exhausted food-selection radius instead of
    // one item, so the planner cannot re-open it with beef/apple in the same patch. Other
    // abandon reasons keep the per-item cooldown.
    const abandoned = ledger.abandonTopSubgoal(reason, undefined, { cool: reason !== 'food_stalled' });
    if (!abandoned) return false;
    if (reason === 'food_stalled') {
      ledger.coolFoodRegion({ dimension: world.status.dimension, pos: world.status.pos,
        radius: FOOD_SEARCH_RADIUS });
    }
    foodSubgoalKey = null;
    foodSubgoalSince = 0;
    scan = null;
    anchor = null;
    journal('subgoal_abandoned', { goal: abandoned.key, reason, pos: world.status.pos });
    triggerPlan('subgoal_abandoned');
    return true;
  }

  let guardWork = null;
  let timer;
  try {
    await refresh();
    journal('session_initial_world', { pos: world.status.pos, health: world.status.health,
      food: world.status.food ?? null, saturation: world.status.saturation ?? null,
      time_of_day: world.status.time_of_day ?? null, advancements: [...world.advancements] });
    if (task.initialMethod && ledger.active && !saved) {
      if (!availableMethods(ledger.active, world).includes(task.initialMethod)) throw new Error('invalid_initial_method');
      ledger.apply({ op: 'switch_method', active: { ...ledger.active, method: task.initialMethod, hint: '' } });
    }
    guardEvent = latestEvent;
    await runGuard();
    timer = setInterval(runGuard, 250);
    // 危险/战斗 handoff 会 abort 当前回合；这种中断必须回到循环开头处理，不能终止整局。
    let interruptionRetries = 0;
    while (true) try {
    let exploreFailures = 0;
    while (!signal?.aborted && now() < deadlineAt && !ledger.done && !terminal) {
      await evaluateWatchdog();
      // The previous turn's station view ends here; every turn builds its own (see below).
      delete world.nightWorkstationPositions;
      // The waiting pause uses only the previous turn's work; a turn that never reaches the work
      // selection must not leave a stale waiting flag pausing the clock.
      watchdog.lastWorkWaiting = false;
      maybeWriteCheckpoint();
      if (handoff) {
        await handover();
        continue;
      }
      if (!world.status?.alive || !world.status.ready || !world.status.pos || dead || disconnected
        || (world.status.gamemode && String(world.status.gamemode).toLowerCase() !== 'survival')) {
        await pause(250, undefined, { signal });
        await refreshStatus().catch(() => {});
        continue;
      }
      // Shore recovery outranks the low-health emergency it escaped from (combat drownings), but a
      // water/fire/creeper emergency still owns the body: its own tactic surfaces and clears first.
      if (waterRecovery && (!ledger.emergency || ledger.emergency.hazard === 'low_health')) {
        if (!world.status.in_water && world.status.on_ground) {
          waterRecovery = null;
          clearWaterEpisode();
        } else {
          const turnController = new AbortController();
          ordinaryTurn = { signal: signal ? AbortSignal.any([signal, turnController.signal]) : turnController.signal,
            abort: reason => turnController.abort(interruptionError(reason)) };
          await recoverFromWater(ordinaryTurn.signal);
          continue;
        }
      } else if (!waterRecovery && world.status.in_water
        && (!ledger.emergency || ledger.emergency.hazard === 'low_health')
        && now() >= waterRecoveryCooldownUntil) {
        // The 15 s stage-3 backoff lapsed: resume the episode from its kept failed shores.
        beginWaterRecovery();
        continue;
      }
      if (ledger.emergency) {
        await executeEmergency(ledger.emergency);
        // Back off for the whole low-health window instead of waking ten times a second.
        if (ledger.emergency) {
          const waitMs = Math.max(100, Math.min(400, nextRecoveryAt - performance.now()));
          await pause(waitMs, undefined, { signal });
        }
        continue;
      }
      if (performance.now() < nextCombatAt && lastGuard?.target) {
        await pause(100, undefined, { signal });
        continue;
      }
      if (resumeNeeded || postureReset) {
        postureReset = false;
        const recovering = resumeNeeded;
        resumeNeeded = false;
        const held = ledger.activeTargetLock;
        await posture().catch(() => {});
        await refresh();
        if (handoff) continue;
        if (recovering) {
          if (held?.candidate.kind === 'gather') {
            const { pos, name } = held.candidate;
            const block = await client.call('get_block', { pos }, { signal, timeoutMs: 1800 }).catch(() => null);
            if (block?.name !== name) ledger.activeTargetLock = null;
          }
          if (ledger.activeTargetLock) ledger.activeTargetLock.at = now();
          if (handoff) continue;
          scan = null;
          routePoint = null;
          journal('task_resumed', { goal: ledger.active?.key, target: held?.candidate.pos,
            actionId: nextAction });
        }
        continue;
      }
      // Night action gate: after emergencies/combat and before drop sweep + ordinary planning.
      // A surface body may only reach a confirmed entrance, dig into a pocket, or start the
      // fishbone branch that is itself a dig-in; an underground body continues ordinary work,
      // which the candidate/path filters below restrict to roofed ground. The iron expedition
      // keeps its own dusk flow (food cap → entrance dig), which is not ordinary surface work.
      const night = nightPhase(world.status);
      if (night && !expedition) {
        nightStats.lastTimeOfDay = world.status.time_of_day ?? null;
        // A sealed vertical pit is a confirmed shelter, not "underground work": holding inside
        // it must never fall through to candidate scanning. The night gate used to classify the
        // pit as underground and flood the run with night_target_rejected (31k–41k per night)
        // plus watchdog resets. Poll the body slowly on the session signal instead.
        if (nightShelter?.kind === 'pit' && nightShelterConfirmed()) {
          nightUnderground = true;
          watchdog.nightShelterHolding = true;
          journal('night_shelter_hold', { pos: world.status.pos, health: world.status.health,
            time_of_day: world.status.time_of_day ?? null, shelter: 'pit' });
          await runGuard();
          await pause(2000, undefined, { signal });
          if (signal?.aborted || handoff) continue;
          await refresh(signal).catch(() => {});
          continue;
        }
        const nightRead = scanReader(signal, 64, { allowOccluded: true }).read;
        nightUnderground = await nightUndergroundConfirmed(nightRead);
        if (!nightUnderground) nightUndergroundHold = null;
        // The demand graph has not focused its first leaf yet on the opening turn; predict the
        // leaf read-only so a stone/iron pickaxe branch starts at dusk instead of being held.
        const demandGoal = focusedDemand?.goal ?? nextDemand(ledger.final, world, ledger, {
          surfaceY: exploration?.surface?.[0]?.[1] ?? null,
          dropSites: liveDropSites(),
          exclude: excludedDropSites(),
        }).goal;
        const branchEntry = !nightUnderground
          && Boolean(stoneToolGate(world.inventory, world.items).tools.pickaxe)
          && [ledger.active, demandGoal].some(goal => goal?.item
            && branchTargetY(goal.item, world.inventory) != null);
        if (!nightUnderground && pendingPitExit && world.status.pos[1] < pendingPitExit.surfaceY
          && !ledger.emergency && !lastGuard?.target) {
          // Interrupted pit: climb back out as soon as no threat is on the body.
          const turnController = new AbortController();
          ordinaryTurn = { signal: signal ? AbortSignal.any([signal, turnController.signal]) : turnController.signal,
            abort: reason => turnController.abort(interruptionError(reason)) };
          await exitVerticalNightPit(ordinaryTurn.signal);
          continue;
        }
        if (!nightUnderground && !branchEntry) {
          const turnController = new AbortController();
          ordinaryTurn = { signal: signal ? AbortSignal.any([signal, turnController.signal]) : turnController.signal,
            abort: reason => turnController.abort(interruptionError(reason)) };
          watchdog.nightShelterHolding = true;
          await nightSeekShelter(ordinaryTurn.signal);
          // The turn signal is already aborted when the guard caught daybreak; the session signal
          // is the only way to write the fresh light level back before the next gate check.
          await refresh(signal).catch(() => {});
          continue;
        }
      } else if (!night) {
        nightUndergroundHold = null;
        // Dawn ends the night's abandonments: the surface is reachable again.
        nightHoldCycles = new Map();
        nightHoldAbandoned.clear();
        nightUnderground = false;
        if (nightShelter?.kind === 'pit' || (pendingPitExit && world.status.pos[1] < pendingPitExit.surfaceY)) {
          // Dawn: reopen and climb out of the sealed pit before the ordinary day plan resumes.
          const turnController = new AbortController();
          ordinaryTurn = { signal: signal ? AbortSignal.any([signal, turnController.signal]) : turnController.signal,
            abort: reason => turnController.abort(interruptionError(reason)) };
          await exitVerticalNightPit(ordinaryTurn.signal);
          continue;
        }
        nightShelter = null;
      }
      // The demand graph, material expansion and preparation gate all read this turn's station
      // view. It is rebuilt after the night gate has classified the standing position.
      await updateNightWorkstationView(signal);
      if (signal?.aborted || handoff) continue;
      sweepDropSites();
      if (!deathDrops) {
        deathDrops = await survivalDropSite(signal);
        if (deathDrops) trace('death_drops_site_selected', { siteId: deathDrops.id, pos: deathDrops.pos });
      }
      if (deathDrops) {
        const turnController = new AbortController();
        ordinaryTurn = { signal: signal ? AbortSignal.any([signal, turnController.signal]) : turnController.signal,
          abort: reason => turnController.abort(interruptionError(reason)) };
        await recoverDeathDrops(ordinaryTurn.signal).catch(error => {
          if (ordinaryTurn.signal.aborted) return;
          trace('death_drops_failed', { reason: codeOf(error) });
          const drops = deathDrops;
          if (!drops) return;
          dropSiteExclude.set(drops.id, now() + 90000);
          drops.failures = (drops.failures ?? 0) + 1;
          if (drops.failures >= 3) finishDeathDrops('error', { reason: codeOf(error) });
        });
        continue;
      }
      if (attempts >= (budget.maxAttempts ?? Infinity)) { terminal = 'attempt_budget'; break; }
      // Read-only frontier leaf for the final goal: the deep-supply focus below may replace the
      // active demand with raw_iron/iron_ingot, and the pending check needs diamond:3 to survive.
      baseDemand = !expedition && !ledger.emergency && !handoff
        ? nextDemand(ledger.final, world, ledger, demandOptions()) : null;
      const gate = !expedition || expedition.phase === 'supplies' && !expedition.entry
        ? checkToolGate() : { missing: [], target: null, released: true, deepRoot: null };
      const nearbyWorkbench = (world.inventory.crafting_table ?? 0) > 0
        || (ledger.landmarks.get(`${world.status.dimension}:crafting_table`) ?? [])
          .some(pos => !ledger.blockedAnchor(world.status.dimension, 'crafting_table', pos)
            && distance(pos, world.status.pos) <= 4);
      const batchStone = preparation?.startsWith('cobblestone:') && gate.target
        && !gate.target.startsWith('cobblestone:') && stoneToolGate(world.inventory).tools.pickaxe
        && (world.inventory.cobblestone ?? 0) < (gate.materials?.cobblestone ?? 0) && !nearbyWorkbench;
      if (world.inventory.crafting_table > 0 || (!batchStone && !toolStone.has(gate.target?.split(':')[0]))) {
        prepareWorkbenchForMining = false;
      }
      // After the shared night supply window expires, the preparation target is released for
      // this turn: the demand graph runs from the deep root and picks an underground step.
      // An abandoned target stays suppressed: re-selecting it every turn produced 1699
      // supply_base_selected events at 1 Hz for 45 minutes.
      const nightSupplyReleased = Boolean(nightUndergroundHold?.released)
        || (gate.target ? nightHoldAbandoned.has(gate.target) : false);
      const nextPreparation = nightSupplyReleased ? null : prepareWorkbenchForMining ? 'crafting_table:1'
        : batchStone ? `cobblestone:${gate.materials.cobblestone}` : gate.target;
      if (nextPreparation !== preparation) {
        if (nextPreparation) planner.cancel();
        // One fixed supply base per round: candidates are measured from here, not from the
        // drifting body, and the base only moves on completion or an explicit work-point switch.
        if (nextPreparation && !supplyBase) {
          supplyBase = { pos: standCenter(gridCell(world.status.pos)), dimension: world.status.dimension,
            at: now() };
          journal('supply_base_selected', { pos: supplyBase.pos, target: nextPreparation,
            underground: nightUnderground || Boolean(exploration?.branch || exploration?.entry) });
        } else if (!nextPreparation && supplyBase && !nightSupplyReleased) {
          // A released night window is a temporary suppression, not the end of the supply
          // round: clearing the base made the next turn re-select it (77 pairs in 2 minutes).
          journal('supply_base_cleared', { pos: supplyBase.pos, target: preparation,
            distance: Math.round(distance(world.status.pos, supplyBase.pos)) });
          supplyBase = null;
        }
        preparation = nextPreparation;
        scan = null;
        anchor = null;
        ledger.activeTargetLock = null;
        ledger.attempted.clear();
      }
      if (!preparation && ledger.active?.source !== 'navigation') planner.tick();
      if (!preparation && ledger.observe(world)) {
        watchdogNoteProgress('subgoal_completed');
        if (!ledger.done && !task.initialMethod) triggerPlan('subgoal_completed');
        continue;
      }
      maybeAbandonFoodSubgoal();
      // The demand graph owns the next task: every turn re-derives the frontier leaf from the
      // current world. Planner 4b/stage/navigation top goals stay interrupts and are not replaced.
      if (!expedition && !preparation && !ledger.emergency && !handoff && !tacticalTurn) {
        const demand = nextDemand(gate.deepRoot ?? ledger.final, world, ledger, demandOptions());
        focusedDemand = demand;
        // A blocked non-item goal (kit/dimension/milestone) has no static strategy: leave the
        // final/stage goal active so the planner and mainline choose (quick kit, portal branch).
        const strategyOwned = demand && !(demand.goal.kind !== 'item' && demand.strategy.kind === 'blocked');
        if (strategyOwned && ledger.focusDemand(demand.goal, world)) {
          journal('demand_focused', { goal: demand.goal.key, path: demand.path,
            strategy: strategySummary(demand.strategy) });
          journal('plan_state', planState(demand));
        }
        if (demand?.strategy?.kind === 'blocked') journal('strategy_blocked', planState(demand));
      } else {
        focusedDemand = null;
      }
      if (focusedDemand?.strategy?.kind === 'pickup') {
        deathDrops = focusedDemand.strategy.site;
        journal('demand_pickup_selected', { siteId: deathDrops.id, goal: focusedDemand.goal.key, pos: deathDrops.pos });
        continue;
      }
      const turnController = new AbortController();
      ordinaryTurn = { signal: signal ? AbortSignal.any([signal, turnController.signal]) : turnController.signal,
        abort: reason => turnController.abort(interruptionError(reason)) };
      if (!expedition) cancelToolsExit();
      const surfaceGate = !expedition && Boolean(preparation) && preparationNeedsSurface(world, ledger, preparation);
      const toolsExiting = exploration?.branch?.exiting && exploration.branch.exitReason === 'tools';
      // Night underground holds instead of starting a branch exit or retreating for a surface
      // material target: leaving the cave at night would expose the body for the whole night.
      if (surfaceGate && night && nightUnderground) {
        // A surface material shortfall waits in place, but only for the shared supply window.
        // Once it expires the preparation target is already suppressed for this turn (above);
        // the next turns keep it suppressed until progress, a condition change or dawn resets
        // the window, so the demand graph can choose an underground step in between.
        // Three released windows on the same target is a deadlock, not a wait: seed 2 spent
        // 27 minutes cycling stick:2 holds. Stop holding that target and let the graph replan.
        const heldTarget = preparation;
        nightHoldCycles ??= new Map();
        const cycles = nightHoldCycles.get(heldTarget) ?? 0;
        if (cycles >= 3) {
          if (!nightHoldAbandoned.has(heldTarget)) {
            nightHoldAbandoned.add(heldTarget);
            journal('night_supply_abandoned', { target: heldTarget, cycles, pos: world.status.pos });
            triggerPlan('night_supply_deadlock');
          }
          preparation = null;
          supplyBase = null;
          await pause(1000, undefined, { signal });
          continue;
        }
        const hold = nightSupplyHold('night_surface_preparation', preparation);
        if (!nightSupplyExpired(hold)) {
          watchdog.nightShelterHolding = true;
          if (!hold.reasons.has('night_surface_preparation')) {
            hold.reasons.add('night_surface_preparation');
            journal('night_shelter_hold', { pos: world.status.pos, health: world.status.health,
              time_of_day: world.status.time_of_day ?? null, reason: 'night_surface_preparation',
              target: preparation, windowMs: now() - hold.since,
              shelterBlocks: Object.entries(world.inventory).filter(([name, count]) => count > 0
                && /_(?:planks|log|cobblestone|cobbled_deepslate|dirt)$/.test(name)).length });
          }
          await runGuard();
          await pause(2000, undefined, { signal });
          if (signal?.aborted || handoff) continue;
          await refresh(signal).catch(() => {});
          continue;
        }
        if (!hold.released) {
          hold.released = true;
          nightHoldCycles.set(heldTarget, (nightHoldCycles.get(heldTarget) ?? 0) + 1);
          journal('night_supply_released', { reason: 'night_surface_preparation', target: preparation,
            afterMs: now() - hold.since, cycles: nightHoldCycles.get(heldTarget), pos: world.status.pos });
        }
        // Release the supply turn now: the next iteration rebuilds the preparation target from
        // the released window (null) and lets the demand graph pick an underground step.
        preparation = null;
        supplyBase = null;
        focusedDemand = null;
        scan = null;
        anchor = null;
        await pause(100, undefined, { signal });
        continue;
      }
      if (exploration?.branch && (surfaceGate || toolsExiting)) {
        const { signal: observeSignal } = ordinaryTurn;
        beginBranchExit('tools');
        await advanceBranch(caveReader(client, observeSignal, 220).read, observeSignal).catch(() => null);
        if (!observeSignal.aborted && !handoff) { await pause(80, undefined, { signal }); await refresh(); }
        continue;
      }
      if (surfaceGate) {
        if (await retreatForTools(ordinaryTurn.signal)) continue;
        const anchor = groundAnchor() ?? await ensureGroundAnchor(ordinaryTurn.signal);
        // Open ground below a hill anchor is still the surface. The return gate only needs the
        // roof probe reaching the anchor layer; the stricter stand/passage evidence belongs to
        // the night gate, where staying underground is the requirement.
        const depth = anchor ? anchor[1] - world.status.pos[1] : 0;
        const roofDepth = Math.max(12, Math.min(64, Math.ceil(depth) + 2));
        const underground = anchor && depth > 4 && world.status.on_ground && !world.status.in_water
          && await columnRoofed(scanReader(ordinaryTurn.signal, roofDepth + 8, { allowOccluded: true }).read,
            world.status.pos, { depth: roofDepth });
        if (anchor && underground && !night
          && now() >= surfaceReturnState.cooldownUntil
          && await returnToSurface(ordinaryTurn.signal, anchor)) continue;
      } else {
        resetSurfaceReturnState();
      }
      let goal = preparation ? { ...parseGoal(preparation), source: 'tool_gate' } : ledger.active;
      if (preparation) goal.method = toolStone.has(goal.item) ? 'underground_mine' : 'surface_gather';
      // A kit root has no static strategy: `availableMethods` answers `explore`, so an hour can
      // pass exploring while the kit's craftable needs sit untouched (run d4e42cdb trial 2:
      // 3698 actions, 0 crafts, 0 attempts). Decompose the kit into its next item demand here,
      // even on turns where the demand block above was skipped by an emergency or a handoff.
      if (!preparation && !expedition && goal?.kind === 'kit' && !focusedDemand) {
        const leaf = nextDemand(goal, world, ledger, demandOptions());
        if (leaf?.goal?.kind === 'item' && leaf.strategy?.kind !== 'blocked') {
          goal = { ...leaf.goal, method: leaf.strategy.kind === 'mine' ? 'underground_mine'
            : leaf.strategy.kind === 'gather' ? 'surface_gather' : undefined };
          focusedDemand = leaf;
          journal('demand_focused', { goal: leaf.goal.key, path: leaf.path,
            strategy: strategySummary(leaf.strategy), source: 'kit_turn' });
        }
      }
      if (expedition && !preparation) {
        const { signal: observeSignal } = ordinaryTurn;
        const food = foodForOrdinaryTurn();
        if (food) await eat(food).catch(() => {});
        if (observeSignal.aborted || handoff || ledger.done) continue;
        const read = caveReader(client, observeSignal, 200).read;
        world.ironUnderground = expedition.phase !== 'supplies';
        world.ironSupplyReservations = expeditionReservations(world.inventory);
        world.reservations = world.ironSupplyReservations;
        try {
          goal = await selectIronWork(read, observeSignal);
        } catch (error) {
          if (!observeSignal.aborted) trace('iron_expedition_action_failed', { reason: codeOf(error) });
          goal = null;
        }
        if (observeSignal.aborted || handoff || terminal) {
          skipIronWait = false;
          continue;
        }
        if (!goal) {
          if (skipIronWait) {
            skipIronWait = false;
            continue;
          }
          await pause(80, undefined, { signal });
          await refresh();
          continue;
        }
        skipIronWait = false;
        if (goal.key !== ironWorkKey) {
          ironWorkKey = goal.key;
          ledger.attempted.clear();
          ledger.activeTargetLock = null;
          scan = null;
          anchor = null;
        }
      }
      if (!goal) break;
      if (!expedition && !preparation && goal.item === 'raw_iron' && goal.method === 'explore'
        && availableMethods(goal, world).includes('underground_mine')) {
        ledger.apply({ op: 'switch_method', active: { ...goal, method: 'underground_mine', hint: '' } });
        goal = ledger.active;
        anchor = null;
      }
      const version = ledger.planVersion;
      if (!preparation && goal.source !== 'navigation' && now() - lastPeriodic >= 60000) {
        lastPeriodic = now();
        if (now() - lastWorldProgress >= PERIODIC_IDLE_MS) triggerPlan('periodic_review');
      }
      let work = workFor(goal);
      if (goal.expeditionStation) work = { ...work, station: goal.expeditionStation, needs: [], alternatives: [] };
      watchdog.lastWorkWaiting = Boolean(work.waiting && !work.station);
      resourceMob = work.mob;
      const includeNeeds = Boolean(preparation || expedition
        || (work.needs ?? []).some(key => {
          const item = parseGoal(key)?.item;
          return isMinedItem(item) || Boolean(SMELTING_RULES[item]);
        }));
      let materials = materialsFor(goal, work, includeNeeds);
      const ironMaterial = materials.some(entry => entry.goal.item === 'raw_iron');
      if (expedition) world.reservations = expeditionReservations(world.inventory, work.held);
      else world.reservations = deepSupplyReservations(work.held ?? {});
      const caves = !expedition && !preparation && !gate.missing.length && (Boolean(caveReadiness(goal, world))
        || ironMaterial);
      // Any goal whose item has a branch layer (iron, coal, lapis, gold, diamond, redstone) can
      // start a fishbone branch; y<52 also keeps the multi-ore radar warm underground.
      const branchNeeds = [goal, ...materials.map(entry => entry.goal)]
        .filter(entry => entry?.item && branchTargetY(entry.item, world.inventory) != null);
      const oreGoal = branchNeeds.length > 0 || world.status.pos[1] < 52;
      const rareOreEligible = branchNeeds.some(entry => ['diamond', 'raw_gold', 'redstone', 'lapis_lazuli']
        .includes(entry?.item)) || world.status.pos[1] < 0;
      const copperNeeded = [goal, ...materials.map(entry => entry.goal)].some(entry => entry?.item === 'raw_copper');
      const oreKey = `${world.status.dimension}:${Math.floor(world.status.pos[0] / 16)},`
        + `${Math.floor(world.status.pos[2] / 16)},${Math.floor(world.status.pos[1] / 16)}`;
      const rareOreKey = `${world.status.dimension}:${Math.floor(world.status.pos[0] / 32)},`
        + `${Math.floor(world.status.pos[2] / 32)},${Math.floor(world.status.pos[1] / 32)}`;
      const scanOre = oreGoal && oreKey !== oreScanKey && now() >= nextOreRetryAt;
      // The rare radar throttles on its own coarse grid: it stays available even on turns where
      // the common scan was skipped by its 16-block cursor.
      const scanRareOre = rareOreEligible && rareOreKey !== rareOreScanKey && now() >= nextRareOreRetryAt;
      if (!scan || scan.key !== goal.key || scan.dimension !== world.status.dimension
        || now() - cachedScanAt > 2500 || distance(scan.pos, world.status.pos) >= 8) {
        try {
          const next = await scanWork(client, goal, world, work, { signal: ordinaryTurn.signal, materials,
            caves, ore: scanOre, rareOre: scanRareOre, copperNeeded,
            deep: !preparation && (goal.kind !== 'item' || goal.method === 'cave_mine' || goal.method === 'hunt') });
          if (ordinaryTurn.signal.aborted || ledger.planVersion !== version) continue;
          const resourceBlocks = new Set([...(work.blocks ?? []), ...materials.flatMap(entry => entry.work.blocks ?? [])]);
          const discovered = next.blocks.filter(block => resourceBlocks.has(block.name))
            .map(block => `${next.dimension}:${goal.key}:${block.name}`);
          const newResource = discovered.some(key => !seenResources.has(key));
          for (const key of discovered) seenResources.add(key);
          while (seenResources.size > 256) seenResources.delete(seenResources.values().next().value);
          const facilitiesBefore = ledger.facilities.size;
          const tablesBefore = (ledger.landmarks.get(`${next.dimension}:crafting_table`) ?? []).length;
          recordLandmarks(ledger, world, [...next.blocks, ...next.caves]);
          // A scan can expose the underground workstation the demand was waiting for: refresh
          // the same view before this turn re-reads work.
          if (nightPhase(world.status) && nightUnderground
            && (ledger.facilities.size !== facilitiesBefore
              || (ledger.landmarks.get(`${next.dimension}:crafting_table`) ?? []).length !== tablesBefore)) {
            await updateNightWorkstationView(ordinaryTurn.signal).catch(() => {});
            if (ordinaryTurn.signal.aborted || handoff) continue;
          }
          if (caves) {
            const cave = ledger.landmarks.get(`${next.dimension}:cave_entrance`)?.[0]?.samples[0];
            world.cave = cave ? { distance: distance(world.status.pos, cave), access: 'unconfirmed' } : null;
          }
          scan = next;
          // A confirmed observation of edible food inside the exhausted radius reopens the
          // region: the body can now take an actual source instead of re-searching blind.
          const foodSeen = next.blocks.some(block => block.name === 'sweet_berry_bush'
            && Number(block.properties?.age ?? 0) >= 2)
            || next.entities.some(entity => ['cow', 'pig', 'sheep', 'chicken'].includes(entity.name)
              && entity.pos && distance(entity.pos, world.status.pos) <= 32);
          if (foodSeen) ledger.clearFoodRegionCooldown({ dimension: next.dimension });
          cachedScanAt = now();
          // Only a confirmed reply advances a cursor; a timeout leaves the grid unconsumed and a
          // short backoff retries the same patch instead of waiting for a new grid cell.
          if (scanOre) {
            if (next.oreOk === true) {
              oreScanKey = oreKey;
              for (const block of next.ore) ledger.recordOreSighting({ key: `${next.dimension}:${block.pos.join(',')}`,
                dimension: next.dimension, name: block.name, pos: block.pos, at: cachedScanAt });
              journal('ore_sightings_recorded', { rare: false, grid: oreKey, count: next.ore.length });
            } else {
              nextOreRetryAt = now() + 5000;
              journal('ore_scan_retry', { rare: false, grid: oreKey, retryAt: nextOreRetryAt });
            }
          }
          if (scanRareOre) {
            if (next.rareOreOk === true) {
              rareOreScanKey = rareOreKey;
              for (const block of next.rareOre) ledger.recordOreSighting({ key: `${next.dimension}:${block.pos.join(',')}`,
                dimension: next.dimension, name: block.name, pos: block.pos, at: cachedScanAt });
              journal('ore_sightings_recorded', { rare: true, grid: rareOreKey, count: next.rareOre.length });
            } else {
              nextRareOreRetryAt = now() + 8000;
              journal('ore_scan_retry', { rare: true, grid: rareOreKey, retryAt: nextRareOreRetryAt });
            }
          }
          jevMemory?.recordScan({
            dimension: next.dimension,
            pos: next.pos,
            radius: 48,
            limit: 64,
            blocks: next.blocks,
            caves: next.caves,
            entities: next.entities,
            at: cachedScanAt,
          });
          // A station found by this scan can replace the demand the loop already focused
          // (a nearby furnace beats walking off to mine its materials). Reselect with it known.
          if (ledger.facilities.size !== facilitiesBefore && !preparation) continue;
          work = workFor(goal);
          if (goal.expeditionStation) work = { ...work, station: goal.expeditionStation, needs: [], alternatives: [] };
          watchdog.lastWorkWaiting = Boolean(work.waiting && !work.station);
          materials = materialsFor(goal, work, includeNeeds);
          if (!preparation && newResource && goal.method && goal.source !== 'navigation' && !task.initialMethod)
            triggerPlan('new_resource', { cooldownMs: 3000 });
        } catch (error) { trace('scan_failed', { code: codeOf(error) }); }
      }
      if (ordinaryTurn.signal.aborted || handoff || ledger.planVersion !== version) continue;
      // Night low-health unarmed: eat, then hold the confirmed underground stand. Surface bodies
      // were already diverted into shelter by the night gate, so no wood/pickup is offered here;
      // a pending sword preparation still runs because arming is the actual risk reduction.
      if (!expedition && night && nightUnderground && !hasMeleeWeapon(world.inventory)
        && (world.status.health ?? 20) <= 14) {
        const meal = EDIBLE_ITEMS.find(item => (world.inventory[item] ?? 0) > 0);
        if (meal && (world.status.food ?? 20) < 20) {
          journal('night_defense_heal', { item: meal, food: world.status.food,
            health: world.status.health, time_of_day: world.status.time_of_day ?? null, pos: world.status.pos });
          await eat(meal).catch(() => {});
          if (ordinaryTurn.signal.aborted || handoff) continue;
          await refresh(ordinaryTurn.signal).catch(() => {});
          continue;
        }
        // Only an actual sword preparation is exempt: a pending log gather would need the
        const arming = ['stone_sword:1', 'wooden_sword:1'].includes(preparation);
        if (!arming) {
          journal('night_shelter_hold', { pos: world.status.pos, health: world.status.health,
            time_of_day: world.status.time_of_day ?? null,
            shelterBlocks: Object.entries(world.inventory).filter(([name, count]) => count > 0
              && /_(?:planks|log|cobblestone|cobbled_deepslate|dirt)$/.test(name)).length });
          watchdog.nightShelterHolding = true;
          await runGuard();
          await pause(1000, undefined, { signal });
          if (ordinaryTurn.signal.aborted || handoff) continue;
          // The session signal keeps the pause observable after the turn was aborted by dawn.
          await refresh(signal).catch(() => {});
          continue;
        }
      }
      if (!goal.method && !work.station && !materials.length && !planner.busy) replan('no_plan');
      if (goal.method && goal.source !== 'iron_expedition' && !availableMethods(goal, world).includes(goal.method)) {
        replan('method_unavailable');
        if (!work.station) {
          await pause(200, undefined, { signal });
          await refresh();
          continue;
        }
      }
      if (goal.kind !== 'item' || ['ender_pearl', 'water_bucket', 'lava_bucket', 'obsidian'].includes(goal.item)) {
        try {
          work.mainline = await mainline.next(goal, work, scan);
        } catch (error) {
          trace('landmark_observation_failed', { code: codeOf(error) });
        }
      }
      const meal = expedition && !preparation ? undefined : foodForOrdinaryTurn();
      if (meal) {
        await eat(meal).catch(() => {});
        if (ordinaryTurn.signal.aborted || ledger.planVersion !== version) continue;
      }
      if (shouldTriggerLowFood({ expedition, preparation, work, world })) {
        triggerPlan('low_food', { cooldownMs: 15000 });
      }
      if (goal.method === 'explore' && !work.station && world.status.in_water && world.status.on_ground) {
        work.station = readyBoat(world, ledger);
      }
      if (goal.method === 'cave_mine' && !work.station && world.status.on_ground && !world.status.in_water
        && world.inventory.torch > 0 && now() - lastTorch > 25000
        && (world.status.speed ?? Infinity) < 0.1 && world.status.pos[1] < 56) {
        work.station = { op: 'place', item: 'torch' };
      }
      const searchGoal = materials.some(entry => entry.work.blocks?.length)
        ? { ...goal, method: 'explore' } : goal;
      const woodSurfaceY = materials.some(entry => /_(?:log|stem)$/.test(entry.goal.item))
        ? groundAnchor()?.[1] ?? null : null;
      const surfaceY = focusedDemand?.strategy?.surfaceY ?? woodSurfaceY;
      const branchGoal = goal.item && branchTargetY(goal.item, world.inventory) != null ? goal
        : materials.find(entry => entry.goal.item && branchTargetY(entry.goal.item, world.inventory) != null)?.goal
          ?? undefined;
      const branchActive = Boolean(exploration?.branch);
      const branchCapable = Boolean(branchGoal) && Boolean(stoneToolGate(world.inventory).tools.pickaxe);
      // A live fishbone branch is only valid while the active goal still needs its ore. A fresh
      // underground branch needs only a branch-capable pickaxe, not a prior cave survey.
      const surveying = !expedition && !preparation && (branchActive && Boolean(branchGoal)
        || branchCapable && goal.method === 'underground_mine'
        || caves && Boolean(branchGoal) && goal.method !== 'cave_mine');
      if (!preparation && !surveying && searchGoal.method && ledger.expired(searchGoal.method)
        && (!anchor?.pos || now() - anchor.startedAt >= METHOD_RULES[anchor.method].timeoutMs)) {
        ledger.activeTargetLock = null;
        if (anchor?.pos) {
          ledger.blockAnchor(world.status.dimension, anchor.method, anchor.pos,
            anchor.method === 'explore' ? 25000 : 90000);
        }
        anchor = null;
        replan('no_method_progress', { cooldownMs: 3000 });
      }
      const oreNeeds = opportunisticOreNeeds(ledger.final, world, ledger);
      const direct = taskCandidates(goal, world, work, scan, ledger, oreNeeds);
      const substitutes = materials.sort((left, right) => left.cost - right.cost).flatMap(entry =>
        taskCandidates(entry.goal, world, entry.work, scan, ledger, oreNeeds)
          .map(candidate => ({ ...candidate, materialGoal: candidate.materialGoal ?? entry.goal,
            materialCost: entry.cost })));
      const unique = new Set();
      let choices = await verifyGatherReachability(client, world, [...direct, ...substitutes].filter(candidate => {
        if (unique.has(candidate.id)) return false;
        unique.add(candidate.id);
        if ((navInterruptBlocked.get(candidate.id) ?? 0) > now()) return false;
        if (isHandCraft(candidate) && (handCraftCooldown.get(candidate.id) ?? 0) > now()) return false;
        const prepRadius = candidate.kind === 'station' ? NEARBY_TABLE_RADIUS : 32;
        const prepBase = supplyBase?.dimension === world.status.dimension ? supplyBase : null;
        if (preparation && !supplyCandidateAllowed({ base: prepBase, fallback: world.status.pos,
          candidatePos: candidate.pos, radius: prepRadius })) return false;
        if (surveying && candidate.kind === 'gather'
          && (candidate.materialGoal ?? goal).item === branchGoal?.item && candidate.distance > 10
          && (candidate.id !== ledger.activeTargetLock?.candidate.id || candidate.distance > 14)) return false;
        if (candidate.kind === 'gather') return !boundary.primitivePending(effectKey('collect', candidate.pos));
        if (candidate.kind === 'hunt') return !boundary.primitivePending(effectKey('kill', candidate.entityId));
        if (candidate.op === 'craft') return !boundary.primitivePending(effectKey('craft', candidate.item));
        return true;
      }), ordinaryTurn.signal);
      if (ordinaryTurn.signal.aborted || handoff || ledger.planVersion !== version) continue;
      // The surface filter applies to the 4B/Decider menu and to the deterministic fast path
      // alike: both read the same filtered `choices`.
      if (night && nightUnderground) {
        choices = await nightFilterChoices(choices, ordinaryTurn.signal);
        if (ordinaryTurn.signal.aborted || handoff) continue;
      }
      if (world.ironUnderground) {
        const protectedSupports = expedition.protectedSupports;
        const read = scanReader(ordinaryTurn.signal, 220).read;
        const checked = await Promise.all(choices.map(async candidate => {
          if (!candidate.pos || candidate.kind === 'station') return candidate;
          if (candidate.kind === 'pickup') {
            return distance(candidate.pos, world.status.pos) <= 1.2 ? candidate : null;
          }
          if (candidate.kind !== 'gather' || candidate.distance > 3.2
            || protectedSupports.has(ironKey(candidate.pos.map(Math.floor)))) return null;
          return await canInteractFrom(read, currentIronCell(), candidate.pos.map(Math.floor), 3.2)
            ? { ...candidate, reachability: 'confirmed' } : null;
        }));
        choices = checked.filter(Boolean);
      }
      // The demand moved on (the ore is in the bag): walk the stale branch out instead of
      // spending the last pickaxe on a goal that no longer needs it.
      if (!expedition && !preparation && exploration?.branch && !branchGoal) {
        beginBranchExit('complete');
        await advanceBranch(caveReader(client, ordinaryTurn.signal, 220).read, ordinaryTurn.signal).catch(() => null);
        if (!ordinaryTurn.signal.aborted && !handoff) await pause(60, undefined, { signal });
        continue;
      }
      if (surveying) {
        const eligibleOre = choices.some(candidate => (candidate.materialGoal ?? goal).item === branchGoal?.item);
        // A confirmed ore within reach is the branch's own payoff: let gather take it instead of
        // digging another tunnel segment past it.
        const confirmedNearOre = choices.some(candidate => (candidate.materialGoal ?? goal).item === branchGoal?.item
          && candidate.reachability === 'confirmed' && candidate.distance <= 8);
        const branchMustAdvance = Boolean(exploration?.branch)
          && (Boolean(exploration.branch.exiting) || !confirmedNearOre);
        const mustAdvance = branchMustAdvance
          || exploration?.entry && (!exploration.entered || !exploration.advanced || exploration.returning);
        if (mustAdvance || !eligibleOre && !choices.length) {
          const observation = scanReader(ordinaryTurn.signal, 480);
          let exploreOutcome = null;
          try {
            exploreOutcome = await exploreIron({ ...branchGoal, method: 'explore' }, observation.read, ordinaryTurn.signal);
            exploreFailures = 0;
          } catch (error) {
            const reason = codeOf(error);
            if (!ordinaryTurn.signal.aborted) {
              exploreFailures += 1;
              trace('iron_exploration_failed', { reason, consecutive: exploreFailures });
              // A quarantined execution lane keeps answering reconcile_required: clearing it once
              // per burst beats 389 identical failures in 33 s.
              if (reason === 'reconcile_required' && exploreFailures <= 3 && !boundary.actionInFlight) {
                await boundary.confirmIdle().catch(() => false);
              }
            }
          } finally {
            journal('iron_terrain_observation', { getBlock: observation.reads(), pos: world.status.pos });
          }
          if (!ordinaryTurn.signal.aborted && !handoff) {
            const backoff = exploreOutcome === 'idle' ? 350
              : exploreFailures ? Math.min(2500, 80 * 2 ** Math.min(exploreFailures, 5)) : 80;
            await pause(backoff, undefined, { signal });
          }
          continue;
        }
      }
      if (materials.length) choices.sort((left, right) =>
        Number(left.reachability === 'unconfirmed') - Number(right.reachability === 'unconfirmed')
        || (left.materialCost ?? 0) - (right.materialCost ?? 0) || left.distance - right.distance);
      const hasReachableMaterial = choices.some(candidate => candidate.materialGoal && candidate.reachability === 'confirmed');
      const selectable = hasReachableMaterial
        ? choices.filter(candidate => !candidate.materialGoal || candidate.reachability !== 'unconfirmed') : choices;
      // No underground action for a facility demand or a night-rejected surface menu: hold at
      // the slow cadence instead of re-offering the same candidates every tick. A demand with
      // no candidates and no rejections still times the watchdog normally.
      const facilityDemand = [focusedDemand, baseDemand].some(demand =>
        (demand?.path ?? []).some(key => /^(?:crafting_table|furnace|blast_furnace):/.test(key))
        || Boolean(demand?.strategy?.station));
      if (night && nightUnderground && !selectable.length
        && (facilityDemand || nightSurfaceRejected.size > 0)) {
        const hold = nightSupplyHold('night_underground_no_action', goal.key);
        if (!nightSupplyExpired(hold)) {
          watchdog.nightShelterHolding = true;
          if (!hold.reasons.has('night_underground_no_action')) {
            hold.reasons.add('night_underground_no_action');
            journal('night_shelter_hold', { reason: 'night_underground_no_action', pos: world.status.pos,
              target: goal.key, demand: focusedDemand?.goal?.key ?? null,
              windowMs: now() - hold.since, time_of_day: world.status.time_of_day ?? null });
          }
          await runGuard();
          await pause(2000, undefined, { signal });
          if (signal?.aborted || handoff) continue;
          await refresh(signal).catch(() => {});
          continue;
        }
        if (!hold.released) {
          hold.released = true;
          journal('night_supply_released', { reason: 'night_underground_no_action', target: goal.key,
            afterMs: now() - hold.since, pos: world.status.pos });
        }
        // Released with still no action: yield slowly to the planner instead of keeping the
        // watchdog paused on the same filtered station set.
        await pause(1000, undefined, { signal });
        continue;
      }
      if (nightUndergroundHold) {
        journal('night_work_resumed', { target: goal.key, afterMs: now() - nightUndergroundHold.since,
          time_of_day: world.status.time_of_day ?? null, pos: world.status.pos });
        nightUndergroundHold = null;
      }
      // The only actionable local facility is deterministic: execute it directly and keep the
      // replan option out of the menu so one Jev rejection cannot hide the furnace.
      const onlyLocalFacility = selectable.length > 0 && selectable.every(candidate => candidate.kind === 'station'
        && LOCAL_FACILITY_OPS.has(candidate.op) && !ledger.attempted.has(candidate.id))
        ? selectable[0] : null;
      const nearbyPickup = selectable
        .filter(candidate => candidate.kind === 'pickup' && candidate.distance <= 8 && !ledger.attempted.has(candidate.id))
        .sort((left, right) => left.distance - right.distance)[0];
      let locked = ledger.activeTargetLock;
      const lockWindowMs = actionPolicy === 'active' ? 6000 : 15000;
      if (locked && (now() - locked.at >= lockWindowMs || !selectable.some(candidate => candidate.id === locked.candidate.id)
        || Boolean(nearbyPickup && locked.candidate.kind !== 'pickup'))) {
        ledger.activeTargetLock = null;
        locked = null;
      }
      const inventoryGain = (beforeInv, afterInv) => {
        const gained = {};
        for (const [item, count] of Object.entries(afterInv ?? {})) {
          const delta = count - (beforeInv?.[item] ?? 0);
          if (delta > 0) gained[item] = delta;
        }
        return gained;
      };
      const deterministicLegacy = () => locked?.candidate ?? nearbyPickup ?? (selectable.length === 1
        || goal.source === 'navigation' || preparation || surveying
        ? selectable.find(candidate => candidate.reachability === 'confirmed') ?? selectable[0] : null);
      let selection;
      let taskDecisionId = null;
      if (actionPolicy === 'legacy') {
        const deterministic = deterministicLegacy();
        selection = deterministic ? { kind: 'action', value: deterministic } : await untilTurnEnds(selectTask(jev, {
          active_goal: goal.key, method: goal.method, hint: goal.hint, status: world.status,
          inventory: world.inventory, failures: ledger.failures,
        }, selectable, { signal: ordinaryTurn.signal }), ordinaryTurn.signal);
      } else {
        // A station demand names a concrete place: offering local explore directions lets the
        // agent wander away from the crafting table it has to reach (80 m in the 1h run), so the
        // menu stays on the station until the demand itself changes.
        const allowExplore = !preparation && !world.ironUnderground && !night && !surveying && !exploration?.branch
          && !world.status.in_water
          && !['station', 'wait'].includes(focusedDemand?.strategy?.kind)
          && (!selectable.length || searchGoal.method === 'explore'
            || !selectable.some(candidate => candidate.reachability === 'confirmed' && candidate.distance <= 8));
        const exploreOptions = allowExplore ? exploreDirectionsFor(searchGoal, world, ledger, surfaceY).slice(0, 2) : [];
        if (exploreOptions.length) {
          const traceKey = JSON.stringify([searchGoal.key, surfaceY, world.status.pos[1],
            exploreOptions.map(option => option.pos[1])]);
          if (traceKey !== lastExploreTraceKey) {
            lastExploreTraceKey = traceKey;
            journal('explore_targets', { goal: searchGoal.key, surfaceY, from: world.status.pos,
              targets: exploreOptions.map(option => option.pos) });
          }
        }
        // A hostile 34 m away must not pull a healthy agent off a furnace it just placed: the
        // online run stalled 83 s at a bee_nest corner after a 0.60-probability retreat pick.
        const nearbyHostile = (scan?.entities ?? []).some(entity => entity.type === 'hostile'
          && (Number.isFinite(entity.dist) ? entity.dist
            : entity.pos && world.status?.pos ? distance(entity.pos, world.status.pos) : Infinity) <= 16);
        const wantsRetreatOption = (world.status?.health ?? 20) <= 14 || nearbyHostile;
        // f13fe302: the same unreachable retreat anchor was re-offered 436 times because nothing
        // remembered the failed navigation. Skip anchors the ledger blacklisted and cells that
        // failed navigation twice already (jevMemory.navFailureCounts).
        const navFailureCounts = new Map((jevMemory?.getState()?.navFailureCounts ?? [])
          .map(entry => [entry.dest.join(','), entry.count]));
        const retreatStand = !preparation && !world.ironUnderground && wantsRetreatOption && ledger.safePositions?.length
          ? [...ledger.safePositions].reverse().find(point => {
            const dist = world.status?.pos ? distance(world.status.pos, point) : Infinity;
            if (!(dist >= 1.5 && dist <= RETREAT_RADIUS)) return false;
            if (ledger.blockedAnchor(world.status.dimension, 'retreat', point)) return false;
            return (navFailureCounts.get(point.map(Math.floor).join(',')) ?? 0) < 2;
          }) ?? null
          : null;
        const taskContext = buildTaskContext({
          world,
          ledger,
          memory: jevMemory,
          goal,
          work,
          scan,
          expedition,
          plannerHint: goal.hint ?? null,
          now,
        });
        const skipReplanOnce = watchdog.skipJevReplanOnce;
        watchdog.skipJevReplanOnce = false;
        const taskMenu = buildTaskCandidates({
          selectable,
          goal,
          work,
          world,
          ledger,
          exploreOptions,
          retreatStand,
          lockedId: locked?.candidate?.id ?? null,
          allowReplan: !preparation && goal.source !== 'navigation' && selectable.length > 0
            && !onlyLocalFacility && !skipReplanOnce
            && selectable.some(candidate => !isHandCraft(candidate))
            && now() - lastReplanAt >= 30000,
          allowReturn: Boolean(expedition && !preparation && expedition.phase === 'dig'),
        });
        if (actionPolicy === 'observe') {
          if (taskMenu.length) {
            await untilTurnEnds(selectJevAction({
              module: 'task',
              mode: 'observe',
              jev,
              context: taskContext,
              candidates: taskMenu,
              generation: currentGeneration(),
              isCurrent: isGenerationCurrent,
              signal: ordinaryTurn.signal,
              trace: journal,
              now,
            }), ordinaryTurn.signal);
            if (ledger.planVersion !== version || ledger.emergency || handoff || ordinaryTurn.signal.aborted) continue;
          }
          const deterministic = deterministicLegacy();
          selection = deterministic ? { kind: 'action', value: deterministic } : await untilTurnEnds(selectTask(jev, {
            active_goal: goal.key, method: goal.method, hint: goal.hint, status: world.status,
            inventory: world.inventory, failures: ledger.failures,
          }, selectable, { signal: ordinaryTurn.signal }), ordinaryTurn.signal);
        } else {
          const fastCandidate = locked?.candidate
            ?? (nearbyPickup && nearbyPickup.distance <= 2.5 ? nearbyPickup : null)
            ?? onlyLocalFacility
            ?? (goal.source === 'navigation' || preparation || surveying
              ? selectable.find(candidate => candidate.reachability === 'confirmed') ?? selectable[0] ?? null
              : null);
          if (fastCandidate) {
            selection = { kind: 'action', value: fastCandidate };
          } else if (taskMenu.length) {
            const taskDecision = await untilTurnEnds(selectJevAction({
              module: 'task',
              mode: 'active',
              jev,
              context: taskContext,
              candidates: taskMenu,
              generation: currentGeneration(),
              isCurrent: isGenerationCurrent,
              signal: ordinaryTurn.signal,
              trace: journal,
              now,
            }), ordinaryTurn.signal);
            if (ledger.planVersion !== version || ledger.emergency || handoff || ordinaryTurn.signal.aborted) continue;
            if (taskDecision.kind === 'fallback') {
              if (taskDecision.reason === 'stale' || taskDecision.reason === 'cancelled') continue;
              const fallback = selectable.find(candidate => candidate.reachability !== 'unconfirmed') ?? selectable[0] ?? null;
              selection = fallback ? { kind: 'action', value: fallback } : { kind: 'empty' };
            } else {
              const chosen = taskDecision.value;
              taskDecisionId = taskDecision.decisionId;
              if (chosen.kind === 'replan') {
                selection = { kind: 'replan' };
              } else if (chosen.kind === 'return_route') {
                if (expedition) {
                  expedition.beginReturn(goalSatisfied(ledger.final, world) ? 'complete' : 'supplies');
                  journal('iron_resupply_started', { pos: world.status.pos, reason: 'jev_return_route' });
                }
                jevMemory?.recordAttempt({
                  decisionId: taskDecision.decisionId,
                  module: 'task',
                  intent: 'return_route',
                  target: chosen.id,
                  outcome: expedition ? 'started' : 'ignored',
                  actionIds: [],
                });
                continue;
              } else if (chosen.kind === 'wait_facility') {
                if (!preparation && goal.source !== 'navigation') planner.tick();
                if (ledger.planVersion !== version) continue;
                await pause(Math.min(chosen.params?.durationMs ?? 1200, 1500), undefined, { signal: ordinaryTurn.signal });
                jevMemory?.recordAttempt({
                  decisionId: taskDecision.decisionId,
                  module: 'task',
                  intent: 'wait_facility',
                  target: chosen.id,
                  pos: chosen.params?.pos,
                  outcome: 'waited',
                  actionIds: [],
                });
                if (ledger.planVersion !== version || ledger.emergency || handoff || ordinaryTurn.signal.aborted) continue;
                await refresh(ordinaryTurn.signal).catch(() => {});
                continue;
              } else if (chosen.kind === 'explore_direction') {
                if (!preparation && goal.source !== 'navigation') planner.tick();
                if (ledger.planVersion !== version) continue;
                const execStartedAt = now();
                const actionStartId = nextAction;
                const beforeInv = { ...world.inventory };
                let exploreResult;
                try {
                  exploreResult = await move({ pos: chosen.params.pos }, searchGoal, {
                    range: 1.1,
                    avoidWater: true,
                    rules: SURFACE_AVOID_WATER,
                    budgetMs: 6000,
                  });
                } catch (error) {
                  const reason = codeOf(error);
                  exploreResult = { status: uncertainAction.has(reason) ? 'interrupted' : 'path_not_found', reason };
                }
                jevMemory?.recordAttempt({
                  decisionId: taskDecision.decisionId,
                  module: 'task',
                  intent: 'explore_direction',
                  target: chosen.id,
                  pos: chosen.params.pos,
                  startedAt: execStartedAt,
                  endedAt: now(),
                  outcome: exploreResult.status,
                  reason: exploreResult.reason,
                  gained: inventoryGain(beforeInv, world.inventory),
                  actionIds: nextAction > actionStartId ? [actionStartId + 1, nextAction] : [],
                });
                if (ledger.planVersion !== version || ledger.emergency || handoff || ordinaryTurn.signal.aborted) continue;
                if (supply(exploreResult)) continue;
                const ttl = exploreAnchorBlockTtl('explore', exploreResult.status);
                if (ttl !== null) ledger.blockAnchor(world.status.dimension, 'explore', chosen.params.pos, ttl);
                else if (exploreResult.status === 'arrived' || exploreResult.progressed) {
                  ledger.progress();
                  scan = null;
                }
                ledger.activeTargetLock = null;
                await refresh(ordinaryTurn.signal).catch(() => {});
                continue;
              } else if (chosen.kind === 'retreat_stand') {
                if (!preparation && goal.source !== 'navigation') planner.tick();
                if (ledger.planVersion !== version) continue;
                const execStartedAt = now();
                const actionStartId = nextAction;
                const beforeInv = { ...world.inventory };
                let retreatResult;
                try {
                  retreatResult = await moveSegment(chosen.params.pos, RETREAT_NAVIGATION, RETREAT_RADIUS);
                } catch (error) {
                  const reason = codeOf(error);
                  retreatResult = { status: uncertainAction.has(reason) ? 'interrupted' : 'failed', reason };
                }
                jevMemory?.recordAttempt({
                  decisionId: taskDecision.decisionId,
                  module: 'task',
                  intent: 'retreat_stand',
                  target: chosen.id,
                  pos: chosen.params.pos,
                  startedAt: execStartedAt,
                  endedAt: now(),
                  outcome: retreatResult.status,
                  reason: retreatResult.reason,
                  gained: inventoryGain(beforeInv, world.inventory),
                  actionIds: nextAction > actionStartId ? [actionStartId + 1, nextAction] : [],
                });
                if (ledger.planVersion !== version || ledger.emergency || handoff || ordinaryTurn.signal.aborted) continue;
                if (supply(retreatResult)) continue;
                ledger.activeTargetLock = null;
                if (retreatResult.status === 'arrived' || retreatResult.progressed) {
                  jevMemory?.recordNavSuccess(chosen.params.pos);
                  ledger.progress();
                } else if (retreatResult.status !== 'interrupted') {
                  // f13fe302: replan had marked every gather candidate attempted, leaving this
                  // single unreachable retreat anchor to be retried 436 times in 95 s. Record the
                  // navigation failure, blacklist the anchor, and give the cleared menu time to
                  // recover instead of hammering the server with the same path request.
                  jevMemory?.recordNavFailure({ dest: chosen.params.pos, result: 'failed',
                    reason: retreatResult.reason ?? retreatResult.status });
                  const ttl = retreatResult.status === 'path_not_found' ? 120000 : 45000;
                  ledger.blockAnchor(world.status.dimension, 'retreat', chosen.params.pos, ttl);
                  journal('retreat_stand_failed', { pos: chosen.params.pos, status: retreatResult.status,
                    reason: retreatResult.reason ?? null, blockedTtlMs: ttl });
                  if (!selectable.length) {
                    await pause(500, undefined, { signal: ordinaryTurn.signal }).catch(() => {});
                    if (ledger.planVersion !== version || ledger.emergency || handoff
                      || ordinaryTurn.signal.aborted) continue;
                    if (ledger.attempted.size > 0) {
                      ledger.attempted.clear();
                      replan('retreat_unreachable');
                    }
                  }
                }
                scan = null;
                await refresh(ordinaryTurn.signal).catch(() => {});
                continue;
              } else if (chosen.raw) {
                selection = { kind: 'action', value: chosen.raw };
              } else {
                selection = { kind: 'empty' };
              }
            }
          } else {
            selection = { kind: 'empty' };
          }
        }
      }
      if (ledger.planVersion !== version || ledger.emergency || handoff || ordinaryTurn.signal.aborted) continue;
      if (!preparation && goal.source !== 'navigation') planner.tick();
      if (ledger.planVersion !== version) continue;
      if (selection.kind === 'replan') {
        lastReplanAt = now();
        for (const candidate of selectable) {
          // A Jev replan is not a placement failure: stations stay available (the real
          // no_station_site/place_failed path below owns their short backoff).
          if (candidate.kind === 'station' || candidate.kind === 'pickup' || isHandCraft(candidate)) continue;
          ledger.attempted.add(candidate.id);
        }
        replan('jev_rejected_candidates');
      } else if (selection.value) {
        let candidate = selection.value;
        if (world.ironUnderground && candidate.op === 'place' && !candidate.pos) {
          const read = caveReader(client, ordinaryTurn.signal, 36).read;
          const placement = candidate.item;
          const site = await ironSideSite(expedition, world, read, placement,
            pos => ledger.blockedAnchor(world.status.dimension, 'place:' + placement, pos));
          if (site?.cut) {
            await actions.call('dig', { ...coordinates(site.cut), collect: false }, { signal: ordinaryTurn.signal }).catch(() => {});
            scan = null;
            continue;
          }
          if (!site) {
            expedition.groundJob = candidate.materialGoal ?? goal;
            expedition.beginReturn('facility');
            journal('iron_resupply_started', { pos: world.status.pos, reason: 'no_station_site' });
            continue;
          }
          candidate = { ...candidate, pos: site.pos, id: candidate.id + ':' + ironKey(site.pos) };
        }
        if (preparation && candidate.kind === 'gather' && toolStone.has((candidate.materialGoal ?? goal).item)
          && world.status.pos[1] - candidate.pos[1] > 5 && !(world.inventory.crafting_table > 0)
          && !(ledger.landmarks.get(`${world.status.dimension}:crafting_table`) ?? [])
            .some(pos => distance(pos, candidate.pos) <= 3.2
              && !ledger.blockedAnchor(world.status.dimension, 'crafting_table', pos))) {
          prepareWorkbenchForMining = true;
          continue;
        }
        // Ordinary surface dispatch at night should be impossible after the gate; count it if a
        // race ever lets one through so the audit reports it.
        if (night && !nightUnderground) nightStats.surfaceActions++;
        ledger.activeTargetLock = locked ?? { candidate, at: now() };
        routePoint = candidate.pos;
        const execStartedAt = now();
        const actionStartId = nextAction;
        const beforeInv = jevMemory ? { ...world.inventory } : null;
        let result;
        try {
          if (['gather', 'hunt', 'station'].includes(candidate.kind)
            && candidate.distance <= 3.2 && candidate.op !== 'check_furnace') attempts++;
          result = await execute(candidate, candidate.materialGoal ?? goal);
          if (result.status === 'moving' && !ordinaryTurn.signal.aborted) await refresh(ordinaryTurn.signal);
        } catch (error) {
          result = { status: 'failed', reason: codeOf(error) };
        }
        if (jevMemory) {
          jevMemory.recordAttempt({
            decisionId: taskDecisionId ?? undefined,
            module: 'task',
            intent: candidate.op ?? candidate.kind,
            target: candidate.id,
            pos: candidate.pos,
            startedAt: execStartedAt,
            endedAt: now(),
            outcome: result.status,
            reason: result.reason,
            gained: inventoryGain(beforeInv, world.inventory),
            actionIds: nextAction > actionStartId ? [actionStartId + 1, nextAction] : [],
          });
        }
        if ((result.status === 'interrupted' || result.reason === 'interrupted') && candidate.pos
          && (handoff?.reason ?? ledger.emergency?.hazard) === 'low_health') noteLowHealthInterrupt(candidate);
        if (ledger.planVersion !== version || ledger.emergency || handoff || ordinaryTurn.signal.aborted) continue;
        if (supply(result)) continue;
        if (result.status === 'moving' && result.progressed) {
          ledger.activeTargetLock.at = now();
          strandedPathFails = 0;
        }
        if (!['moving', 'interrupted'].includes(result.status)) {
          ledger.activeTargetLock = null;
          scan = null;
          if (result.status === 'done') {
            strandedPathFails = 0;
            if (candidate.pos) stationFailures.delete(stationFailureKey(candidate));
            if (candidate.op === 'place' && candidate.item === 'crafting_table') {
              placedTablePending = true;
            }
            if (candidate.op === 'craft') await recoverPlacedTable();
          }
          if (result.status !== 'done' && !uncertainAction.has(result.reason)) {
            const failure = result.reason ?? result.status;
            if (candidate.kind === 'station' && candidate.pos) {
              // Only walk-phase failures count against the block. missing_material,
              // need_crafting_table, no_window and action timeouts happen at the station and
              // keep their own flows; any other outcome means the station was reached.
              if (stationAccessFailures.has(failure)) noteStationAccessFailure(candidate, failure);
              else stationFailures.delete(stationFailureKey(candidate));
            }
            if (expedition && candidate.op === 'place' && candidate.pos) {
              ledger.blockAnchor(world.status.dimension, 'place:' + candidate.item, candidate.pos);
            }
            if (expedition && candidate.kind === 'hunt' && terminalMove.has(failure)) {
              expedition.unreachableAnimals.set(candidate.entityId, now() + 15000);
            }
            if (candidate.kind === 'pickup' && failure === 'pickup_unconfirmed') {
              const retries = (pickupRetries.get(candidate.id) ?? 0) + 1;
              pickupRetries.set(candidate.id, retries);
              if (pickupRetries.size > 128) pickupRetries.delete(pickupRetries.keys().next().value);
              if (retries >= 2) ledger.attempted.add(candidate.id);
            } else if (candidate.op === 'place' && !candidate.pos && failure === 'no_station_site') {
              const siteKey = `${candidate.id}@${cellKey(world.status.dimension, world.status.pos)}`;
              const retries = (stationSiteRetries.get(siteKey) ?? 0) + 1;
              stationSiteRetries.set(siteKey, retries);
              if (stationSiteRetries.size > 128) stationSiteRetries.delete(stationSiteRetries.keys().next().value);
              if (retries >= 3) {
                ledger.attempted.add(candidate.id, 30000);
              } else {
                const stepRead = scanReader(ordinaryTurn.signal, 32).read;
                const steps = world.status.on_ground && !world.status.in_water
                  ? await observedCaveSteps(stepRead, gridCell(world.status.pos)) : [];
                const target = steps.map(standCenter).find(point => !sameStand(point, world.status.pos));
                if (target && !handoff && !ordinaryTurn.signal.aborted) {
                  await move({ pos: target }, goal, { range: 0.4 }).catch(() => null);
                } else if (!handoff && !ordinaryTurn.signal.aborted) {
                  await advanceExploreAnchor(goal, ordinaryTurn.signal, stepRead).catch(() => null);
                }
              }
            } else if (isHandCraft(candidate)) {
              handCraftCooldown.set(candidate.id, now() + 5000);
              if (handCraftCooldown.size > 128) handCraftCooldown.delete(handCraftCooldown.keys().next().value);
            } else {
              ledger.attempted.add(candidate.id);
            }
            if (candidate.kind === 'gather' && !preparation) {
              if (failure === 'path_not_found' && /_log$/.test(candidate.name ?? '')
                && await escapeCanopyStall(candidate, ordinaryTurn.signal, failure)) continue;
              ledger.failCluster(world.status.dimension, candidate.name, candidate.pos,
                { tier: candidate.tier, dist: candidate.distance, stalled: result.status === 'stalled' });
            }
            trace('task_action_failed', { candidate: candidate.id, code: result.reason ?? result.status });
            if (failure === 'path_not_found' && world.status.on_ground && !world.status.in_water) {
              const curCell = cellKey(world.status.dimension, gridCell(world.status.pos));
              if (curCell !== strandedCell) {
                strandedCell = curCell;
                strandedPathFails = 0;
              }
              if (++strandedPathFails >= 3) {
                strandedPathFails = 0;
                if (await descendTreePillar(caveReader(client, ordinaryTurn.signal, 32).read, ordinaryTurn.signal)) {
                  continue;
                }
              }
            }
            if (preparation) {
              replan('tool_preparation_' + (result.reason ?? result.status), { cooldownMs: 3000 });
              await pause(200, undefined, { signal: ordinaryTurn.signal });
            }
          }
        }
        continue;
      } else if (expedition && !preparation) {
        if (expedition.phase === 'dig' && !work.waiting) {
          try {
            await advanceIron(caveReader(client, ordinaryTurn.signal, 240).read, ordinaryTurn.signal);
          } catch (error) {
            if (!ordinaryTurn.signal.aborted) trace('iron_expedition_action_failed', { reason: codeOf(error) });
          }
        } else if (expedition.phase === 'supplies' && !work.waiting) {
          const exploreResult = await advanceExploreAnchor(goal, ordinaryTurn.signal, scanReader(ordinaryTurn.signal, 48).read);
          if (terminal || ordinaryTurn.signal.aborted || handoff) continue;
          if (exploreResult && exploreResult.status !== 'arrived' && exploreResult.status !== 'local_step') continue;
          await refresh();
          continue;
        }
        await pause(100, undefined, { signal });
        await refresh();
        continue;
      } else if (!preparation && !night && !world.status.in_water && searchGoal.method
        && !work.needs.length && !work.waiting && selection.kind !== 'interrupted') {
        if (anchor?.version !== version || anchor.method !== searchGoal.method) {
          anchor = { version, method: searchGoal.method, origin: world.status.pos, pos: null };
        }
        if (!anchor.pos) {
          anchor.pos = makeAnchor(searchGoal, world, ledger, anchor.origin, surfaceY);
          anchor.startedAt = now();
        }
        if (anchor.pos) {
          const pos = anchor.pos;
          let result;
          try {
            const avoidWater = searchGoal.method === 'explore' || searchGoal.method === 'hunt';
            result = await move(anchor, searchGoal, {
              range: 1.1,
              avoidWater,
              ...(avoidWater ? { rules: SURFACE_AVOID_WATER } : {}),
            });
          } catch (error) {
            const reason = codeOf(error);
            result = { status: uncertainAction.has(reason) ? 'interrupted' : 'path_not_found', reason };
          }
          if (ledger.planVersion !== version || ledger.emergency || handoff || ordinaryTurn.signal.aborted) continue;
          if (supply(result)) continue;
          const ttl = exploreAnchorBlockTtl(searchGoal.method, result.status);
          if (ttl !== null) {
            ledger.blockAnchor(world.status.dimension, searchGoal.method, pos, ttl);
            anchor.pos = null;
            replan('navigation_blocked', { cooldownMs: 3000 });
          } else if (result.status === 'arrived') {
            ledger.progress();
            if (searchGoal.method === 'cave_mine') ledger.blockAnchor(world.status.dimension, searchGoal.method, pos);
            anchor = null;
            scan = null;
          }
          continue;
        }
        // Every explore direction is unreachable from here: clear the cooldowns and re-observe
        // the region. Without dropping the cached scan the virtual-clock run re-offered the same
        // eight anchors forever (the "no anchor" deadline test never reached its deadline).
        if (searchGoal.method === 'explore') ledger.clearAnchors(world.status.dimension, 'explore');
        scan = null;
        replan('candidates_exhausted');
      }
      if (preparation && !selectable.length && !night) {
        // Nothing acceptable within the fixed supply radius. Prefer walking back to the base over
        // exploring outward; once the body has already drifted, switching the base is explicit.
        if (supplyBase && distance(world.status.pos, supplyBase.pos) > 32) {
          const back = await move({ pos: standCenter(gridCell(supplyBase.pos)) }, goal, { range: 1 })
            .catch(() => null);
          const returned = back?.status === 'arrived' || back?.progressed;
          journal('supply_base_return', { base: supplyBase.pos, pos: world.status.pos, returned,
            distance: Math.round(distance(world.status.pos, supplyBase.pos)) });
          if (returned) {
            await refresh();
            continue;
          }
          supplyBase = null;
        }
        const observation = scanReader(ordinaryTurn.signal, 48);
        const steps = world.status.on_ground && !world.status.in_water
          ? await observedCaveSteps(observation.read, gridCell(world.status.pos)) : [];
        const pos = steps.map(standCenter).find(target => !ledger.safePositions.some(point => sameStand(target, point)));
        let stepped = false;
        if (pos && !handoff) {
          const moved = await move({ pos }, goal, { range: 0.38 }).catch(() => null);
          if (moved?.status === 'arrived' || moved?.progressed) {
            stepped = true;
            ledger.attempted.clear();
            scan = null;
          }
        }
        if (!stepped && !steps.length && !handoff && !ordinaryTurn.signal.aborted
          && await descendTreePillar(observation.read, ordinaryTurn.signal)) {
          stepped = true;
        }
        if (!stepped && !handoff && !ordinaryTurn.signal.aborted) {
          const exploreResult = await advanceExploreAnchor(goal, ordinaryTurn.signal, observation.read);
          if (exploreResult && (['arrived', 'local_step', 'exhausted_retry'].includes(exploreResult.status) || exploreResult.progressed)) {
            ledger.attempted.clear();
            scan = null;
            if (supplyBase && now() - supplyBase.at >= 15000) {
              const previous = supplyBase.pos;
              supplyBase = { pos: standCenter(gridCell(world.status.pos)),
                dimension: world.status.dimension, at: now() };
              journal('supply_base_moved', { from: previous, to: supplyBase.pos,
                reason: 'explore', status: exploreResult.status });
            }
          }
        }
      }
      if (goal.source === 'navigation' && !work.waiting && !selectable.length) replan('supply_candidates_exhausted');
      else if (!work.waiting && work.needs.length && !planner.busy) replan('prerequisites_missing');
      await pause(200, undefined, { signal });
      await refresh();
    }
      break;
    } catch (error) {
      const disposition = interruptionDisposition({ aborted: Boolean(signal?.aborted),
        finished: Boolean(terminal || ledger.done), handoff: Boolean(handoff), code: codeOf(error) });
      if (disposition === 'stop') break;
      if (disposition === 'fatal') throw error;
      if (!handoff && ++interruptionRetries > 50) throw error;
      if (handoff) interruptionRetries = 0;
      trace('controller_interrupted', { reason: codeOf(error), handoff: handoff?.reason ?? null, actionId: nextAction });
      await pause(50, undefined, { signal }).catch(() => {});
    }
  } catch (error) {
    if (!signal?.aborted) fatal = codeOf(error);
  } finally {
    clearInterval(timer);
    ordinaryTurn?.abort(interruptionError('controller_finished'));
    planner.close();
    await guardWork;
    await stopWork;
    const stopped = await boundary.interrupt({ reason: 'controller_finished' });
    if (stopped.status !== 'reconcile_required') await posture().catch(() => {});
    if (directory && !fatal) writeCheckpoint(directory, buildCheckpoint());
    const sectionStats = sectionCache?.stats() ?? {};
    journal('terrain_query_summary', { getBlock: getBlockCalls, getBlockRemote, cachedHits: getBlockCacheHits,
      getSection: sectionStats.getSection ?? 0, sectionHits: sectionStats.hits ?? 0,
      sectionPropFallbacks: sectionStats.propFallbacks ?? 0,
      sectionOccludedFallbacks: sectionStats.occludedFallbacks ?? 0,
      repeatedPathNotFound: [...pathFailures.values()].reduce((total, count) => total + count - 1, 0) });
    if (nightStats.startedAt || nightStats.surfaceActions || nightStats.entrySurfaceActions
      || nightStats.emergencySurfaceActions) nightSummary('terminated');
  }
  const reason = ledger.done ? 'goal_satisfied' : terminal ?? fatal ?? (signal?.aborted ? 'cancelled' : 'deadline');
  return { ok: ledger.done, status: ledger.done ? 'success' : fatal ? 'infra_error' : reason === 'deadline' ? 'deadline' : 'blocked',
    reason, attempts, modelCalls: model?.modelCalls ?? 0, planVersion: ledger.planVersion,
    ...(expedition?.returned && ledger.done ? { expeditionEntrance: expedition.entry } : {}) };
}
