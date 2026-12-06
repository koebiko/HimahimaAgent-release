import { getRuleMetadata } from '../../../cairn-fork/src/competition/achievement-catalog/index.js';
const ANY_BED = '^[a-z_]+_bed$';
const ARROW = '^(arrow|spectral_arrow)$';

// Vanilla scoring milestones, in the order the underground diamond route reaches them.
export const ADVANCEMENT_MILESTONES = Object.freeze({
  ironPickaxeMs: 'minecraft:story/iron_tools',
  ironBootsMs: 'minecraft:story/obtain_armor',
  firstDiamondMs: 'minecraft:story/mine_diamond',
  diamondBootsMs: 'minecraft:story/shiny_gear',
  lavaBucketMs: 'minecraft:story/lava_bucket',
  obsidianMs: 'minecraft:story/form_obsidian',
});

// Vanilla advancement score for one run: drop advancements the world already had at t=0, keep
// the first observation of each id inside the budget, then sum the rules-metadata points.
export function advancementScore({ initial = [], observed = [], budgetMs = Infinity, lookupRule = getRuleMetadata } = {}) {
  const initialSet = new Set(initial);
  const first = new Map();
  for (const entry of [...observed].sort((left, right) => left.atMs - right.atMs)) {
    if (!entry?.id || initialSet.has(entry.id) || first.has(entry.id)) continue;
    if (!Number.isFinite(entry.atMs) || entry.atMs < 0 || entry.atMs > budgetMs) continue;
    first.set(entry.id, entry.atMs);
  }
  let rawScore = 0;
  const difficultyCounts = {};
  const earned = [];
  for (const [id, atMs] of first) {
    const rule = lookupRule(id);
    if (!rule || !Number.isFinite(rule.points) || rule.points <= 0) continue;
    rawScore += rule.points;
    difficultyCounts[rule.difficulty] = (difficultyCounts[rule.difficulty] ?? 0) + 1;
    earned.push({ id, points: rule.points, difficulty: rule.difficulty,
      classification: rule.classification ?? null, atMs });
  }
  earned.sort((left, right) => left.atMs - right.atMs || left.id.localeCompare(right.id));
  const milestones = Object.fromEntries(Object.entries(ADVANCEMENT_MILESTONES)
    .map(([key, id]) => [key, first.has(id) ? first.get(id) : null]));
  return { rawScore, difficultyCounts, earned, milestones, observed: first.size };
}
const IRON_ARMOR = { head: 'iron_helmet', chest: 'iron_chestplate', legs: 'iron_leggings', feet: 'iron_boots' };

