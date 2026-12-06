import { dryRunBuildPlan, buildPlacementPlan } from '../state/build_plan.js';
import { loadSchematicFile } from '../skills/build_from_schematic.js';
import { planToolForBlock } from '../state/materials.js';

export const CORE_SKILLS = ['observe', 'goto', 'collect', 'craft', 'equip', 'place', 'build_from_schematic', 'hunt'];
const fail = (code, details) => { throw Object.assign(new Error(code), { code, details }); };
// Contract §2.3: 3 hearts = 6 HP planned retreat line. The outer reactive monitor
// hard-preempts at health<=8 (runtime.js taskEngineShouldPreempt); that path
// surfaces as `reactive_preempted` and must stay distinct from this planned
// retreat. The 6 HP check only runs between API calls (checkpoint gap).
export const RETREAT_HEALTH = 6;
const HUNT_HOSTILE_RADIUS = 16;
const SOURCES = { cobblestone: ['stone', 'cobblestone'], raw_iron: ['iron_ore', 'deepslate_iron_ore'],
  raw_copper: ['copper_ore', 'deepslate_copper_ore'], raw_gold: ['gold_ore', 'deepslate_gold_ore'],
  coal: ['coal_ore', 'deepslate_coal_ore'], diamond: ['diamond_ore', 'deepslate_diamond_ore'],
  redstone: ['redstone_ore', 'deepslate_redstone_ore'] };
const distance = (a, b) => Math.hypot(a.x - b[0], a.y - b[1], a.z - b[2]);
const vec = p => ({ x: p[0], y: p[1], z: p[2] });
const DAMAGE_FLOORS = new Set(['magma_block', 'campfire', 'soul_campfire', 'cactus', 'sweet_berry_bush', 'wither_rose']);
const DROP_DESTROYING_BLOCKS = new Set(['lava', 'fire', 'soul_fire', 'cactus']);

// The API's place runs goNear(target, 3.5), which leaves the bot where it is
// when already within reach. If the bot is standing inside the target cell the
// API refuses with blocked_by_self, so step to a neighbouring cell and retry.
async function stepOffPlaceTarget(ctx, pos) {
  const [x, y, z] = pos;
  let lastError;
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    try {
      await ctx.call('move_to', { x: x + dx + 0.5, y, z: z + dz + 0.5, range: 0,
        timeout: Math.min(15000, ctx.remainingMs()) }, { timeoutMs: Math.min(20000, ctx.remainingMs()) });
      return;
    } catch (err) {
      lastError = err;
      if (['disconnected', 'operation_aborted', 'not_connected'].includes(err.code)) throw err;
    }
  }
  if (lastError) throw lastError;
  fail('place_no_step_aside_spot');
}

