import test from 'node:test';
import assert from 'node:assert/strict';
import { executeLeaf } from '../../src/competition/task-engine/executor.js';
import { readTaskFacts, createTaskFacts, createVerifiedProgressEvidence, recordTaskProgress } from '../../src/competition/task-engine/facts.js';
import { executeRuntimeSkill } from '../../src/competition/runtime.js';
import { evaluateKillEffect } from '../../src/competition/task-engine/bridge/reconciliation.js';
import { validateSkillCall, validateAdvisorPlan, RUNTIME_ONLY_SKILL_NAMES } from '../../src/skills/schema.js';
import { retryFingerprint } from '../../src/competition/task-engine/engine.js';
import { RETREAT_HEALTH } from '../../src/competition/core-skills.js';

const dimension = 'minecraft:overworld';
const deadline = () => Date.now() + 10000;

const cow = (entityId, pos, dist = 1) => ({
  id: entityId, name: 'cow', type: 'animal', pos, health: 10, dist, dimension,
});

function huntFixture({ counts = {}, entities = [], drops = [], health = 20, events = [], attack } = {}) {
  const calls = [];
  const client = {
    calls,
    async call(route, body) {
      calls.push({ route, body });
      if (route === 'status') return { ready: true, alive: true, busy: false, health, food: 20,
        on_ground: true, pos: [0, 64, 0], dimension: 'overworld', nearest_hostile: null };
      if (route === 'inventory') return { items: Object.entries(counts).filter(([, n]) => n > 0)
        .map(([name, count]) => ({ name, count })) };
      if (route === 'get_entities') return { entities: body?.types?.[0] === 'item' ? drops : entities };
      if (route === 'events') return { since: 0, last_seq: events.at(-1)?.seq ?? 0, total: events.length, events };
      if (route === 'attack') return attack?.(body) ?? (counts.beef = (counts.beef ?? 0) + 1,
        { killed: true, hits: 1, inventory: {} });
      if (route === 'stop') return {};
      if (route === 'move_to') return {};
      throw Object.assign(new Error(route), { code: 'unexpected_route' });
    },
    async snapshot() {
      return { http: { ready: true, alive: true, busy: false }, health,
        position: { x: 0, y: 64, z: 0, dimension },
        inventory: Object.entries(counts).filter(([, n]) => n > 0)
          .map(([name, count]) => ({ name, count })),
        nearbyHostiles: [], hazardFlags: {} };
    },
  };
  return { client, calls, counts };
}

const killLeaf = target => ({ kind: 'kill', key: `kill-beef:${target.entityId}`, item: 'beef',
  count: 1, outputCount: 1, target });

test('kill executor binds the resolver target: two nearby cows, attack only the bound entity_id', async () => {
  const bound = cow('cow-1', [1, 64, 0], 1);
  const other = cow('cow-2', [4, 64, 2], 3);
  const { client, calls, counts } = huntFixture({ entities: [bound, other] });
  const facts = await readTaskFacts(client, { getEntities: [{ radius: 16, types: ['animal'] }] });
  const target = facts.knownEntities.find(entry => entry.entityId === 'cow-1');
  let receivedCall;
  const result = await executeLeaf({ client, facts, deadlineAt: deadline(), leaf: killLeaf(target),
    executeRuntimeSkillFn: async (_, call) => {
      receivedCall = call;
      counts.beef = 1;
      return { ok: true, state: { item: 'beef', gained: { beef: 1 }, killed: true, entityId: 'cow-1', hits: 1 } };
    } });
  assert.equal(result.ok, true, result.reason);
  assert.equal(receivedCall.skill, 'hunt');
  assert.equal(receivedCall.params.entity_id, 'cow-1');
  assert.equal(receivedCall.params.name, 'cow');
  assert.equal(receivedCall.params.item, 'beef');
  assert.notEqual(receivedCall.params.entity_id, 'cow-2');
  assert.ok(!calls.some(entry => entry.route === 'attack' && entry.body.entity_id === 'cow-2'));
  assert.equal(result.facts.producedThisRun.beef, 1);
  const event = result.facts.events.at(-1);
  assert.equal(event.kind, 'kill');
  assert.equal(event.evidence.actionSkill, 'hunt');
});

test('kill executor blocks when the bound target is no longer observed', async () => {
  const { client, calls } = huntFixture({ entities: [] });
  const facts = await readTaskFacts(client, { getEntities: [{ radius: 16, types: ['animal'] }] });
  const target = { entityId: 'cow-1', name: 'cow', pos: [1, 64, 0], dimension, sourceEventId: 'ev-cow' };
  const result = await executeLeaf({ client, facts, deadlineAt: deadline(), leaf: killLeaf(target),
    executeRuntimeSkillFn: async () => assert.fail('skill must not run without a bound target') });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'kill_target_unverified');
  assert.equal(calls.filter(entry => entry.route === 'attack').length, 0);
});