// Independent judging for the ten active tasks. The catalog may carry display metadata,
// but these rules are what turn server-authored evidence into a verdict. A task can opt
// into catalog-only judging with judging: 'task' when a reviewed module supplies a full
// allOf/steps tree itself.
export const TASK_JUDGING = {
  '15_three_skeletons': {
    inventory: {},
    allOf: [0, 1, 2].map(i => ({ key: `skeleton_${i}`, steps: [
      { kind: 'target_killed', target: `benchmark_target_${i}`, count: 1 },
    ] })),
  },
  '01_skeleton': {
    inventory: {},
    steps: [{
      anyOf: [
        { kind: 'target_killed', target: 'benchmark_target', count: 1 },
        { kind: 'advancement', advancementMatches: '/kill_skeleton/', count: 1 },
      ],
      count: 1,
    }],
  },
  '02_bed_and_beef': {
    inventory: { cooked_beef: 8 },
    inventoryAny: [{ itemMatches: ANY_BED, count: 1, label: 'any_bed' }],
    allOf: [
      { key: 'bed', steps: [{ kind: 'crafted', itemMatches: ANY_BED, count: 1 }] },
      { key: 'beef', steps: [{ kind: 'furnace_output', item: 'cooked_beef', count: 8 }] },
    ],
    initialAbsent: ['cooked_beef', 'beef', ANY_BED, '^[a-z_]+_wool$', '^[a-z_]+_planks$',
      '^[a-z_]+_log$', '^[a-z_]+_stem$', 'stick', 'coal', 'charcoal', 'furnace', 'blast_furnace',
      'smoker', 'campfire', 'soul_campfire', 'crafting_table'],
  },
  '05_shield': {
    inventory: {},
    steps: [{
      anyOf: [
        { kind: 'shield_blocked', target: 'benchmark_target', count: 1 },
        { kind: 'shield_blocked', projectileMatches: ARROW, count: 1 },
      ],
      count: 1,
    }],
  },
  '06_phantom': {
    inventory: {},
    steps: [{
      anyOf: [
        { kind: 'target_killed', target: 'benchmark_target', entity: 'phantom', projectileMatches: ARROW, count: 1 },
        { kind: 'phantom_killed_by_arrow', target: 'benchmark_target', count: 1 },
        { kind: 'advancement', advancementMatches: '/phantom.*arrow|arrow.*phantom/', count: 1 },
      ],
      count: 1,
    }],
  },
  '07_iron_pickaxe': {
    inventory: { iron_pickaxe: 1 },
    steps: [{ kind: 'crafted', item: 'iron_pickaxe', count: 1 }],
  },
  '08_diamond': {
    inventory: { diamond: 1 },
    steps: [{
      kind: 'block_broken',
      blockMatches: '^(deepslate_)?diamond_ore$',
      gainedItem: 'diamond',
      gainedCount: 1,
      count: 1,
    }],
    initialAbsent: ['diamond'],
  },
  '09_cast_portal': {
    inventory: {},
    steps: [
      { kind: 'portal_frame', fields: { complete: true, material: 'obsidian', castFromRun: true }, count: 1 },
      { kind: 'portal_ignited', count: 1 },
      { kind: 'dimension', to: 'minecraft:the_nether', count: 1 },
    ],
    initialAbsent: ['obsidian', 'diamond_pickaxe'],
    incompleteOutcome: 'unverified',
  },
  '10_blaze_rods': {
    inventory: { blaze_rod: 8 },
    steps: [
      { kind: 'fortress_visited', count: 1 },
      { kind: 'pickup', item: 'blaze_rod', fields: { dropProvenance: true }, count: 8 },
    ],
    initialAbsent: ['blaze_rod', 'blaze_powder', 'potion', 'splash_potion', 'lingering_potion'],
  },
  '12_trade': {
    inventory: { leather_leggings: 1 },
    steps: [
      { kind: 'trade', item: 'emerald', paidItem: 'cod', count: 1 },
      { kind: 'trade', item: 'leather_leggings', count: 1 },
    ],
    tradeRevenue: { currency: 'emerald', sellItem: 'emerald', sellPaidItem: 'cod', buyItem: 'leather_leggings' },
    initialAbsent: ['emerald', 'leather_leggings'],
  },
  '13_workshop': {
    inventory: { iron_boots: 1 },
    steps: [
      { kind: 'furnace_output', item: 'iron_ingot', target: 'workshop_furnace', count: 4 },
      { kind: 'crafted', item: 'iron_boots', count: 1 },
    ],
  },
  underground_diamond: {
    inventory: { iron_pickaxe: 1, diamond_boots: 1, lava_bucket: 1, obsidian: 1 },
    allOf: [
      { key: 'iron_pickaxe', steps: [{ kind: 'crafted', item: 'iron_pickaxe', count: 1 }] },
      { key: 'diamonds', steps: [{ kind: 'block_broken', blockMatches: '^(deepslate_)?diamond_ore$',
        gainedItem: 'diamond', gainedCount: 1, count: 4 }] },
      { key: 'diamond_boots', steps: [{ kind: 'crafted', item: 'diamond_boots', count: 1 }] },
      { key: 'bucket', steps: [{ kind: 'crafted', item: 'bucket', count: 1 }] },
      { key: 'obsidian', steps: [{ kind: 'block_broken', blockMatches: '^obsidian$',
        gainedItem: 'obsidian', gainedCount: 1, count: 1 }] },
    ],
    initialAbsent: ['diamond', 'obsidian', 'diamond_boots', 'lava_bucket', 'water_bucket', 'bucket',
      'iron_pickaxe', 'raw_iron', 'iron_ingot', 'diamond_ore', 'deepslate_diamond_ore'],
  },
  diamond_pickaxe: {
    inventory: { diamond_pickaxe: 1 },
    allOf: [
      { key: 'iron_pickaxe', steps: [{ kind: 'crafted', item: 'iron_pickaxe', count: 1 }] },
      // Three separate ore digs, or the gateway craft of the pickaxe itself: a server-side craft
      // consumed three diamonds, and one dig event is routinely lost when the gateway reconnects.
      { key: 'diamonds', steps: [{ kind: 'alternative', count: 1, alternatives: [
        { kind: 'block_broken', blockMatches: '^(deepslate_)?diamond_ore$',
          gainedItem: 'diamond', gainedCount: 1, count: 3 },
        { kind: 'crafted', item: 'diamond_pickaxe', count: 1 },
      ] }] },
      { key: 'diamond_pickaxe', steps: [{ kind: 'crafted', item: 'diamond_pickaxe', count: 1 }] },
    ],
    initialAbsent: ['diamond', 'diamond_pickaxe', 'iron_pickaxe', 'raw_iron', 'iron_ingot',
      'diamond_ore', 'deepslate_diamond_ore'],
  },
};

