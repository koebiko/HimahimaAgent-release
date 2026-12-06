import test from 'node:test';
import assert from 'node:assert/strict';
import { createTaskFacts } from '../../src/competition/task-engine/facts.js';
import { RECIPES } from '../../src/competition/task-engine/catalog.js';
import { resolveTask, createTaskResolver, candidateFingerprint, lockedFurnaceKey,
  taskGoalSatisfied } from '../../src/competition/task-engine/resolver.js';

const dimension = 'minecraft:overworld';
const facility = (type, x = 1) => ({ type, pos: [x, 64, 0], dimension,
  sourceEventId: `facility-${x}`, observedAt: 1 });
const source = (block, x = 2) => ({ item: block, block, pos: [x, 64, 0], dimension,
  sourceEventId: `source-${x}` });
const goal = (item, count = 1, requirements = {}) => ({ id: `obtain-${item}`, output: { item, count }, requirements });
const ironGoal = goal('iron_pickaxe', 1, { craftedThisRun: true });
const workshop = goal('iron_boots', 1, { craftedThisRun: true,
  smeltedThisRun: { item: 'iron_ingot', count: 4, furnaceType: 'blast_furnace' } });
function facts(inventory = {}, extra = {}) {
  return { ...createTaskFacts({ now: () => 1 }), inventory,
    position: { x: 0, y: 64, z: 0, dimension }, ...extra };
}
function walk(node) { return node ? [node, ...(node.children ?? []).flatMap(walk)] : []; }
function recipe(product, inputs, methodId, outputCount = 1, required = 'inventory') {
  return { kind: 'craft', product, inputs, methodId, outputCount, facility: required, status: 'ready' };
}
function smeltEvent(id, count, furnace, overrides = {}) {
  return { id, item: 'iron_ingot', kind: 'smelt', count,
    evidence: { actionSkill: 'smelt' }, source: { furnaceType: furnace.type,
      pos: furnace.pos, dimension: furnace.dimension, facilitySourceEventId: furnace.sourceEventId,
      withdrawalEventId: id }, ...overrides };
}

test('three required invariants: stocked workshop, upgraded tool, and bounded wood chain', () => {
  const stocked = resolveTask({ goal: workshop, facts: facts({ iron_ore: 4, coal: 1 }, {
    facilities: [facility('blast_furnace'), facility('crafting_table', 3)],
  }) });
  assert.equal(stocked.status, 'ready');
  assert.equal(stocked.leaf.kind, 'smelt');
  assert.ok(!walk(stocked.tree).some(node => node.kind === 'collect'));
  const upgraded = resolveTask({ goal: goal('raw_iron', 3), facts: facts({ stone_pickaxe: 1 }, {
    knownSources: [source('iron_ore')],
  }) });
  assert.equal(upgraded.leaf.kind, 'collect');
  assert.equal(upgraded.leaf.count, 1);
  assert.ok(!walk(upgraded.tree).some(node => node.item === 'wooden_pickaxe'));
  const wood = resolveTask({ goal: goal('wooden_pickaxe'), facts: facts({ oak_log: 3 }, {
    facilities: [facility('crafting_table')],
  }) });
  assert.equal(wood.status, 'ready');
  assert.equal(wood.leaf.item, 'oak_planks');
  const plankLeaves = walk(wood.tree).filter(node => node.kind === 'craft' && node.item === 'oak_planks');
  assert.equal(plankLeaves.reduce((n, node) => n + node.count, 0), 2);
  assert.equal(plankLeaves.reduce((n, node) => n + node.outputCount, 0), 8);
  assert.ok(walk(wood.tree).length < 25);
});

