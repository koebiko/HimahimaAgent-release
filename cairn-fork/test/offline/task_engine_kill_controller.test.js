import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CompetitionClient } from '../../src/competition/adapter.js';
import { runAchievementController } from '../../src/competition/task-engine/controller.js';

const scope = { worldId: 'world:kill-controller', sessionId: 'session:kill-controller', runId: 'run:kill-controller' };
const versions = { code: 'offline-fixture', catalog: 'fixture', config: 'fixture', prompt: 'fixture', model: null };

function controllerTask(id, output, quantity) {
  const item = { kind: 'item', item: output, quantity, scope: 'current' };
  return { goal: { schemaVersion: '1.0.0', id, title: id, score: 1, contentStatus: 'implemented',
    eligibility: 'eligible', eligibilityEvidenceIds: ['rule:offline'], requiredCapabilities: [], routes: [],
    sources: [{ document: 'test fixture', revision: '1', license: null, adaptation: 'Synthetic offline goal, no live claim.' }],
    completion: item },
    target: { item: output, quantity, mode: 'total' },
    requirements: { craftedThisRun: false }, sourceConstraints: [] };
}

test('controller dispatches the resolver-bound cow to the hunt runtime and records the kill', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kill-controller-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const counts = { iron_sword: 1, coal: 1 };
  const attacks = [];
  let cowAlive = true;
  const client = new CompetitionClient({ baseUrl: 'http://127.0.0.1:9', serialObservations: true });
  client.call = async (route, body) => {
    if (route === 'status') return { ready: true, alive: true, busy: false, health: 20, food: 20,
      on_ground: true, pos: [0, 64, 0], dimension: 'overworld', nearest_hostile: null };
    if (route === 'inventory') return { items: Object.entries(counts).filter(([, n]) => n > 0)
      .map(([name, count]) => ({ name, count })) };
    if (route === 'advancements') return { ready: false };
    if (route === 'find_blocks') return { blocks: [{ name: 'furnace', pos: [2, 64, 0] }] };
    if (route === 'get_block') return { name: 'furnace', pos: body?.pos ?? [2, 64, 0] };
    if (route === 'get_entities') {
      if (body?.types?.includes('item')) return { entities: [] };
      return { entities: cowAlive ? [{ id: 'cow-1', name: 'cow', type: 'animal', pos: [1, 64, 0],
        health: 10, dist: 1, dimension: 'overworld' }] : [] };
    }
    if (route === 'events') return { since: 0, last_seq: cowAlive ? 0 : 1, total: cowAlive ? 0 : 1,
      events: cowAlive ? [] : [{ seq: 1, type: 'pickup', item: 'beef', count: 1 }] };
    if (route === 'attack') {
      attacks.push(body);
      assert.equal(body.entity_id, 'cow-1');
      assert.deepEqual(body.stop_on, ['hurt', 'death']);
      cowAlive = false;
      counts.beef = 1;
      return { killed: true, hits: 1, inventory: {} };
    }
    if (route === 'window/view') return { window: 'furnace',
      sections: { input: [], fuel: [], output: [] }, info: { burning: false } };
    if (route === 'stop') return {};
    throw new Error(`unexpected:${route}`);
  };

  const at = Date.now();
  const budget = { runDeadlineAt: at + 30000, deadlineAt: at + 30000, maxAttempts: 20,
    maxModelCalls: 0, attemptsUsed: 0, modelCallsUsed: 0 };
  const result = await runAchievementController({ directory, client, budget,
    scope: { ...scope, runId: 'run:kill-chain' }, versions,
    task: controllerTask('generic:cooked_beef', 'minecraft:cooked_beef', 1), maxIterations: 20 });

  // Kill stage only: the smelt tail needs a full furnace state machine in the
  // mock and is covered by the existing smelt suite; this test proves the kill
  // leaf reached the hunt runtime against the resolver-bound target.
  assert.equal(attacks.length, 1, 'the bound cow is attacked exactly once');
  assert.equal(attacks[0].entity_id, 'cow-1');
  const killEvent = result.facts.events.find(event => event.kind === 'kill' && event.item === 'beef');
  assert.ok(killEvent, 'a kill fact is recorded');
  const killNode = result.runtime.nodes.find(node => node.methodId?.startsWith('resource:kill:'));
  assert.ok(killNode, 'a hunt node is planned');
  const killReceipt = result.runtime.receipts.find(receipt => receipt.nodeId === killNode.id);
  assert.ok(killReceipt, 'a kill receipt is recorded');
  assert.equal(killReceipt.status, 'success');
  assert.equal(result.facts.producedThisRun.beef, 1);
  assert.equal(counts.beef, 1);
  assert.ok(result.facts.events.some(event => event.kind === 'kill' && event.item === 'beef'));
});