test('kill executor reports observation-unknown when the entity scan fails', async () => {
  const client = {
    calls: [],
    async call(route) {
      if (route === 'status') return { ready: true, alive: true, busy: false, health: 20, food: 20,
        on_ground: true, pos: [0, 64, 0], dimension: 'overworld' };
      if (route === 'inventory') return { items: [] };
      if (route === 'get_entities') throw Object.assign(new Error('boom'), { code: 'request_failed' });
      throw Object.assign(new Error(route), { code: 'unexpected_route' });
    },
    async snapshot() { return this.call('status'); },
  };
  const facts = await readTaskFacts(client);
  const target = { entityId: 'cow-1', name: 'cow', pos: [1, 64, 0], dimension, sourceEventId: 'ev-cow' };
  const result = await executeLeaf({ client, facts, deadlineAt: deadline(), leaf: killLeaf(target),
    executeRuntimeSkillFn: async () => assert.fail('skill must not run on an unknown observation') });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'kill_target_observation_unknown');
});

test('kill executor blocks on a stale roster record when the latest scan fails, zero attacks', async () => {
  let entityScans = 0;
  const calls = [];
  const client = {
    calls,
    async call(route) {
      calls.push({ route });
      if (route === 'status') return { ready: true, alive: true, busy: false, health: 20, food: 20,
        on_ground: true, pos: [0, 64, 0], dimension: 'overworld' };
      if (route === 'inventory') return { items: [] };
      if (route === 'get_entities') {
        entityScans += 1;
        if (entityScans === 1) return { entities: [cow('cow-1', [1, 64, 0])] };
        throw Object.assign(new Error('boom'), { code: 'request_failed' });
      }
      throw Object.assign(new Error(route), { code: 'unexpected_route' });
    },
    async snapshot() { return this.call('status'); },
  };
  const facts = await readTaskFacts(client, { getEntities: [{ radius: 16, types: ['animal'] }] });
  const target = facts.knownEntities.find(entry => entry.entityId === 'cow-1');
  assert.ok(target, 'the stale roster record is present from the earlier scan');
  const result = await executeLeaf({ client, facts, deadlineAt: deadline(), leaf: killLeaf(target),
    executeRuntimeSkillFn: async () => assert.fail('skill must not run from a stale roster record') });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'kill_target_observation_unknown');
  assert.equal(calls.filter(entry => entry.route === 'attack').length, 0);
});

test('kill executor treats a current successful scan as known despite a stale historical unknown query', async () => {
  const bound = cow('cow-1', [1, 64, 0]);
  const { client, counts } = huntFixture({ entities: [bound] });
  const prior = createTaskFacts();
  prior.unknownQueries.push({ query: 'get_entities', reason: 'request_failed' });
  const facts = await readTaskFacts(client, { previousFacts: prior,
    getEntities: [{ radius: 16, types: ['animal'] }] });
  const target = facts.knownEntities.find(entry => entry.entityId === 'cow-1');
  assert.ok(target, 'the current scan records the bound entity');
  let receivedCall;
  const result = await executeLeaf({ client, facts, deadlineAt: deadline(), leaf: killLeaf(target),
    executeRuntimeSkillFn: async (_, call) => { receivedCall = call; counts.beef = 1;
      return { ok: true, state: { item: 'beef', gained: { beef: 1 }, killed: true, entityId: 'cow-1', hits: 1 } }; } });
  assert.equal(result.ok, true, result.reason);
  assert.equal(receivedCall.params.entity_id, 'cow-1');
});

test('kill executor rejects a receipt that did not kill the bound entity', async () => {
  const bound = cow('cow-1', [1, 64, 0]);
  const { client, counts } = huntFixture({ entities: [bound] });
  const facts = await readTaskFacts(client, { getEntities: [{ radius: 16, types: ['animal'] }] });
  const target = facts.knownEntities[0];
  for (const state of [
    { item: 'beef', gained: { beef: 1 }, killed: false, entityId: 'cow-1', hits: 1 },
    { item: 'beef', gained: { beef: 1 }, killed: true, entityId: 'cow-2', hits: 1 },
  ]) {
    const result = await executeLeaf({ client, facts, deadlineAt: deadline(), leaf: killLeaf(target),
      executeRuntimeSkillFn: async () => ({ ok: true, state }) });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'leaf_receipt_unverified');
  }
  assert.equal(counts.beef, undefined);
});

