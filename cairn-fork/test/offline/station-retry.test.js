import assert from 'node:assert/strict';
import test from 'node:test';

const loadWork = () => import('../../src/competition/task-engine/plan-work.js');
const loadLedger = () => import('../../src/competition/task-engine/plan-ledger.js');

// A crafting-table station is a place the demand keeps naming; one failed walk must not hide it
// while the gather clusters keep their attempted-set exclusion.
test('an attempted station stays available until its crafting table is blocked', async () => {
  const { taskCandidates } = await loadWork();
  const { createPlanLedger } = await loadLedger();
  let clock = 1000;
  const ledger = createPlanLedger({ finalGoal: 'furnace:1', now: () => clock });
  const world = { status: { pos: [0.5, 64, 0.5], dimension: 'overworld' }, inventory: {} };
  const goal = { kind: 'item', item: 'furnace', quantity: 1, key: 'furnace:1', source: 'graph' };
  const work = { station: { op: 'craft', item: 'furnace', pos: [3, 64, 2] }, blocks: ['stone'] };
  const scan = { entities: [], blocks: [{ name: 'stone', pos: [2, 64, 0] }] };

  const first = taskCandidates(goal, world, work, scan, ledger);
  const station = first.find(candidate => candidate.kind === 'station');
  const gather = first.find(candidate => candidate.kind === 'gather');
  assert.ok(station && gather, JSON.stringify(first.map(candidate => candidate.id)));
  ledger.attempted.add(station.id);
  ledger.attempted.add(gather.id);

  const second = taskCandidates(goal, world, work, scan, ledger);
  assert.ok(second.some(candidate => candidate.id === station.id), 'the station stays available');
  assert.ok(!second.some(candidate => candidate.id === gather.id), 'the gather stays attempted');

  ledger.blockAnchor('overworld', 'crafting_table', [3, 64, 2]);
  assert.ok(!taskCandidates(goal, world, work, scan, ledger).some(candidate => candidate.id === station.id),
    'a blocked crafting table hides its station');
});
// A real placement failure without a pos (furnace in the open) must back off, not blacklist:
// the attempted entry lapses after its TTL and the same station becomes available again.
test('an attempted placeless furnace returns after its TTL', async () => {
  const { taskCandidates } = await loadWork();
  const { createPlanLedger } = await loadLedger();
  let clock = 1000;
  const ledger = createPlanLedger({ finalGoal: 'iron_ingot:3', now: () => clock });
  const world = { status: { pos: [0.5, 42, 0.5], dimension: 'overworld' }, inventory: {} };
  const goal = { kind: 'item', item: 'iron_ingot', quantity: 3, key: 'iron_ingot:3', source: 'graph' };
  const work = { station: { op: 'place', item: 'furnace' } };
  const scan = { entities: [], blocks: [] };
  const station = taskCandidates(goal, world, work, scan, ledger)
    .find(candidate => candidate.kind === 'station');
  assert.ok(station);
  ledger.attempted.add(station.id, 30000);
  assert.ok(!taskCandidates(goal, world, work, scan, ledger).some(candidate => candidate.id === station.id),
    'the failed placement is cooled for its TTL');
  clock += 30001;
  assert.ok(taskCandidates(goal, world, work, scan, ledger).some(candidate => candidate.id === station.id),
    'the station returns after the TTL instead of staying blacklisted');
});
// The 180 s cooldown is a facility anchor: the same block coordinates are only unblocked for
// the facility type that failed, in the dimension that failed.
test('station cooldowns are keyed by dimension, facility type and block position', async () => {
  const { taskCandidates } = await loadWork();
  const { createPlanLedger } = await loadLedger();
  let clock = 1000;
  const ledger = createPlanLedger({ finalGoal: 'iron_ingot:3', now: () => clock });
  const world = { status: { pos: [0.5, 64, 0.5], dimension: 'overworld' }, inventory: { raw_iron: 3 } };
  const goal = { kind: 'item', item: 'iron_ingot', quantity: 3, key: 'iron_ingot:3', source: 'graph' };
  const work = { station: { op: 'check_furnace', type: 'furnace', output: 'iron_ingot', pos: [3, 64, 2] } };
  const scan = { entities: [], blocks: [] };

  const station = () => taskCandidates(goal, world, work, scan, ledger)
    .find(candidate => candidate.kind === 'station');
  assert.ok(station());
  ledger.blockAnchor('overworld', 'crafting_table', [3, 64, 2], 180000);
  assert.ok(station(), 'a blocked crafting table at the same block must not hide the furnace');
  ledger.blockAnchor('overworld', 'furnace', [3, 64, 2], 180000);
  assert.equal(station(), undefined, 'the failed furnace itself is hidden');
  assert.equal(taskCandidates(goal, { ...world, status: { ...world.status, dimension: 'the_nether' } },
    work, scan, ledger).find(candidate => candidate.kind === 'station')?.pos.join(','), '3,64,2',
  'the same coordinates in another dimension stay available');
  clock += 180001;
  assert.ok(station(), 'the cooldown lapses after 180 s');
});

