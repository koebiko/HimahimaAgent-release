import assert from 'node:assert/strict';
import test from 'node:test';
import { combatFixtures, harnessCombatFixtures, navigationFixtures, verifyCombat, verifyCombatHandoff } from '../../scripts/basic-action-fixtures.js';

const fixtures = new Map(navigationFixtures.map(scene => [scene.id, scene]));
const combat = new Map(combatFixtures.map(scene => [scene.id, scene]));
const event = (kind, ms, details = {}) => ({ kind, ms, ...details });

test('navigation fixtures retain the requested distances and wall-clock limits', () => {
  const dig = fixtures.get('mixed-dig');
  assert.equal(dig.cuts.length, 20);
  assert.equal(dig.cuts.filter(cut => cut.block === 'dirt').length, 10);
  assert.equal(dig.budgetMs, 40000);
  assert.equal(fixtures.get('wall-step').budgetMs, 6000);
  assert.equal(fixtures.get('bridge-five').bridge.length, 5);
  assert.equal(fixtures.get('bridge-five').budgetMs, 7000);
  assert.equal(fixtures.get('shallow-seven').waterCells.length, 7);
  assert.equal(fixtures.get('shallow-seven').budgetMs, 14000);
  assert.equal(fixtures.get('deep-fourteen').waterCells.length, 14);
  assert.equal(fixtures.get('deep-fourteen').budgetMs, 20000);
  const forward = fixtures.get('combo-forward');
  const reverse = fixtures.get('combo-reverse');
  assert.deepEqual(forward.start, reverse.end);
  assert.deepEqual(forward.end, reverse.start);
  assert.deepEqual(forward.blocks, reverse.blocks);
  assert.equal(forward.budgetMs, 40000);
  assert.equal(reverse.budgetMs, 40000);
  assert.equal(fixtures.get('sealed').budgetMs, 15000);
  assert.equal(fixtures.get('bridge-no-stock').budgetMs, 10000);
});

test('zombie and spider checks require task interruption, stone sword, real damage and resume', () => {
  for (const id of ['zombie-during-dig', 'spider-during-move']) {
    const fixture = combat.get(id);
    const trace = [
      event('threat', 0, { target: 17 }), event('stopped', 100, { action: fixture.interrupted }),
      event('equipped', 300, { item: 'stone_sword' }), event('swung', 450),
      event('damage', 500, { target: 17, healthBefore: 20, healthAfter: 15 }),
      event('disengaged', 2600), event('resumed', 2750, { action: fixture.interrupted }),
    ];
    assert.equal(verifyCombat(fixture, trace), true);
    assert.equal(verifyCombat(fixture, trace.filter(entry => entry.kind !== 'stopped')), false);
    assert.equal(verifyCombat(fixture, trace.slice(0, -1)), false);
    assert.equal(verifyCombat(fixture, trace.with(4, { ...trace[4], ms: 2001 })), false);
    assert.equal(verifyCombat(fixture, trace.with(4, { ...trace[4], healthAfter: 20 })), false);
    assert.equal(verifyCombat(fixture, trace.with(4, { ...trace[4], target: 18 })), false);
  }
});

test('creeper retreats without swings, a wall blocks attacks, and a missing target is not hit', () => {
  const retreat = combat.get('creeper-retreat');
  const trace = [event('threat', 0), event('separation', 1100, { distance: 8.2 })];
  assert.equal(verifyCombat(retreat, trace), true);
  assert.equal(verifyCombat(retreat, [...trace, event('swung', 1200)]), false);
  const behindWall = combat.get('zombie-behind-wall');
  assert.equal(verifyCombat(behindWall, [event('original_action_completed', 400)]), true);
  assert.equal(verifyCombat(behindWall, [event('swung', 400), event('original_action_completed', 500)]), false);
  const missing = combat.get('target-disappears');
  const disappeared = [event('threat', 0), event('equipped', 300, { item: 'stone_sword' }),
    event('disengaged', 350), event('resumed', 500)];
  assert.equal(verifyCombat(missing, disappeared), true);
  assert.equal(verifyCombat(missing, disappeared.with(2, event('swung', 350))), false);
});


test('the controller fixture times independently witnessed damage from the first API observation', () => {
  const fixture = harnessCombatFixtures.find(scene => scene.id === 'zombie-during-dig');
  const record = {
    visibleAt: 20, firstHurtAt: 2600, modelCalls: 0, idle: true, onGround: true,
    oreRemoved: true, outcome: { ok: true },
    stops: [{ action: 'dig', released: true, end: 90 }],
    trace: [
      { event: 'stop_confirmed', ms: 100 },
      { event: 'action_dispatched', route: 'equip', ms: 200, body: { item: 'iron_sword' } },
      { event: 'action_dispatched', route: 'control', ms: 300, body: { hit: 1 } },
      { event: 'task_resumed', ms: 2400 },
      { event: 'step_receipt', route: 'dig', ms: 3000, acknowledged: true, receipt: { tool: 'stone_pickaxe' } },
    ],
    evidence: [{ mobHealthAt: 400, mobHealth: 19, initialMobHealth: 20 }],
  };
  assert.ok(Object.values(verifyCombatHandoff(fixture, record)).every(Boolean));
  assert.equal(verifyCombatHandoff(fixture, { ...record, evidence: [] }).hitInTime, false);
  assert.equal(verifyCombatHandoff(fixture, { ...record,
    evidence: [{ ...record.evidence[0], mobHealthAt: 2021 }] }).hitInTime, false);
  assert.equal(verifyCombatHandoff(fixture, { ...record,
    stops: [{ ...record.stops[0], released: false }] }).fenced, false);
});

test('the controller fixture checks the first retreat and later safety separately', () => {
  const fixture = harnessCombatFixtures.find(scene => scene.id === 'low-health-during-combat');
  const record = {
    visibleAt: 30, lowAt: 50, lowOrigin: [0, 64, 0], recoverAt: 750, modelCalls: 0, idle: true, onGround: true,
    oreRemoved: true, outcome: { ok: true }, stops: [],
    trace: [{ event: 'task_resumed', ms: 900 }],
    evidence: [
      { ms: 60, playerPos: [0, 64, 0], mobPos: [2, 64, 0] },
      { ms: 440, playerPos: [-1, 64, 0], mobPos: [2, 64, 0] },
      { ms: 700, playerPos: [-8, 64, 0], mobPos: [2, 64, 0] },
    ],
  };
  assert.ok(Object.values(verifyCombatHandoff(fixture, record)).every(Boolean));
  assert.equal(verifyCombatHandoff(fixture, { ...record, evidence: record.evidence.slice(0, 2) }).safeAndResumed, false);
  assert.equal(verifyCombatHandoff(fixture, { ...record, trace: [{ event: 'task_resumed', ms: 500 }] }).safeAndResumed, false);
});
