import assert from 'node:assert/strict';
import test from 'node:test';

const load = () => import('../../src/competition/task-engine/iron-expedition.js');

test('iron expedition round-trips route, phase and return state', async () => {
  const { createIronExpedition, snapshotIronExpedition, restoreIronExpedition } = await load();
  const trip = createIronExpedition();
  trip.entry = { dimension: 'overworld', pos: [10, 64, 10] };
  trip.stairPath = [[10, 64, 10], [10, 63, 10]];
  trip.cavePath = [[10, 62, 10], [11, 62, 10]];
  trip.visitedCave.add('12,62,10');
  trip.rejected.add('9,62,10');
  trip.changedEdges.add('10,62,10|11,62,10');
  trip.previousRoutes.set('10,64,10', { point: [10, 64, 10], surfaceY: 64 });
  trip.unreachableAnimals.set('cow:1', { at: 5 });
  trip.phase = 'dig';
  trip.direction = 'north';
  trip.nextTorch = 3;
  trip.returned = true;
  const json = JSON.parse(JSON.stringify(snapshotIronExpedition(trip)));
  const restored = restoreIronExpedition(json);
  assert.deepEqual(restored.entry, trip.entry);
  assert.deepEqual(restored.path, trip.path);
  assert.deepEqual([...restored.protectedSupports], [...trip.protectedSupports]);
  assert.equal(restored.phase, 'dig');
  assert.equal(restored.direction, 'north');
  assert.equal(restored.nextTorch, 3);
  assert.equal(restored.returned, true);
  assert.ok(restored.visitedCave.has('12,62,10'));
  assert.ok(restored.rejected.has('9,62,10'));
  assert.ok(restored.changedEdges.has('10,62,10|11,62,10'));
  assert.equal(restored.previousRoutes.get('10,64,10').surfaceY, 64);
  assert.ok(restored.unreachableAnimals.has('cow:1'));
  assert.equal(restored.canUseEntrance([10, 64, 10]), false);
  restored.beginReturn('supplies');
  assert.equal(restored.phase, 'return');
  assert.deepEqual(restored.resumePath, trip.path);
});

test('iron expedition snapshot of a fresh trip restores to supplies phase', async () => {
  const { createIronExpedition, snapshotIronExpedition, restoreIronExpedition } = await load();
  const restored = restoreIronExpedition(JSON.parse(JSON.stringify(snapshotIronExpedition(createIronExpedition()))));
  assert.equal(restored.phase, 'supplies');
  assert.equal(restored.entry, null);
  assert.deepEqual(restored.path, []);
});