test('kill executor requires the observed inventory delta to match the receipt', async () => {
  const bound = cow('cow-1', [1, 64, 0]);
  const { client } = huntFixture({ entities: [bound] });
  const facts = await readTaskFacts(client, { getEntities: [{ radius: 16, types: ['animal'] }] });
  const target = facts.knownEntities[0];
  const result = await executeLeaf({ client, facts, deadlineAt: deadline(), leaf: killLeaf(target),
    executeRuntimeSkillFn: async () => ({ ok: true,
      state: { item: 'beef', gained: { beef: 0 }, killed: true, entityId: 'cow-1', hits: 1 } }) });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'leaf_output_unverified');
});

test('hunt skill kills the bound mob, passes stop_on hurt/death, and sweeps drops', async () => {
  const bound = cow('cow-1', [1, 64, 0]);
  const { client, calls, counts } = huntFixture({ entities: [bound], drops: [] });
  let attackBody;
  const result = await executeRuntimeSkill(client,
    { skill: 'hunt', params: { entity_id: 'cow-1', name: 'cow', item: 'beef', count: 1, max_hits: 2 } },
    { taskEngine: true, reactive: true });
  assert.equal(result.ok, true, result.reason);
  attackBody = calls.find(entry => entry.route === 'attack').body;
  assert.equal(attackBody.entity_id, 'cow-1');
  assert.deepEqual(attackBody.stop_on, ['hurt', 'death']);
  assert.equal(result.state.killed, true);
  assert.equal(result.state.entityId, 'cow-1');
  assert.equal(result.state.gained.beef, 1);
  assert.equal(counts.beef, 1);
});

test('hunt retreats at the planned 6 HP line: stop then flee, no attack', async () => {
  const bound = cow('cow-1', [1, 64, 0]);
  const { client, calls } = huntFixture({ entities: [bound], health: RETREAT_HEALTH - 1 });
  const result = await executeRuntimeSkill(client,
    { skill: 'hunt', params: { entity_id: 'cow-1', name: 'cow', item: 'beef', count: 1 } },
    { taskEngine: true, reactive: true });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'retreat_health');
  assert.ok(calls.some(entry => entry.route === 'stop'), 'opening retreat stops the current action');
  assert.ok(calls.some(entry => entry.route === 'get_entities'
    && entry.body?.types?.includes('hostile')), 'the flee sub-skill scans hostiles');
  assert.ok(!calls.some(entry => entry.route === 'attack'), 'no attack before the retreat line');
});

test('hunt does not swap to another same-name mob when the bound entity left the radius', async () => {
  const other = cow('cow-2', [4, 64, 2], 3);
  const { client, calls } = huntFixture({ entities: [other] });
  const result = await executeRuntimeSkill(client,
    { skill: 'hunt', params: { entity_id: 'cow-1', name: 'cow', item: 'beef', count: 1 } },
    { taskEngine: true, reactive: true });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'kill_target_unverified');
  assert.equal(calls.filter(entry => entry.route === 'attack').length, 0);
});

test('hunt refuses to engage with a hostile nearby', async () => {
  const calls = [];
  const client = {
    calls,
    async call(route, body) {
      calls.push({ route, body });
      if (route === 'status') return { ready: true, alive: true, busy: false, health: 20, food: 20,
        on_ground: true, pos: [0, 64, 0], dimension: 'overworld',
        nearest_hostile: { name: 'zombie', dist: 6 } };
      if (route === 'inventory') return { items: [] };
      if (route === 'get_entities') return { entities: [cow('cow-1', [1, 64, 0])] };
      if (route === 'stop') return {};
      throw Object.assign(new Error(route), { code: 'unexpected_route' });
    },
    async snapshot() {
      return { http: { ready: true, alive: true, busy: false }, health: 20,
        position: { x: 0, y: 64, z: 0, dimension }, inventory: [],
        nearbyHostiles: [{ name: 'zombie', distance: 6 }], hazardFlags: {} };
    },
  };
  const result = await executeRuntimeSkill(client,
    { skill: 'hunt', params: { entity_id: 'cow-1', name: 'cow', item: 'beef', count: 1 } },
    { taskEngine: true, reactive: true });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'unsafe_hostile_near');
  assert.ok(!calls.some(entry => entry.route === 'attack'));
});

test('hunt reports survival when the target survives the hit budget', async () => {
  const bound = cow('cow-1', [1, 64, 0]);
  const { client } = huntFixture({ entities: [bound], attack: () => ({ killed: false, hits: 1, inventory: {} }) });
  const result = await executeRuntimeSkill(client,
    { skill: 'hunt', params: { entity_id: 'cow-1', name: 'cow', item: 'beef', count: 1, max_hits: 2 } },
    { taskEngine: true, reactive: true });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'kill_target_survived');
});

