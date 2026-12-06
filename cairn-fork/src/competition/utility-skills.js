// HTTP utility skills. All actions cross the runtime checkpoint boundary;
// read-only observations never use the raw CompetitionClient.
import { classifyConsumable } from '../reactive/consumable_policy.js';
import { fuelTicksForItem } from '../state/materials.js';

export const UTILITY_SKILLS = Object.freeze([
  'deposit', 'consume', 'smelt', 'flee', 'fish_until', 'fish_and_deposit',
]);

const CONTAINERS = ['chest', 'trapped_chest', 'barrel', 'shulker_box',
  ...['white', 'orange', 'magenta', 'light_blue', 'yellow', 'lime', 'pink', 'gray',
    'light_gray', 'cyan', 'purple', 'blue', 'brown', 'green', 'red', 'black'].map(c => `${c}_shulker_box`)];
const FURNACES = ['furnace', 'blast_furnace', 'smoker'];
const AIR = new Set(['air', 'cave_air', 'void_air']);
const HOSTILES = ['zombie', 'skeleton', 'creeper', 'spider', 'cave_spider', 'enderman',
  'witch', 'pillager', 'vindicator', 'evoker', 'ravager', 'husk', 'stray', 'drowned',
  'phantom', 'piglin', 'piglin_brute', 'magma_cube', 'slime', 'blaze', 'guardian',
  'elder_guardian', 'silverfish', 'endermite', 'wither_skeleton', 'wither', 'ghast',
  'hoglin', 'zoglin', 'warden', 'breeze', 'bogged', 'creaking'];

function failure(code, details) {
  return Object.assign(new Error(code), { code, ...(details ? { details } : {}) });
}

function positive(value, fallback, integer = false) {
  const n = value ?? fallback;
  if (!Number.isFinite(n) || n <= 0 || (integer && !Number.isSafeInteger(n))) throw failure('bad_args');
  return n;
}

function position(value) {
  const p = Array.isArray(value) ? { x: value[0], y: value[1], z: value[2] } : value;
  if (!p || !['x', 'y', 'z'].every(k => Number.isFinite(p[k]))) throw failure('bad_position');
  return { x: p.x, y: p.y, z: p.z };
}

const xyz = p => [p.x, p.y, p.z];
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const horizontal = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
const total = counts => Object.values(counts).reduce((a, b) => a + b, 0);
const count = (counts, name) => counts[name] || 0;

function item(ctx, name) {
  const registry = ctx.registry?.itemsByName;
  const found = registry instanceof Map ? registry.get(name)
    : registry && Object.hasOwn(registry, name) ? registry[name] : null;
  if (typeof name !== 'string' || !found) throw failure('unknown_item', { item: name });
  return found;
}

function grouped(items) {
  if (!Array.isArray(items)) throw failure('invalid_observation');
  const counts = {};
  for (const it of items) {
    if (!it?.name || !Number.isSafeInteger(it.count) || it.count < 1) throw failure('invalid_observation');
    counts[it.name] = (counts[it.name] || 0) + it.count;
  }
  return counts;
}

function section(view, name) {
  return grouped(view?.sections?.[name]);
}

function gains(before, after) {
  return Object.fromEntries(Object.entries(after).filter(([n, c]) => c > count(before, n))
    .map(([n, c]) => [n, c - count(before, n)]));
}

function merge(target, source) {
  for (const [n, c] of Object.entries(source)) target[n] = (target[n] || 0) + c;
}

function remaining(ctx, deadline = Infinity) {
  const ms = Math.min(ctx.remainingMs(), deadline - Date.now());
  if (!(ms > 0)) throw failure('skill_timeout');
  return ms;
}

// Window endpoints may pathfind for 60 seconds before opening a GUI. Do not
// inherit the client's shorter default request timeout for these actions.
async function windowCall(ctx, route, target, ops, deadline = Infinity) {
  return ctx.call(route, { target: { pos: xyz(target) }, ...(ops ? { ops } : {}) },
    { timeoutMs: Math.max(1, Math.min(75000, remaining(ctx, deadline))) });
}

