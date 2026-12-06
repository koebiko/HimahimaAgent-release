import test from 'node:test';
import assert from 'node:assert/strict';
import { createTaskFacts } from '../../src/competition/task-engine/facts.js';
import { createResourcePlanner } from '../../src/competition/task-engine/planning-state.js';
import { RECIPES } from '../../src/competition/task-engine/catalog.js';
import { replayPlanning } from '../../scripts/replay-lazy-planning.js';
import { shouldReplanPlanning } from '../../src/competition/task-engine/decision/index.js';

const dimension = 'minecraft:overworld';
const goal = (item = 'iron_pickaxe') => ({ id: `obtain-${item}`, output: { item, count: 1 }, requirements: {} });
const source = block => ({ block, pos: [2, 64, 0], dimension, sourceEventId: `source-${block}` });
const facts = inventory => ({ ...createTaskFacts({ now: () => 1 }), inventory,
  position: { x: 0, y: 64, z: 0, dimension }, sampledAt: { start: 1, end: 1 },
  facilities: [{ type: 'crafting_table', pos: [1, 64, 0], dimension, sourceEventId: 'table' }],
  knownSources: ['oak_log', 'stone', 'iron_ore', 'coal_ore'].map(source) });

test('lazy iron chain produces a wooden tool before expanding iron or furnace searches', async () => {
  const planner = createResourcePlanner();
  const result = await planner.resolve({ goal: goal(), facts: facts({ oak_planks: 3, stick: 6 }) });
  assert.equal(result.status, 'ready');
  assert.equal(result.leaf.kind, 'craft');
  assert.equal(result.leaf.item, 'wooden_pickaxe');
  assert.equal(result.tree.children.length, 1);
  assert.ok(result.planning.expansions < 100);
});

test('existing stone tool is reused and planning only emits an executable current action', async () => {
  const result = await createResourcePlanner().resolve({ goal: goal('raw_iron'), facts: facts({ stone_pickaxe: 1 }) });
  assert.equal(result.leaf.kind, 'collect');
  assert.equal(result.leaf.item, 'raw_iron');
  assert.equal(result.leaf.source.block, 'iron_ore');
});

test('slice budgets preserve the explicit stack through serialization and yield to cancellation', async () => {
  let planner = createResourcePlanner({ policy: { maxExpansions: 1, yieldEvery: 1 } });
  const input = { goal: goal(), facts: facts({ oak_planks: 3, stick: 6 }) };
  let result = await planner.resolve(input);
  assert.equal(result.status, 'planning_yielded');
  planner = createResourcePlanner({ snapshot: JSON.parse(JSON.stringify(planner.snapshot())), policy: { maxExpansions: 1 } });
  for (let iteration = 0; iteration < 100 && result.status === 'planning_yielded'; iteration++) result = await planner.resolve(input);
  assert.equal(result.status, 'ready');
  assert.equal(result.leaf.item, 'wooden_pickaxe');
  const controller = new AbortController();
  controller.abort();
  const cancelled = await planner.resolve({ ...input, signal: controller.signal });
  assert.equal(cancelled.reason, 'cancelled');
});

test('changed stock invalidates cached decisions and blocked sources select an alternative', async () => {
  const planner = createResourcePlanner();
  const input = { goal: goal('oak_log'), facts: facts({}) };
  const first = await planner.resolve(input);
  const repeated = await planner.resolve(input);
  assert.equal(repeated.planning.cacheHits, 1);
  const alternate = source('oak_log'); alternate.pos = [5, 64, 0]; alternate.sourceEventId = 'other';
  input.facts.knownSources.push(alternate);
  const result = await planner.resolve({ ...input, nodeStates: new Map([[first.leaf.key, { status: 'blocked' }]]) });
  assert.deepEqual(result.leaf.source.pos, alternate.pos);
  input.facts.inventory.oak_log = 1;
  assert.equal((await planner.resolve(input)).status, 'success');
});

test('parent ingredients cannot also be consumed to construct a missing tool', async () => {
  const result = await createResourcePlanner().resolve({ goal: goal('stone_pickaxe'),
    facts: facts({ cobblestone: 2, oak_planks: 3, stick: 2 }) });
  assert.equal(result.leaf.item, 'oak_log');
  assert.ok(result.reservations.cobblestone >= 2);
  assert.ok(result.reservations.stick >= 2);
});

test('a blocked method backtracks to a legal alternative without expanding every recipe', async () => {
  const planner = createResourcePlanner();
  const input = { goal: goal('wooden_pickaxe'), facts: facts({ oak_planks: 3, birch_planks: 3, stick: 2 }) };
  const first = await planner.resolve(input);
  const next = await planner.resolve({ ...input, nodeStates: new Map([[first.leaf.key, { status: 'blocked' }]]) });
  assert.equal(next.status, 'ready');
  assert.notEqual(next.leaf.methodId, first.leaf.methodId);
});