export async function runCoreSkill(ctx, skill, p) {
  switch (skill) {
    case 'observe': return ctx.snapshot();
    case 'goto': {
      let args;
      if (p.block) {
        const found = await ctx.read('find_blocks', { types: [p.block], radius: Math.min(p.maxDistance ?? 64, 64), limit: 1 });
        if (!found.blocks?.length) fail('goto_block_not_found');
        args = vec(found.blocks[0].pos);
      } else if (p.entity) {
        const found = await ctx.read('get_entities', { radius: Math.min(p.maxDistance ?? 64, 64), types: [p.entity] });
        const entity = found.entities?.filter(e => e.name === p.entity || e.username === p.entity).sort((a, b) => a.dist - b.dist)[0];
        if (!entity) fail('goto_entity_not_found');
        args = { entity_id: entity.id };
      } else args = { x: p.x, y: p.y, z: p.z };
      const result = await ctx.call('move_to', { ...args, range: p.range ?? 1, timeout: Math.min(45000, ctx.remainingMs()) }, { timeoutMs: Math.min(50000, ctx.remainingMs()) });
      const after = await ctx.snapshot();
      if (!after.position || !after.http.alive) fail('goto_not_alive');
      if (args.entity_id === undefined && distance(after.position, [args.x, args.y, args.z]) > (p.range ?? 1) + 1) fail('goto_target_not_reached');
      return result;
    }
    case 'craft': {
      let gained = 0;
      const before = ctx.counts(await ctx.snapshot());
      for (let i = 0; i < (p.count ?? 1); i++) {
        const result = await ctx.call('craft', { item: p.item, count: 1 }, { timeoutMs: Math.min(60000, ctx.remainingMs()) });
        if (!(result.gained > 0)) fail('craft_incomplete');
        gained += result.gained;
      }
      const after = ctx.counts(await ctx.snapshot());
      if ((after[p.item] || 0) - (before[p.item] || 0) < gained) fail('craft_inventory_mismatch');
      return { crafted: p.item, gained, recipeExecutions: p.count ?? 1 };
    }
    case 'equip': {
      const slot = p.destination ?? 'hand';
      const result = await ctx.call('equip', { item: p.item, slot });
      const inv = await ctx.read('inventory');
      const equipped = slot === 'hand' ? inv.held : slot === 'off-hand' ? inv.offhand : inv.armor?.[slot === 'torso' ? 'chest' : slot];
      if (equipped?.name !== p.item) fail('equip_not_observed');
      return result;
    }
    case 'place': {
      if ([p.x, p.y, p.z].some(v => v !== undefined) && ![p.x, p.y, p.z].every(Number.isFinite)) fail('place_incomplete_position');
      const pos = p.x === undefined ? null : [p.x, p.y, p.z];
      let result;
      try {
        result = await ctx.call('place', { item: p.block, ...(pos ? { pos } : {}) });
      } catch (err) {
        if (err.code !== 'blocked_by_self' || !pos) throw err;
        await stepOffPlaceTarget(ctx, pos);
        result = await ctx.call('place', { item: p.block, pos });
      }
      if (!result.pos) fail('place_position_missing');
      const block = await ctx.read('get_block', { pos: result.pos });
      if (block.name !== p.block) fail('place_not_observed');
      return result;
    }
    case 'collect': return collect(ctx, p);
    case 'hunt': return hunt(ctx, p);
    case 'build_from_schematic': {
      if (p.dryRun !== true) fail('live_schematic_placement_not_supported');
      let schematic = p.blocks || p.schematic;
      if (typeof schematic === 'string') {
        const loaded = await loadSchematicFile(schematic);
        if (!loaded.ok) fail('schematic_load_failed', { reason: loaded.reason });
        schematic = loaded.schematic;
      }
      const placements = buildPlacementPlan(schematic, p.anchor);
      if (!placements.length || placements.length > 4096) fail('http_schematic_size_limit');
      if (placements.some(b => !ctx.registry.blocksByName[b.name])) fail('unknown_schematic_block');
      const worldBlocks = {};
      for (const placement of placements) {
        for (const [dx, dy, dz] of [[0, 0, 0], [0, -1, 0], [0, 1, 0], [-1, 0, 0], [1, 0, 0], [0, 0, -1], [0, 0, 1]]) {
          const pos = [placement.position.x + dx, placement.position.y + dy, placement.position.z + dz];
          const key = pos.join(',');
          if (worldBlocks[key] === undefined) worldBlocks[key] = (await ctx.read('get_block', { pos })).name;
        }
      }
      const dryRun = dryRunBuildPlan({ schematic, anchor: p.anchor, inventory: ctx.counts(await ctx.snapshot()), worldBlocks, requireSupport: true });
      if (!dryRun.ok) fail('build_dry_run_rejected', dryRun);
      return { dryRun: true, ...dryRun };
    }
    default: fail('unsupported_core_skill');
  }
}

