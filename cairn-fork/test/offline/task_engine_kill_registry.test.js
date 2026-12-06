import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CompetitionClient } from '../../src/competition/adapter.js';
import { readTaskFacts, createTaskFacts } from '../../src/competition/task-engine/facts.js';
import { resolveTask } from '../../src/competition/task-engine/resolver.js';
import { compileLegacyPlan } from '../../src/competition/task-engine/bridge/plan.js';
import { createLegacyMethodRegistry } from '../../src/competition/task-engine/registry/legacy-backend.js';
import { runAchievementController } from '../../src/competition/task-engine/controller.js';
import { validateProtocol } from '../../src/competition/task-engine/protocol/index.js';
import { KILL_SOURCES } from '../../src/competition/task-engine/catalog.js';

const dimension = 'minecraft:overworld';
const drops = Object.keys(KILL_SOURCES);

const entity = (overrides = {}) => ({
  id: 'cow-1', name: 'cow', type: 'animal', pos: [1, 64, 0], health: 10, dist: 1,
  dimension, ...overrides,
});

function facts(inventory = {}, extra = {}) {
  return { ...createTaskFacts({ now: () => 1 }), inventory,
    position: { x: 0, y: 64, z: 0, dimension },
    sampledAt: { start: 1, end: 1 }, observations: [], knownSources: [],
    knownEntities: [], facilities: [], ...extra };
}

const goal = (item, count = 1) => ({ id: `obtain-${item}`, output: { item, count }, requirements: {} });

function walk(node) {
  return node ? [node, ...(node.children ?? []).flatMap(walk)] : [];
}

function stubClient(entities = [], inventory = []) {
  const calls = [];
  const client = {
    calls,
    async call(route, body) {
      calls.push([route, body]);
      if (route === 'status') return { ready: true, alive: true, busy: false, health: 20, food: 20,
        on_ground: true, pos: [0, 64, 0], dimension: 'overworld', busy: null };
      if (route === 'inventory') return { items: inventory };
      if (route === 'get_entities') return { entities };
      if (route === 'find_blocks') return { blocks: [] };
      if (route === 'get_block') return { name: 'air', pos: body?.pos ?? [0, 64, 0] };
      return {};
    },
  };
  return client;
}

test('knownEntities ingests non-item mobs, normalizes the API id, dedups and restores', async () => {
  const cowA = entity();
  const cowB = entity(); // duplicate event-less duplicate: same id + pos, deduped
  const drop = { id: 'drop-1', name: 'item', type: 'item', pos: [2, 64, 0], health: null, dist: 2 };
  const client = stubClient([cowA, cowB, drop]);
  const observed = await readTaskFacts(client, {
    getEntities: [{ radius: 16, types: ['animal'] }],
  });
  assert.equal(observed.knownEntities.length, 1, 'same mob observed twice collapses to one record');
  const record = observed.knownEntities[0];
  assert.equal(record.entityId, 'cow-1', 'API `id` normalizes to entityId');
  assert.equal(record.name, 'cow');
  assert.equal(record.type, 'animal');
  assert.deepEqual(record.pos, [1, 64, 0]);
  assert.equal(record.health, 10);
  assert.equal(record.dist, 1);
  assert.equal(record.dimension, dimension);
  assert.ok(record.sourceEventId, 'observation source event is retained');
  assert.ok(Number.isFinite(record.observedAt));
  assert.deepEqual(observed.knownEntities.map(entry => entry.name), ['cow'],
    'drops stay in knownDrops and are not duplicated into knownEntities');
  assert.equal(observed.knownDrops.length, 1);
  assert.equal(observed.knownDrops[0].name, 'item');

  // Restore: a later refresh without mob observations keeps the prior records.
  const restored = await readTaskFacts(stubClient([]), { previousFacts: observed });
  assert.deepEqual(restored.knownEntities.map(entry => entry.entityId), ['cow-1']);
});

test('kill:<drop> methods register against the protocol contract with conservative minima', () => {
  const registry = createLegacyMethodRegistry({
    client: { call: async () => ({}) },
    readFacts: async () => createTaskFacts({ now: () => 1 }),
    facilities: [], now: () => 1,
  });
  for (const drop of drops) {
    const method = registry.getMethod(`kill:${drop}`);
    assert.ok(method, `kill:${drop} is registered`);
    validateProtocol('MethodSpec', method);
    assert.deepEqual(method.requiredCapabilities, ['resource:kill_collect']);
    assert.equal(method.contentStatus, 'implemented');
    assert.deepEqual(method.preconditions, [], 'M0 Condition schema has no entity-observation kind; '
      + 'precondition is recorded empty by schema limitation, not absent');
    assert.equal(method.inputs.length, 0);
    assert.equal(method.outputs.length, 1);
    assert.deepEqual(method.outputs[0], { item: drop, quantity: 1 });
    assert.equal(method.outputPerExecution, 1);
    assert.equal(method.quantitySemantics, 'executions');
    const support = registry.checkSupport({ methodId: `kill:${drop}` });
    assert.equal(support.status, 'supported', JSON.stringify(support));
  }
});