async function nearest(ctx, types, radius) {
  const origin = position((await ctx.snapshot()).position);
  const result = await ctx.read('find_blocks', { types, radius: Math.min(64, positive(radius)), limit: 64 });
  return (result.blocks || []).map(b => ({ ...b, position: position(b.pos) }))
    .filter(b => distance(origin, b.position) <= radius)
    .sort((a, b) => distance(origin, a.position) - distance(origin, b.position))[0]?.position ?? null;
}

async function checkBlock(ctx, target, allowed, code) {
  await ctx.checkpoint();
  const block = await ctx.read('get_block', target);
  if (!allowed.includes(block.name)) throw failure(code, { position: target, block: block.name });
  return block;
}

async function deposit(ctx, p) {
  if (!Array.isArray(p.items) || p.items.length === 0) throw failure('bad_args');
  const initial = ctx.counts(await ctx.snapshot());
  const requested = {};
  // Resolve omitted quantities once, before any transfer. Duplicate names
  // cannot accidentally turn "all" into a second transfer of the same stock.
  for (const want of p.items) {
    item(ctx, want?.name);
    if (Object.hasOwn(requested, want.name)) throw failure('duplicate_item');
    requested[want.name] = want.count === undefined ? count(initial, want.name) : positive(want.count, 1, true);
    if (requested[want.name] > count(initial, want.name)) throw failure('missing_item', { item: want.name });
  }
  if (total(requested) === 0) throw failure('deposit_empty');
  const radius = positive(p.maxDistance, 32);
  const explicit = ctx.state.depositTarget;
  const target = explicit ? position(explicit) : await nearest(ctx, CONTAINERS, radius);
  if (!target) throw failure('container_not_found');
  await checkBlock(ctx, target, CONTAINERS, 'container_missing');
  // window/view and window/act both move to this exact locked position.
  let view = await windowCall(ctx, 'window/view', target);
  const transferred = [];
  for (const [name, wanted] of Object.entries(requested)) {
    let left = wanted;
    while (left > 0) {
      await ctx.checkpoint();
      const before = ctx.counts(await ctx.snapshot());
      if (count(before, name) < left) throw failure('missing_item', { item: name, transferred });
      const contents = section(view, 'container');
      // Chunking also bounds a single action on containers with many slots.
      const n = Math.min(left, item(ctx, name).stackSize || 64);
      const result = await windowCall(ctx, 'window/act', target, [{ op: 'put', item: name, count: n, to: 'container' }]);
      const after = ctx.counts(await ctx.snapshot());
      view = await windowCall(ctx, 'window/view', target);
      const lost = count(before, name) - count(after, name);
      const stored = count(section(view, 'container'), name) - count(contents, name);
      const acknowledged = result.done?.[0]?.count;
      if (!(lost > 0 && lost <= n && stored === lost && acknowledged === lost)) {
        throw failure('deposit_unverified', { item: name, wanted: n, lost, stored, transferred });
      }
      transferred.push({ name, count: lost });
      left -= lost;
    }
  }
  return { lockedChestPos: target, transferred, depositedCounts: grouped(transferred) };
}

function effects(snapshot) {
  return snapshot.activeEffects || snapshot.effects || [];
}

function effectPresent(snapshot, name, level = 1) {
  return effects(snapshot).some(e => String(e.name || e.effect || '').replace(/^minecraft:/, '') === name
    && (e.level ?? ((e.amplifier ?? 0) + 1)) >= level);
}