// The API's collectDrops can stop just short of item pickup reach, leaving a
// freshly mined drop on the ground (a later dig then picks it up incidentally).
// When a dig broke the block but reported no gain, stand on the lingering
// drop(s) and measure the real inventory delta instead of failing a recoverable
// pickup. A gain is still required; this only retrieves what was already mined.
async function sweepCollectDrop(ctx, blockPos, invBefore) {
  const near = await ctx.read('get_entities', { radius: 6, types: ['item'] });
  const drops = (near.entities || []).filter(e => e.name === 'item' && Array.isArray(e.pos))
    .sort((a, b) => distance(vec(a.pos), blockPos) - distance(vec(b.pos), blockPos));
  let gained = {};
  for (const drop of drops.slice(0, 3)) {
    let pickupPos = drop.pos;
    const dropCell = [Math.floor(drop.pos[0]), Math.floor(drop.pos[1]), Math.floor(drop.pos[2])];
    const possibleSupportPositions = [[dropCell[0], dropCell[1] - 1, dropCell[2]], dropCell];
    let supportPos;
    for (const candidatePos of possibleSupportPositions) {
      const candidate = await ctx.read('get_block', { pos: candidatePos });
      if (DAMAGE_FLOORS.has(candidate.name)) { supportPos = candidatePos; break; }
    }
    if (supportPos) {
      const current = await ctx.snapshot();
      const ownFloor = [Math.floor(current.position.x), Math.floor(current.position.y) - 1,
        Math.floor(current.position.z)];
      const isOwnFloor = supportPos.every((value, index) => value === ownFloor[index]);
      if (!isOwnFloor) {
        try {
          await ctx.call('dig', { pos: supportPos, collect: false },
            { timeoutMs: Math.min(65000, ctx.remainingMs()) });
          await ctx.sleep(250);
          const refreshed = await ctx.read('get_entities', { radius: 6, types: ['item'] });
          const currentDrop = (refreshed.entities || []).filter(e => e.name === 'item' && Array.isArray(e.pos))
            .sort((a, b) => distance(vec(a.pos), drop.pos) - distance(vec(b.pos), drop.pos))[0];
          if (currentDrop) pickupPos = currentDrop.pos;
        } catch (err) {
          if (['disconnected', 'operation_aborted', 'not_connected'].includes(err.code)) throw err;
        }
      }
    }
    // Best-effort approach: pickup needs proximity, not goto's strict arrival
    // check. move_to may fail if a drop is unreachable; try the next one.
    try {
      await ctx.call('move_to', { x: pickupPos[0], y: pickupPos[1], z: pickupPos[2], range: 0.5,
        timeout: Math.min(12000, ctx.remainingMs()) }, { timeoutMs: Math.min(15000, ctx.remainingMs()) });
    } catch (err) {
      if (['disconnected', 'operation_aborted', 'not_connected'].includes(err.code)) throw err;
    }
    await ctx.sleep(250);
    const after = ctx.counts(await ctx.snapshot());
    gained = Object.fromEntries(Object.entries(after)
      .filter(([name, n]) => n > (invBefore[name] || 0))
      .map(([name, n]) => [name, n - (invBefore[name] || 0)]));
    if (Object.values(gained).some(n => n > 0)) return gained;
  }
  return gained;
}

