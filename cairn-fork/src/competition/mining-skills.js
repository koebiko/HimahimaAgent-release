// HTTP composers. All writes go through the parent's guarded call/run boundary.
// Discovery is exposed-only; get_block probes below ground are confined to the
// deliberate staircase and its safety envelope. No Mineflayer bot is emulated.
import { planMiningToolProgression, planToolForBlock } from '../state/materials.js';

export const MINING_SKILLS = Object.freeze([
  'mine_until', 'mine_and_return', 'mine_with_progression', 'excavate_shaft', 'place_workstation',
]);

const DEFAULT_ORES = ['diamond_ore', 'deepslate_diamond_ore', 'iron_ore', 'deepslate_iron_ore', 'coal_ore', 'deepslate_coal_ore'];
const DROPS = {
  coal: 'coal', iron: 'raw_iron', copper: 'raw_copper', gold: 'raw_gold',
  diamond: 'diamond', emerald: 'emerald', lapis: 'lapis_lazuli', redstone: 'redstone',
  nether_quartz: 'quartz', nether_gold: 'gold_nugget',
};
const AIR = new Set(['air', 'cave_air']);
const STATIONS = new Set(['crafting_table', 'furnace']);
const DIRECTIONS = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] };
// Conservative terrain-only excavation: never demolish a structure or a station.
const TERRAIN = new Set([
  'stone', 'cobblestone', 'deepslate', 'cobbled_deepslate', 'granite', 'diorite', 'andesite',
  'tuff', 'calcite', 'dirt', 'grass_block', 'coarse_dirt', 'rooted_dirt', 'podzol', 'mycelium',
  'clay', 'netherrack', 'end_stone', 'basalt', 'smooth_basalt', 'blackstone',
]);
const HAZARDS = new Set([
  'water', 'flowing_water', 'lava', 'flowing_lava', 'void_air', 'bubble_column',
  'fire', 'soul_fire', 'magma_block', 'cactus', 'sweet_berry_bush', 'wither_rose',
  'powder_snow', 'cobweb', 'pointed_dripstone', 'nether_portal', 'end_portal',
  'gravel', 'sand', 'red_sand', 'suspicious_sand', 'suspicious_gravel', 'dragon_egg',
  'anvil', 'chipped_anvil', 'damaged_anvil',
]);
const DIG_ALLOWANCE_MS = 35000;

const fail = (code, details = {}) => Object.assign(new Error(code), { code, details });
const pos = p => ({ x: p.x, y: p.y, z: p.z });
const floor = p => ({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) });
const same = (a, b) => !!a && !!b && a.x === b.x && a.y === b.y && a.z === b.z;
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const key = p => `${p.x},${p.y},${p.z}`;
const center = p => ({ x: p.x + 0.5, y: p.y, z: p.z + 0.5 });
const compact = p => Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined));
const isOre = n => n.endsWith('_ore') || n === 'ancient_debris';
const errorInfo = e => ({ code: e.code || 'execution_failed', details: e.details || {} });

export async function runMiningSkill(ctx, skill, params = {}) {
  switch (skill) {
    case 'mine_until': return mineUntil(ctx, params);
    case 'mine_and_return': return mineAndReturn(ctx, params);
    case 'mine_with_progression': return mineWithProgression(ctx, params);
    case 'excavate_shaft': return excavateShaft(ctx, params);
    case 'place_workstation': return placeWorkstation(ctx, params);
    default: throw fail('unsupported_mining_skill', { skill });
  }
}

function coordinates(p) {
  if (!p || !['x', 'y', 'z'].every(a => Number.isFinite(p[a]))) throw fail('missing_position');
  return pos(p);
}

function radius(value = 64) {
  if (!Number.isFinite(value) || value < 1 || value > 64) throw fail('unsupported_search_radius');
  return value;
}

function oreNames(ctx, names = DEFAULT_ORES) {
  if (!Array.isArray(names) || !names.length) throw fail('missing_ore_targets');
  for (const name of names) {
    if (typeof name !== 'string' || !ctx.registry.blocksByName[name] || !isOre(name)) {
      throw fail('unsupported_ore', { block: name });
    }
  }
  return [...new Set(names)];
}

function progressItems(ctx, block) {
  const stem = block.replace(/^deepslate_/, '').replace(/_ore$/, '');
  const names = new Set([block, DROPS[stem]].filter(Boolean));
  for (const id of ctx.registry.blocksByName[block]?.drops || []) {
    const name = ctx.registry.items[id]?.name;
    if (name) names.add(name);
  }
  return [...names];
}

