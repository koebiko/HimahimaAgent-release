import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { executeLeaf } from '../../src/competition/task-engine/executor.js';
import { runAchievementController } from '../../src/competition/task-engine/controller.js';
import { createTaskFacts, readTaskFacts, createVerifiedProgressEvidence } from '../../src/competition/task-engine/facts.js';
import { CompetitionClient } from '../../src/competition/adapter.js';
import { runCoreSkill } from '../../src/competition/core-skills.js';
import { normalizeCollectLeaf } from '../../src/competition/task-engine/bridge/plan.js';
import { resolveTask } from '../../src/competition/task-engine/resolver.js';
import { ITEM_CATALOG, ACQUISITION_SOURCES, DROP_PROBABILITIES,
  probabilisticDropBudget } from '../../src/competition/task-engine/catalog.js';

const dimension = 'minecraft:overworld';
const deadline = () => Date.now() + 10000;
const equalPos = (a, b) => a.every((n, i) => n === b[i]);

// ---------------------------------------------------------------------------
// Catalog constants
// ---------------------------------------------------------------------------

test('catalog wires flint and wheat_seeds as probabilistic collect_mine drops', () => {
  assert.ok(ITEM_CATALOG.includes('flint'));
  assert.ok(ITEM_CATALOG.includes('wheat_seeds'));
  assert.deepEqual(ACQUISITION_SOURCES.flint, [{ block: 'gravel', requiredTool: null }]);
  assert.deepEqual(ACQUISITION_SOURCES.wheat_seeds, [{ block: 'short_grass', requiredTool: null }]);
  assert.equal(DROP_PROBABILITIES.flint, 0.10);
  assert.equal(DROP_PROBABILITIES.wheat_seeds, 0.125);
  // Contract §1.2.4: budget = ceil(1 / probability) * 3.
  assert.equal(probabilisticDropBudget('flint'), 30);
  assert.equal(probabilisticDropBudget('wheat_seeds'), 24);
  // Deterministic collect items have no probabilistic budget; existing retry unchanged.
  assert.equal(probabilisticDropBudget('oak_log'), null);
  assert.equal(probabilisticDropBudget('cobblestone'), null);
});

// ---------------------------------------------------------------------------
// Planner leaf normalization (pure function)
// ---------------------------------------------------------------------------

test('normalizeCollectLeaf marks probabilistic leaves; deterministic block-difference sources pass through', () => {
  const flintLeaf = { kind: 'collect', item: 'flint', count: 1, methodId: 'collect:flint',
    source: { block: 'gravel', dimension, pos: [5, 64, 2], sourceEventId: 'api:gravel' } };
  const normalized = normalizeCollectLeaf(flintLeaf);
  assert.equal(normalized.block, 'gravel');
  assert.equal(normalized.dropItem, 'flint');
  // Input leaf is not mutated.
  assert.equal(flintLeaf.block, undefined);
  assert.equal(flintLeaf.dropItem, undefined);

  const seedLeaf = { kind: 'collect', item: 'wheat_seeds', count: 1, methodId: 'collect:wheat_seeds',
    source: { block: 'short_grass', dimension, pos: [6, 64, 3], sourceEventId: 'api:grass' } };
  const normalizedSeed = normalizeCollectLeaf(seedLeaf);
  assert.equal(normalizedSeed.block, 'short_grass');
  assert.equal(normalizedSeed.dropItem, 'wheat_seeds');

  // Deterministic block-difference source (cobblestone ← stone) is NOT probabilistic:
  // no block override, no dropItem added.
  const cobbleLeaf = { kind: 'collect', item: 'cobblestone', count: 4, methodId: 'collect:stone',
    source: { block: 'stone', dimension, pos: [4, 64, 9], sourceEventId: 'api:stone' } };
  const unchanged = normalizeCollectLeaf(cobbleLeaf);
  assert.equal(unchanged.block, undefined);
  assert.equal(unchanged.dropItem, undefined);
});