test('dispatching a kill method with no bound target fails closed as unverified, retryable', async () => {
  const stub = {
    async call(route) {
      if (route === 'status') return { ready: true, alive: true, busy: false, health: 20, food: 20,
        on_ground: true, pos: [0, 64, 0], dimension: 'overworld', busy: null };
      if (route === 'inventory') return { items: [] };
      if (route === 'get_entities') return { entities: [] };
      return {};
    },
  };
  const registry = createLegacyMethodRegistry({
    client: stub,
    readFacts: async () => createTaskFacts({ now: () => 1 }),
    facilities: [], now: () => 1,
  });
  const at = 1000;
  const intent = { schemaVersion: '1.0.0', id: 'intent-kill-1', nodeId: 'node-kill-1',
    methodId: 'kill:beef', scope: { worldId: 'world-kill', sessionId: 'session-kill', runId: 'run-kill' },
    eventSequence: 1, planRevision: 1, requestedAt: at,
    budget: { deadlineAt: at + 1000, runDeadlineAt: at + 1000, maxAttempts: 1, maxModelCalls: 0,
      attemptsUsed: 0, modelCallsUsed: 0 } };
  const receipt = await registry.dispatch({ methodId: 'kill:beef', intent, executions: 1,
    deadlineAt: at + 1000, inventory: {} });
  assert.equal(receipt.status, 'failed');
  assert.equal(receipt.recovery, 'retry_allowed');
  assert.equal(receipt.error.code, 'kill_target_unverified');
  assert.equal(receipt.operationId, intent.id);
});

test('kill leaf compiles with its target bound and a stable node key across recompiles', () => {
  const target = { entityId: 'cow-1', name: 'cow', pos: [1, 64, 0], dimension, sourceEventId: 'ev-cow' };
  const leaf = { kind: 'kill', methodId: 'kill:beef', item: 'beef', count: 1, outputCount: 1, target };
  const completion = { kind: 'item', item: 'minecraft:beef', quantity: 1, scope: 'current' };
  const budget = { runDeadlineAt: 9000, deadlineAt: 8500, maxAttempts: 12, maxModelCalls: 1,
    attemptsUsed: 0, modelCallsUsed: 0 };
  const compile = () => compileLegacyPlan({
    scope: { runId: 'run-key', sessionId: 'session-key', worldId: 'world-key' },
    achievementId: 'goal-key', stageId: 'stage-key', completion,
    budget, planRevision: 1, factRevision: 1, leaves: [leaf],
  });
  const first = compile();
  const second = compile();
  assert.equal(first.nodes[1].instanceKey, second.nodes[1].instanceKey,
    'same target recompiles to the same stable instance key');
  assert.equal(first.nodes[1].completion.eventType, 'killed_batch');

  const otherTarget = { ...target, entityId: 'cow-2', pos: [4, 64, 2] };
  const other = compileLegacyPlan({
    scope: { runId: 'run-key', sessionId: 'session-key', worldId: 'world-key' },
    achievementId: 'goal-key', stageId: 'stage-key', completion,
    budget, planRevision: 1, factRevision: 1,
    leaves: [{ ...leaf, target: otherTarget }],
  });
  assert.notEqual(first.nodes[1].instanceKey, other.nodes[1].instanceKey,
    'a different target binds a different node key');
});

test('cooked beef chain resolves through kill:beef against the observed cow', () => {
  const current = facts({ coal: 1, iron_sword: 1 }, {
    facilities: [{ type: 'furnace', pos: [2, 64, 0], dimension, sourceEventId: 'ev-furnace' }],
    knownEntities: [{ ...entity(), entityId: 'cow-1', sourceEventId: 'ev-cow', observedAt: 1 }],
  });
  const result = resolveTask({ goal: goal('cooked_beef'), facts: current });
  assert.equal(result.status, 'ready', result.reason);
  const killLeaves = walk(result.tree).filter(node => node.kind === 'kill');
  assert.equal(killLeaves.length, 1);
  assert.equal(killLeaves[0].methodId, 'kill:beef');
  assert.equal(killLeaves[0].item, 'beef');
  assert.equal(killLeaves[0].target.entityId, 'cow-1');
  assert.equal(killLeaves[0].target.name, 'cow');
  assert.equal(killLeaves[0].target.dimension, dimension);
});

const failClosedCases = [
  ['no sword held', { coal: 1 }, [{ ...entity(), entityId: 'cow-1', sourceEventId: 'ev-cow', observedAt: 1 }]],
  ['no observed mob', { coal: 1, iron_sword: 1 }, []],
  ['mob observation lacks sourceEventId', { coal: 1, iron_sword: 1 },
    [{ ...entity(), entityId: 'cow-1', sourceEventId: null, observedAt: 1 }]],
  ['mob in another dimension', { coal: 1, iron_sword: 1 },
    [{ ...entity(), entityId: 'cow-1', dimension: 'minecraft:the_nether', sourceEventId: 'ev-cow', observedAt: 1 }]],
  ['mob outside the 16-block sight radius', { coal: 1, iron_sword: 1 },
    [{ ...entity(), entityId: 'cow-1', pos: [30, 64, 0], sourceEventId: 'ev-cow', observedAt: 1 }]],
  ['mob record lacks a boundable entity id', { coal: 1, iron_sword: 1 },
    [{ ...entity(), entityId: null, sourceEventId: 'ev-cow', observedAt: 1 }]],
];