function delta(before, after, names = Object.keys(after)) {
  return Object.fromEntries(names.map(n => [n, Math.max(0, (after[n] || 0) - (before[n] || 0))]).filter(([, n]) => n > 0));
}

function merge(into, counts) {
  for (const [n, c] of Object.entries(counts)) into[n] = (into[n] || 0) + c;
}

function timeLeft(ctx, deadline = Infinity) {
  return Math.min(ctx.remainingMs(), deadline - Date.now());
}

function needTime(ctx, deadline = Infinity, needed = 1) {
  if (timeLeft(ctx, deadline) < needed) throw fail('mining_budget_exhausted');
}

async function call(ctx, route, body, deadline = Infinity) {
  needTime(ctx, deadline);
  const result = await ctx.call(route, body, { timeoutMs: Math.max(1, Math.min(120000, timeLeft(ctx, deadline))) });
  if (result?.interrupted_by) throw fail('action_interrupted', { interruptedBy: result.interrupted_by });
  return result;
}

async function run(ctx, skill, params) {
  needTime(ctx);
  const result = await ctx.run(skill, compact(params));
  if (result?.preempted || result?.interrupted_by) throw fail('action_interrupted');
  if (result?.ok === false) throw fail(result.code || 'subskill_failed', { skill });
  return result;
}

async function snapshot(ctx) {
  const s = await ctx.snapshot();
  coordinates(s.position);
  if (!Array.isArray(s.inventory)) throw fail('inventory_unavailable');
  return s;
}

async function blockAt(ctx, p) {
  const b = await ctx.read('get_block', coordinates(p));
  if (!b?.name || !ctx.registry.blocksByName[b.name]) throw fail('block_unavailable', { position: pos(p) });
  return b;
}

function hazardous(b) {
  return HAZARDS.has(b.name) || b.name.endsWith('_concrete_powder') || b.properties?.waterlogged === true
    || b.properties?.waterlogged === 'true';
}

function passable(ctx, b) {
  return !hazardous(b) && AIR.has(b.name) && ctx.registry.blocksByName[b.name]?.boundingBox === 'empty';
}

function support(ctx, b) {
  const meta = ctx.registry.blocksByName[b.name];
  if (hazardous(b) || STATIONS.has(b.name) || meta?.boundingBox !== 'block') return false;
  // boundingBox alone also labels slabs, stairs and fences as "block". Require
  // a full cube in every state when collision-shape data is supplied.
  const collision = ctx.registry.blockCollisionShapes;
  if (collision) {
    const ids = collision.blocks[b.name];
    if (ids === undefined) return false;
    return (Array.isArray(ids) ? ids : [ids]).every(id => {
      const shapes = collision.shapes[id];
      return shapes?.length === 1 && shapes[0].join(',') === '0,0,0,1,1,1';
    });
  }
  // A registry without collision shapes can still prove plain natural cubes.
  return TERRAIN.has(b.name) || isOre(b.name);
}

function protectTrail(ctx, p, placing = false) {
  for (const t of ctx.state.escapeTrail || []) {
    if (p.x === t.x && p.z === t.z && (p.y === t.y - 1 || (placing && (p.y === t.y || p.y === t.y + 1)))) {
      throw fail('escape_trail_protected', { position: pos(p) });
    }
  }
}

async function equipFor(ctx, name) {
  const s = await snapshot(ctx);
  // planToolForBlock resolves registry harvestTools item IDs to inventory names;
  // the HTTP harvest_tool_ok field only proves reach/diggability, not tier.
  const plan = planToolForBlock(name, ctx.counts(s), ctx.registry);
  if (!plan.ok) throw fail('missing_harvest_tool', { block: name, missingTools: plan.missingTools });
  if (plan.selectedTool && s.equipment?.held?.name !== plan.selectedTool && s.equipment?.held !== plan.selectedTool) {
    await run(ctx, 'equip', { item: plan.selectedTool, destination: 'hand' });
  }
  return plan;
}

async function approach(ctx, p, deadline = Infinity) {
  needTime(ctx, deadline, 1000);
  await call(ctx, 'move_to', { ...center(p), range: 2, timeout: Math.max(1, Math.min(10000, timeLeft(ctx, deadline) - 500)) }, deadline);
}