test('hunt reports no inventory gain when the mob vanished without a drop', async () => {
  const calls = [];
  let seen = true;
  const client = {
    calls,
    async call(route, body) {
      calls.push({ route, body });
      if (route === 'status') return { ready: true, alive: true, busy: false, health: 20, food: 20,
        on_ground: true, pos: [0, 64, 0], dimension: 'overworld', nearest_hostile: null };
      if (route === 'inventory') return { items: [] };
      if (route === 'get_entities') return { entities: body?.types?.[0] === 'item' ? []
        : (seen ? [cow('cow-1', [1, 64, 0])] : []) };
      if (route === 'attack') { seen = false; return { killed: true, hits: 1, inventory: {} }; }
      if (route === 'stop') return {};
      throw Object.assign(new Error(route), { code: 'unexpected_route' });
    },
    async snapshot() {
      return { http: { ready: true, alive: true, busy: false }, health: 20,
        position: { x: 0, y: 64, z: 0, dimension }, inventory: [], nearbyHostiles: [], hazardFlags: {} };
    },
  };
  const result = await executeRuntimeSkill(client,
    { skill: 'hunt', params: { entity_id: 'cow-1', name: 'cow', item: 'beef', count: 1 } },
    { taskEngine: true, reactive: true });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'kill_no_inventory_gain');
  assert.ok(calls.some(entry => entry.route === 'attack'));
});

test('facts ingest pickup events with seq dedup and restore them across refreshes', async () => {
  const events = [
    { seq: 1, type: 'pickup', item: 'beef', count: 1 },
    { seq: 2, type: 'pickup', item: 'beef', count: 1 },
  ];
  const client = huntFixture({ events }).client;
  const first = await readTaskFacts(client, { getEvents: [{ limit: 64 }] });
  assert.equal(first.serverEvents.length, 2);
  assert.deepEqual(first.serverEvents.map(entry => entry.seq), [1, 2]);
  const restored = await readTaskFacts(client, { previousFacts: first, getEvents: [{ since: 2, limit: 64 }] });
  assert.equal(restored.serverEvents.length, 2, 'prior events are retained; replay dedups by seq');
  assert.equal(restored.serverEvents.at(-1).item, 'beef');
});

test('kill progress evidence requires a hunt step, killed receipt and matching gain', () => {
  const facts = createTaskFacts({ now: () => 1 });
  facts.inventoryObservations.push({ eventId: 'inv-before', outcome: 'known', counts: {}, dimension });
  facts.inventoryObservations.push({ eventId: 'inv-after', outcome: 'known', counts: { beef: 1 }, dimension });
  const valid = { ok: true, steps: [{ call: { skill: 'hunt', params: { entity_id: 'cow-1' } },
    ok: true, state: { item: 'beef', gained: { beef: 1 }, killed: true, entityId: 'cow-1' } }] };
  const token = createVerifiedProgressEvidence(facts, { item: 'beef', count: 1, kind: 'kill',
    eventId: 'task-output-1', actionResult: valid, beforeInventoryEventId: 'inv-before',
    afterInventoryEventId: 'inv-after' });
  recordTaskProgress(facts, token);
  assert.equal(facts.events.at(-1).kind, 'kill');

  const badState = { ok: true, steps: [{ call: { skill: 'hunt', params: { entity_id: 'cow-1' } },
    ok: true, state: { item: 'beef', gained: { beef: 1 }, killed: false } }] };
  assert.throws(() => createVerifiedProgressEvidence({ ...facts, events: [] },
    { item: 'beef', count: 1, kind: 'kill', eventId: 'task-output-2', actionResult: badState,
      beforeInventoryEventId: 'inv-before', afterInventoryEventId: 'inv-after' }),
    /progress_evidence_unverified/);
});

test('hunt is a registered runtime-only skill with a strict parameter whitelist', () => {
  assert.ok(RUNTIME_ONLY_SKILL_NAMES.includes('hunt'));
  assert.equal(validateSkillCall({ skill: 'hunt', params: {
    entity_id: 'cow-1', name: 'cow', item: 'beef', count: 1, max_hits: 2, timeout: 15000 } }).ok, true);
  assert.equal(validateSkillCall({ skill: 'hunt', params: { entity_id: 'cow-1', rogue: true } }).ok, false);
  assert.equal(validateAdvisorPlan([{ skill: 'hunt', params: { entity_id: 'cow-1' } }]).ok, false);
});