test('resolver plans flint and wheat_seeds onto collect leaves that normalize with dropItem', () => {
  const source = (block, x) => ({ item: block, block, pos: [x, 64, 0], dimension,
    sourceEventId: `source-${block}` });
  const baseFacts = knownSources => ({ ...createTaskFacts({ now: () => 1 }), inventory: {},
    position: { x: 0, y: 64, z: 0, dimension }, knownSources });

  const flintPlan = resolveTask({ goal: { id: 'obtain-flint', output: { item: 'flint', count: 1 },
    requirements: {} }, facts: baseFacts([source('gravel', 2)]) });
  assert.equal(flintPlan.status, 'ready');
  assert.equal(flintPlan.leaf.kind, 'collect');
  assert.equal(flintPlan.leaf.item, 'flint');
  assert.equal(flintPlan.leaf.source.block, 'gravel');
  const normalizedFlint = normalizeCollectLeaf(flintPlan.leaf);
  assert.equal(normalizedFlint.block, 'gravel');
  assert.equal(normalizedFlint.dropItem, 'flint');

  const seedPlan = resolveTask({ goal: { id: 'obtain-wheat_seeds', output: { item: 'wheat_seeds', count: 1 },
    requirements: {} }, facts: baseFacts([source('short_grass', 3)]) });
  assert.equal(seedPlan.status, 'ready');
  assert.equal(seedPlan.leaf.kind, 'collect');
  assert.equal(seedPlan.leaf.item, 'wheat_seeds');
  assert.equal(seedPlan.leaf.source.block, 'short_grass');
  const normalizedSeed = normalizeCollectLeaf(seedPlan.leaf);
  assert.equal(normalizedSeed.block, 'short_grass');
  assert.equal(normalizedSeed.dropItem, 'wheat_seeds');
});

// ---------------------------------------------------------------------------
// Skill-level collect (runCoreSkill with an isolated mock ctx; no source proxy)
// ---------------------------------------------------------------------------

const REGISTRY = {
  blocksByName: {
    gravel: { name: 'gravel', harvestTools: {} },
    stone: { name: 'stone', harvestTools: {} },
    cobblestone: { name: 'cobblestone', harvestTools: {} },
  },
};

function makeSkillCtx({ positions, digGained, inventory }) {
  const counts = { ...inventory };
  const digs = [];
  const ctx = {
    registry: REGISTRY,
    state: {},
    async checkpoint() {},
    remainingMs: () => 60000,
    async snapshot() { return { position: { x: 0, y: 64, z: 0 }, inventory: { ...counts } }; },
    counts(snap) { return { ...(snap.inventory ?? counts) }; },
    async read(route, body) {
      if (route === 'find_blocks') return { blocks: positions.map(pos => ({ name: body.types?.[0] || 'gravel', pos })) };
      if (route === 'get_block') return { name: 'air' };
      if (route === 'get_entities') return { entities: [] };
      throw new Error(route);
    },
    async call(route, body) {
      if (route === 'dig') {
        digs.push([...body.pos]);
        const gained = typeof digGained === 'function' ? digGained(digs.length) : digGained;
        for (const [item, n] of Object.entries(gained)) counts[item] = (counts[item] || 0) + n;
        return { gained };
      }
      throw new Error(route);
    },
  };
  return { ctx, digs, counts };
}

test('probabilistic collect continues after a zero target drop and reaches the count', async () => {
  const positions = [[5, 64, 2], [6, 64, 2]];
  const { ctx, digs, counts } = makeSkillCtx({
    positions, inventory: {},
    digGained: attempt => (attempt === 1 ? { gravel: 1 } : { gravel: 1, flint: 1 }),
  });
  const out = await runCoreSkill(ctx, 'collect', { block: 'gravel', dropItem: 'flint', count: 1, maxDigs: 2 });
  assert.deepEqual(digs, positions);
  assert.equal(out.item, 'flint');
  assert.equal(out.mined, 2);
  assert.equal(out.units, 1);
  assert.equal(counts.flint, 1);
});