test('recorded remote states return bounded current actions instead of the legacy expansion explosion', async () => {
  const results = await replayPlanning();
  assert.equal(results.length, 3);
  for (const result of results) {
    assert.equal(result.legacy.reason, 'diagnostic_expansion_limit');
    assert.equal(result.lazy.status, 'ready');
    assert.ok(result.lazy.expansions < 100);
  }
});

test('empty inventory advances through the complete iron chain with actual per-action stock accounting', async () => {
  const planner = createResourcePlanner();
  const current = facts({});
  current.facilities = [];
  const actions = [];
  let completed = false;
  for (let iteration = 0; iteration < 200; iteration++) {
    const result = await planner.resolve({ goal: goal(), facts: current });
    if (result.status === 'success') { completed = true; break; }
    assert.equal(result.status, 'ready', result.reason);
    const leaf = result.leaf;
    actions.push(`${leaf.kind}:${leaf.item}`);
    if (leaf.kind === 'discover') current.observations.push({ query: 'find_blocks', outcome: 'known',
      queryKey: `find_blocks:${[...leaf.types].sort().join(',')}:${leaf.radius}:64`,
      types: leaf.types, radius: leaf.radius, observedAt: 1, origin: { pos: [0, 64, 0], dimension } });
    else if (leaf.kind === 'deploy') {
      assert.ok(current.inventory[leaf.item] > 0);
      current.inventory[leaf.item]--;
      current.facilities.push({ type: leaf.item, pos: [1, 64, 0], dimension, sourceEventId: `placed-${leaf.item}` });
    } else if (leaf.kind === 'collect') current.inventory[leaf.item] = (current.inventory[leaf.item] ?? 0) + 1;
    else {
      assert.ok(['craft', 'smelt'].includes(leaf.kind));
      if (leaf.kind === 'craft') assert.ok(RECIPES[leaf.item].some(recipe => recipe.methodId === leaf.methodId));
      for (const [item, count] of Object.entries(leaf.inputs)) {
        assert.ok(current.inventory[item] >= count, `${leaf.item} lacks ${item}`);
        current.inventory[item] -= count;
      }
      current.inventory[leaf.item] = (current.inventory[leaf.item] ?? 0) + leaf.outputCount;
    }
  }
  assert.ok(completed, JSON.stringify(actions));
  assert.ok(actions.indexOf('craft:wooden_pickaxe') < actions.indexOf('collect:cobblestone'));
  assert.ok(actions.indexOf('craft:stone_pickaxe') < actions.indexOf('collect:raw_iron'));
});

test('expired search refreshes only the current dependency and truncation never proves absence', async () => {
  const planner = createResourcePlanner();
  const current = facts({}); current.knownSources = [];
  let result = await planner.resolve({ goal: goal('oak_log'), facts: current });
  const leaf = result.leaf;
  current.observations = [{ query: 'find_blocks', outcome: 'known', types: leaf.types, radius: 64,
    observedAt: 1, origin: { dimension, pos: [0, 64, 0] } }];
  result = await planner.resolve({ goal: goal('oak_log'), facts: current });
  assert.equal(result.reason, 'resource_search_exhausted');
  current.sampledAt.end = 31002;
  assert.equal((await planner.resolve({ goal: goal('oak_log'), facts: current })).leaf.kind, 'discover');
  current.sampledAt.end = 2;
  current.observations[0].truncated = true;
  assert.equal((await planner.resolve({ goal: goal('oak_log'), facts: current })).leaf.kind, 'discover');
});

test('cancellation is observed during expansion and a bounded candidate can switch alternatives', async () => {
  const controller = new AbortController();
  const planner = createResourcePlanner({ policy: { yieldEvery: 1 }, yieldFn: async () => controller.abort() });
  const result = await planner.resolve({ goal: goal(), facts: facts({}), signal: controller.signal });
  assert.equal(result.reason, 'cancelled');
  assert.ok(result.planning.expansions <= 1);
  const bounded = createResourcePlanner({ policy: { maxProblemExpansions: 1 } });
  let next;
  for (let iteration = 0; iteration < 20; iteration++) {
    next = await bounded.resolve({ goal: goal('oak_log'), facts: facts({}) });
    if (next.status !== 'planning_yielded') break;
  }
  assert.equal(next.reason, 'planning_budget_exhausted');
});

test('planning exhaustion authorizes only a bounded legal revision, not a fabricated game failure', () => {
  assert.equal(shouldReplanPlanning({ budgetExhausted: true, expansions: 20000, hasLegalCandidates: true }), true);
  assert.equal(shouldReplanPlanning({ budgetExhausted: true, expansions: 20000, hasLegalCandidates: false }), false);
  assert.equal(shouldReplanPlanning({ budgetExhausted: true, hasLegalCandidates: true }), false);
});