async function mineUntil(ctx, p, { deadline = Infinity } = {}) {
  const ores = oreNames(ctx, p.ores);
  radius(p.maxDistance);
  if ((p.count === undefined) === (p.durationMs === undefined)) throw fail('mining_target_required');
  const end = Math.min(deadline, p.durationMs === undefined ? Infinity : Date.now() + p.durationMs);
  const summary = { attempts: 0, minedTargetCount: 0, minedCounts: {}, minedBlocks: {}, toolBlockedTargets: {} };
  const attempted = new Set();
  let stopReason = 'max_attempts_reached';
  try {
    while (summary.attempts < (p.maxAttempts ?? 32) && summary.minedTargetCount < (p.count ?? Infinity)) {
      if (timeLeft(ctx, end) < 1000) { stopReason = 'duration_elapsed'; break; }
      let target = null;
      for (const name of ores) {
        const tool = planToolForBlock(name, ctx.counts(await snapshot(ctx)), ctx.registry);
        if (!tool.ok) { summary.toolBlockedTargets[name] = { missingTools: tool.missingTools }; continue; }
        const found = await ctx.read('find_blocks', { types: [name], radius: p.maxDistance ?? 64, limit: 256 });
        target = (found.blocks || []).find(b => b.name === name && Array.isArray(b.pos) && !attempted.has(b.pos.join(',')));
        if (target) break;
      }
      if (!target) { stopReason = 'no_harvestable_visible_targets'; break; }
      const targetPos = coordinates({ x: target.pos[0], y: target.pos[1], z: target.pos[2] });
      attempted.add(key(targetPos));
      summary.attempts++;
      protectTrail(ctx, targetPos);
      await equipFor(ctx, target.name);
      // A distant harvest_tool_ok=false must not block the API's pathfinding.
      await approach(ctx, targetPos, end);
      // Bound the guarded HTTP action by the mining deadline, including pickup.
      // The runtime stops an action on timeout, preserving the return reserve.
      needTime(ctx, end, 1000);
      const live = await blockAt(ctx, targetPos);
      if (live.name !== target.name) throw fail('mining_target_changed', { position: targetPos });
      await equipFor(ctx, live.name);
      const reachable = await blockAt(ctx, targetPos);
      if (reachable.harvest_tool_ok !== true || reachable.diggable !== true) throw fail('mining_target_unreachable', { position: targetPos });
      const before = ctx.counts(await snapshot(ctx));
      const result = await call(ctx, 'dig', { ...targetPos, collect: true }, end);
      const after = ctx.counts(await snapshot(ctx));
      const gains = delta(before, after, progressItems(ctx, live.name));
      const removed = await blockAt(ctx, targetPos);
      if (result?.dug !== live.name || removed.name === live.name || result.warning || !Object.keys(gains).length) {
        throw fail('mining_unverified', { block: live.name, position: targetPos, observedGains: gains });
      }
      summary.minedTargetCount++;
      summary.minedBlocks[live.name] = (summary.minedBlocks[live.name] || 0) + 1;
      merge(summary.minedCounts, gains);
    }
    if (p.count !== undefined && summary.minedTargetCount >= p.count) stopReason = 'target_count_reached';
    if ((p.count !== undefined && summary.minedTargetCount < p.count) || !summary.minedTargetCount) {
      throw fail('mining_incomplete', { stopReason });
    }
    return { ...summary, stopReason, state: await snapshot(ctx) };
  } catch (e) {
    e.details = { ...e.details, ...summary, stopReason };
    throw e;
  }
}