// Kinds that only exist in the legacy live driver keep accepting source-less events.
const LEGACY_KINDS = new Set(['crafted', 'furnace_output', 'target_killed']);
const SOURCE_RULES = {
  crafted: new Set(['gateway_craft', 'gateway_window', 'server_world_readback', 'checkpoint_restore']),
  furnace_output: new Set(['gateway_window', 'server_world_readback']),
  target_killed: new Set(['server_advancement', 'server_scoreboard', 'server_world_readback']),
  shield_blocked: new Set(['server_scoreboard', 'server_advancement', 'server_world_readback']),
  phantom_killed_by_arrow: new Set(['server_advancement', 'server_world_readback']),
  block_broken: new Set(['gateway_dig', 'server_world_readback']),
  trade: new Set(['gateway_window', 'server_world_readback']),
  pickup: new Set(['gateway_events', 'server_world_readback']),
  fortress_visited: new Set(['server_world_readback', 'server_advancement']),
  advancement: new Set(['server_advancement']),
  portal_frame: new Set(['server_world_readback']),
  portal_ignited: new Set(['server_world_readback']),
  dimension_changed: new Set(['server_world_readback']),
  window_take: new Set(['gateway_window']),
  hurt: new Set(['gateway_events']),
  slept: new Set(['gateway_events']),
  death: new Set(['gateway_events']),
};

function pattern(value) {
  if (value instanceof RegExp) return value;
  const text = String(value ?? '');
  const slash = text.lastIndexOf('/');
  if (text.startsWith('/') && slash > 0) {
    try { return new RegExp(text.slice(1, slash)); } catch { return null; }
  }
  if (!text.startsWith('^') && text.includes('*')) {
    const escaped = text.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    try { return new RegExp(`^(?:${escaped})$`); } catch { return null; }
  }
  try { return new RegExp(`^(?:${text})$`); } catch { return null; }
}

function matches(value, expression) {
  if (expression === undefined) return true;
  if (typeof value !== 'string') return false;
  const regex = pattern(expression);
  return !!regex && regex.test(value);
}

function numberMap(value) {
  const result = {};
  if (Array.isArray(value)) {
    for (const entry of value) {
      const count = Number(entry?.count);
      if (typeof entry?.name === 'string' && Number.isFinite(count) && count > 0) {
        result[entry.name] = (result[entry.name] || 0) + count;
      }
    }
  } else if (value && typeof value === 'object') {
    for (const [name, count] of Object.entries(value)) {
      const parsed = Number(count);
      if (Number.isFinite(parsed) && parsed > 0) result[name] = parsed;
    }
  }
  return result;
}

function mergeInventory(base = {}, extra = {}) {
  const merged = {};
  for (const [item, count] of Object.entries(base)) merged[item] = Math.max(merged[item] || 0, count);
  for (const [item, count] of Object.entries(extra || {})) {
    if (Number.isFinite(count)) merged[item] = Math.max(merged[item] || 0, count);
  }
  return merged;
}

