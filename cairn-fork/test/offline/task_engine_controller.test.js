import test from 'node:test';
import assert from 'node:assert/strict';
import { validateProtocol } from '../../src/competition/task-engine/protocol/index.js';
import { compileLegacyPlan } from '../../src/competition/task-engine/bridge/plan.js';
import { bindReceiptToCommit, publicFactsToLedgerChanges } from '../../src/competition/task-engine/bridge/observations.js';

const scope = { worldId: 'world:test', sessionId: 'session:test', runId: 'run:test' };
const budget = { runDeadlineAt: 9000, deadlineAt: 8500, maxAttempts: 12, maxModelCalls: 1,
  attemptsUsed: 0, modelCallsUsed: 0 };
const wrap = fields => ({ schemaVersion: '1.0.0', ...fields });
const item = (name, quantity = 1) => ({ kind: 'item', item: name, quantity, scope: 'current' });
const batch = eventType => ({ kind: 'event', eventType, subject: `batch:${eventType}`, quantity: 1,
  scope: 'run', sourceConstraint: null });

test('legacy resolver steps become a persistent M0 task tree with stable IDs and namespace-aware resources', () => {
  const leaves = [
    { kind: 'discover', item: 'oak_log', types: ['oak_log'], methodId: 'find:oak_log', key: 'legacy:discover:oak' },
    { kind: 'collect', item: 'oak_log', count: 4, methodId: 'collect:oak_log', key: 'legacy:collect:oak',
      source: { block: 'oak_log', dimension: 'minecraft:overworld', pos: [1, 2, 3], sourceEventId: 'api:source:1' } },
    { kind: 'craft', item: 'iron_pickaxe', count: 1, methodId: 'iron_pickaxe', key: 'legacy:craft:pickaxe' },
  ];
  const input = { scope, achievementId: 'benchmark:iron-tools', stageId: 'benchmark:iron-tools:stage',
    completion: { kind: 'all', conditions: [item('minecraft:iron_ingot', 3), item('iron_pickaxe')] },
    budget, planRevision: 3, factRevision: 4,
    leaves };
  const first = compileLegacyPlan(input);
  const second = compileLegacyPlan({ ...input, planRevision: 3,
    leaves: leaves.map(leaf => leaf.source ? { ...leaf, source: { ...leaf.source, sourceEventId: 'api:source:2' } } : leaf) });
  assert.deepEqual(first.nodes.map(node => node.id), second.nodes.map(node => node.id));
  assert.ok(first.nodes.every(node => validateProtocol('TaskNode', node)));
  const root = first.nodes.find(node => node.parentId === null);
  const steps = first.nodes.filter(node => node.parentId === root.id);
  assert.equal(root.methodId, null);
  assert.equal(steps.length, 3);
  assert.deepEqual(steps[1].dependencyIds, [steps[0].id]);
  assert.deepEqual(steps[2].dependencyIds, [steps[1].id]);
  assert.equal(root.completion.conditions[0].item, 'minecraft:iron_ingot');
  assert.equal(steps[0].completion.eventType, 'search_completed_batch');
  assert.match(steps[0].completion.subject, /^batch:/);
  assert.equal(first.expansion.planRevision, 3);
  assert.equal(first.expansion.factRevision, 4);
});