for (const [label, inventory, entities] of failClosedCases) {
  test(`kill planning fails closed: ${label}`, () => {
    const current = facts(inventory, {
      facilities: [{ type: 'furnace', pos: [2, 64, 0], dimension, sourceEventId: 'ev-furnace' }],
      knownEntities: entities,
    });
    const result = resolveTask({ goal: goal('cooked_beef'), facts: current });
    assert.notEqual(result.status, 'success');
    const killLeaves = walk(result.tree ?? null).filter(node => node.kind === 'kill');
    assert.equal(killLeaves.length, 0, 'no kill leaf may be emitted without a viable bound target');
  });
}

function controllerTask(id, output, quantity, crafted) {
  const item = { kind: 'item', item: output, quantity, scope: 'current' };
  const completion = crafted ? { kind: 'all', conditions: [item,
    { kind: 'event', eventType: 'crafted', subject: output, quantity, scope: 'run', sourceConstraint: null }] } : item;
  const target = { item: output, quantity, mode: 'total' };
  return { goal: { schemaVersion: '1.0.0', id, title: id, score: 1, contentStatus: 'implemented',
    eligibility: 'eligible', eligibilityEvidenceIds: ['rule:offline'], requiredCapabilities: [], routes: [],
    sources: [{ document: 'test fixture', revision: '1', license: null, adaptation: 'Synthetic offline goal.' }],
    completion }, target };
}

test('controller requests a passive-mob observation only for a goal closure that can kill', async t => {
  const directories = [];
  t.after(() => directories.forEach(d => fs.rmSync(d, { recursive: true, force: true })));
  const scope = { worldId: 'world:gate', sessionId: 'session:gate', runId: 'run:gate' };
  const versions = { code: 'offline-fixture', catalog: 'fixture', config: 'fixture', prompt: 'fixture', model: null };
  const at = Date.now();
  const budget = { runDeadlineAt: at + 5000, deadlineAt: at + 5000, maxAttempts: 1,
    maxModelCalls: 0, attemptsUsed: 0, modelCallsUsed: 0 };

  const runWith = async (output, counts) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kill-gate-'));
    directories.push(directory);
    const animalQueries = [];
    const client = new CompetitionClient({ baseUrl: 'http://127.0.0.1:9', serialObservations: true });
    client.call = async (route, body) => {
      if (route === 'status') return { ready: true, alive: true, busy: false, health: 20, food: 20,
        on_ground: true, pos: [0, 64, 0], dimension: 'overworld', busy: null };
      if (route === 'inventory') return { items: Object.entries(counts).filter(([, n]) => n > 0)
        .map(([name, count]) => ({ name, count })) };
      if (route === 'get_entities') {
        // The baseline survival snapshot queries hostile/animal/player at radius
        // 24; the gated kill query is the single-type ['animal'] radius-16 one.
        if (body?.radius === 16 && body.types?.length === 1 && body.types[0] === 'animal') {
          animalQueries.push(body);
        }
        return { entities: [] };
      }
      if (route === 'find_blocks') return { blocks: [] };
      if (route === 'get_block') return { name: 'air', pos: body?.pos ?? [0, 64, 0] };
      if (route === 'move_to') return { pos: [body?.x ?? 0, body?.y ?? 64, body?.z ?? 0] };
      if (route === 'advancements') return { ready: false };
      if (route === 'craft') {
        if (body.item === 'oak_planks' && counts.oak_log > 0) {
          counts.oak_log--; counts.oak_planks = (counts.oak_planks ?? 0) + 4; return { gained: 4 };
        }
        throw new Error('missing_fixture_recipe_input');
      }
      if (route === 'stop') return {};
      throw new Error(`unexpected:${route}`);
    };
    const result = await runAchievementController({ directory, client, budget, scope: { ...scope,
      runId: `run:gate:${output}` }, versions, task: controllerTask(`generic:${output}`, output, 1, false),
      maxIterations: 1 });
    return { result, animalQueries };
  };

  const craftGoal = await runWith('minecraft:oak_planks', { oak_log: 1 });
  assert.equal(craftGoal.animalQueries.length, 0, 'craft-only closure adds no mob observation query');

  const killClosure = await runWith('minecraft:cooked_beef', {});
  assert.ok(killClosure.animalQueries.length >= 1, 'smelt-of-kill closure requests a passive-mob query');
  assert.deepEqual(killClosure.animalQueries[0].types, ['animal']);
  assert.equal(killClosure.animalQueries[0].radius, 16);
  assert.notEqual(killClosure.result.status, 'success', 'no cow observed: the kill chain must not complete');
});