test('craft count is recipe executions; collect is only the additional deficit', () => {
  const craft = resolveTask({ goal: goal('oak_planks', 5), facts: facts({ oak_planks: 1, oak_log: 1 }) });
  assert.equal(craft.leaf.count, 1);
  assert.equal(craft.leaf.outputCount, 4);
  assert.deepEqual(craft.leaf.inputs, { oak_log: 1 });
  const collect = resolveTask({ goal: goal('oak_log', 5), facts: facts({ oak_log: 2 }, {
    knownSources: [source('oak_log')],
  }) });
  assert.equal(collect.leaf.count, 1);
  assert.equal(collect.leaf.outputCount, 1);
});

test('reserves all parent materials before obtaining a missing nonconsuming tool', () => {
  const result = resolveTask({ goal: goal('stone_pickaxe'), facts: facts({ cobblestone: 2,
    oak_planks: 3, stick: 2 }, { facilities: [facility('crafting_table')], knownSources: [source('stone'), source('oak_log', 4)] }) });
  assert.equal(result.status, 'ready');
  assert.equal(result.leaf.item, 'oak_log');
  assert.ok(result.reservations.cobblestone >= 2);
  assert.ok(result.reservations.stick >= 2);
});

test('aggregates shared raw demand across tool, table, and recipe branches', () => {
  const result = resolveTask({ goal: goal('wooden_pickaxe'), facts: facts({}, {
    knownSources: [source('oak_log')],
    observations: [{ query: 'find_blocks', queryKey: 'find_blocks:crafting_table:16:64',
      endedAt: 1, origin: { dimension, pos: [0, 64, 0] }, outcome: 'known' }],
    sampledAt: { start: 1, end: 2 },
  }) });
  assert.equal(result.status, 'ready');
  assert.equal(result.leaf.kind, 'collect');
  assert.equal(result.leaf.item, 'oak_log');
  assert.equal(walk(result.tree).filter(node => node.kind === 'collect' && node.item === 'oak_log')
    .reduce((n, node) => n + node.count, 0), 3); // shared leftovers: 9 planks -> 3 logs.
});

test('mixed smelting inventory offsets demand but each leaf is a single-input batch', () => {
  const furnace = facility('blast_furnace');
  const result = resolveTask({ goal: workshop, facts: facts({ raw_iron: 1, iron_ore: 3, coal: 2 }, {
    facilities: [furnace, facility('crafting_table', 3)],
  }) });
  assert.equal(result.leaf.kind, 'smelt');
  assert.equal(result.leaf.input, 'raw_iron');
  assert.equal(result.leaf.count, 1);
  assert.equal(result.leaf.outputCount, 1);
  assert.deepEqual(result.leaf.inputs, { raw_iron: 1, coal: 1 });
  assert.strictEqual(result.leaf.facility, furnace);
  assert.ok(!walk(result.tree).some(node => node.kind === 'collect'));
});

test('existing world facilities are reused; backpack facilities deploy instead of crafting', () => {
  const table = facility('crafting_table');
  const reused = resolveTask({ goal: ironGoal, facts: facts({ iron_ingot: 3, stick: 2, crafting_table: 1 }, {
    facilities: [table],
  }) });
  assert.equal(reused.leaf.kind, 'craft');
  assert.strictEqual(reused.leaf.facility, table);
  const deployed = resolveTask({ goal: ironGoal, facts: facts({ iron_ingot: 3, stick: 2, crafting_table: 1 }) });
  assert.equal(deployed.leaf.kind, 'deploy');
  assert.equal(deployed.leaf.item, 'crafting_table');
});

test('a blocked deploy can be retried after moving to a different placement site', () => {
  const nodeStates = new Map();
  const current = facts({ iron_ingot: 3, stick: 2, crafting_table: 1 });
  const first = resolveTask({ goal: ironGoal, facts: current, nodeStates });
  assert.equal(first.leaf.kind, 'deploy');
  nodeStates.set(first.leaf.key, { status: 'blocked' });
  const moved = resolveTask({ goal: ironGoal, facts: { ...current,
    position: { ...current.position, x: 32 } }, nodeStates });
  assert.equal(moved.status, 'ready');
  assert.equal(moved.leaf.kind, 'deploy');
  assert.notEqual(moved.leaf.key, first.leaf.key);
});

