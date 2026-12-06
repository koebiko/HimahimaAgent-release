import test from 'node:test';
import assert from 'node:assert/strict';
import { createMethodRegistry } from '../../src/competition/task-engine/registry/index.js';
import { classifyResourceLeafFailure, registerResourceLeaf } from '../../src/competition/task-engine/bridge/resource-backend.js';
import { createTaskFacts } from '../../src/competition/task-engine/facts.js';
import { validateProtocol } from '../../src/competition/task-engine/protocol/index.js';

test('T3 discovery dispatch uses the actual leaf backend and public observations, including an empty result', async () => {
  const registry = createMethodRegistry(), calls = [];
  let facts = createTaskFacts();
  const client = { call: async (route, body) => {
    calls.push({ route, body });
    if (route === 'status') return { ready: true, health: 20, alive: true, busy: false, on_ground: true,
      pos: [0, 64, 0], dimension: 'overworld' };
    if (route === 'inventory') return { items: [] };
    if (route === 'find_blocks') return { blocks: [] };
    throw new Error(`unexpected ${route}`);
  } };
  const leaf = { kind: 'discover', key: 'discovery', item: 'oak_log', types: ['oak_log'], radius: 16, limit: 16 };
  const binding = registerResourceLeaf(registry, { leaf, client, readFacts: () => facts,
    onResult: result => { facts = result.facts; } });
  assert.equal(registry.checkSupport({ methodId: binding.methodId }).status, 'supported');
  const at = Date.now();
  const intent = { schemaVersion: '1.0.0', id: 'op:discovery', nodeId: 'node:discovery', methodId: binding.methodId,
    scope: { worldId: 'world', sessionId: 'session', runId: 'run' }, eventSequence: 1, planRevision: 1,
    budget: { runDeadlineAt: at + 5000, deadlineAt: at + 5000, maxAttempts: 2, attemptsUsed: 0,
      maxModelCalls: 0, modelCallsUsed: 0 }, requestedAt: at };
  const receipt = await registry.dispatch({ ...binding, intent, signal: new AbortController().signal, deadlineAt: at + 5000 });
  validateProtocol('ExecutionReceipt', receipt);
  assert.equal(receipt.status, 'success'); assert.ok(receipt.evidenceIds.length > 0);
  assert.equal(calls.filter(entry => entry.route === 'find_blocks').length, 1);
  assert.equal(facts.knownSources.length, 0, 'a successful empty search does not create a resource');
});

test('T3 backend identity ignores observation IDs and distinguishes physical source bindings', () => {
  const registry = createMethodRegistry();
  const options = { client: { call() { throw new Error('planning must not dispatch'); } }, readFacts: () => createTaskFacts() };
  const leaf = { kind: 'collect', item: 'oak_log', count: 1, source: { block: 'oak_log',
    dimension: 'minecraft:overworld', pos: [1, 64, 0], sourceEventId: 'observation:1' } };
  const first = registerResourceLeaf(registry, { ...options, leaf });
  const second = registerResourceLeaf(registry, { ...options, leaf: { ...leaf,
    source: { ...leaf.source, sourceEventId: 'observation:2' } } });
  assert.equal(first.methodId, second.methodId);
  const other = registerResourceLeaf(registry, { ...options, leaf: { ...leaf, source: { ...leaf.source, pos: [2, 64, 0] } } });
  assert.notEqual(first.methodId, other.methodId);
});

test('T3 smelting registers an indivisible fuel batch and retains the facility contract', () => {
  const registry = createMethodRegistry();
  const binding = registerResourceLeaf(registry, {
    client: { call() { throw new Error('registration must not dispatch'); } }, readFacts: () => createTaskFacts(),
    leaf: { kind: 'smelt', item: 'iron_ingot', count: 8, outputCount: 8, input: 'iron_ore',
      inputs: { iron_ore: 8, coal: 1 }, facility: { type: 'blast_furnace', dimension: 'overworld',
        pos: [0, 64, 0], bindingId: 'facility:blast' } },
  });
  const method = registry.getMethod(binding.methodId);
  assert.equal(binding.executions, 1);
  assert.equal(method.outputPerExecution, 8);
  assert.deepEqual(method.inputs.map(({ item, quantity }) => [item, quantity]),
    [['minecraft:iron_ore', 8], ['minecraft:coal', 1]]);
  assert.equal(method.sourceConstraints[0].bindingId, 'facility:blast');
  const plan = registry.resolve({ target: { item: 'minecraft:iron_ingot', quantity: 8, mode: 'total' },
    inventory: { 'minecraft:iron_ore': 8, 'minecraft:coal': 1 },
    facilities: [{ type: 'minecraft:blast_furnace', bindingId: 'facility:blast', verified: true }] });
  assert.equal(plan.status, 'ready');
  assert.equal(plan.steps[0].executions, 1);
});

test('path_not_found before a dig is known not to have applied and can reach parent-route recovery', () => {
  assert.deepEqual(classifyResourceLeafFailure({ reason: 'path_not_found', dispatched: true }), {
    failureReason: 'path_not_found',
    effectKnowledge: 'known',
    status: 'failed',
    recoveryScope: 'parent_route',
    residualEvidenceIds: [],
    progress: { quantity: 0, evidenceIds: [] },
  });
});

test('an ambiguous dispatched execution remains unknown and requires reconciliation', () => {
  assert.equal(classifyResourceLeafFailure({ reason: 'execution_timeout', dispatched: true }).effectKnowledge, 'unknown');
  assert.equal(classifyResourceLeafFailure({ reason: 'execution_timeout', dispatched: true }).recoveryScope, 'local');
});
