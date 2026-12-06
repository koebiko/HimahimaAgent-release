import test from 'node:test';
import assert from 'node:assert/strict';
import { verificationFor, mergeRecords, applyCoverage } from '../verify-achievements.mjs';

const successReport = () => ({
  schemaVersion: 2, runId: 'run-1', taskId: 'diamond_pickaxe', budgetMs: 3600000, taskElapsedMs: 1611000,
  outcome: 'success', codeProvenance: { commit: 'a'.repeat(40) },
  goal: { goal: { id: 'minecraft:story/mine_diamond' } },
  observations: [{ state: {
    ready: true, alive: true, health: 20,
    counts: { iron_pickaxe: 1, diamond_pickaxe: 1 },
    evidence: [
      { kind: 'crafted', item: 'iron_pickaxe', count: 1, atMs: 900000, runId: 'run-1', source: 'gateway_craft' },
      { kind: 'block_broken', block: 'deepslate_diamond_ore', gained: { diamond: 1 }, count: 1, atMs: 1500000,
        runId: 'run-1', source: 'gateway_dig' },
      { kind: 'crafted', item: 'diamond_pickaxe', count: 1, atMs: 1600000, runId: 'run-1', source: 'gateway_craft' },
    ],
  } }],
});

test('a successful run produces a verification record for its scored achievement', () => {
  const result = verificationFor(successReport(), { reportPath: '/reports/run-1.json.gz', now: () => '2026-12-05T00:00:00.000Z' });
  assert.equal(result.ok, true);
  assert.equal(result.record.achievementId, 'minecraft:story/mine_diamond');
  assert.equal(result.record.taskId, 'diamond_pickaxe');
  assert.equal(result.record.commit, 'a'.repeat(40));
  assert.equal(result.record.restored, false);
  assert.ok(result.record.stages.every(stage => stage.met));
});

test('timeouts, unverified verdicts and foreign evidence never verify an achievement', () => {
  const timeout = successReport();
  timeout.outcome = 'timeout';
  timeout.observations[0].state.counts = { iron_pickaxe: 1 };
  timeout.observations[0].state.evidence = [];
  assert.equal(verificationFor(timeout).ok, false);

  const foreign = successReport();
  foreign.observations[0].state.evidence = foreign.observations[0].state.evidence.map(event => ({ ...event, runId: 'other' }));
  const refused = verificationFor(foreign);
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /^not_success:/);

  const late = successReport();
  late.observations[0].state.evidence = late.observations[0].state.evidence.map(event => ({ ...event, atMs: 4000000 }));
  assert.equal(verificationFor(late).ok, false);
});

test('a restored run is refused unless explicitly allowed, and unscored ids are skipped', () => {
  const restored = { ...successReport(), restored: true };
  assert.deepEqual(verificationFor(restored), { ok: false, reason: 'restored_run' });
  assert.equal(verificationFor(restored, { allowRestored: true }).ok, true);

  const workshop = successReport();
  workshop.taskId = '13_workshop';
  workshop.goal = { goal: { id: 'benchmark:13_workshop' } };
  workshop.observations[0].state.counts = { iron_boots: 1 };
  workshop.observations[0].state.evidence = [
    { kind: 'furnace_output', item: 'iron_ingot', count: 4, target: 'workshop_furnace', atMs: 1000, runId: 'run-1' },
    { kind: 'crafted', item: 'iron_boots', count: 1, atMs: 2000, runId: 'run-1' },
  ];
  assert.deepEqual(verificationFor(workshop), { ok: false, reason: 'not_scored_achievement' });
});

test('records deduplicate per achievement and run, and coverage counts distinct achievements', () => {
  const first = verificationFor(successReport()).record;
  const again = verificationFor({ ...successReport(), taskElapsedMs: 1 }).record;
  const otherReport = { ...successReport(), runId: 'run-2' };
  otherReport.observations = [{ state: { ...successReport().observations[0].state,
    evidence: successReport().observations[0].state.evidence.map(event => ({ ...event, runId: 'run-2' })) } }];
  const other = verificationFor(otherReport).record;
  const records = mergeRecords([first], [again, other]);
  assert.equal(records.length, 2);
  const coverage = applyCoverage({ counts: { verifiedAchievements: 0, nominalScore: 3385 }, verifiedAchievementIds: [] }, records);
  assert.equal(coverage.counts.verifiedAchievements, 1);
  assert.equal(coverage.counts.nominalScore, 3385);
  assert.deepEqual(coverage.verifiedAchievementIds, ['minecraft:story/mine_diamond']);
});