test('probabilistic collect stops at maxDigs and fails collect_drop_budget_exhausted (not wrong_drop)', async () => {
  const positions = [[5, 64, 2], [6, 64, 2], [7, 64, 2]];
  const { ctx, digs } = makeSkillCtx({ positions, inventory: {}, digGained: { gravel: 1 } });
  await assert.rejects(
    () => runCoreSkill(ctx, 'collect', { block: 'gravel', dropItem: 'flint', count: 1, maxDigs: 2 }),
    err => err.code === 'collect_drop_budget_exhausted'
      && err.details.mined === 2 && err.details.units === 0,
  );
  assert.equal(digs.length, 2);
});

test('deterministic collect still rejects a first wrong drop (collect_wrong_drop) unchanged', async () => {
  const { ctx, digs } = makeSkillCtx({
    positions: [[5, 64, 2]], inventory: {},
    digGained: { stone: 1 },
  });
  await assert.rejects(
    () => runCoreSkill(ctx, 'collect', { block: 'cobblestone', count: 1 }),
    err => err.code === 'collect_wrong_drop',
  );
  assert.equal(digs.length, 1);
});

test('deterministic collect returns the block item on success', async () => {
  const built = makeSkillCtx({ positions: [[5, 64, 2]], inventory: {}, digGained: { cobblestone: 1 } });
  const out = await runCoreSkill(built.ctx, 'collect', { block: 'cobblestone', count: 1 });
  assert.equal(out.item, 'cobblestone');
  assert.equal(out.mined, 1);
  assert.equal(out.units, 1);
});

test('probabilistic collect keeps collect_no_inventory_gain when a dig yields nothing recoverable', async () => {
  const { ctx } = makeSkillCtx({ positions: [[5, 64, 2]], inventory: {}, digGained: {} });
  await assert.rejects(
    () => runCoreSkill(ctx, 'collect', { block: 'gravel', dropItem: 'flint', count: 1, maxDigs: 1 }),
    err => err.code === 'collect_no_inventory_gain',
  );
});

// ---------------------------------------------------------------------------
// Executor-level wiring through the real executeLeaf (source-bound proxy)
// ---------------------------------------------------------------------------

function makeClient(state, routes) {
  const client = new CompetitionClient({ serialObservations: true });
  client.call = async (route, body) => {
    if (route === 'status') return { ready: true, alive: true, busy: false, health: 20, food: 20,
      on_ground: true, pos: [0, 64, 0], dimension };
    if (route === 'inventory') {
      return { items: Object.entries(state.counts).filter(([, n]) => n > 0)
        .map(([name, count]) => ({ name, count })) };
    }
    if (route === 'get_entities') return { entities: [] };
    if (route === 'stop') return {};
    const handler = routes[route];
    if (!handler) throw new Error(`unexpected route: ${route}`);
    return handler(body);
  };
  return client;
}

test('executor deterministic collect keeps the original params shape (no dropItem)', async () => {
  const state = { counts: { wooden_pickaxe: 1, cobblestone: 0 }, mined: false };
  const selected = { block: 'stone', pos: [5, 64, 2], dimension, sourceEventId: 'chosen-stone' };
  const digs = [];
  const client = makeClient(state, {
    find_blocks: () => ({ blocks: state.mined ? [] : [{ name: 'stone', pos: selected.pos }] }),
    get_block: body => ({ name: state.mined && equalPos(body.pos, selected.pos) ? 'air' : 'stone' }),
    dig: body => { digs.push(body.pos); state.mined = true; state.counts.cobblestone += 1;
      return { gained: { cobblestone: 1 } }; },
  });
  const facts = await readTaskFacts(client);
  facts.knownSources.push(selected);
  const result = await executeLeaf({ client, facts, deadlineAt: deadline(),
    leaf: { kind: 'collect', key: 'selected-stone', item: 'cobblestone', source: selected, count: 1, outputCount: 1 } });
  assert.equal(result.ok, true, result.reason);
  const params = result.actionResult.steps[0].call.params;
  assert.equal(params.block, 'cobblestone');
  assert.equal(Object.hasOwn(params, 'dropItem'), false);
  assert.deepEqual(digs, [selected.pos]);
  assert.equal(result.facts.producedThisRun.cobblestone, 1);
});