test('workshop locks one observed blast furnace and rejects ambiguous or excluded locks', () => {
  const furnace = facility('blast_furnace');
  const nodeStates = new Map();
  const current = facts({ iron_ore: 4, coal: 1 }, { facilities: [furnace] });
  const result = resolveTask({ goal: workshop, facts: current, nodeStates });
  assert.strictEqual(result.leaf.facility, furnace);
  assert.deepEqual(nodeStates.get(lockedFurnaceKey(workshop)), furnace);
  const moved = resolveTask({ goal: workshop, facts: { ...current, facilities: [furnace, facility('blast_furnace', 8)] }, nodeStates });
  assert.strictEqual(moved.leaf.facility, furnace);
  assert.equal(resolveTask({ goal: workshop, facts: current, nodeStates,
    excludedCandidates: new Set([candidateFingerprint(furnace)]) }).status, 'blocked');
  const ambiguous = resolveTask({ goal: workshop, facts: { ...current,
    facilities: [furnace, facility('blast_furnace', 8)] } });
  assert.equal(ambiguous.status, 'blocked');
  assert.match(ambiguous.reason, /ambiguous/);
});

test('workshop discovers only a blast furnace and does not plan smelting before finding it', () => {
  const result = resolveTask({ goal: workshop, facts: facts({ iron_ore: 4, coal: 1, furnace: 1 }, {
    facilities: [facility('furnace')],
    observations: [{ query: 'find_blocks', queryKey: 'find_blocks:blast_furnace:16:64', endedAt: 1, outcome: 'known' }],
  }) });
  assert.equal(result.status, 'ready');
  assert.equal(result.leaf.kind, 'discover');
  assert.deepEqual(result.leaf.types, ['blast_furnace']);
  assert.ok(!walk(result.tree).some(node => node.kind === 'smelt' || node.item === 'furnace'));
});

test('success requires current inventory, crafted count, and unique withdrawal events at locked coordinates', () => {
  const furnace = facility('blast_furnace');
  const current = facts({ iron_boots: 1 }, { craftedThisRun: { iron_boots: 1 },
    producedThisRun: { iron_ingot: 100 }, facilities: [furnace],
    events: [smeltEvent('withdrawal', 4, furnace)] });
  const nodeStates = new Map([[lockedFurnaceKey(workshop), furnace]]);
  assert.equal(taskGoalSatisfied({ goal: workshop, facts: current, nodeStates }), true);
  assert.equal(resolveTask({ goal: workshop, facts: current, nodeStates }).status, 'success');
  assert.equal(taskGoalSatisfied({ goal: workshop, facts: { ...current, inventory: {} }, nodeStates }), false);
  assert.equal(taskGoalSatisfied({ goal: workshop, facts: { ...current, craftedThisRun: {} }, nodeStates }), false);
  assert.equal(taskGoalSatisfied({ goal: workshop, facts: { ...current, events: [] }, nodeStates }), false);
  assert.equal(taskGoalSatisfied({ goal: workshop, facts: { ...current,
    events: [smeltEvent('elsewhere', 4, facility('blast_furnace', 9))] }, nodeStates }), false);
  assert.equal(taskGoalSatisfied({ goal: workshop, facts: { ...current,
    events: [smeltEvent('dup', 2, furnace), smeltEvent('dup', 2, furnace)] }, nodeStates }), false);
  assert.notEqual(resolveTask({ goal: ironGoal, facts: facts({ iron_pickaxe: 1 }, {
    facilities: [facility('crafting_table')], craftedThisRun: {},
  }) }).status, 'success');
});