async function consume(ctx, p) {
  item(ctx, p.item);
  await ctx.checkpoint();
  const before = await ctx.snapshot();
  const candidates = before.inventory.filter(i => i.name === p.item);
  if (!candidates.length) throw failure('missing_item');
  const kind = classifyConsumable(candidates[0]);
  if (p.item === 'potion') {
    if (p.allowPotions !== true) throw failure('potion_opt_in_required');
    // use_item only chooses by name. Even when the desired variant is held,
    // inventory order can change on equip, so never assume a slot selection.
    const variants = new Set(candidates.map(i => i.potion));
    if (variants.size !== 1 || !candidates[0].potion) throw failure('ambiguous_potion');
    if (!kind.effect || (p.effect && p.effect !== kind.effect) || kind.level < (p.minLevel ?? 1)) {
      throw failure('potion_no_match');
    }
  } else {
    if (p.effect !== undefined || p.minLevel !== undefined) throw failure('effect_requires_potion');
    if (kind.kind === 'enchanted_golden_apple' && p.allowEnchantedGoldenApples !== true) {
      throw failure('enchanted_apple_opt_in_required');
    }
    if (!['food', 'golden_apple', 'enchanted_golden_apple'].includes(kind.kind)) throw failure('unsupported_consumable');
    if (kind.kind === 'food' && before.food >= 20) throw failure('not_hungry');
  }
  const countsBefore = ctx.counts(before);
  const result = await ctx.call('use_item', { item: p.item, timeout: 8000 },
    { timeoutMs: Math.max(1, Math.min(13000, remaining(ctx))) });
  let after;
  const deadline = Date.now() + Math.min(3000, remaining(ctx));
  do {
    await ctx.checkpoint();
    after = await ctx.snapshot();
    const decremented = count(countsBefore, p.item) - count(ctx.counts(after), p.item) === 1;
    const effective = kind.kind === 'food'
      ? after.food > before.food || after.saturation > before.saturation || after.health > before.health
      : kind.kind === 'potion'
        ? kind.effect === 'instant_health' ? after.health > before.health : effectPresent(after, kind.effect, kind.level)
        : effectPresent(after, 'regeneration') && effectPresent(after, 'absorption');
    if (decremented && effective && result.used?.name === p.item && result.used.count === 1) {
      return { consumed: p.item, count: 1, ...(kind.effect ? { effect: kind.effect, level: kind.level } : {}),
        foodBefore: before.food, food: after.food, healthBefore: before.health, health: after.health,
        effects: effects(after) };
    }
    if (Date.now() >= deadline) break;
    await ctx.sleep(Math.min(150, remaining(ctx, deadline)));
  } while (Date.now() < deadline);
  throw failure('consume_unverified', { item: p.item, foodBefore: before.food, food: after?.food });
}

function chooseFuel(ctx, p, counts, maxBatchSize) {
  const options = Object.entries(counts).filter(([name]) => !p.fuel || name === p.fuel)
    .map(([name, available]) => {
      const ticks = fuelTicksForItem(name);
      // Weak fuels such as sticks need smaller input batches so their fuel
      // requirement fits one slot; they remain usable for arbitrarily many batches.
      const batchSize = Math.min(maxBatchSize, Math.floor(ticks * (item(ctx, name).stackSize || 64) / 200));
      const batches = batchSize > 0 ? Math.floor(p.count / batchSize) : 0;
      const tail = batchSize > 0 ? p.count % batchSize : 0;
      const needed = ticks > 0 && batchSize > 0
        ? batches * Math.ceil(batchSize * 200 / ticks) + Math.ceil(tail * 200 / ticks) : Infinity;
      return { name, ticks, needed, batchSize, available: available - (name === p.input ? p.count : 0) };
    })
    .filter(f => f.ticks > 0 && f.needed <= f.available
      && !/^(crimson|warped)_/.test(f.name))
    .sort((a, b) => a.needed * a.ticks - b.needed * b.ticks || a.needed - b.needed || a.name.localeCompare(b.name));
  if (!options.length) throw failure('missing_fuel', { fuel: p.fuel ?? null });
  return options[0];
}