test('executor probabilistic collect passes block + dropItem and records the goal item', async () => {
  const state = { counts: { gravel: 0, flint: 0 }, mined: false };
  const selected = { block: 'gravel', pos: [5, 64, 2], dimension, sourceEventId: 'chosen-gravel' };
  const digs = [];
  const client = makeClient(state, {
    find_blocks: () => ({ blocks: state.mined ? [] : [{ name: 'gravel', pos: selected.pos }] }),
    get_block: body => ({ name: state.mined && equalPos(body.pos, selected.pos) ? 'air' : 'gravel' }),
    dig: body => { digs.push(body.pos); state.mined = true; state.counts.gravel += 1; state.counts.flint += 1;
      return { gained: { gravel: 1, flint: 1 } }; },
  });
  const facts = await readTaskFacts(client);
  facts.knownSources.push(selected);
  const result = await executeLeaf({ client, facts, deadlineAt: deadline(),
    leaf: { kind: 'collect', key: 'flint-1', item: 'flint', source: selected, count: 1, outputCount: 1 } });
  assert.equal(result.ok, true, result.reason);
  const step = result.actionResult.steps[0];
  assert.deepEqual(step.call.params, { block: 'gravel', count: 1, maxDigs: 1, dropItem: 'flint' });
  assert.equal(step.state.mined, 1);
  assert.equal(step.state.units, 1);
  assert.equal(result.facts.producedThisRun.flint, 1);
  assert.deepEqual(digs, [selected.pos]);
});

test('executor probabilistic collect fails collect_drop_budget_exhausted on a zero target drop', async () => {
  const state = { counts: { gravel: 0, flint: 0 }, mined: false };
  const selected = { block: 'gravel', pos: [5, 64, 2], dimension, sourceEventId: 'chosen-gravel' };
  const digs = [];
  const client = makeClient(state, {
    find_blocks: () => ({ blocks: state.mined ? [] : [{ name: 'gravel', pos: selected.pos }] }),
    get_block: body => ({ name: state.mined && equalPos(body.pos, selected.pos) ? 'air' : 'gravel' }),
    dig: body => { digs.push(body.pos); state.mined = true; state.counts.gravel += 1;
      return { gained: { gravel: 1 } }; },
  });
  const facts = await readTaskFacts(client);
  facts.knownSources.push(selected);
  const result = await executeLeaf({ client, facts, deadlineAt: deadline(),
    leaf: { kind: 'collect', key: 'flint-zero', item: 'flint', source: selected, count: 1, outputCount: 1 } });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'collect_drop_budget_exhausted');
  assert.equal(digs.length, 1);
});

test('probabilistic collect binds the source client to the selected source only', async () => {
  const state = { counts: { gravel: 0, flint: 0 }, mined: false };
  const selected = { block: 'gravel', pos: [5, 64, 2], dimension, sourceEventId: 'chosen-gravel' };
  const excludedPos = [1, 64, 2];
  const digs = [];
  const client = makeClient(state, {
    find_blocks: () => ({ blocks: [{ name: 'gravel', pos: excludedPos },
      ...(!state.mined ? [{ name: 'gravel', pos: selected.pos }] : [])] }),
    get_block: body => ({ name: state.mined && equalPos(body.pos, selected.pos) ? 'air' : 'gravel' }),
    dig: body => { digs.push(body.pos); state.mined = true; state.counts.gravel += 1; state.counts.flint += 1;
      return { gained: { gravel: 1, flint: 1 } }; },
  });
  const facts = await readTaskFacts(client);
  facts.knownSources.push(selected);
  const result = await executeLeaf({ client, facts, deadlineAt: deadline(),
    leaf: { kind: 'collect', key: 'flint-bound', item: 'flint', source: selected, count: 1, outputCount: 1 } });
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(digs, [selected.pos]);
});