test('public discovery distinguishes an unqueried source, failed query, and known absence', () => {
  const nodeStates = new Map();
  const current = facts();
  const first = resolveTask({ goal: goal('oak_log'), facts: current, nodeStates });
  assert.equal(first.status, 'ready');
  assert.equal(first.leaf.kind, 'discover');
  assert.ok(first.leaf.types.includes('oak_log'));
  const observation = { query: 'find_blocks', queryKey: 'find_blocks:oak_log:16:64', endedAt: 2, outcome: 'unknown' };
  assert.equal(resolveTask({ goal: goal('oak_log'), facts: { ...current, sampledAt: { start: 3, end: 4 },
    observations: [observation] }, nodeStates }).status, 'unknown');
  const broadKnown = { ...observation,
    queryKey: `find_blocks:${[...first.leaf.types].sort().join(',')}:64:64`,
    types: first.leaf.types, radius: 64, origin: { dimension, pos: [0, 64, 0] }, outcome: 'known' };
  assert.equal(resolveTask({ goal: goal('oak_log'), facts: { ...current,
    sampledAt: { start: 2, end: 2 }, observations: [broadKnown] }, nodeStates }).reason, 'resource_search_exhausted');
  assert.equal(resolveTask({ goal: ironGoal, facts: { ...current, inventory: null } }).status, 'unknown');
  // Diamond is now a declared Odyssey batch-3 route (diamond_ore -> diamond with
  // an iron pickaxe gate), so it resolves ready; use a genuinely uncovered item
  // to keep asserting the unsupported boundary.
  assert.equal(resolveTask({ goal: goal('blaze_rod'), facts: current }).status, 'unsupported');
});

test('unknown item query is not hidden by a broad category query; old region does not block a new region', () => {
  const current = facts({}, { observations: [{ query: 'find_blocks',
    queryKey: 'find_blocks:oak_log:16:64', outcome: 'unknown' }] });
  assert.equal(resolveTask({ goal: goal('oak_log'), facts: current }).status, 'unknown');
  const moved = facts({}, { observations: [{ queryKey: 'find_blocks:oak_log:16:64', outcome: 'known',
    origin: { dimension, pos: [100, 64, 0] } }] });
  const result = resolveTask({ goal: goal('oak_log'), facts: moved });
  assert.equal(result.status, 'ready');
  assert.equal(result.leaf.kind, 'discover');
});

test('source candidates obey exclusions, dimension, readback, cost, and stable keys', () => {
  const a = source('iron_ore', 2), b = source('deepslate_iron_ore', 4);
  const current = facts({ stone_pickaxe: 1 }, { knownSources: [a, b,
    { ...source('iron_ore', 1), dimension: 'minecraft:the_nether' }] });
  const nodeStates = new Map();
  const first = resolveTask({ goal: goal('raw_iron'), facts: current, nodeStates });
  const repeated = resolveTask({ goal: goal('raw_iron'), facts: { ...current, sampledAt: { start: 9, end: 10 } }, nodeStates });
  assert.equal(first.leaf.key, repeated.leaf.key);
  const state = { attempts: 1 };
  nodeStates.set(first.leaf.key, state);
  assert.strictEqual(resolveTask({ goal: goal('raw_iron'), facts: current, nodeStates }).leaf.state, state);
  assert.equal(candidateFingerprint(a), JSON.stringify([a.dimension, a.pos]));
  const excluded = resolveTask({ goal: goal('raw_iron'), facts: current, nodeStates,
    excludedCandidates: new Set([candidateFingerprint(b)]) });
  assert.strictEqual(excluded.leaf.source, a);
  assert.notEqual(excluded.leaf.key, first.leaf.key);
  const invalidated = resolveTask({ goal: goal('raw_iron'), facts: { ...current,
    blockObservations: [{ name: 'air', pos: a.pos, dimension, observedAt: 3 }] } });
  assert.strictEqual(invalidated.leaf.source, b);
});