function resolveSpec(task) {
  const rule = TASK_JUDGING[task.id];
  if (!rule || task.judging === 'task' || task.judging === 'catalog') {
    return {
      inventory: task.inventory || {},
      inventoryAny: task.inventoryAny || [],
      steps: task.requires || [],
      allOf: task.allOf || null,
      anyOf: task.anyOf || null,
      tradeRevenue: task.tradeRevenue || null,
      initialAbsent: task.initialAbsent || [],
      declared: (Array.isArray(task.requires) && task.requires.length > 0) || !!(task.allOf || task.anyOf),
    };
  }
  const extraInventoryAny = (Array.isArray(task.inventoryAny) ? task.inventoryAny : [])
    .filter(entry => entry && (entry.item !== undefined || entry.itemMatches !== undefined || entry.pattern !== undefined));
  return {
    ...rule,
    inventory: mergeInventory(rule.inventory, task.inventory),
    inventoryAny: [...(rule.inventoryAny || []), ...extraInventoryAny],
    initialAbsent: [...(rule.initialAbsent || []), ...(Array.isArray(task.initialAbsent) ? task.initialAbsent : [])],
    declared: true,
  };
}

export function validateInitial(task, state, { external = false } = {}) {
  const reasons = [];
  if (external) {
    if (!state?.ready || !state.alive || !(state.health > 0)) reasons.push('initial_player_not_ready');
    if (!state?.counts || typeof state.counts !== 'object') reasons.push('initial_inventory_missing');
    return { ok: reasons.length === 0, reasons: [...new Set(reasons)] };
  }
  if (!state?.ready || !state.alive || state.health !== 20 || state.food !== 20) reasons.push('initial_player_not_ready');
  if (!state?.counts || typeof state.counts !== 'object') reasons.push('initial_inventory_missing');
  for (const item of task.targets || []) if ((state?.counts?.[item] || 0) > 0) reasons.push(`initial_target_present:${item}`);
  for (const expression of task.targetsAny || []) {
    for (const [item, count] of Object.entries(state?.counts || {})) {
      if (count > 0 && matches(item, expression)) reasons.push(`initial_target_present:${item}`);
    }
  }
  const spec = resolveSpec(task);
  for (const [item, count] of Object.entries(state?.counts || {})) {
    if (!(count > 0)) continue;
    if ((spec.initialAbsent || []).some(expression => matches(item, expression))) {
      reasons.push(`initial_target_present:${item}`);
    }
  }
  if (task.emptyStart && Object.values(state?.counts || {}).some(count => count > 0)) reasons.push('cold_start_not_empty');
  if ((state?.evidence || []).length > 0) reasons.push('initial_evidence_not_empty');
  return { ok: reasons.length === 0, reasons: [...new Set(reasons)] };
}

function sourceAllowed(event) {
  const allowed = SOURCE_RULES[event.kind];
  if (!allowed) return true;
  if (event.source === undefined || event.source === null) return LEGACY_KINDS.has(event.kind);
  return allowed.has(event.source);
}

function matchesEvent(event, requirement) {
  if (!event || typeof event.kind !== 'string') return false;
  if (Array.isArray(requirement.anyOf)) return requirement.anyOf.some(alternative => matchesEvent(event, alternative));
  if (requirement.kind && event.kind !== requirement.kind) return false;
  if (requirement.item !== undefined && event.item !== requirement.item) return false;
  if (!matches(event.item, requirement.itemMatches)) return false;
  if (requirement.block !== undefined && event.block !== requirement.block) return false;
  if (!matches(event.block, requirement.blockMatches)) return false;
  if (requirement.target !== undefined && event.target !== requirement.target) return false;
  if (requirement.entity !== undefined && event.entity !== requirement.entity) return false;
  if (!matches(event.entity, requirement.entityMatches)) return false;
  if (requirement.weapon !== undefined && event.weapon !== requirement.weapon) return false;
  if (requirement.projectile !== undefined && event.projectile !== requirement.projectile) return false;
  if (!matches(event.projectile, requirement.projectileMatches)) return false;
  if (requirement.advancement !== undefined && event.advancement !== requirement.advancement) return false;
  if (!matches(event.advancement, requirement.advancementMatches)) return false;
  if (requirement.to !== undefined && event.to !== requirement.to) return false;
  if (requirement.gainedItem) {
    const gained = numberMap(event.gained);
    if ((gained[requirement.gainedItem] || 0) < (requirement.gainedCount ?? 1)) return false;
  }
  if (requirement.paidItem) {
    const paid = numberMap(event.paid);
    if ((paid[requirement.paidItem] || 0) < (requirement.paidCount ?? 1)) return false;
  }
  for (const [key, value] of Object.entries(requirement.fields || {})) {
    if (event[key] !== value) return false;
  }
  return true;
}

