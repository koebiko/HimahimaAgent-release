import { getAchievement, getMainline } from '../achievement-catalog/index.js';
import { distance, mainlineMethods } from './plan-ledger.js';
import { buildingMaterial, CARDINAL } from './smart-navigation.js';
import { isBodyClear, isWaterCell, standSurface } from './traversal-geometry.js';

const xyz = ([x, y, z]) => ({ x, y, z });
const same = (left, right) => left.every((value, index) => value === right[index]);
const at = ([x, y, z], [dx, dz], sideways, up) => [x + dx * sideways, y + up, z + dz * sideways];

export function createMainlineTask(stageId) {
  if (stageId === 'iron_expedition') {
    return { version: 'v2', mode: 'task', goal: getAchievement('minecraft:story/iron_tools'),
      finalGoal: 'kit:iron_expedition', stages: [], mainline: true };
  }
  const mainline = getMainline();
  if (stageId === 'underground_diamond') {
    return { version: 'v2', mode: 'task', goal: getAchievement('minecraft:story/shiny_gear'),
      finalGoal: 'kit:underground_diamond', stages: ['kit:diamond_boots_rush'], mainline: true };
  }
  if (stageId === 'diamond_pickaxe') {
    return { version: 'v2', mode: 'task', goal: getAchievement('minecraft:story/mine_diamond'),
      finalGoal: 'diamond_pickaxe:1', stages: [], mainline: true };
  }
  const selected = stageId === undefined ? mainline : mainline.filter(stage => stage.id === stageId);
  if (!selected.length) throw new Error('unknown_mainline_stage');
  const stages = selected.flatMap(stage => stage.goals);
  return { version: 'v2', mode: 'task', goal: getAchievement('minecraft:story/enter_the_end'),
    finalGoal: stages.at(-1), stages: stages.slice(0, -1), mainline: true };
}

export function portalFrame(origin, direction) {
  const edges = [[1, 0], [2, 0], [0, 0], [0, 1], [0, 2], [0, 3], [0, 4],
    [3, 0], [3, 1], [3, 2], [3, 3], [3, 4], [1, 4], [2, 4]];
  return {
    edges: edges.map(([sideways, up]) => at(origin, direction, sideways, up)),
    inside: [1, 2, 3].flatMap(up => [1, 2].map(sideways => at(origin, direction, sideways, up))),
    ignition: at(origin, direction, 1, 0),
    normal: [-direction[1], 0, direction[0]],
  };
}

export function intersectEyeBearings(first, second) {
  const [[ax, , az], [dx, dz]] = [first.pos, first.vector];
  const [[bx, y, bz], [ex, ez]] = [second.pos, second.vector];
  const determinant = dx * ez - dz * ex;
  if (!Number.isFinite(determinant) || Math.abs(determinant) < 0.05 * Math.hypot(dx, dz) * Math.hypot(ex, ez)) return null;
  const firstRay = ((bx - ax) * ez - (bz - az) * ex) / determinant;
  const secondRay = ((bx - ax) * dz - (bz - az) * dx) / determinant;
  if (firstRay < 0 || secondRay < 0) return null;
  const estimate = [ax + firstRay * dx, y, az + firstRay * dz];
  return distance(second.pos, estimate) <= 3000 ? estimate : null;
}