async function smelt(ctx, p) {
  const inputItem = item(ctx, p.input);
  item(ctx, p.output);
  if (p.fuel) item(ctx, p.fuel);
  const wanted = positive(p.count, 1, true);
  if (p.input === p.output) throw failure('bad_args');
  const initial = ctx.counts(await ctx.snapshot());
  if (count(initial, p.input) < wanted) throw failure('missing_input');
  const maxBatchSize = Math.min(wanted, inputItem.stackSize || 64, item(ctx, p.output).stackSize || 64);
  const fuel = chooseFuel(ctx, { ...p, count: wanted }, initial, maxBatchSize);
  const batchSize = fuel.batchSize;
  let target = p.furnace ? position(p.furnace) : await nearest(ctx, FURNACES, positive(p.maxDistance, 16));
  if (!target && count(initial, 'furnace') > 0) {
    const placed = await ctx.run('place_workstation', { workstation: 'furnace', action: 'place' });
    // Prefer the actual returned placement; never guess a placement coordinate.
    const pos = placed?.placedAt ?? placed?.placedPosition ?? placed?.placedPos ?? placed?.pos ?? placed?.position;
    target = pos ? position(pos) : await nearest(ctx, ['furnace'], positive(p.maxDistance, 16));
  }
  if (!target) throw failure('furnace_not_found');
  const block = await checkBlock(ctx, target, FURNACES, 'furnace_missing');
  let view = await windowCall(ctx, 'window/view', target);
  if (!FURNACES.includes(view.window)) throw failure('wrong_window');
  // A fresh invocation cannot claim someone else's inputs, fuel or output.
  if (total(section(view, 'input')) || total(section(view, 'output')) || total(section(view, 'fuel')) || view.info?.burning) {
    throw failure('furnace_busy', { position: target });
  }
  const timeout = positive(p.waitTimeoutMs, Math.max(90000, wanted * (block.name === 'furnace' ? 12000 : 6000) + 15000), true);
  const deadline = Date.now() + Math.min(timeout, remaining(ctx));
  let inputLoaded = 0;
  let fuelLoaded = 0;
  let outputTaken = 0;
  try {
    while (outputTaken < wanted) {
      await ctx.checkpoint();
      remaining(ctx, deadline);
      const n = Math.min(batchSize, wanted - inputLoaded);
      const fuelNeeded = Math.max(0, Math.ceil(n * 200 / fuel.ticks) - count(section(view, 'fuel'), fuel.name));
      if (fuelNeeded && fuel.name === 'lava_bucket' && count(section(view, 'fuel'), 'bucket')) {
        // This bucket was created by our own fuel: the furnace was empty at
        // entry. Clear and verify it before loading the next batch's lava.
        const bucketsBefore = count(ctx.counts(await ctx.snapshot()), 'bucket');
        const cleared = await windowCall(ctx, 'window/act', target,
          [{ op: 'take', from: 'fuel', item: 'bucket', count: 1 }], deadline);
        if (count(ctx.counts(await ctx.snapshot()), 'bucket') !== bucketsBefore + 1
          || cleared.done?.[0]?.took?.bucket !== 1) throw failure('smelt_fuel_unverified');
        view = cleared.window;
      }
      const before = ctx.counts(await ctx.snapshot());
      const neededInput = n + (p.input === fuel.name ? fuelNeeded : 0);
      if (count(before, p.input) < neededInput || count(before, fuel.name) < fuelNeeded) throw failure('missing_item');
      const ops = [{ op: 'put', item: p.input, count: n, to: 'input' }];
      if (fuelNeeded) ops.push({ op: 'put', item: fuel.name, count: fuelNeeded, to: 'fuel' });
      const result = await windowCall(ctx, 'window/act', target, ops, deadline);
      const after = ctx.counts(await ctx.snapshot());
      if (result.done?.[0]?.count !== n || (fuelNeeded && result.done?.[1]?.count !== fuelNeeded)
        || count(before, p.input) - count(after, p.input) !== neededInput
        || (p.input !== fuel.name && count(before, fuel.name) - count(after, fuel.name) !== fuelNeeded)) {
        throw failure('smelt_load_unverified');
      }
      inputLoaded += n;
      fuelLoaded += fuelNeeded;
      const batchGoal = inputLoaded;
      while (outputTaken < batchGoal) {
        await ctx.checkpoint();
        remaining(ctx, deadline);
        view = await windowCall(ctx, 'window/view', target, undefined, deadline);
        const inputs = section(view, 'input');
        const outputs = section(view, 'output');
        const fuels = section(view, 'fuel');
        if (Object.keys(inputs).some(name => name !== p.input) || Object.keys(outputs).some(name => name !== p.output)
          || Object.keys(fuels).some(name => name !== fuel.name && !(fuel.name === 'lava_bucket' && name === 'bucket'))
          || total(inputs) + total(outputs) + outputTaken !== inputLoaded) throw failure('furnace_changed');
        const ready = count(outputs, p.output);
        if (ready > 0) {
          const beforeTake = ctx.counts(await ctx.snapshot());
          // Furnace output take removes the whole stack, even with count:1.
          // The empty initial output and conservation check establish ownership.
          const taken = await windowCall(ctx, 'window/act', target,
            [{ op: 'take', from: 'output', item: p.output, count: ready }], deadline);
          const afterTake = ctx.counts(await ctx.snapshot());
          const delta = count(afterTake, p.output) - count(beforeTake, p.output);
          const reported = taken.done?.[0]?.took?.[p.output];
          if (delta !== reported || delta < ready || outputTaken + delta > inputLoaded) throw failure('smelt_take_unverified');
          outputTaken += delta;
          view = taken.window;
        } else {
          await ctx.sleep(Math.min(500, remaining(ctx, deadline)));
        }
      }
    }
    view = await windowCall(ctx, 'window/view', target, undefined, deadline);
    const final = ctx.counts(await ctx.snapshot());
    if (count(final, p.output) - count(initial, p.output) + (fuel.name === p.output ? fuelLoaded : 0) !== wanted
      || total(section(view, 'input')) || total(section(view, 'output'))) throw failure('smelt_unverified');
    return { lockedFurnacePos: target, input: p.input, output: p.output, inputLoaded,
      fuelName: fuel.name, fuelLoaded, outputTaken };
  } catch (err) {
    err.details = { ...err.details, lockedFurnacePos: target, inputLoaded, fuelLoaded, outputTaken };
    throw err;
  }
}