async function mineAndReturn(ctx, p) {
  const chest = floor(coordinates(p.returnChest));
  const ores = oreNames(ctx, p.ores);
  radius(p.maxDistance);
  radius(p.returnMaxDistance);
  radius(p.depositMaxDistance);
  if (p.returnRange !== undefined && (p.returnRange < 0 || p.returnRange > 3)) throw fail('unsupported_return_range');
  const initial = await snapshot(ctx);
  const initialCounts = ctx.counts(initial);
  const dimension = initial.position.dimension;
  if (!['chest', 'trapped_chest'].includes((await blockAt(ctx, chest)).name)) throw fail('return_chest_missing');
  const reserve = p.returnReserveMs ?? 60000;
  const missionEnd = Date.now() + Math.min(ctx.remainingMs(), p.durationMs ?? Infinity);
  const mineEnd = missionEnd - reserve;
  let mineResult, mineFailure, returnFailure, returnResult;
  let gains = {};
  try {
    mineResult = await mineUntil(ctx, compact({ ores, count: p.count, durationMs: p.durationMs === undefined ? undefined : Math.max(1, mineEnd - Date.now()),
      maxAttempts: p.maxAttempts, maxDistance: p.maxDistance }), { deadline: mineEnd });
  } catch (e) { mineFailure = e; }
  try {
    const fresh = await snapshot(ctx);
    if (fresh.position.dimension !== dimension) throw fail('return_dimension_changed');
    const names = [...new Set(ores.flatMap(n => progressItems(ctx, n)))];
    // Include gains from a partly failed final dig, but never spend the starting
    // inventory. Recompute again after returning, since movement can pick up loot.
    gains = delta(initialCounts, ctx.counts(fresh), names);
    if (distance(fresh.position, center(chest)) > (p.returnMaxDistance ?? 64)) throw fail('return_distance_exceeded');
    // If mining occurred below ground, use the recorded staircase first.
    if (ctx.state.escapeTrail?.length > 1) {
      await run(ctx, 'excavate_shaft', { targetY: ctx.state.escapeTrail[0].y, returnToSurface: true });
    }
    await run(ctx, 'goto', { ...center(chest), range: p.returnRange ?? 2 });
    const atChest = await snapshot(ctx);
    if (atChest.position.dimension !== dimension || distance(atChest.position, center(chest)) > (p.returnRange ?? 2) + 0.75) {
      throw fail('return_not_reached');
    }
    if (!['chest', 'trapped_chest'].includes((await blockAt(ctx, chest)).name)) throw fail('return_chest_missing');
    gains = delta(initialCounts, ctx.counts(atChest), names);
    const items = Object.entries(gains).map(([name, count]) => ({ name, count }));
    let depositResult = null;
    if (p.depositMinedItems !== false && items.length) {
      const hadTarget = Object.hasOwn(ctx.state, 'depositTarget');
      const previous = ctx.state.depositTarget;
      ctx.state.depositTarget = pos(chest);
      try {
        depositResult = await run(ctx, 'deposit', { items, maxDistance: p.depositMaxDistance ?? 64 });
        const after = ctx.counts(await snapshot(ctx));
        for (const { name, count } of items) {
          if ((ctx.counts(atChest)[name] || 0) - (after[name] || 0) !== count || (after[name] || 0) < (initialCounts[name] || 0)) {
            throw fail('deposit_unverified', { item: name, expected: count });
          }
        }
      } finally {
        if (hadTarget) ctx.state.depositTarget = previous;
        else delete ctx.state.depositTarget;
      }
    }
    returnResult = { position: pos(atChest.position), deposited: p.depositMinedItems !== false ? gains : {}, depositResult };
  } catch (e) { returnFailure = e; }
  const summary = { minedCounts: gains, mineResult: mineResult || null, returnResult: returnResult || null };
  if (mineFailure || returnFailure) {
    // Preserve the original mining error even if returning/depositing also fails.
    const error = mineFailure || returnFailure;
    error.details = { ...error.details, ...summary, mineFailure: mineFailure ? errorInfo(mineFailure) : null,
      returnFailure: returnFailure ? errorInfo(returnFailure) : null };
    throw error;
  }
  return { ...summary, state: await snapshot(ctx) };
}