test('retry fingerprint observes raw kill drops so blocked kill nodes clear after real progress', () => {
  const leaf = { kind: 'kill', key: 'kill:beef', item: 'beef', target: { entityId: 'cow-1' } };
  const before = { inventory: {}, position: { dimension } };
  const after = { inventory: { beef: 1 }, position: { dimension } };
  assert.notEqual(retryFingerprint(leaf, before, 'kill_no_inventory_gain'),
    retryFingerprint(leaf, after, 'kill_no_inventory_gain'));
});

const killTarget = { entityId: 'cow-1', name: 'cow', pos: [1, 64, 0], dimension };
const killLeafForVerify = { kind: 'kill', item: 'beef', count: 1, outputCount: 1, target: killTarget };

function verifyFacts({ entities = [], inventory = {}, events = [], entityUnknown = false } = {}) {
  const observations = [];
  if (!entityUnknown) observations.push({ eventId: 'ev-entities', query: 'get_entities', outcome: 'known', startedAt: 1, endedAt: 1 });
  observations.push({ eventId: 'ev-inv', query: 'inventory', outcome: 'known', startedAt: 1, endedAt: 1 });
  const roster = entities.map(entry => entityUnknown ? entry : { ...entry, sourceEventId: 'ev-entities' });
  return { observations, unknownQueries: entityUnknown ? [{ query: 'get_entities' }] : [],
    knownEntities: roster, inventoryObservations: [{ eventId: 'ev-inv', counts: inventory }],
    inventory, serverEvents: events };
}

test('verifyEffect branch 1: bound target still alive → known, unsatisfied', () => {
  const facts = verifyFacts({ entities: [{ entityId: 'cow-1', name: 'cow', pos: [1, 64, 0], dimension }] });
  const result = evaluateKillEffect({ facts, leaf: killLeafForVerify, beforeInventory: {}, beforeEventSeq: 0 });
  assert.equal(result.known, true);
  assert.equal(result.satisfied, false);
  assert.deepEqual(result.evidenceIds, ['ev-entities']);
});

test('verifyEffect branch 2: target gone, stock gained and pickup attributed → known, satisfied', () => {
  const facts = verifyFacts({ inventory: { beef: 1 },
    events: [{ seq: 1, type: 'pickup', item: 'beef', count: 1 }] });
  const result = evaluateKillEffect({ facts, leaf: killLeafForVerify, beforeInventory: {}, beforeEventSeq: 0 });
  assert.equal(result.known, true);
  assert.equal(result.satisfied, true);
  assert.ok(result.evidenceIds.includes('ev-inv'));
});

test('verifyEffect branch 3: target gone without a matching drop → known, unsatisfied', () => {
  const facts = verifyFacts({ inventory: {}, events: [] });
  const result = evaluateKillEffect({ facts, leaf: killLeafForVerify, beforeInventory: {}, beforeEventSeq: 0 });
  assert.equal(result.known, true);
  assert.equal(result.satisfied, false);
  assert.deepEqual(result.evidenceIds, ['ev-inv']);
});

test('verifyEffect branch 3b: stock gained but no attributed pickup event does not count as a kill', () => {
  const facts = verifyFacts({ inventory: { beef: 1 }, events: [] });
  const result = evaluateKillEffect({ facts, leaf: killLeafForVerify, beforeInventory: {}, beforeEventSeq: 0 });
  assert.equal(result.known, true);
  assert.equal(result.satisfied, false);
});

test('verifyEffect branch 4: entity observation unavailable → unknown, no judgement', () => {
  const facts = verifyFacts({ entityUnknown: true });
  const result = evaluateKillEffect({ facts, leaf: killLeafForVerify, beforeInventory: {}, beforeEventSeq: 0 });
  assert.equal(result.known, false);
  assert.equal(result.satisfied, false);
  assert.deepEqual(result.evidenceIds, []);
});

test('verifyEffect branch 4b: no entity observation at all, gain and pickup still do not prove a kill', () => {
  const facts = { observations: [{ eventId: 'ev-inv', query: 'inventory', outcome: 'known', startedAt: 1, endedAt: 1 }],
    unknownQueries: [], knownEntities: [],
    inventoryObservations: [{ eventId: 'ev-inv', counts: { beef: 1 } }],
    inventory: { beef: 1 }, serverEvents: [{ seq: 1, type: 'pickup', item: 'beef', count: 1 }] };
  const result = evaluateKillEffect({ facts, leaf: killLeafForVerify, beforeInventory: {}, beforeEventSeq: 0 });
  assert.equal(result.known, false);
  assert.equal(result.satisfied, false);
  assert.deepEqual(result.evidenceIds, []);
});