async function collect(ctx, p) {
  if ((p.maxDistance ?? 64) > 64) fail('find_blocks_radius_exceeds_api_limit');
  const dropItem = p.dropItem ?? p.block;
  const maxDigs = Number.isSafeInteger(p.maxDigs) && p.maxDigs > 0 ? p.maxDigs : 1;
  // Probabilistic drop: the mined block differs from the goal item (e.g. flint
  // from gravel). A single dig with no target drop is not a wrong-drop failure;
  // keep digging until the count is met or the per-invocation dig budget runs
  // out. Deterministic collects keep the original unbounded loop and checks.
  const probabilistic = dropItem !== p.block;
  const types = SOURCES[p.block] || [p.block];
  const blockRequest = !!ctx.registry.blocksByName[p.block] && !SOURCES[p.block];
  const before = ctx.counts(await ctx.snapshot());
  let units = 0, mined = 0;
  const gained = {};
  const failedPositions = new Set();
  let lastBlock;
  while (units < p.count) {
    await ctx.checkpoint();
    const found = await ctx.read('find_blocks', { types, radius: p.maxDistance ?? 64, limit: 64 });
    const current = await ctx.snapshot();
    let block;
    for (const candidate of found.blocks || []) {
      if (failedPositions.has(candidate.pos.join(',')) || (p.maxTargetY !== undefined && candidate.pos[1] > p.maxTargetY)) continue;
      const [x, y, z] = candidate.pos;
      // Never collect the bot's own floor or remove the only support over a void.
      if (x === Math.floor(current.position.x) && z === Math.floor(current.position.z) && y < current.position.y) continue;
      if ((ctx.state.escapeTrail || []).some(t => x === t.x && z === t.z && y === t.y - 1)) continue;
      if (y < current.position.y) {
        const below = await ctx.read('get_block', { pos: [x, y - 1, z] });
        if (DROP_DESTROYING_BLOCKS.has(below.name)) continue;
      }
      block = candidate; break;
    }
    if (!block) fail('collect_target_not_found', { units, gained });
    const inventory = ctx.counts(await ctx.snapshot());
    const tool = planToolForBlock(block.name, inventory, ctx.registry);
    if (!tool.ok) fail('missing_harvest_tool', { block: block.name, required: tool.missingTools });
    const result = await ctx.call('dig', { pos: block.pos, collect: true }, { timeoutMs: Math.min(65000, ctx.remainingMs()) });
    const afterBlock = await ctx.read('get_block', { pos: block.pos });
    if (afterBlock.name === block.name) fail('collect_block_unchanged');
    let digGained = result.gained || {};
    if (!result.warning && !Object.values(digGained).some(n => n > 0)) {
      digGained = await sweepCollectDrop(ctx, block.pos, inventory);
    }
    if (result.warning || !Object.values(digGained).some(n => n > 0)) fail('collect_no_inventory_gain', { gained });
    for (const [item, count] of Object.entries(digGained)) gained[item] = (gained[item] || 0) + count;
    units += (!probabilistic && blockRequest) ? 1 : (digGained[dropItem] || 0);
    mined++;
    lastBlock = block;
    failedPositions.add(block.pos.join(','));
    if (probabilistic) {
      if (units >= p.count || mined >= maxDigs) break;
    } else if (units === 0) {
      fail('collect_wrong_drop', { expected: p.block, gained });
    }
  }
  if (probabilistic && units < p.count) {
    fail('collect_drop_budget_exhausted', { expected: dropItem, units, gained, mined, maxDigs });
  }
  // Finish connected trunk logs only, with a fixed bound. Do not wander to a second tree.
  if (p.finishTree !== false && /_log$/.test(p.block) && lastBlock) {
    const visited = [lastBlock.pos];
    for (let i = 0; i < 24; i++) {
      const found = await ctx.read('find_blocks', { types: [p.block], radius: p.maxDistance ?? 64, limit: 64 });
      const next = found.blocks?.find(b => !failedPositions.has(b.pos.join(',')) && visited.some(pos => Math.hypot(b.pos[0] - pos[0], b.pos[1] - pos[1], b.pos[2] - pos[2]) <= 1.01));
      if (!next) break;
      if (p.maxTargetY !== undefined && next.pos[1] > p.maxTargetY) break;
      const result = await ctx.call('dig', { pos: next.pos, collect: true }, { timeoutMs: Math.min(65000, ctx.remainingMs()) });
      for (const [item, count] of Object.entries(result.gained || {})) gained[item] = (gained[item] || 0) + count;
      if (!(result.gained?.[p.block] > 0)) fail('tree_cleanup_no_gain');
      visited.push(next.pos); failedPositions.add(next.pos.join(',')); mined++;
    }
  }
  const after = ctx.counts(await ctx.snapshot());
  for (const [item, n] of Object.entries(gained)) if ((after[item] || 0) - (before[item] || 0) < n) fail('collect_inventory_mismatch');
  return { item: dropItem, gained, mined, units };
}

// Planned retreat: stop the current action, flee away from the nearest hostile,
// then surface `retreat_health` as a recoverable blocked path. The outer
// reactive monitor's `reactive_preempted` (health<=8) is a hard interruption
// and never routes through here.
async function retreatFromHunt(ctx, status) {
  try { await ctx.call('stop', {}, { timeoutMs: Math.min(3000, ctx.remainingMs()) }); }
  catch (err) { if (!['disconnected', 'operation_aborted', 'not_connected'].includes(err.code)) throw err; }
  try { await ctx.run('flee', { from: 'nearest_hostile', distance: 16 }); }
  catch (err) {
    if (!['flee_unverified', 'hostile_still_near', 'no_hostile_in_view'].includes(err.code)) throw err;
  }
  fail('retreat_health', { health: status?.health ?? null });
}