async function mineWithProgression(ctx, p) {
  const ores = oreNames(ctx, p.ores);
  radius(p.prepMaxDistance ?? p.maxDistance);
  if (p.woodBlock !== undefined && p.woodBlock !== 'oak_log') throw fail('unsupported_progression_wood');
  const supportedCrafts = new Set(['wooden_pickaxe', 'stone_pickaxe', 'iron_pickaxe', 'iron_sword']);
  if ((p.optionalCrafts || []).some(n => !supportedCrafts.has(n))) throw fail('unsupported_progression_craft');
  const initial = await snapshot(ctx);
  const origin = pos(initial.position);
  const plan = planMiningToolProgression({ oreTargets: ores, inventory: ctx.counts(initial), registry: ctx.registry,
    optionalCrafts: p.optionalCrafts === undefined ? ['iron_sword'] : [], requiredCrafts: p.optionalCrafts || [], furnaceAccess: !!p.furnace });
  const preparation = { requiredTools: plan.requiredTools, fieldKit: plan.fieldKit, steps: [], scope: 'exposed_resources' };
  if (!plan.ok || [...plan.requiredToolPlans, ...plan.requiredCraftPlans].some(s => !s.ok)) {
    throw fail('progression_plan_unavailable', { preparation });
  }
  if (p.requireSelfContainedFieldKit && plan.fieldKit?.execution?.selfContainedInFieldReady !== true) {
    throw fail('field_kit_unavailable', { fieldKit: plan.fieldKit });
  }
  let tablePosition = null;
  let furnacePosition = p.furnace ? floor(coordinates(p.furnace)) : null;
  if (furnacePosition && (await blockAt(ctx, furnacePosition)).name !== 'furnace') throw fail('furnace_missing');
  try {
    for (const step of plan.steps) {
      const common = { maxDistance: p.prepMaxDistance ?? p.maxDistance ?? 64 };
      let result;
      switch (step.action) {
        case 'mine':
          result = await run(ctx, 'mine_until', { ...common, ores: [step.block], count: step.count,
            maxAttempts: p.prepMaxAttempts ?? Math.max(32, step.count * 4) });
          break;
        case 'carry_or_collect':
          if (step.item !== 'wood_log') throw fail('unsupported_progression_action');
          result = await run(ctx, 'collect', { ...common, block: 'oak_log', count: step.count, finishTree: false });
          break;
        case 'collect':
          result = await run(ctx, 'collect', { ...common, block: step.block || step.item, count: step.count, finishTree: false });
          break;
        case 'craft': {
          if (tablePosition) await run(ctx, 'goto', { ...center(tablePosition), range: 2 });
          const before = ctx.counts(await snapshot(ctx));
          result = await run(ctx, 'craft', { item: step.item, count: step.count });
          if ((ctx.counts(await snapshot(ctx))[step.item] || 0) <= (before[step.item] || 0)) throw fail('progression_craft_unverified', { item: step.item });
          if (p.equipCraftedTools !== false && step.item.endsWith('_pickaxe')) await run(ctx, 'equip', { item: step.item, destination: 'hand' });
          break;
        }
        case 'place_workstation': {
          // Return to a compact field camp, keeping all preparation stations in
          // reach after remote exposed-resource gathering.
          await run(ctx, 'goto', { ...origin, range: 1 });
          const workstation = step.workstation || step.item;
          result = await run(ctx, 'place_workstation', { workstation, action: step.workstationAction || 'place', searchRadius: 3, verticalRadius: 1 });
          if (!result?.position) throw fail('workstation_position_unavailable');
          if (workstation === 'crafting_table') tablePosition = pos(result.position);
          if (workstation === 'furnace') furnacePosition = pos(result.position);
          break;
        }
        case 'smelt': {
          if (!furnacePosition) throw fail('furnace_position_unavailable');
          const before = ctx.counts(await snapshot(ctx));
          result = await run(ctx, 'smelt', { input: step.input, output: step.output, count: step.count,
            furnace: furnacePosition, maxDistance: p.furnaceMaxDistance ?? 64,
            fuel: p.smeltFuel ?? (step.fuelPlan?.length === 1 ? step.fuelPlan[0].item : undefined) });
          if ((ctx.counts(await snapshot(ctx))[step.output] || 0) - (before[step.output] || 0) < step.count) throw fail('progression_smelt_unverified');
          break;
        }
        default: throw fail('unsupported_progression_action', { action: step.action });
      }
      preparation.steps.push({ action: step.action, item: step.item || step.block || step.output, result });
    }
    for (const name of ores) await equipFor(ctx, name);
    const finalParams = compact(Object.fromEntries([
      'ores', 'count', 'durationMs', 'maxAttempts', 'maxDistance', 'returnChest', 'returnReserveMs',
      'returnRange', 'returnMaxDistance', 'depositMaxDistance', 'depositMinedItems',
    ].map(n => [n, p[n]])));
    const finalResult = await run(ctx, p.returnChest ? 'mine_and_return' : 'mine_until', finalParams);
    return { preparation, finalResult, state: await snapshot(ctx) };
  } catch (e) {
    e.details = { ...e.details, preparation };
    throw e;
  }
}

function ownedEntries(ctx) {
  const owned = ctx.state.ownedWorkstations;
  if (!owned) return [];
  if (owned instanceof Map) return [...owned.entries()];
  if (typeof owned !== 'object' || Array.isArray(owned)) throw fail('invalid_workstation_provenance');
  return Object.entries(owned);
}

function setOwned(ctx, id, record) {
  ctx.state.ownedWorkstations ??= {};
  if (ctx.state.ownedWorkstations instanceof Map) ctx.state.ownedWorkstations.set(id, record);
  else ctx.state.ownedWorkstations[id] = record;
}

function deleteOwned(ctx, id) {
  if (ctx.state.ownedWorkstations instanceof Map) ctx.state.ownedWorkstations.delete(id);
  else delete ctx.state.ownedWorkstations[id];
}

async function safePlacement(ctx, p, feet) {
  protectTrail(ctx, p, true);
  if (same(p, feet) || same(p, { ...feet, y: feet.y + 1 })) return false;
  const target = await blockAt(ctx, p);
  const below = await blockAt(ctx, { ...p, y: p.y - 1 });
  return passable(ctx, target) && support(ctx, below);
}