test('public facts keep their source event and do not invent evidence for unknown or unmatched events', () => {
  const runtime = { run: { scope, eventSequence: 8 }, ledger: { evidence: [], facts: [] } };
  const observedAt = 1000;
  const facts = {
    inventory: { iron_ingot: 2 },
    inventoryObservations: [{ eventId: 'api:inventory:1', observedAt, counts: { iron_ingot: 2 }, dimension: 'minecraft:overworld' }],
    observations: [
      { eventId: 'api:inventory:1', query: 'inventory', queryKey: 'inventory', outcome: 'known', endedAt: observedAt },
      { eventId: 'api:find:2', query: 'find_blocks', queryKey: 'find_blocks:blast_furnace:16:64', outcome: 'unknown', endedAt: observedAt },
      { eventId: 'api:find:empty', query: 'find_blocks', queryKey: 'find_blocks:oak_log:16:64', outcome: 'known', endedAt: observedAt },
    ],
    knownSources: [], blockObservations: [], facilities: [],
    events: [{ id: 'task-output:3', item: 'iron_ingot', count: 2, kind: 'smelt',
      evidence: { beforeInventoryEventId: 'api:inventory:0', afterInventoryEventId: 'api:inventory:1', actionSkill: 'smelt' },
      source: { furnaceType: 'blast_furnace', facilitySourceEventId: 'api:find:facility',
        pos: [4, 5, 6], dimension: 'minecraft:overworld', withdrawalEventId: 'task-output:3' } }],
  };
  const changes = publicFactsToLedgerChanges(facts, { scope, eventSequence: 9, observedAt,
    previousFacts: runtime.ledger.facts, evidenceIds: runtime.ledger.evidence.map(entry => entry.id) });
  assert.ok(changes.evidence.some(entry => entry.origin === 'public_api' && entry.reference.includes('api:inventory:1')));
  assert.ok(changes.evidence.some(entry => entry.origin === 'skill_receipt' && entry.reference.includes('api:inventory:0')) === false);
  assert.ok(changes.facts.some(entry => entry.kind === 'inventory' && entry.subject === 'minecraft:iron_ingot'));
  assert.ok(!changes.facts.some(entry => entry.kind === 'event' && entry.subject === 'minecraft:iron_ingot'));
  assert.ok(!changes.facts.some(entry => entry.kind === 'event' && entry.evidenceIds.includes('api:find:2')));
  assert.ok(changes.facts.some(entry => entry.kind === 'event' && entry.eventType === 'search_completed'));
  assert.ok(!changes.facts.some(entry => entry.kind === 'event' && entry.eventType === 'source_observed'));
  const inventory = changes.facts.find(entry => entry.kind === 'inventory');
  assert.equal(Object.hasOwn(inventory, 'eventType'), false);
});

test('discover and navigate batches are completed only by their executed public observations', () => {
  const observedAt = 1000;
  const executionRequestedAt = 990;
  const discoverFacts = {
    inventory: {},
    observations: [{ eventId: 'api:find:oak', query: 'find_blocks', queryKey: 'find_blocks:oak_log:16:64',
      outcome: 'known', startedAt: 990, endedAt: observedAt }],
    knownSources: [{ item: 'oak_log', block: 'oak_log', pos: [4, 64, 7],
      dimension: 'minecraft:overworld', sourceEventId: 'api:find:oak' }],
  };
  const discoverCompletion = batch('search_completed_batch');
  const discoverChanges = publicFactsToLedgerChanges(discoverFacts, {
    scope, eventSequence: 9, observedAt, observedAfter: executionRequestedAt,
    operationId: 'operation:discover', nodeId: 'node:discover',
    completion: discoverCompletion, executionResult: { ok: true },
    executionLeaf: { kind: 'discover', types: ['minecraft:oak_log'], radius: 16, limit: 64 },
  });
  const discoverEvent = discoverChanges.facts.find(entry =>
    entry.kind === 'event' && entry.eventType === 'search_completed_batch');
  assert.ok(discoverEvent);
  assert.equal(discoverEvent.subject, discoverCompletion.subject);
  assert.equal(discoverEvent.location, null);

  const navigateFacts = {
    inventory: {},
    status: { ready: true, alive: true, health: 20, busy: false, pos: [2.25, 64, 3.1],
      dimension: 'minecraft:overworld' },
    position: { pos: [2.25, 64, 3.1], dimension: 'minecraft:overworld' },
    observations: [{ eventId: 'api:status:after-goto', query: 'status', queryKey: 'status',
      outcome: 'known', startedAt: 990, endedAt: observedAt }],
  };
  const navigateCompletion = batch('position_verified_batch');
  const navigateChanges = publicFactsToLedgerChanges(navigateFacts, {
    scope, eventSequence: 10, observedAt, observedAfter: executionRequestedAt,
    operationId: 'operation:navigate', nodeId: 'node:navigate',
    completion: navigateCompletion, executionResult: { ok: true },
    executionLeaf: { kind: 'navigate', pos: [2, 64, 3], range: 0.5, dimension: 'minecraft:overworld' },
  });
  const navigateEvent = navigateChanges.facts.find(entry =>
    entry.kind === 'event' && entry.eventType === 'position_verified_batch');
  assert.ok(navigateEvent);
  assert.equal(navigateEvent.subject, navigateCompletion.subject);
  assert.deepEqual(navigateEvent.location,
    { dimension: 'minecraft:overworld', coordinates: [2.25, 64, 3.1] });
});