async function flee(ctx, p) {
  await ctx.checkpoint();
  const before = await ctx.snapshot();
  const origin = position(before.position);
  let source;
  let entityId;
  if (p.from === 'nearest_hostile') {
    const result = await ctx.read('get_entities', { radius: 64, types: ['hostile', ...HOSTILES] });
    const hostile = (result.entities || []).filter(e => e.type === 'hostile' || HOSTILES.includes(e.name))
      .sort((a, b) => distance(origin, position(a.pos)) - distance(origin, position(b.pos)))[0];
    if (!hostile) return { noOp: true, reason: 'no_hostile_in_view', position: origin };
    source = position(hostile.pos);
    entityId = hostile.id;
  } else source = position(p.from);
  const travel = positive(p.distance, 16);
  const separation = horizontal(origin, source);
  const dx = separation > 0 ? (origin.x - source.x) / separation : 1;
  const dz = separation > 0 ? (origin.z - source.z) / separation : 0;
  const target = { x: origin.x + dx * travel, y: origin.y, z: origin.z + dz * travel };
  const timeout = Math.max(1, Math.min(60000, remaining(ctx) - 2000));
  // Do not recurse into goto: the active flee checkpoint grants survival
  // authority while the ordinary movement subskill would reject the danger.
  await ctx.call('move_to', { ...target, range: Math.min(1, travel / 4), timeout, stop_on: ['death'] },
    { timeoutMs: Math.max(1, Math.min(timeout + 5000, remaining(ctx))) });
  const after = await ctx.snapshot();
  const end = position(after.position);
  const finalDistance = horizontal(end, source);
  if (before.position.dimension !== after.position.dimension || finalDistance < separation + travel - Math.min(1.25, travel / 2)
    || distance(end, origin) < travel / 2) throw failure('flee_unverified');
  let currentDistance = finalDistance;
  if (entityId !== undefined) {
    const entities = await ctx.read('get_entities', { radius: 96 });
    const tracked = entities.entities?.find(e => e.id === entityId);
    if (tracked) currentDistance = horizontal(end, position(tracked.pos));
    if (currentDistance <= separation) throw failure('hostile_still_near');
  }
  await ctx.checkpoint();
  return { from: source, target, position: end, initialDistance: separation, finalDistance, currentDistance,
    ...(entityId === undefined ? {} : { entityId }) };
}