async function placeWorkstation(ctx, p) {
  if (!STATIONS.has(p.workstation)) throw fail('unsupported_workstation');
  const initial = await snapshot(ctx);
  const dimension = initial.position.dimension;
  const hasCoordinates = ['x', 'y', 'z'].some(a => p[a] !== undefined);
  const explicit = hasCoordinates ? floor(coordinates(p)) : null;
  if (p.action === 'break_and_carry') {
    const candidates = ownedEntries(ctx).filter(([, r]) => r.verified === true && r.workstation === p.workstation
      && r.dimension === dimension && (!explicit || same(r.position, explicit)));
    if (!candidates.length) throw fail('workstation_not_owned');
    if (!explicit && candidates.length !== 1) throw fail('ambiguous_workstation');
    const [id, record] = candidates[0];
    const target = coordinates(record.position);
    protectTrail(ctx, target);
    await approach(ctx, target);
    if ((await blockAt(ctx, target)).name !== p.workstation) {
      deleteOwned(ctx, id);
      throw fail('owned_workstation_changed');
    }
    // A furnace must be empty and cold; never destroy stored inputs or fuel.
    if (p.workstation === 'furnace') {
      const view = await call(ctx, 'window/view', { target: { pos: [target.x, target.y, target.z] } });
      if (!view?.sections || !['input', 'fuel', 'output'].every(n => Array.isArray(view.sections[n]) && view.sections[n].length === 0)
        || view.info?.burning !== false) throw fail('furnace_not_empty');
    }
    await equipFor(ctx, p.workstation);
    const live = await blockAt(ctx, target);
    if (live.name !== p.workstation || live.harvest_tool_ok !== true || live.diggable !== true) throw fail('workstation_unreachable');
    const before = ctx.counts(await snapshot(ctx));
    // Consume provenance before the write. An uncertain HTTP outcome must never
    // authorize breaking a replacement block on a later call.
    deleteOwned(ctx, id);
    const result = await call(ctx, 'dig', { ...target, collect: true });
    const after = ctx.counts(await snapshot(ctx));
    if (result?.dug !== p.workstation || result.warning || (await blockAt(ctx, target)).name === p.workstation
      || (after[p.workstation] || 0) - (before[p.workstation] || 0) !== 1) throw fail('workstation_recovery_unverified');
    return { workstation: p.workstation, action: p.action, position: target, recovered: 1, state: await snapshot(ctx) };
  }
  if (p.action !== 'place') throw fail('unsupported_workstation_action');
  if (!(ctx.counts(initial)[p.workstation] > 0)) throw fail('missing_workstation_item');
  const origin = explicit || floor(initial.position);
  const searchRadius = p.searchRadius ?? (explicit ? 0 : 2);
  const verticalRadius = p.verticalRadius ?? (explicit ? 0 : 1);
  if (searchRadius > 4 || verticalRadius > 2) throw fail('unsupported_placement_radius');
  let selected;
  const candidates = [];
  for (let dy = -verticalRadius; dy <= verticalRadius; dy++) {
    for (let dx = -searchRadius; dx <= searchRadius; dx++) for (let dz = -searchRadius; dz <= searchRadius; dz++) {
      candidates.push({ x: origin.x + dx, y: origin.y + dy, z: origin.z + dz });
    }
  }
  candidates.sort((a, b) => distance(a, origin) - distance(b, origin));
  for (const candidate of candidates) {
    try {
      if (await safePlacement(ctx, candidate, floor(initial.position))) { selected = candidate; break; }
    } catch (e) {
      if (e.code !== 'escape_trail_protected') throw e;
    }
  }
  if (!selected) throw fail('no_safe_workstation_site');
  await approach(ctx, selected);
  const fresh = await snapshot(ctx);
  if (fresh.position.dimension !== dimension || !await safePlacement(ctx, selected, floor(fresh.position))) throw fail('workstation_site_changed');
  const before = ctx.counts(fresh);
  if (!(before[p.workstation] > 0)) throw fail('missing_workstation_item');
  const result = await call(ctx, 'place', { item: p.workstation, ...selected });
  const after = ctx.counts(await snapshot(ctx));
  const placed = await blockAt(ctx, selected);
  if (result?.placed !== p.workstation || placed.name !== p.workstation || before[p.workstation] - (after[p.workstation] || 0) !== 1) {
    throw fail('workstation_placement_unverified', { position: selected });
  }
  const id = `${dimension ?? 'unknown'}:${key(selected)}`;
  setOwned(ctx, id, { workstation: p.workstation, position: pos(selected), dimension, verified: true });
  return { workstation: p.workstation, action: p.action, position: selected, placed: 1, state: await snapshot(ctx) };
}