test('discover and navigate batches fail closed when leaf evidence is unrelated, stale, or out of range', () => {
  const observedAt = 1000;
  const executionRequestedAt = 990;
  const completion = { discover: batch('search_completed_batch'), navigate: batch('position_verified_batch') };
  const discoverFacts = {
    inventory: {},
    observations: [{ eventId: 'api:find:oak', query: 'find_blocks', queryKey: 'find_blocks:oak_log:16:64',
      outcome: 'known', startedAt: 990, endedAt: observedAt }],
    knownSources: [{ item: 'oak_log', block: 'oak_log', pos: [4, 64, 7],
      dimension: 'minecraft:overworld', sourceEventId: 'api:find:oak' }],
  };
  const navigateFacts = {
    inventory: {},
    status: { ready: true, alive: true, health: 20, busy: false, pos: [2.25, 64, 3.1],
      dimension: 'minecraft:overworld' },
    position: { pos: [2.25, 64, 3.1], dimension: 'minecraft:overworld' },
    observations: [{ eventId: 'api:status:after-goto', query: 'status', queryKey: 'status',
      outcome: 'known', startedAt: 990, endedAt: observedAt }],
  };
  const findBatch = changes => changes.facts.some(entry =>
    entry.kind === 'event' && entry.eventType === 'search_completed_batch');
  const navigateBatch = changes => changes.facts.some(entry =>
    entry.kind === 'event' && entry.eventType === 'position_verified_batch');
  const convert = (facts, eventSequence, leaf, result = { ok: true }, extra = {}) =>
    publicFactsToLedgerChanges(facts, { scope, eventSequence, observedAt,
      observedAfter: executionRequestedAt, operationId: `operation:${eventSequence}`,
      nodeId: `node:${eventSequence}`, completion: leaf?.kind === 'navigate'
        ? completion.navigate : completion.discover, executionResult: result, executionLeaf: leaf, ...extra });

  assert.equal(findBatch(convert(discoverFacts, 11, {
    kind: 'discover', types: ['minecraft:stone'], radius: 16, limit: 64,
  })), false);
  assert.equal(findBatch(convert(discoverFacts, 12, {
    kind: 'discover', types: ['minecraft:oak_log'], radius: 32, limit: 64,
  })), false);
  assert.equal(findBatch(convert(discoverFacts, 13, {
    kind: 'discover', types: ['minecraft:oak_log'], radius: 16, limit: 32,
  })), false);
  assert.equal(findBatch(convert(discoverFacts, 14, {
    kind: 'discover', types: ['minecraft:oak_log'], radius: 16, limit: 64,
    blocks: [{ name: 'minecraft:oak_log', pos: [5, 64, 7] }],
  })), false);
  assert.equal(findBatch(convert(discoverFacts, 15, null)), false);
  assert.equal(findBatch(convert(discoverFacts, 16, {
    kind: 'discover', types: ['minecraft:oak_log'], radius: 16, limit: 64,
  }, { ok: true }, { observedAfter: observedAt + 1 })), false);
  assert.equal(navigateBatch(convert(navigateFacts, 17, {
    kind: 'navigate', pos: [10, 64, 10], range: 0.5, dimension: 'minecraft:overworld',
  })), false);
  assert.equal(navigateBatch(convert(navigateFacts, 18, {
    kind: 'navigate', pos: [2, 64, 3], range: 0.5, dimension: 'minecraft:the_nether',
  })), false);
  assert.equal(navigateBatch(convert(navigateFacts, 19, {
    kind: 'navigate', pos: [2, 64, 3], range: 0.5, dimension: 'minecraft:overworld',
  }, { ok: true }, { observedAfter: observedAt + 1 })), false);
});