// An empty idle furnace is skipped while its access cooldown runs; a furnace that still holds
// inputs or output keeps its facility state and must still be selected after the cooldown.
test('furnace selection skips only an empty cooled furnace and keeps stocked facilities', async () => {
  const { inspectWork } = await loadWork();
  const { createPlanLedger } = await loadLedger();
  let clock = 1000;
  const ledger = createPlanLedger({ finalGoal: 'iron_ingot:3', now: () => clock });
  ledger.facilities.set('overworld:1,64,1', { id: 'overworld:1,64,1', dimension: 'overworld', type: 'furnace',
    pos: [1, 64, 1], state: 'idle' });
  ledger.facilities.set('overworld:9,64,1', { id: 'overworld:9,64,1', dimension: 'overworld', type: 'furnace',
    pos: [9, 64, 1], state: 'idle' });
  const world = { at: clock, status: { dimension: 'overworld', pos: [0.5, 64, 0.5] }, inventory: { raw_iron: 3, coal: 1 } };
  const goal = { kind: 'item', item: 'iron_ingot', quantity: 3, key: 'iron_ingot:3', source: 'graph' };

  ledger.blockAnchor('overworld', 'furnace', [1, 64, 1], 180000);
  assert.deepEqual(inspectWork(goal, world, ledger).station?.pos, [9, 64, 1],
    'the cooled empty furnace is replaced by the reachable one');

  ledger.facilities.set('overworld:1,64,1', { id: 'overworld:1,64,1', dimension: 'overworld', type: 'furnace',
    pos: [1, 64, 1], state: 'burning', checkAt: clock, output: 'iron_ingot',
    stock: [{ name: 'raw_iron', count: 3 }] });
  assert.deepEqual(inspectWork(goal, world, ledger).station?.pos, [1, 64, 1],
    'a stocked furnace is never hidden by an access cooldown');
  clock += 180001;
  ledger.facilities.set('overworld:1,64,1', { id: 'overworld:1,64,1', dimension: 'overworld', type: 'furnace',
    pos: [1, 64, 1], state: 'idle' });
  assert.deepEqual(inspectWork(goal, world, ledger).station?.pos, [1, 64, 1],
    'the nearest furnace returns after the cooldown');
});

test('a remembered table above the body is not a craft site; the carried table is placed', async () => {
  const { inspectWork, taskCandidates } = await loadWork();
  const { createPlanLedger } = await loadLedger();
  const ledger = createPlanLedger({ finalGoal: 'stone_pickaxe:1', now: () => 1000 });
  ledger.landmarks.set('overworld:crafting_table', [[0, 70, 0]]);
  const world = { status: { dimension: 'overworld', pos: [0.5, 64, 0.5] },
    inventory: { cobblestone: 3, stick: 2, crafting_table: 1 }, at: 1000 };
  const goal = { kind: 'item', item: 'stone_pickaxe', quantity: 1, key: 'stone_pickaxe:1', source: 'graph' };
  const work = inspectWork(goal, world, ledger);
  assert.deepEqual(work.station, { op: 'place', item: 'crafting_table' },
    'a table six blocks above the body is not reachable; the carried table must be placed');
  const candidates = taskCandidates(goal, world,
    { station: { op: 'craft', item: 'stone_pickaxe', pos: [0, 70, 0] } }, { entities: [], blocks: [] }, ledger);
  assert.equal(candidates.some(candidate => candidate.kind === 'station'), false,
    'the unreachable craft site must not be offered');
});