function eventCount(event) {
  const count = Number(event?.count);
  return Number.isFinite(count) && count > 0 ? count : 1;
}

function evaluateSteps(steps, events, state, key, previousIndex = -1) {
  return (steps || []).map(requirement => {
    const required = requirement.count ?? 1;
    if (requirement.kind === 'dimension') {
      const met = !!requirement.to && state.dimension === requirement.to;
      return { ...requirement, group: key, observed: met ? 1 : 0, met };
    }
    if (requirement.kind === 'iron_expedition_returned') {
      const entrance = state.expeditionEntrance;
      const center = entrance?.pos?.map((coordinate, axis) => axis === 1 ? coordinate : coordinate + 0.5);
      const met = Boolean(center?.length === 3 && state.position?.length === 3 && state.status?.on_ground
        && state.dimension === 'minecraft:overworld' && state.status.dimension === entrance.dimension
        && Math.hypot(...center.map((coordinate, axis) => coordinate - state.position[axis])) <= 0.45
        && Object.entries(IRON_ARMOR).every(([slot, item]) => state.inventory?.armor?.[slot]?.name === item));
      return { ...requirement, group: key, observed: met ? 1 : 0, met };
    }
    if (requirement.kind === 'alternative') {
      // One milestone, several acceptable proofs: the stage is met when any alternative is.
      const alternatives = (requirement.alternatives ?? [])
        .map(alternative => evaluateSteps([alternative], events, state, key, previousIndex)[0]);
      const met = alternatives.some(alternative => alternative.met);
      return { ...requirement, group: key, observed: met ? required : 0, met, alternatives };
    }
    let observed = 0;
    let lastIndex = previousIndex;
    for (let index = previousIndex + 1; index < events.length; index++) {
      if (!matchesEvent(events[index], requirement)) continue;
      observed += eventCount(events[index]);
      lastIndex = index;
      if (observed >= required) break;
    }
    const met = observed >= required;
    if (met) previousIndex = lastIndex;
    return { ...requirement, group: key, observed, met };
  });
}

function evaluateInventory(spec, counts) {
  const items = Object.entries(spec.inventory || {}).map(([item, required]) => {
    const observed = counts[item] || 0;
    return { item, required, observed, met: observed >= required };
  });
  const alternatives = (spec.inventoryAny || []).map(rule => {
    let observed = 0;
    for (const [item, count] of Object.entries(counts)) {
      const expression = rule.itemMatches ?? rule.pattern;
      if ((rule.item !== undefined && item === rule.item) || (rule.item === undefined && expression !== undefined && matches(item, expression))) {
        observed += count;
      }
    }
    const required = rule.count ?? rule.min ?? 1;
    return { ...rule, required, observed, met: observed >= required };
  });
  return { ok: items.every(item => item.met) && alternatives.every(rule => rule.met), items, alternatives };
}