test('when two cows share the area, only the resolver-bound entity_id is attacked', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kill-controller-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const counts = { iron_sword: 1, coal: 1 };
  const attacks = [];
  let cowAlive = true;
  const client = new CompetitionClient({ baseUrl: 'http://127.0.0.1:9', serialObservations: true });
  client.call = async (route, body) => {
    if (route === 'status') return { ready: true, alive: true, busy: false, health: 20, food: 20,
      on_ground: true, pos: [0, 64, 0], dimension: 'overworld', nearest_hostile: null };
    if (route === 'inventory') return { items: Object.entries(counts).filter(([, n]) => n > 0)
      .map(([name, count]) => ({ name, count })) };
    if (route === 'advancements') return { ready: false };
    if (route === 'find_blocks') return { blocks: [{ name: 'furnace', pos: [2, 64, 0] }] };
    if (route === 'get_block') return { name: 'furnace', pos: body?.pos ?? [2, 64, 0] };
    if (route === 'get_entities') {
      if (body?.types?.includes('item')) return { entities: [] };
      const cows = [{ id: 'cow-1', name: 'cow', type: 'animal', pos: [1, 64, 0],
        health: 10, dist: 1, dimension: 'overworld' },
        { id: 'cow-2', name: 'cow', type: 'animal', pos: [3, 64, 0],
        health: 10, dist: 3, dimension: 'overworld' }];
      return { entities: cowAlive ? cows : cows.filter(cow => cow.id !== 'cow-1') };
    }
    if (route === 'events') return { since: 0, last_seq: cowAlive ? 0 : 1, total: cowAlive ? 0 : 1,
      events: cowAlive ? [] : [{ seq: 1, type: 'pickup', item: 'beef', count: 1 }] };
    if (route === 'attack') {
      attacks.push(body);
      counts.beef = 1;
      if (body.entity_id === 'cow-1') { cowAlive = false; return { killed: true, hits: 1, inventory: {} }; }
      return { killed: false, hits: 0, inventory: {} };
    }
    if (route === 'window/view') return { window: 'furnace',
      sections: { input: [], fuel: [], output: [] }, info: { burning: false } };
    if (route === 'stop') return {};
    throw new Error(`unexpected:${route}`);
  };

  const at = Date.now();
  const budget = { runDeadlineAt: at + 30000, deadlineAt: at + 30000, maxAttempts: 20,
    maxModelCalls: 0, attemptsUsed: 0, modelCallsUsed: 0 };
  const result = await runAchievementController({ directory, client, budget,
    scope: { ...scope, runId: 'run:kill-two-cows' }, versions,
    task: controllerTask('generic:cooked_beef', 'minecraft:cooked_beef', 1), maxIterations: 20 });

  assert.ok(attacks.length >= 1, 'the bound cow is attacked');
  assert.ok(attacks.every(body => body.entity_id === 'cow-1'),
    `every attack targets the bound cow-1, not cow-2: ${JSON.stringify(attacks.map(a => a.entity_id))}`);
  assert.ok(!attacks.some(body => body.entity_id === 'cow-2'), 'the other cow is never attacked');
  assert.equal(counts.beef, 1);
  assert.ok(result.facts.events.some(event => event.kind === 'kill' && event.item === 'beef'));
});
