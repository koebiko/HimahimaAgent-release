import test from 'node:test';
import assert from 'node:assert/strict';
import { proveNoEffect, proveBlockedCollection } from '../../src/competition/task-engine/bridge/reconciliation.js';
import { validateProtocol } from '../../src/competition/task-engine/protocol/index.js';

const scope = { worldId: 'w', sessionId: 's', runId: 'r' };
const intent = { id: 'op', scope };
const node = { id: 'node', completion: { subject: 'batch:craft' } };
function input(kind = 'craft') {
  return { intent, node, context: { operationId: 'op', beforeInventory: { iron_ingot: 4 },
    reconcileStartedAt: 10, leaf: { kind, facility: { type: 'blast_furnace', pos: [1, 64, 1] } } },
    facts: { status: { ready: true, busy: null }, inventory: { iron_ingot: 4 },
      observations: ['status', 'inventory'].map(query => ({ query, outcome: 'known', startedAt: 11, endedAt: 12, eventId: query })) },
    snapshot: { ledger: { facts: [] } }, sequence: 3, at: 12 };
}
test('no-effect recovery binds fresh idle public observations to the original operation', () => {
  const proof = proveNoEffect(input());
  assert.ok(proof);
  validateProtocol('Fact', proof.facts[0]); validateProtocol('Evidence', proof.evidence[0]);
  assert.equal(proof.facts[0].operationId, 'op');
  const changed = input(); changed.facts.inventory.iron_ingot = 3;
  assert.equal(proveNoEffect(changed), null);
  const stale = input(); stale.context.reconcileStartedAt = 13;
  assert.equal(proveNoEffect(stale), null);
});
test('smelt recovery requires an empty inactive bound furnace and collection never assumes no residual effect', () => {
  const value = input('smelt');
  assert.equal(proveNoEffect(value), null);
  value.furnaceView = { window: 'blast_furnace', info: { burning: false }, sections: { input: [], fuel: [], output: [] } };
  value.context.beforeFurnace = structuredClone(value.furnaceView);
  assert.ok(proveNoEffect(value));
  value.furnaceView.sections.output.push({ name: 'iron_ingot', count: 1 });
  assert.equal(proveNoEffect(value), null);
  assert.equal(proveNoEffect(input('collect')), null);
});

test('a fresh unchanged selected source plus unchanged inventory proves a collect had no effect', () => {
  const value = input('collect');
  value.context.leaf.source = {block:'oak_log',pos:[1,64,0],dimension:'minecraft:overworld'};
  value.facts.blockObservations = [{name:'oak_log',pos:[1,64,0],dimension:'minecraft:overworld',sourceEventId:'source'}];
  value.facts.observations.push({query:'get_block',outcome:'known',startedAt:11,endedAt:12,eventId:'source'});
  assert.ok(proveNoEffect(value));
  value.facts.blockObservations[0].name = 'air';
  assert.equal(proveNoEffect(value),null,'a mined source must not be rewritten as no effect');
});

test('blocked collection proves inspected residual state without fabricating collection success', () => {
  const value = input('collect');
  value.context.leaf.item = 'oak_log';
  value.context.leaf.source = { block: 'oak_log', pos: [1, 64, 0], dimension: 'minecraft:overworld' };
  value.facts.blockObservations = [{ name: 'air', pos: [1, 64, 0], dimension: 'minecraft:overworld', sourceEventId: 'block' }];
  value.facts.observations.push(...['get_block', 'get_entities'].map(query => ({ query, outcome: 'known',
    startedAt: 11, endedAt: 12, eventId: query === 'get_block' ? 'block' : 'drops' })));
  const proof = proveBlockedCollection(value);
  assert.ok(proof);
  assert.equal(proof.facts[0].eventType, 'operation_blocked');
  assert.equal(proof.facts[0].subject, node.completion.subject);
  assert.equal(proof.facts[0].operationId, intent.id);
  value.facts.knownDrops = [{ item: 'oak_log', pos: [1, 64, 0], observedAt: 12 }];
  assert.equal(proveBlockedCollection(value), null, 'unresolved drops cannot be attributed to a different source');
  value.facts.knownDrops = [];
  value.facts.status.busy = 'dig';
  assert.equal(proveBlockedCollection(value), null);
  value.facts.status.busy = null;
  value.facts.observations.find(entry => entry.eventId === 'block').startedAt = 1;
  assert.equal(proveBlockedCollection(value), null);
});