async function fishingWater(ctx, snapshot) {
  const me = position(snapshot.position);
  if (snapshot.hazardFlags?.inWater || snapshot.hazardFlags?.falling || snapshot.hazardFlags?.oxygenLow) {
    throw failure('unsafe_fishing_stand');
  }
  const result = await ctx.read('find_blocks', { types: ['water'], radius: 8, limit: 64 });
  const candidates = (result.blocks || []).map(b => position(b.pos))
    .filter(b => horizontal(me, { x: b.x + 0.5, z: b.z + 0.5 }) >= 1.5 && b.y <= me.y && b.y >= me.y - 3)
    .sort((a, b) => Math.abs(horizontal(a, me) - 3) - Math.abs(horizontal(b, me) - 3));
  for (const water of candidates) {
    await ctx.checkpoint();
    const above = await ctx.read('get_block', { x: water.x, y: water.y + 1, z: water.z });
    if (!AIR.has(above.name)) continue;
    const headroom = await ctx.read('get_block', { x: water.x, y: water.y + 2, z: water.z });
    if (!AIR.has(headroom.name)) continue;
    // Bias toward open water, as in the original skill, rather than the bank.
    const mag = Math.hypot(water.x + 0.5 - me.x, water.z + 0.5 - me.z) || 1;
    const aim = { x: water.x + 0.5 + (water.x + 0.5 - me.x) / mag * 0.32,
      y: water.y + 1.05, z: water.z + 0.5 + (water.z + 0.5 - me.z) / mag * 0.32 };
    const eye = { x: me.x, y: me.y + 1.62, z: me.z };
    const steps = Math.ceil(distance(eye, aim) * 2);
    const seen = new Set();
    let clear = true;
    for (let i = 1; i <= steps; i++) {
      const point = Object.fromEntries(['x', 'y', 'z'].map(k => [k, Math.floor(eye[k] + (aim[k] - eye[k]) * i / steps)]));
      const key = xyz(point).join(',');
      if (seen.has(key)) continue;
      seen.add(key);
      await ctx.checkpoint();
      if (!AIR.has((await ctx.read('get_block', point)).name)) { clear = false; break; }
    }
    if (clear) return aim;
  }
  throw failure('fishing_water_not_found');
}

async function fishUntil(ctx, p) {
  if ((p.catches === undefined) === (p.durationMs === undefined)) throw failure('bad_args');
  const goal = p.catches === undefined ? Infinity : positive(p.catches, 1, true);
  const duration = p.durationMs === undefined ? Infinity : positive(p.durationMs, 1, true);
  const attemptTimeout = positive(p.attemptTimeoutMs, 45000, true);
  const pickupTimeout = positive(p.pickupTimeoutMs, 8000, true);
  // The HTTP fishing action owns bobber detection and exposes no per-tick
  // water-safety hook. These raw-bot controls cannot be configured over HTTP.
  if (p.bobberSpawnTimeoutMs !== undefined || p.waterSafetyPollMs !== undefined) {
    throw failure('unsupported_fishing_option', { options: ['bobberSpawnTimeoutMs', 'waterSafetyPollMs'] });
  }
  const maxAttempts = positive(p.maxAttempts,
    Number.isFinite(goal) ? goal * 3 : Math.ceil(duration / Math.min(attemptTimeout, 60000)) + 1, true);
  item(ctx, 'fishing_rod');
  const started = Date.now();
  const deadline = started + Math.min(duration, remaining(ctx));
  const state = { attempts: 0, catches: 0, caughtCounts: {} };
  let lastFailure;
  try {
    while (state.attempts < maxAttempts && state.catches < goal && Date.now() < deadline) {
      await ctx.checkpoint();
      const beforeSnapshot = await ctx.snapshot();
      const before = ctx.counts(beforeSnapshot);
      if (!count(before, 'fishing_rod')) throw failure('missing_rod');
      const aim = await fishingWater(ctx, beforeSnapshot);
      // Server clamps fishing waits to 5..60 seconds and reels for another
      // 2.7 seconds. Reserve transport/cleanup time instead of aborting a cast.
      const available = remaining(ctx, deadline);
      if (available < 9000) break;
      const serverTimeout = Math.min(60000, Math.max(5000, attemptTimeout), available - 4000);
      state.attempts++;
      let result;
      let timedOut = false;
      try {
        result = await ctx.call('use_item', { item: 'fishing_rod', target: aim, timeout: serverTimeout },
          { timeoutMs: Math.min(serverTimeout + 4000, remaining(ctx)) });
      } catch (err) {
        // Never retry transport timeouts: the server could still be fishing.
        if (err.code !== 'timeout') throw err;
        timedOut = true;
        lastFailure = err.code;
      }
      const pickupDeadline = Math.min(deadline, Date.now() + pickupTimeout);
      let delta = {};
      do {
        await ctx.checkpoint();
        delta = gains(before, ctx.counts(await ctx.snapshot()));
        if (total(delta) > 0 || timedOut || Date.now() >= pickupDeadline) break;
        await ctx.sleep(Math.min(200, remaining(ctx, pickupDeadline)));
      } while (Date.now() < pickupDeadline);
      if (total(delta) > 0) {
        if (result && (!result.caught || !(total(result.caught) > 0)
          || Object.entries(result.caught).some(([n, c]) => !(c > 0) || count(delta, n) < c))) {
          throw failure('fishing_catch_unverified');
        }
        state.catches++;
        merge(state.caughtCounts, delta);
      } else {
        lastFailure = timedOut ? 'timeout' : 'fishing_no_inventory_gain';
        // Prevent an empty/instant API response from spinning through a mission.
        if (!timedOut) await ctx.sleep(Math.min(250, remaining(ctx)));
      }
    }
    if (state.catches === 0 || (Number.isFinite(goal) && state.catches < goal)) {
      throw failure('fishing_incomplete', { ...state, lastFailure });
    }
    return { ...state, elapsedMs: Date.now() - started };
  } catch (err) {
    err.details = { ...err.details, ...state, elapsedMs: Date.now() - started };
    throw err;
  }
}