test('method choice uses recursive requirements and is independent of candidate ordering', () => {
  const costly = recipe('stick', { oak_planks: 4 }, 'a-costly', 4);
  const cheap = recipe('stick', { oak_planks: 2 }, 'z-cheap', 4);
  for (const candidates of [[costly, cheap], [cheap, costly]]) {
    const resolver = createTaskResolver({ recipes: { ...RECIPES, stick: candidates } });
    const result = resolver({ goal: goal('stick', 4), facts: facts({ oak_planks: 2 }) });
    assert.equal(result.leaf.methodId, 'z-cheap');
  }
  const resolver = createTaskResolver({ recipes: { ...RECIPES, stick: [
    recipe('stick', { oak_planks: 2 }, 'a-unknown', 4),
    recipe('stick', { cobblestone: 1 }, 'z-known', 4),
  ] } });
  const result = resolver({ goal: goal('stick', 4), facts: facts({ wooden_pickaxe: 1 }, {
    knownSources: [source('stone')],
  }) });
  assert.equal(result.leaf.kind, 'collect');
  assert.equal(result.leaf.item, 'cobblestone');
});

test('cycles and depth failures reject only their candidate, preserving a valid alternative', () => {
  const resolver = createTaskResolver({ recipes: { ...RECIPES, iron_ingot: [
    recipe('iron_ingot', { iron_pickaxe: 1 }, 'a-cycle', 3),
  ] } });
  const result = resolver({ goal: ironGoal, facts: facts({ raw_iron: 3, coal: 1, stick: 2 }, {
    facilities: [facility('furnace'), facility('crafting_table', 3)],
  }) });
  assert.equal(result.leaf.kind, 'smelt');
  const depthResolver = createTaskResolver({ recipes: { ...RECIPES, oak_planks: [
    recipe('oak_planks', { stick: 1 }, 'a-too-deep', 4),
    recipe('oak_planks', { oak_log: 1 }, 'z-usable', 4),
  ] } });
  const shallow = depthResolver({ goal: goal('oak_planks'), limits: { maxDependencyDepth: 1 },
    facts: facts({ oak_log: 1 }) });
  assert.equal(shallow.leaf.methodId, 'z-usable');
  const discoveredAlternative = createTaskResolver({ recipes: { ...RECIPES, oak_planks: [
    recipe('oak_planks', { stick: 1 }, 'cycle'),
  ] } })({ goal: goal('oak_planks'), facts: facts() });
  assert.equal(discoveredAlternative.status, 'ready');
  assert.equal(discoveredAlternative.leaf.kind, 'discover');
  assert.match(JSON.stringify(discoveredAlternative.tree), /dependency_cycle/);
});

test('resolver reuses only fresh, non-invalidated queries and preserves unknown outcomes', () => {
  const initial = resolveTask({ goal: goal('oak_log'), facts: facts() });
  const types = initial.leaf.types;
  const queryKey = `find_blocks:${[...types].sort().join(',')}:64:64`;
  const known = { query: 'find_blocks', queryKey, types, radius: 64, outcome: 'known',
    origin: { dimension, pos: [0, 64, 0] }, observedAt: 1000 };
  const current = facts();
  const fresh = resolveTask({ goal: goal('oak_log'), facts: { ...current,
    sampledAt: { end: 29999 }, observations: [known] } });
  assert.equal(fresh.reason, 'resource_search_exhausted');
  const stale = resolveTask({ goal: goal('oak_log'), facts: { ...current,
    sampledAt: { end: 31001 }, observations: [known] } });
  assert.equal(stale.status, 'ready');
  assert.equal(stale.leaf.kind, 'discover');
  const invalidated = resolveTask({ goal: goal('oak_log'), facts: { ...current,
    sampledAt: { end: 2000 }, searchInvalidatedAt: 1500, observations: [known] } });
  assert.equal(invalidated.status, 'ready');
  assert.equal(invalidated.leaf.kind, 'discover');
  const failed = { ...known, outcome: 'unknown', observedAt: 1900 };
  assert.equal(resolveTask({ goal: goal('oak_log'), facts: { ...current,
    sampledAt: { end: 2000 }, observations: [failed] } }).status, 'unknown');
});