export function createMainlineOperations({ client, actions, ledger, world, signal, now = Date.now,
  trace = () => {} }) {
  let portal;
  let cast;
  let portalBranch;
  const castBlocked = new Map();
  let needsRepairStock = false;
  let missingEndEyes = 0;
  let shelterColumn;
  let needsShelterBlocks = false;
  let eye;
  let trade;
  const read = pos => client.call('get_block', { pos }, { signal, timeoutMs: 2000 }).catch(() => null);
  const land = (type, pos, label, extra = {}) => ({ type, pos, op: 'mainline', label, ...extra });
  const find = async (types, limit = 64) =>
    (await client.call('find_blocks', { types, radius: 64, limit }, { signal, timeoutMs: 4000 })).blocks ?? [];

  async function findFrame() {
    const nearby = await find(['obsidian']);
    for (const { pos } of nearby.slice(0, 16)) {
      for (const direction of [[1, 0], [0, 1]]) {
        const frame = portalFrame(at(pos, direction, -1, 0), direction);
        const [interior, edge] = await Promise.all([
          Promise.all(frame.inside.map(read)), Promise.all(frame.edges.map(read)),
        ]);
        if (interior.every(isBodyClear) && edge.filter(block => block?.name === 'obsidian').length >= 3
          && edge.every((block, index) => block?.name === 'obsidian' || isBodyClear(block)
            || ([2, 6, 7, 11].includes(index) && block != null))) return frame;
      }
    }
    return null;
  }

  async function buildingSite() {
    const origin = world.status.pos.map(Math.floor);
    for (const [, dx, dz] of CARDINAL) {
      const start = [origin[0] + dx * 2, origin[1], origin[2] + dz * 2];
      const frame = portalFrame(start, [dz, dx]);
      const cells = [...frame.edges, ...frame.inside];
      const supports = frame.edges.filter(pos => pos[1] === start[1]).map(([x, y, z]) => [x, y - 1, z]);
      if ((await Promise.all(supports.map(read))).every(block => standSurface(block) === 1)
        && (await Promise.all(cells.map(read))).every(isBodyClear)) return frame;
    }
    return null;
  }

  async function pearlShelter(entity, work) {
    needsShelterBlocks = false;
    const [x, y, z] = world.status.pos.map(Math.floor);
    const [floorHere, feetHere, headHere, roofHere] = await Promise.all(
      [y - 1, y, y + 1, y + 2].map(level => read([x, level, z])));
    work.waitForShelter = !(standSurface(floorHere) && isBodyClear(feetHere)
      && isBodyClear(headHere) && standSurface(roofHere));
    work.shelterReady = !work.waitForShelter;
    if (!work.waitForShelter) return null;
    const positions = CARDINAL.flatMap(([, dx, dz]) => [1, 2, 3].map(step => [x + dx * step, y, z + dz * step]));
    for (const [sx, sy, sz] of positions) {
      const pos = [sx + 0.5, sy, sz + 0.5];
      if (distance(pos, entity.pos) > 10) continue;
      const [floor, feet, head, roof] = await Promise.all(
        [[sx, sy - 1, sz], [sx, sy, sz], [sx, sy + 1, sz], [sx, sy + 2, sz]].map(read));
      if (standSurface(floor) && isBodyClear(feet) && isBodyClear(head) && standSurface(roof)) {
        return land('pearl_shelter', pos, 'Approach the two-block-high shelter before fighting the enderman');
      }
    }
    if (!world.status.on_ground || !standSurface(floorHere) || ![feetHere, headHere, roofHere].every(isBodyClear)) return null;
    const key = `${world.status.dimension}:${x},${y},${z}`;
    if (shelterColumn?.key !== key) shelterColumn = null;
    const columns = shelterColumn ? [shelterColumn.pos]
      : CARDINAL.map(([, dx, dz]) => [x + dx, y, z + dz])
        .sort((a, b) => distance(b, entity.pos) - distance(a, entity.pos));
    for (const [cx, , cz] of columns) {
      const [support, ...column] = await Promise.all([y - 1, y, y + 1, y + 2].map(level => read([cx, level, cz])));
      if (!standSurface(support) || column.some(block => !standSurface(block) && !isBodyClear(block))) continue;
      const height = column.findIndex(isBodyClear);
      if (height !== -1 && column.slice(height).some(block => !isBodyClear(block))) continue;
      const material = buildingMaterial(world);
      if (!material) {
        needsShelterBlocks = true;
        work.needs = [...new Set([...(work.needs ?? []), 'cobblestone:4'])];
        return null;
      }
      shelterColumn = { key, pos: [cx, y, cz] };
      const pos = height === -1 ? [x, y + 2, z] : [cx, y + height, cz];
      return land('pearl_shelter_place', pos, 'Place a support or roof block for the enderman shelter', { material });
    }
    return null;
  }

  // A water bucket only pours into `waterPos` when that cell is air and the block below is a
  // solid support: useBucket then clicks the support's top face exactly (session.js:1052-1104).
  // Any other geometry drops the water along the sight line and the receipt `target` matters.
  async function castSite(lavaPos) {
    if ((castBlocked.get(lavaPos.join(',')) ?? 0) > now()) return null;
    const source = await read(lavaPos);
    if (source?.name !== 'lava' || Number(source.properties?.level ?? 0) !== 0) return null;
    const feet = world.status.pos.map(Math.floor);
    const sites = CARDINAL.map(([, dx, dz]) => [lavaPos[0] + dx, lavaPos[1], lavaPos[2] + dz])
      .filter(pos => !(pos[0] === feet[0] && pos[1] === feet[1] && pos[2] === feet[2]))
      .sort((left, right) => distance(left, world.status.pos) - distance(right, world.status.pos));
    for (const waterPos of sites) {
      const [at, below] = await Promise.all([read(waterPos),
        read([waterPos[0], waterPos[1] - 1, waterPos[2]])]);
      if (!isBodyClear(at) || standSurface(below) !== 1) continue;
      return { lavaPos: [...lavaPos], waterPos };
    }
    return null;
  }

  async function next(goal, work, scan) {
    const { status, inventory } = world;
    const branch = mainlineMethods(goal, world)?.[goal.method];
    if (goal.item === 'ender_pearl') {
      const entity = branch === 'piglin barter' && inventory.gold_ingot > 0 && world.equipped.has('golden_boots')
        && scan?.entities.find(entry => entry.name === 'piglin');
      if (entity && (!trade || trade.id !== entity.id || trade.until < now())) {
        return land('barter', entity.pos, 'Barter one gold ingot with the piglin', { entityId: entity.id });
      }
      const villager = branch === 'villager trade' && inventory.emerald >= 5 && scan?.entities.find(entry => entry.name === 'villager');
      if (villager) return land('trade_pearl', villager.pos, 'Check and buy an ender pearl from the villager',
        { entityId: villager.id });
      const enderman = branch === 'enderman' && scan?.entities.find(entry => entry.name === 'enderman' && entry.dist <= 10);
      if (enderman) return pearlShelter(enderman, work);
    }
    if (goal.kind === 'dimension' && goal.dimension !== 'the_end' && !work.landmark) {
      if (!branch || !inventory.flint_and_steel) return null;
      const selected = `${status.dimension}:${goal.dimension}:${branch}`;
      if (portalBranch !== selected) {
        portal = cast = null;
        needsRepairStock = false;
        portalBranch = selected;
      }
      const casting = branch === 'cast';
      if (!portal && branch === 'repair') portal = await findFrame();
      if (!portal && (branch === 'obsidian' && inventory.obsidian >= 14
        || casting && inventory.water_bucket > 0 && inventory.lava_bucket > 0)) portal = await buildingSite();
      if (!portal) return null;
      if (cast) return nextCast();
      for (const [index, pos] of portal.edges.entries()) {
        if ((await read(pos))?.name === 'obsidian') continue;
        if (branch === 'repair' && [2, 6, 7, 11].includes(index)) continue;
        if (casting) {
          cast = { pos, water: pos.map((value, index) => value + portal.normal[index]), phase: 'support', placed: [] };
          return nextCast();
        }
        if (inventory.obsidian) return land('portal_frame', pos, 'Place one obsidian frame block');
        needsRepairStock = true;
        return null;
      }
      return land('light_portal', portal.ignition, 'Light the obsidian portal');
    }
    if (goal.kind === 'dimension' && goal.dimension === 'the_end' && !work.landmark) {
      const frames = await find(['end_portal_frame'], 16);
      const confirmed = await Promise.all(frames.map(async ({ pos }) => ({ pos, block: await read(pos) })));
      const empty = confirmed.filter(({ block }) => [false, 'false'].includes(block?.properties?.eye));
      missingEndEyes = empty.length;
      if (empty.length && inventory.ender_eye > 0) {
        return land('insert_eye', empty[0].pos, 'Insert an eye into the portal frame');
      }
    }
    if (/follow_ender_eye$/.test(goal.achievementId ?? '') && !work.landmark && inventory.ender_eye > 12) {
      if (eye?.estimate && distance(status.pos, eye.estimate) > 8) {
        return land('eye_bearing', eye.estimate, 'Travel toward the intersected stronghold bearings');
      }
      if (eye && !eye.estimate && distance(status.pos, eye.pos) < 40) {
        const [dx, dz] = eye.vector;
        const spread = Math.hypot(dx, dz);
        if (spread > 0) return land('eye_bearing', [eye.pos[0] + dz * 48 / spread,
          status.pos[1], eye.pos[2] - dx * 48 / spread], 'Move across the first eye bearing');
      }
      return land('throw_eye', status.pos, 'Throw an eye to observe the stronghold bearing');
    }
    if (['water_bucket', 'lava_bucket'].includes(goal.item) && inventory.bucket > 0) {
      const liquid = goal.item === 'water_bucket' ? 'water' : 'lava';
      for (const block of (scan?.blocks ?? []).filter(entry => entry.name === liquid).slice(0, 12)) {
        const source = await read(block.pos);
        if (source?.name === liquid && Number(source.properties?.level ?? 0) === 0) {
          return land('fill_bucket', block.pos, `Fill the bucket from a ${liquid} source`, { item: goal.item });
        }
      }
    }
    // Casting one obsidian: pour water into a support-backed cell beside a still lava source.
    // A natural obsidian block in scan range is left to the ordinary gather flow.
    if (goal.item === 'obsidian' && (inventory.diamond_pickaxe ?? 0) > 0 && (inventory.water_bucket ?? 0) > 0) {
      const lavas = (scan?.blocks ?? []).filter(block => block.name === 'lava')
        .sort((left, right) => distance(left.pos, status.pos) - distance(right.pos, status.pos));
      for (const block of lavas.slice(0, 8)) {
        const site = await castSite(block.pos);
        if (site) return land('cast_obsidian', site.waterPos, 'Pour water beside the lava to cast obsidian',
          { item: 'obsidian', lavaPos: site.lavaPos, waterPos: site.waterPos });
      }
    }
    return null;
  }

  async function nextCast() {
    const { pos, water } = cast;
    if (cast.phase === 'support') {
      if (!world.inventory.lava_bucket) {
        if (!world.inventory.bucket) return null;
        const source = (await find(['lava'])).find(entry => distance(entry.pos, pos) >= 2);
        return source && land('fill_bucket', source.pos, 'Collect lava for the next frame block', { item: 'lava_bucket' });
      }
      for (const support of [pos, water].map(([x, y, z]) => [x, y - 1, z])) {
        const block = await read(support);
        if (standSurface(block) === 1) continue;
        const material = buildingMaterial(world);
        if (!material || !isBodyClear(block)) throw new Error('portal_cast_needs_support');
        return land('cast_support', support, 'Place temporary support for a fluid source', { material });
      }
      return land('cast_lava', pos, 'Place the lava source for this frame block');
    }
    if (cast.phase === 'water') return land('cast_water', water, 'Flow water into the lava source');
    if (cast.phase === 'recover_water') return land('cast_recover', water, 'Recover the water source');
    if (cast.phase === 'cleanup') {
      const support = cast.placed.at(-1);
      if (support) return land('cast_remove', support.pos, 'Remove the temporary frame support', support);
      cast = null;
    }
    return null;
  }

  async function liquidAction(pos, item, expected) {
    const receipt = await actions.call('interact', { ...xyz(pos), item });
    if ((await read(pos))?.name !== expected) throw new Error('portal_fluid_placement_unconfirmed');
    return receipt;
  }

  async function execute(candidate) {
    switch (candidate.type) {
      case 'barter':
        await actions.call('interact', { entity_id: candidate.entityId, item: 'gold_ingot' });
        trade = { id: candidate.entityId, until: now() + 8000 };
        return;
      case 'trade_pearl': {
        const target = { entity_id: candidate.entityId };
        const view = await actions.call('window/view', target);
        const index = (view.options ?? []).findIndex(option => option.available !== false
          && option.get?.name === 'ender_pearl' && option.give?.length
          && option.give.every(stack => (world.inventory[stack.name] ?? 0) >= stack.count));
        if (index < 0) throw new Error('pearl_trade_unavailable');
        const receipt = await actions.call('window/act', { ...target, ops: [{ op: 'select', option: index }] });
        if (!receipt?.done?.some(step => step.results?.some(result => result.took?.ender_pearl > 0))) {
          throw new Error('pearl_trade_unconfirmed');
        }
        return;
      }
      case 'portal_frame':
        if (!isBodyClear(await read(candidate.pos))) throw new Error('portal_site_changed');
        await actions.call('place', { ...xyz(candidate.pos), item: 'obsidian' });
        if ((await read(candidate.pos))?.name !== 'obsidian') throw new Error('portal_frame_unconfirmed');
        return;
      case 'light_portal':
        return actions.call('interact', { ...xyz(candidate.pos), item: 'flint_and_steel' });
      case 'cast_support':
        if (!isBodyClear(await read(candidate.pos))) throw new Error('portal_site_changed');
        await actions.call('place', { ...xyz(candidate.pos), item: candidate.material });
        if ((await read(candidate.pos))?.name === candidate.material) {
          cast.placed.push({ pos: candidate.pos, material: candidate.material });
        }
        return;
      case 'cast_lava':
        if (!isBodyClear(await read(candidate.pos))) throw new Error('portal_site_changed');
        await liquidAction(candidate.pos, 'lava_bucket', 'lava');
        cast.phase = 'water';
        return;
      case 'cast_water':
        await liquidAction(candidate.pos, 'water_bucket', 'water');
        cast.phase = 'recover_water';
        return;
      case 'cast_recover': {
        if ((await read(cast.pos))?.name !== 'obsidian') throw new Error('portal_obsidian_unconfirmed');
        const receipt = await actions.call('interact', { ...xyz(candidate.pos), item: 'bucket' });
        if (!receipt?.gained?.water_bucket) throw new Error('portal_water_recovery_unconfirmed');
        cast.phase = 'cleanup';
        return;
      }
      case 'cast_remove':
        if ((await read(candidate.pos))?.name === candidate.material) {
          await actions.call('dig', { ...xyz(candidate.pos), collect: true });
        }
        cast.placed.pop();
        return;
      case 'insert_eye':
        await actions.call('interact', { ...xyz(candidate.pos), item: 'ender_eye' });
        if (![true, 'true'].includes((await read(candidate.pos))?.properties?.eye)) {
          throw new Error('portal_eye_unconfirmed');
        }
        return;
      case 'fill_bucket': {
        const block = await read(candidate.pos);
        if (!(isWaterCell(block) || block?.name === 'lava')) throw new Error('liquid_source_changed');
        if (block?.name === 'lava' && Number(block.properties?.level ?? 0) !== 0) {
          throw new Error('liquid_source_changed');
        }
        const receipt = await actions.call('interact', { ...xyz(candidate.pos), item: 'bucket' });
        if (!receipt?.gained?.[candidate.item]) throw new Error('bucket_fill_unconfirmed');
        return;
      }
      case 'cast_obsidian': {
        const { lavaPos, waterPos } = candidate;
        const [source, at, below] = await Promise.all([read(lavaPos), read(waterPos),
          read([waterPos[0], waterPos[1] - 1, waterPos[2]])]);
        if (source?.name !== 'lava' || Number(source.properties?.level ?? 0) !== 0) {
          throw new Error('lava_source_changed');
        }
        if (!isBodyClear(at) || standSurface(below) !== 1) throw new Error('cast_site_changed');
        const receipt = await actions.call('interact', { ...xyz(waterPos), item: 'water_bucket' });
        const target = Array.isArray(receipt?.target) ? receipt.target.map(Number) : null;
        const actualWaterPos = target?.length === 3 && target.every(Number.isFinite)
          ? [Math.floor(target[0]), Math.round(target[1]), Math.floor(target[2])] : waterPos;
        const converted = (await read(lavaPos))?.name === 'obsidian';
        let recovered = false;
        for (let attempt = 0; attempt < 2 && !recovered; attempt++) {
          const pond = await read(actualWaterPos);
          if (!isWaterCell(pond)) break;
          const collect = await actions.call('interact', { ...xyz(actualWaterPos), item: 'bucket' })
            .catch(() => null);
          recovered = Boolean(collect?.gained?.water_bucket)
            || !isWaterCell(await read(actualWaterPos).catch(() => null));
        }
        if (!recovered) {
          castBlocked.set(lavaPos.join(','), now() + 300000);
          trace('cast_water_recovery_failed', { lavaPos, actualWaterPos });
        }
        if (!converted) {
          castBlocked.set(lavaPos.join(','), now() + 300000);
          trace('obsidian_cast_unconfirmed', { lavaPos, waterPos, actualWaterPos });
          throw new Error('obsidian_cast_unconfirmed');
        }
        ledger.progress();
        return;
      }
      case 'throw_eye': {
        const pos = world.status.pos;
        const receipt = await actions.call('use_item', { item: 'ender_eye' }, { timeoutMs: 3500 });
        const vector = receipt?.projectile === 'eye_of_ender' && receipt.eye_vector;
        if (!vector || !Math.hypot(...vector)) throw new Error('eye_bearing_unavailable');
        const measurement = { pos, vector };
        eye = { ...measurement, estimate: eye && !same(eye.pos, pos) ? intersectEyeBearings(eye, measurement) : null };
        return;
      }
      case 'eye_bearing':
      case 'pearl_shelter':
        ledger.progress();
        return;
      case 'pearl_shelter_place':
        if (!isBodyClear(await read(candidate.pos))) throw new Error('pearl_shelter_site_changed');
        await actions.call('place', { ...xyz(candidate.pos), item: candidate.material });
        if ((await read(candidate.pos))?.name !== candidate.material) throw new Error('pearl_shelter_block_unconfirmed');
        ledger.progress();
        return;
    }
  }

  function needs(goal) {
    if (goal.item === 'ender_pearl' && goal.method === 'hunt' && needsShelterBlocks && !buildingMaterial(world)) {
      return ['cobblestone:4'];
    }
    if (goal.dimension === 'the_end' && missingEndEyes > (world.inventory.ender_eye ?? 0)) {
      return [`ender_eye:${missingEndEyes}`];
    }
    return needsRepairStock && !world.inventory.obsidian
      && portalBranch === `${world.status.dimension}:${goal.dimension}:repair` && goal.method === 'explore'
      ? ['obsidian:1'] : [];
  }

  return { next, execute, needs };
}