function evaluateTradeRevenue(spec, events) {
  const rule = spec.tradeRevenue;
  if (!rule) return { ok: true };
  const trades = events.filter(event => event.kind === 'trade');
  const sells = trades.filter(event => event.item === rule.sellItem
    && (!rule.sellPaidItem || (numberMap(event.paid)[rule.sellPaidItem] || 0) > 0));
  const buys = trades.filter(event => event.item === rule.buyItem);
  if (!sells.length) return { ok: false, reason: 'sell_trade_missing', revenue: 0, cost: null };
  if (!buys.length) return { ok: false, reason: 'buy_trade_missing', revenue: 0, cost: null };
  let revenue = 0;
  for (const event of sells) {
    const taken = numberMap(event.took)[rule.currency];
    revenue += Number.isFinite(taken) && taken > 0 ? taken : (event.item === rule.currency ? eventCount(event) : 0);
  }
  let cost = 0;
  for (const event of buys) {
    const paid = numberMap(event.paid);
    if (!Number.isFinite(paid[rule.currency])) return { ok: false, reason: 'buy_cost_unverified', revenue, cost: null };
    cost += paid[rule.currency];
  }
  if (revenue < cost) return { ok: false, reason: 'revenue_below_cost', revenue, cost };
  return { ok: true, revenue, cost };
}

export function evaluate(task, state, { runId, deadlineMs = Infinity, restoredFrom = null } = {}) {
  if (!state?.ready || !state.alive || state.health <= 0) return { outcome: 'pending', stages: [] };
  const spec = resolveSpec(task);
  // A restored trial continues one episode: evidence produced before the checkpoint belongs to
  // the same attempt, but it must stay attributable to the run that produced it.
  const carriedRunId = restoredFrom?.runId ?? null;
  const events = (state.evidence || []).filter(event => (!runId || event.runId === runId
      || (carriedRunId && event.runId === carriedRunId && event.source === 'checkpoint_restore'))
    && (!Number.isFinite(deadlineMs) || Number.isFinite(event.atMs) && event.atMs >= 0 && event.atMs <= deadlineMs))
    .filter(sourceAllowed)
    .map(event => carriedRunId && event.runId === carriedRunId
      ? { ...event, carriedFrom: { runId: carriedRunId, commit: restoredFrom.commit ?? null,
        sequence: restoredFrom.sequence ?? null, consumedMs: restoredFrom.consumedMs ?? null } }
      : event);
  const inventory = evaluateInventory(spec, state.counts || {});
  let groups;
  if (Array.isArray(spec.anyOf) && spec.anyOf.length) {
    groups = spec.anyOf.map((group, index) => {
      const steps = evaluateSteps(group.steps || [], events, state, group.key || `any_${index}`);
      return { key: group.key || `any_${index}`, steps, met: steps.every(step => step.met) };
    });
  } else if (Array.isArray(spec.allOf) && spec.allOf.length) {
    groups = spec.allOf.map((group, index) => {
      const steps = evaluateSteps(group.steps || [], events, state, group.key || `group_${index}`);
      return { key: group.key || `group_${index}`, steps, met: steps.every(step => step.met) };
    });
  } else {
    const steps = evaluateSteps(spec.steps || [], events, state, 'main');
    groups = [{ key: 'main', steps, met: steps.length > 0 && steps.every(step => step.met) }];
  }
  const stages = groups.flatMap(group => group.steps);
  const requirementsMet = Array.isArray(spec.anyOf) && spec.anyOf.length
    ? groups.some(group => group.met)
    : groups.every(group => group.met);
  const revenue = evaluateTradeRevenue(spec, events);
  if (!spec.declared || task.planned && !TASK_JUDGING[task.id]) {
    return { outcome: 'unverified', stages, groups, inventory, revenue };
  }
  if (inventory.ok && requirementsMet && revenue.ok) {
    return { outcome: 'success', stages, groups, inventory, revenue };
  }
  if (spec.incompleteOutcome === 'unverified' && !requirementsMet) {
    return { outcome: 'unverified', stages, groups, inventory, revenue, reason: 'event_evidence_incomplete' };
  }
  const hasInventoryRequirement = Object.keys(spec.inventory || {}).length > 0 || (spec.inventoryAny || []).length > 0;
  if (inventory.ok && hasInventoryRequirement) {
    return { outcome: 'unverified', stages, groups, inventory, revenue,
      reason: revenue.ok ? 'event_evidence_incomplete' : revenue.reason };
  }
  return { outcome: 'pending', stages, groups, inventory, revenue };
}