async function hunt(ctx, p) {
  const entityId = typeof p.entity_id === 'string' && p.entity_id ? p.entity_id : null;
  if (!entityId) fail('kill_target_unverified');
  const dropItem = typeof p.item === 'string' && p.item ? p.item : null;
  const expected = Number.isSafeInteger(p.count) && p.count > 0 ? p.count : 1;
  const maxHits = Math.min(3, Math.max(1,
    Number.isSafeInteger(p.max_hits) && p.max_hits > 0 ? p.max_hits : 2));
  const timeout = Number.isSafeInteger(p.timeout) && p.timeout > 0
    ? p.timeout : Math.min(20000, ctx.remainingMs());

  const opening = await ctx.read('status');
  if (!opening || opening.alive === false || opening.ready !== true) {
    fail('survival_blocked', { status: opening ?? null });
  }
  if ((opening.health ?? 0) < RETREAT_HEALTH) await retreatFromHunt(ctx, opening);
  const openingHostile = opening.nearest_hostile;
  if (openingHostile && Number.isFinite(openingHostile.dist)
    && openingHostile.dist <= HUNT_HOSTILE_RADIUS) {
    fail('unsafe_hostile_near', { hostile: openingHostile });
  }

  // Rebind against a fresh entity scan. Match the resolver-bound entityId
  // exactly; there is no same-name fallback, so a bound mob that left the
  // radius cannot be swapped for another same-species mob. If the bound entity
  // is absent, fail closed and let the upper layer replan.
  const roster = (await ctx.read('get_entities', { radius: 16, types: ['animal'] })).entities ?? [];
  const target = roster.find(entry => (entry.entityId ?? entry.id) === entityId);
  if (!target || target.health === 0) fail('kill_target_unverified', { entityId });
  const targetEntityId = target.entityId ?? target.id ?? entityId;
  const targetPos = Array.isArray(target.pos) ? [...target.pos] : null;

  const before = ctx.counts(await ctx.snapshot());
  let hits = 0, killed = false;
  for (let attempt = 0; attempt < maxHits && !killed; attempt++) {
    await ctx.checkpoint();
    const status = await ctx.read('status');
    if ((status.health ?? 0) < RETREAT_HEALTH) await retreatFromHunt(ctx, status);
    const hostile = status.nearest_hostile;
    if (hostile && Number.isFinite(hostile.dist) && hostile.dist <= HUNT_HOSTILE_RADIUS) {
      fail('unsafe_hostile_near', { hostile });
    }
    const receipt = await ctx.call('attack', {
      entity_id: targetEntityId, max_hits: 1, timeout, stop_on: ['hurt', 'death'],
    }, { timeoutMs: Math.min(timeout + 2000, ctx.remainingMs()) });
    hits += Number.isSafeInteger(receipt?.hits) ? receipt.hits : 1;
    killed = receipt?.killed === true;
    if (!killed) {
      const refresh = await ctx.read('get_entities', { radius: 16, types: ['animal'] });
      const stillThere = (refresh.entities ?? [])
        .some(entry => (entry.entityId ?? entry.id) === targetEntityId);
      if (!stillThere) { killed = true; break; }
    }
  }
  if (!killed) fail('kill_target_survived', { entityId: targetEntityId, hits });

  let gained = targetPos ? await sweepCollectDrop(ctx, targetPos, before) : {};
  const after = ctx.counts(await ctx.snapshot());
  const delta = Object.fromEntries(Object.entries(after)
    .filter(([name, n]) => n > (before[name] || 0))
    .map(([name, n]) => [name, n - (before[name] || 0)]));
  gained = { ...gained, ...delta };
  if (dropItem && !(gained[dropItem] >= expected)) {
    fail('kill_no_inventory_gain', { gained, entityId: targetEntityId, hits });
  }
  return { item: dropItem, gained, killed: true, entityId: targetEntityId, hits };
}