async function fishAndDeposit(ctx, p) {
  const target = position(p.depositChest);
  // Fail before fishing if the exact requested chest has gone away.
  await checkBlock(ctx, target, ['chest', 'trapped_chest'], 'deposit_chest_missing');
  const { depositChest, depositRod, depositMaxDistance, ...fishParams } = p;
  let fishResult;
  let partialFailure;
  try {
    fishResult = await ctx.run('fish_until', fishParams);
  } catch (err) {
    // Preserve useful catches on ordinary fishing failure, including a rod
    // breaking after a partial catch. Interruption, transport and guard errors
    // propagate immediately, without a new movement/action.
    const recoverable = ['fishing_incomplete', 'missing_rod', 'fishing_water_not_found', 'cannot_use'];
    if (!recoverable.includes(err.code) || !total(err.details?.caughtCounts || {})) throw err;
    fishResult = err.details;
    partialFailure = err;
  }
  const caughtCounts = fishResult.caughtCounts || {};
  if (!total(caughtCounts)) throw failure('fishing_incomplete');
  const requests = Object.entries(caughtCounts).map(([name, n]) => ({ name, count: n }));
  if (depositRod === true) {
    const rod = requests.find(r => r.name === 'fishing_rod');
    if (rod) rod.count++;
    else requests.push({ name: 'fishing_rod', count: 1 });
  }
  const hadTarget = Object.hasOwn(ctx.state, 'depositTarget');
  const savedTarget = ctx.state.depositTarget;
  let deposited;
  try {
    ctx.state.depositTarget = target;
    deposited = await ctx.run('deposit', { items: requests, maxDistance: depositMaxDistance ?? 32 });
    const actualTarget = position(deposited?.lockedChestPos);
    if (distance(actualTarget, target) !== 0 || requests.some(r => count(deposited.depositedCounts || {}, r.name) !== r.count)) {
      throw failure('fishing_deposit_unverified');
    }
  } catch (err) {
    const original = partialFailure || err;
    original.details = { ...original.details, caughtCounts, fishResult, depositChest: target,
      ...(partialFailure ? { depositFailure: { code: err.code, details: err.details } } : {}) };
    throw original;
  } finally {
    if (hadTarget) ctx.state.depositTarget = savedTarget;
    else delete ctx.state.depositTarget;
  }
  if (partialFailure) {
    partialFailure.details = { ...partialFailure.details, depositedCounts: deposited.depositedCounts, depositChest };
    throw partialFailure;
  }
  return { caughtCounts, depositedCounts: deposited.depositedCounts, fishResult,
    depositResult: deposited, depositChest: target };
}

export async function runUtilitySkill(ctx, skill, params = {}) {
  await ctx.checkpoint();
  remaining(ctx);
  switch (skill) {
    case 'deposit': return deposit(ctx, params);
    case 'consume': return consume(ctx, params);
    case 'smelt': return smelt(ctx, params);
    case 'flee': return flee(ctx, params);
    case 'fish_until': return fishUntil(ctx, params);
    case 'fish_and_deposit': return fishAndDeposit(ctx, params);
    default: throw failure('unsupported_skill');
  }
}