test('completed semantic batch gets a new persisted generation only for a repeated deficit', () => {
  const common = { scope, achievementId: 'benchmark:resource', stageId: 'benchmark:resource:stage',
    completion: item('minecraft:iron_pickaxe'), factRevision: 0, leaves: [{ kind: 'collect', item: 'cobblestone',
      count: 4, outputCount: 4, methodId: 'resource:collect:stone',
      source: { block: 'stone', dimension: 'minecraft:overworld', pos: [4, 64, 9], sourceEventId: 'volatile:1' } }] };
  const first = compileLegacyPlan({ ...common, budget, planRevision: 1 });
  const firstBatch = first.nodes[1];
  const completedBatch = { ...firstBatch, status: 'completed', budget: { ...firstBatch.budget, attemptsUsed: 1 },
    attempts: [{ operationId: 'operation:one', receiptId: 'receipt:one', methodId: firstBatch.methodId }] };
  const afterConsumption = { ...budget, attemptsUsed: 1 };
  const replenished = compileLegacyPlan({ ...common, budget: afterConsumption, planRevision: 2,
    existingNodes: [{ ...first.nodes[0], budget: { ...budget, attemptsUsed: 1 } }, completedBatch] });
  const secondBatch = replenished.nodes[1];
  assert.notEqual(secondBatch.id, firstBatch.id);
  assert.notEqual(secondBatch.completion.subject, firstBatch.completion.subject);
  assert.equal(secondBatch.budget.attemptsUsed, 0);
  assert.equal(replenished.expansion.budget.attemptsUsed, 1);
  assert.equal(replenished.nodes[0].budget.attemptsUsed, 1);
  const observationRefresh = compileLegacyPlan({ ...common, budget: afterConsumption, planRevision: 3,
    existingNodes: [...replenished.nodes, completedBatch] });
  assert.equal(observationRefresh.nodes[1].id, secondBatch.id);
  assert.equal(observationRefresh.nodes[1].completion.subject, secondBatch.completion.subject);
});

test('a prior aggregate collect event cannot satisfy a later node-bound collection batch', async () => {
  const first = compileLegacyPlan({ scope, achievementId: 'benchmark:resource', stageId: 'benchmark:resource:stage',
    completion: item('minecraft:stone_pickaxe'), budget, planRevision: 1, factRevision: 0,
    leaves: [{ kind: 'collect', item: 'cobblestone', count: 4, methodId: 'collect:stone',
      source: { block: 'stone', dimension: 'minecraft:overworld', pos: [1, 64, 1] } }] });
  const firstNode = first.nodes[1];
  const completed = { ...firstNode, status: 'completed', budget: { ...firstNode.budget, attemptsUsed: 1 } };
  const second = compileLegacyPlan({ scope, achievementId: 'benchmark:resource', stageId: 'benchmark:resource:stage',
    completion: item('minecraft:stone_pickaxe'), budget: { ...budget, attemptsUsed: 1 }, planRevision: 2, factRevision: 0,
    existingNodes: [first.nodes[0], completed], leaves: [{ kind: 'collect', item: 'cobblestone', count: 4,
      methodId: 'collect:stone', source: { block: 'stone', dimension: 'minecraft:overworld', pos: [1, 64, 1] } }] });
  const laterNode = second.nodes[1];
  const ledger = { facts: [{ kind: 'event', eventType: 'collected', subject: 'minecraft:cobblestone',
    quantity: 4, knowledge: 'known', evidenceIds: ['evidence:old'], expiresAt: null }] };
  const { evaluateCondition } = await import('../../src/competition/task-engine/ledger/index.js');
  assert.equal(evaluateCondition(ledger, laterNode.completion, laterNode.id, 1000).satisfied, false);
  ledger.facts.push({ kind: 'event', eventType: 'collected_batch', subject: firstNode.completion.subject,
    quantity: 4, knowledge: 'known', evidenceIds: ['evidence:first'], expiresAt: null });
  assert.equal(evaluateCondition(ledger, laterNode.completion, laterNode.id, 1000).satisfied, false);
});

test('raw backend receipt is resequenced to the next atomic M2 commit without losing evidence identity', () => {
  const raw = wrap({ id: 'receipt:raw', scope, eventSequence: 2, operationId: 'operation:1', nodeId: 'node:1',
    status: 'success', effectFactIds: [], evidenceIds: ['evidence:public:1'], residualFactIds: [], error: null,
    recovery: 'none', startedAt: 100, endedAt: 200 });
  const committed = bindReceiptToCommit(raw, { nextEventSequence: 11, scope,
    acceptedEvidenceIds: ['evidence:public:1'] });
  assert.equal(committed.eventSequence, 11);
  assert.deepEqual(committed.evidenceIds, raw.evidenceIds);
  assert.equal(raw.eventSequence, 2);
});