// ---------------------------------------------------------------------------
// Facts evidence regression: deterministic collect validation is unchanged
// (no dropItem falls back to params.block; wrong block / wrong item still rejected)
// ---------------------------------------------------------------------------

function factsWithInventory() {
  const facts = createTaskFacts();
  facts.inventoryObservations = [
    { eventId: 'inv-before', counts: {}, dimension },
    { eventId: 'inv-after', counts: { cobblestone: 1, flint: 1 }, dimension },
  ];
  return facts;
}

function evidenceInput(overrides) {
  return { item: 'cobblestone', count: 1, kind: 'collect', eventId: 'ev-1',
    beforeInventoryEventId: 'inv-before', afterInventoryEventId: 'inv-after', ...overrides };
}

test('facts: deterministic collect still rejects a wrong params.block without dropItem', () => {
  const facts = factsWithInventory();
  const actionResult = { ok: true, steps: [{ ok: true,
    call: { skill: 'collect', params: { block: 'stone' } },
    state: { item: 'cobblestone', gained: { cobblestone: 1 }, mined: 1, units: 1 } }] };
  assert.throws(() => createVerifiedProgressEvidence(facts, evidenceInput({ actionResult })),
    /progress_evidence_unverified/);
});

test('facts: deterministic collect still rejects a wrong state.item without dropItem', () => {
  const facts = factsWithInventory();
  const actionResult = { ok: true, steps: [{ ok: true,
    call: { skill: 'collect', params: { block: 'cobblestone' } },
    state: { item: 'stone', gained: { cobblestone: 1 }, mined: 1, units: 1 } }] };
  assert.throws(() => createVerifiedProgressEvidence(facts, evidenceInput({ actionResult })),
    /progress_evidence_unverified/);
});

test('facts: probabilistic collect verifies against dropItem, not the mined block', () => {
  const facts = factsWithInventory();
  const actionResult = { ok: true, steps: [{ ok: true,
    call: { skill: 'collect', params: { block: 'gravel', dropItem: 'flint' } },
    state: { item: 'flint', gained: { flint: 1 }, mined: 1, units: 1 } }] };
  const evidence = createVerifiedProgressEvidence(facts, evidenceInput({ item: 'flint', actionResult }));
  assert.ok(evidence);
});

// ---------------------------------------------------------------------------
// Controller: probabilistic attempts aggregate across re-planned sources under
// a stable item-level budget key (contract §1.2.4).
// ---------------------------------------------------------------------------

const controllerScope = { worldId: 'world:collect-mine', sessionId: 'session:collect-mine', runId: 'run:collect-mine' };
const controllerVersions = { code: 'offline-fixture', catalog: 'fixture', config: 'fixture', prompt: 'fixture', model: null };