async function clearStandingCell(ctx, feet) {
  const below = await blockAt(ctx, { ...feet, y: feet.y - 1 });
  if (!support(ctx, below)) throw fail('shaft_unsafe_support', { position: feet, block: below.name });
  for (const y of [feet.y, feet.y + 1]) {
    const body = await blockAt(ctx, { ...feet, y });
    if (!passable(ctx, body)) throw fail('shaft_body_obstructed', { position: { ...feet, y }, block: body.name });
  }
}

async function scanShaft(ctx, feet, direction, depth) {
  const [dx, dz] = direction;
  for (let i = 1; i <= depth; i++) {
    const base = { x: feet.x + dx * i, y: feet.y - i + 1, z: feet.z + dz * i };
    const ground = await blockAt(ctx, { ...base, y: base.y - 2 });
    if (!support(ctx, ground)) throw fail('shaft_hazard', { hazardClass: hazardous(ground) ? ground.name : 'void_or_partial_support', position: { ...base, y: base.y - 2 } });
    // The top transition clearance is needed to walk down and climb back up.
    // Side/roof probes catch liquids and gravity blocks that would enter a cut.
    for (let y = base.y - 1; y <= base.y + 2; y++) {
      const probes = [{ ...base, y }, { x: base.x - dz, y, z: base.z + dx }, { x: base.x + dz, y, z: base.z - dx }];
      if (i === depth) probes.push({ x: base.x + dx, y, z: base.z + dz });
      for (const probe of probes) {
        const b = await blockAt(ctx, probe);
        if (hazardous(b)) throw fail('shaft_hazard', { hazardClass: b.name, position: probe });
      }
    }
  }
}

async function exposedStop(ctx, feet, names) {
  if (!names?.length) return null;
  const found = await ctx.read('find_blocks', { types: names, radius: 3, limit: 256 });
  return (found.blocks || []).find(b => names.includes(b.name) && Array.isArray(b.pos)
    && [feet.y, feet.y + 1].some(y => Math.abs(b.pos[0] - feet.x) + Math.abs(b.pos[1] - y) + Math.abs(b.pos[2] - feet.z) === 1)) || null;
}

async function walkShaftCell(ctx, target, dimension) {
  await clearStandingCell(ctx, target);
  await call(ctx, 'move_to', { ...center(target), range: 0.2, timeout: Math.max(1, Math.min(10000, ctx.remainingMs() - 500)) });
  // Let a one-block descent settle; falling is never reclassified as safe.
  let s = await snapshot(ctx);
  for (let i = 0; i < 10 && s.hazardFlags?.falling; i++) { await ctx.sleep(100); s = await snapshot(ctx); }
  if (!same(floor(s.position), target) || s.position.dimension !== dimension || s.hazardFlags?.falling) throw fail('shaft_step_not_reached', { target });
  return s;
}