test('controller counts probabilistic attempts per goal item across replanned sources', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'controller-collect-mine-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const counts = {};
  const digs = [];
  const removed = new Set();
  const gravel = [[1, 64, 0], [2, 64, 0]];
  const client = new CompetitionClient({ baseUrl: 'http://127.0.0.1:9', serialObservations: true });
  client.call = async (route, body) => {
    if (route === 'status') return { ready: true, alive: true, busy: false, health: 20, food: 20,
      on_ground: true, pos: [0, 64, 0], dimension: 'overworld' };
    if (route === 'inventory') return { items: Object.entries(counts).filter(([, n]) => n > 0)
      .map(([name, count]) => ({ name, count })) };
    if (route === 'get_entities') return { entities: [] };
    if (route === 'advancements') return { ready: false };
    if (route === 'find_blocks') return { blocks: gravel.filter(p => !removed.has(p.join(',')))
      .map(p => ({ name: 'gravel', pos: p })) };
    if (route === 'get_block') return { name: removed.has(body.pos?.join(',')) ? 'air' : 'gravel', pos: body.pos };
    if (route === 'dig') {
      removed.add(body.pos.join(',')); digs.push(body.pos); counts.gravel = (counts.gravel ?? 0) + 1;
      return { dug: 'gravel', gained: { gravel: 1 } };
    }
    if (route === 'stop') return {};
    throw new Error(`unexpected:${route}`);
  };
  const at = Date.now();
  const budget = { runDeadlineAt: at + 30000, deadlineAt: at + 30000, maxAttempts: 20,
    maxModelCalls: 0, attemptsUsed: 0, modelCallsUsed: 0 };
  const task = { goal: { schemaVersion: '1.0.0', id: 'obtain-flint', title: 'obtain flint', score: 1,
      contentStatus: 'implemented', eligibility: 'eligible', eligibilityEvidenceIds: ['rule:offline'],
      requiredCapabilities: [], routes: [],
      sources: [{ document: 'test fixture', revision: '1', license: null, adaptation: 'Synthetic offline goal.' }],
      completion: { kind: 'all', conditions: [{ kind: 'item', item: 'flint', quantity: 1, scope: 'current' }] } },
    target: { item: 'flint', quantity: 1, mode: 'total' }, requirements: { craftedThisRun: false }, sourceConstraints: [] };

  const result = await runAchievementController({ directory, client, budget, scope: controllerScope,
    versions: controllerVersions, task, maxIterations: 20 });

  assert.notEqual(result.status, 'success');
  assert.equal(digs.length, 2);
  assert.ok(result.runtime.reconciliations.some(entry => entry.outcome === 'blocked'));
  const state = result.runtime.moduleStates['controller:state'].value;
  // One stable item-level key, incremented across both re-planned sources.
  assert.equal(state.probabilisticAttempts.length, 1);
  assert.equal(state.probabilisticAttempts[0][1], 2);
  const reasons = state.nodeStates.map(entry => entry[1].reason);
  assert.ok(!reasons.includes('collect_wrong_drop'));
  // Below the per-node budget the blocked reason must not be the budget-exhaustion reason.
  assert.ok(!reasons.includes('collect_drop_budget_exhausted'));
});

// ---------------------------------------------------------------------------
// Probabilistic drop budget (controller per-node attempt cap)
// ---------------------------------------------------------------------------

test('probabilistic drop budget = ceil(1/rate) * 3; deterministic items carry no budget', () => {
  assert.equal(probabilisticDropBudget('flint'), 30);
  assert.equal(probabilisticDropBudget('wheat_seeds'), 24);
  assert.equal(probabilisticDropBudget('oak_log'), null);
  assert.equal(probabilisticDropBudget('cobblestone'), null);
  // Production threshold (controller noteProbabilisticAttempt): each non-completed
  // dispatch consumes one attempt; the node blocks once attempts exceed the budget.
  // Boundary: flint budget 30 -> attempt 30 still under cap, attempt 31 maps exhausted.
  const exhausted = (item, attempts) => {
    const budget = probabilisticDropBudget(item);
    return budget !== null && attempts > budget;
  };
  assert.equal(exhausted('flint', 30), false);
  assert.equal(exhausted('flint', 31), true);
  assert.equal(exhausted('wheat_seeds', 24), false);
  assert.equal(exhausted('wheat_seeds', 25), true);
  assert.equal(exhausted('oak_log', 99), false);
});

test('controller wires the exhausted probabilistic attempt to collect_drop_budget_exhausted', () => {
  const root = path.resolve(import.meta.dirname, '..', '..');
  const controllerSrc = fs.readFileSync(
    path.join(root, 'src', 'competition', 'task-engine', 'controller.js'), 'utf8');
  // Budget is derived per collect leaf from the catalog helper; non-collect leaves get null.
  assert.match(controllerSrc, /const budget = leaf\.kind === 'collect' \? probabilisticDropBudget\(leaf\.item\) : null;/);
  // The exhausted reason is mapped on both settlement paths: reconcile settle and the
  // main-loop blocked mapping.
  const reasonHits = controllerSrc.split('collect_drop_budget_exhausted').length - 1;
  assert.ok(reasonHits >= 2, `expected settle + main-loop wiring, found ${reasonHits}`);
});