async function excavateShaft(ctx, p) {
  if (!Number.isInteger(p.targetY)) throw fail('invalid_shaft_target');
  if (p.returnToSurface && p.stopOnExposedBlock?.length) throw fail('unsupported_return_stop_flag');
  const initial = await snapshot(ctx);
  const dimension = initial.position.dimension;
  let feet = floor(initial.position);
  const trail = ctx.state.escapeTrail;
  if (p.returnToSurface) {
    if (!Array.isArray(trail) || !trail.length || ctx.state.escapeTrailDimension !== dimension) throw fail('escape_trail_unavailable');
    let index = trail.findIndex(t => same(t, feet));
    if (index < 0) {
      // Ore pickup can finish just off the staircase. Rejoin a nearby recorded
      // cell using ordinary guarded pathfinding, without digging a new route.
      const nearby = trail.map((t, i) => ({ t, i, distance: distance(center(t), initial.position) }))
        .filter(t => t.distance <= 4).sort((a, b) => a.distance - b.distance);
      if (!nearby.length) throw fail('not_on_escape_trail');
      await clearStandingCell(ctx, feet);
      await walkShaftCell(ctx, nearby[0].t, dimension);
      feet = pos(nearby[0].t);
      index = nearby[0].i;
    }
    const recorded = trail.map(pos);
    let returnSteps = 0;
    while (index > 0) {
      const target = trail[index - 1];
      if (Math.abs(target.x - feet.x) + Math.abs(target.z - feet.z) !== 1 || target.y !== feet.y + 1) throw fail('escape_trail_invalid');
      // Also recheck transition headroom before climbing back up.
      if (!passable(ctx, await blockAt(ctx, { ...feet, y: feet.y + 2 }))) throw fail('escape_headroom_blocked');
      await walkShaftCell(ctx, target, dimension);
      feet = pos(target);
      index--;
      returnSteps++;
    }
    ctx.state.escapeTrail = [];
    delete ctx.state.escapeTrailDimension;
    return { returnedToSurface: true, returnSteps, escapeTrail: recorded, exitPosition: feet, state: await snapshot(ctx) };
  }
  const direction = DIRECTIONS[p.direction ?? 'north'];
  if (!direction) throw fail('unsupported_shaft_direction');
  const maxDepth = p.maxDepth ?? 64;
  const scanDepth = p.hazardScanDepth ?? 3;
  if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > 256 || !Number.isInteger(scanDepth) || scanDepth < 1 || scanDepth > 8) throw fail('unsupported_shaft_bounds');
  if (p.targetY >= feet.y) throw fail('shaft_target_not_below');
  const stops = p.stopOnExposedBlock?.length ? oreNames(ctx, p.stopOnExposedBlock) : [];
  await clearStandingCell(ctx, feet);
  if (trail?.length) {
    if (ctx.state.escapeTrailDimension !== dimension || !same(trail.at(-1), feet)) throw fail('existing_escape_trail_active');
  } else {
    ctx.state.escapeTrail = [pos(feet)];
    ctx.state.escapeTrailDimension = dimension;
  }
  const entryPosition = pos(ctx.state.escapeTrail[0]);
  let steps = 0;
  try {
    while (feet.y > p.targetY) {
      const exposed = await exposedStop(ctx, feet, stops);
      if (exposed) return { stoppedOnExposedBlock: true, exposedBlock: { name: exposed.name, position: { x: exposed.pos[0], y: exposed.pos[1], z: exposed.pos[2] } },
        steps, entryPosition, exitPosition: feet, escapeTrail: ctx.state.escapeTrail.map(pos), state: await snapshot(ctx) };
      if (steps >= maxDepth) throw fail('shaft_max_depth', { targetY: p.targetY });
      needTime(ctx, Infinity, DIG_ALLOWANCE_MS);
      const [dx, dz] = direction;
      const ahead = { x: feet.x + dx, y: feet.y, z: feet.z + dz };
      const next = { ...ahead, y: ahead.y - 1 };
      // Dig from the previous stair, including the lower cell, before moving.
      // collect:false prevents /dig's implicit pickup walk onto an unfinished cut.
      for (const y of [ahead.y + 1, ahead.y, ahead.y - 1]) {
        await scanShaft(ctx, feet, direction, Math.min(scanDepth, feet.y - p.targetY));
        const target = { ...ahead, y };
        protectTrail(ctx, target);
        const b = await blockAt(ctx, target);
        if (passable(ctx, b)) continue;
        if (hazardous(b) || (!TERRAIN.has(b.name) && !isOre(b.name))) throw fail('shaft_block_protected', { block: b.name, position: target });
        const current = await snapshot(ctx);
        if (!same(floor(current.position), feet) || current.position.dimension !== dimension) throw fail('shaft_position_changed');
        if (target.x === feet.x && target.z === feet.z) throw fail('straight_down_forbidden');
        await equipFor(ctx, b.name);
        const live = await blockAt(ctx, target);
        if (live.name !== b.name || live.harvest_tool_ok !== true || live.diggable !== true) throw fail('shaft_block_unreachable', { position: target });
        needTime(ctx, Infinity, DIG_ALLOWANCE_MS);
        const result = await call(ctx, 'dig', { ...target, collect: false });
        if (result?.dug !== b.name || result.warning || !passable(ctx, await blockAt(ctx, target))) throw fail('shaft_dig_unverified', { position: target });
      }
      await scanShaft(ctx, feet, direction, 1);
      try {
        await walkShaftCell(ctx, next, dimension);
      } finally {
        // Even a rejected post-move observation can leave us at the next stair.
        // Retain the link on partial failures so a later safe return can use it.
        const actual = await snapshot(ctx);
        if (actual.position.dimension === dimension && same(floor(actual.position), next) && !same(ctx.state.escapeTrail.at(-1), next)) ctx.state.escapeTrail.push(pos(next));
      }
      feet = next;
      steps++;
    }
    const exposed = await exposedStop(ctx, feet, stops);
    return { steps, entryPosition, exitPosition: feet, escapeTrail: ctx.state.escapeTrail.map(pos),
      stoppedOnExposedBlock: !!exposed, ...(exposed ? { exposedBlock: { name: exposed.name, position: { x: exposed.pos[0], y: exposed.pos[1], z: exposed.pos[2] } } } : {}),
      state: await snapshot(ctx) };
  } catch (e) {
    e.details = { ...e.details, steps, entryPosition, escapeTrail: ctx.state.escapeTrail.map(pos) };
    throw e;
  }
}
