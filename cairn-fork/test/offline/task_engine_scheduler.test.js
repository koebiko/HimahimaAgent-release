import test from 'node:test';
import assert from 'node:assert/strict';
import { createGoalScheduler } from '../../src/competition/task-engine/scheduler/index.js';

const spec = (id, overrides = {}) => ({ schemaVersion: '1.0.0', id, title: id,
  contentStatus: 'implemented', sources: [{ document: 'fixture', revision: 'v1', license: null,
    adaptation: 'offline fixture' }], eligibility: 'eligible', eligibilityEvidenceIds: ['rule:fixture'],
  score: 1, completion: { kind: 'item', item: id, quantity: 1, scope: 'current' },
  requiredCapabilities: [], routes: [], ...overrides });
const bundle = (achievement, ruleMetadata = {}) => ({ spec: achievement, ruleMetadata });
const create = (goals, options = {}) => {
  const { executionViews: suppliedViews, ...rest } = options;
  const defaultViews = goals === null ? {} : Object.fromEntries(goals.map(goal => {
    const id = goal?.spec?.id ?? goal?.id;
    return [id, { resourceConflicts: [], resourceConflictsVerified: true }];
  }));
  return createGoalScheduler({
    ...(goals === null ? {} : { goals }),
    ...(goals === null
      ? (suppliedViews === undefined ? {} : { executionViews: suppliedViews })
      : { executionViews: { ...defaultViews, ...suppliedViews } }),
    ...(options.snapshot ? {} : { capabilities: [], runDeadlineAt: 1000, maxInvestmentMs: 20 }),
    now: () => 10,
    ...rest,
  });
};

test('M8 accepts direct catalog specs, tolerates spec bundles, and fails closed on qualification evidence', () => {
  const records = new Map([
    ['unknown', spec('unknown', { eligibility: 'unknown', eligibilityEvidenceIds: [], score: 1000 })],
    ['declared', spec('declared', { contentStatus: 'declared' })],
    ['ineligible', spec('ineligible', { eligibility: 'ineligible' })],
    ['ready', bundle(spec('ready'), { score: 1000, version: 'rules-v1' })],
  ]);
  const catalog = { getAchievement: id => records.get(id), getRuleMetadata: id => ({ score: id === 'unknown' ? 1000 : 0 }) };
  const scheduler = create(null, { catalog,
    goalIds: [...records.keys()], executionViews: Object.fromEntries([...records.keys()].map(id => [id,
      { resourceConflicts: [], resourceConflictsVerified: true }])) });

  assert.equal(scheduler.select().goalId, 'ready');
  assert.throws(() => create([spec('no-proof', { eligibilityEvidenceIds: [] })]), /eligibilityEvidenceIds/);
});

test('M8 requires an explicit runtime execution view before declared or unknown catalog goals can run', () => {
  const catalog = { getAchievement: id => spec(id, { contentStatus: 'declared', eligibility: 'unknown',
    eligibilityEvidenceIds: [] }) };
  const scheduler = create(null, { catalog, goalIds: ['goal'], capabilities: ['craft'],
    executionViews: { goal: { contentStatus: 'implemented', eligibility: 'eligible',
      eligibilityEvidenceIds: ['qualification:1'], requiredCapabilities: ['craft'],
      resourceConflicts: [], resourceConflictsVerified: true } } });

  assert.equal(scheduler.select().goalId, 'goal');
  const failClosed = create(null, { catalog, goalIds: ['goal'], executionViews: { goal: {
    resourceConflicts: [], resourceConflictsVerified: true,
  } } });
  assert.equal(failClosed.select().reason, 'no_eligible_goal');
});

test('M8 chooses the first fixed-sequence goal passing capability and completed-goal filters', () => {
  const scheduler = create([
    spec('missing-capability', { requiredCapabilities: ['combat'] }),
    spec('completed'),
    spec('conflicted'),
    spec('later'),
    spec('also-later'),
  ], { completedGoalIds: ['completed'], executionViews: {
    conflicted: { resourceConflicts: ['reservation:other-goal'], resourceConflictsVerified: true },
  } });

  assert.equal(scheduler.select().goalId, 'later');
});

test('M8 reselects when an observed resource conflict clears', () => {
  const scheduler = create([spec('goal')], { executionViews: {
    goal: { resourceConflicts: ['reservation:other-goal'], resourceConflictsVerified: true },
  } });
  assert.equal(scheduler.select().reason, 'no_eligible_goal');
  assert.equal(scheduler.handleEvent({ type: 'resources_changed', goalId: 'goal', resourceConflicts: [],
    resourceConflictsVerified: true }).goalId, 'goal');
});

test('M8 invalidates all resource views on a global resource event until each goal is reconfirmed', () => {
  const scheduler = create([spec('first'), spec('second')]);
  assert.equal(scheduler.select().goalId, 'first');
  assert.equal(scheduler.handleEvent({ type: 'resources_changed', semanticEvidence: { inventory: 'changed' } }).reason,
    'resources_unverified');
  assert.equal(scheduler.snapshot().currentGoalId, null);
  assert.equal(scheduler.handleEvent({ type: 'resources_changed', goalId: 'first', resourceConflicts: [],
    resourceConflictsVerified: true }).reason, 'resources_unverified');
  assert.equal(scheduler.handleEvent({ type: 'resources_changed', goalId: 'second', resourceConflicts: [],
    resourceConflictsVerified: true }).goalId, 'first');
});

test('M8 treats a missing resource-conflict verification as unknown, not conflict-free', () => {
  const scheduler = create([spec('goal')], { executionViews: {
    goal: { contentStatus: 'implemented', eligibility: 'eligible', eligibilityEvidenceIds: ['qualification:1'],
      requiredCapabilities: [] },
  } });

  assert.equal(scheduler.select().reason, 'resources_unverified');
  assert.equal(scheduler.handleEvent({ type: 'resources_changed', goalId: 'goal', resourceConflicts: [] }).reason,
    'resources_unverified');
  assert.equal(scheduler.handleEvent({ type: 'resources_changed', goalId: 'goal', resourceConflicts: [],
    resourceConflictsVerified: true }).goalId, 'goal');
});

test('M8 restore preserves budget but requires resource re-confirmation before selection', () => {
  const scheduler = create([spec('goal')]);
  assert.equal(scheduler.select().goalId, 'goal');
  scheduler.recordInvestment({ goalId: 'goal', amountMs: 2 });
  const restored = create(null, { snapshot: JSON.parse(JSON.stringify(scheduler.snapshot())) });

  assert.equal(restored.snapshot().investmentUsedMs, 2);
  assert.equal(restored.select().reason, 'resources_unverified');
  assert.equal(restored.handleEvent({ type: 'resources_changed', goalId: 'goal', resourceConflicts: [],
    resourceConflictsVerified: true }).goalId, 'goal');
  assert.equal(restored.snapshot().investmentUsedMs, 2);
});

test('M8 reselects on completion and relevant events without oscillating on unrelated events', () => {
  const scheduler = create([spec('first'), spec('second')]);
  assert.equal(scheduler.select().goalId, 'first');
  assert.equal(scheduler.handleEvent({ type: 'observation_updated', semanticEvidence: { wood: 3 } }).goalId, 'first');
  assert.equal(scheduler.handleEvent({ type: 'goal_completed', goalId: 'first' }).goalId, 'second');
  assert.equal(scheduler.handleEvent({ type: 'opportunity', semanticEvidence: { cave: 'nearby' } }).goalId, 'second');
});

test('M8 records out-of-order completion without skipping unfinished earlier goals', () => {
  const scheduler = create([spec('first'), spec('second'), spec('third')]);
  assert.equal(scheduler.select().goalId, 'first');

  assert.equal(scheduler.handleEvent({ type: 'goal_completed', goalId: 'third' }).goalId, 'first');
  assert.deepEqual(scheduler.snapshot().completedGoalIds, ['third']);
  assert.equal(scheduler.snapshot().cursor, 0);
  assert.equal(scheduler.handleEvent({ type: 'goal_completed', goalId: 'first' }).goalId, 'second');
  assert.equal(scheduler.snapshot().cursor, 1);
});

test('M8 does not reopen an identical semantic block, but relevant new evidence can reopen it', () => {
  const scheduler = create([spec('only')]);
  assert.equal(scheduler.select().goalId, 'only');

  const blocked = scheduler.handleEvent({ type: 'goal_blocked', goalId: 'only', reason: 'missing_resource',
    semanticEvidence: { item: 'iron_ore', available: 0, observedAt: 11 }, evidenceIds: ['evidence:1'] });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.reason, 'no_eligible_goal');
  const originalFingerprint = scheduler.snapshot().blockedByGoal.only.fingerprint;

  const duplicate = scheduler.handleEvent({ type: 'goal_blocked', goalId: 'only', reason: 'missing_resource',
    semanticEvidence: { item: 'iron_ore', available: 0, observedAt: 99 }, evidenceIds: ['evidence:99'] });
  assert.equal(duplicate.status, 'blocked');
  assert.equal(scheduler.snapshot().blockedByGoal.only.fingerprint, originalFingerprint);

  const reopened = scheduler.handleEvent({ type: 'goal_evidence', goalId: 'only',
    semanticEvidence: { item: 'iron_ore', available: 2 } });
  assert.equal(reopened.goalId, 'only');
});

test('M8 enforces per-goal and global wall-clock investment caps without resetting the deadline', () => {
  const scheduler = create([bundle(spec('capped'), { investmentLimitMs: 2 }), spec('next')],
    { maxInvestmentMs: 3 });
  assert.equal(scheduler.select().goalId, 'capped');
  const firstCharge = scheduler.recordInvestment({ goalId: 'capped', amountMs: 2 });
  assert.equal(firstCharge.goalId, 'capped');
  assert.equal(firstCharge.nextSelection.goalId, 'next');
  const lastCharge = scheduler.recordInvestment({ goalId: 'next', amountMs: 1 });
  assert.equal(lastCharge.status, 'charged');
  assert.equal(lastCharge.nextSelection.reason, 'investment_cap');
  assert.throws(() => scheduler.recordInvestment({ goalId: 'next', amountMs: 1 }), /investment/);

  const snapshot = JSON.parse(JSON.stringify(scheduler.snapshot()));
  const restored = create(null, { snapshot });
  assert.equal(restored.snapshot().runDeadlineAt, 1000);
  assert.equal(restored.snapshot().investmentUsedMs, 3);
  assert.equal(restored.select().reason, 'investment_cap');
  assert.throws(() => create(null, { snapshot, runDeadlineAt: 2000 }), /restore.*deadline|deadline.*restore/);
});

test('M8 stops at the persisted global epoch-millisecond deadline after restore', () => {
  let clock = 10;
  const scheduler = create([spec('first'), spec('second')], { now: () => clock, runDeadlineAt: 20 });
  assert.equal(scheduler.select().goalId, 'first');
  const snapshot = JSON.parse(JSON.stringify(scheduler.snapshot()));
  clock = 20;
  const restored = create(null, { snapshot, now: () => clock });

  assert.equal(restored.select().status, 'blocked');
  assert.equal(restored.select().reason, 'run_deadline');
});

test('M8 refuses a wall-clock investment slice that crosses the global deadline', () => {
  const scheduler = create([spec('goal')], { runDeadlineAt: 20 });
  scheduler.select();

  assert.throws(() => scheduler.recordInvestment({ goalId: 'goal', amountMs: 11 }), /investment_deadline_exceeded/);
  assert.equal(scheduler.snapshot().investmentUsedMs, 0);
});

test('M8 charges actual elapsed time and returns the remaining dispatch allowance', () => {
  let at = 100;
  const scheduler = create([bundle(spec('goal'), { investmentLimitMs: 25 })], {
    now: () => at, maxInvestmentMs: 40,
  });
  const selected = scheduler.select();
  assert.equal(selected.remainingInvestmentMs, 25);
  at = 110;

  const settlement = scheduler.recordElapsedInvestment({ goalId: 'goal', startedAt: 100, endedAt: 110 });
  assert.equal(settlement.status, 'charged');
  assert.equal(settlement.amountMs, 10);
  assert.equal(settlement.selection.status, 'selected');
  assert.equal(settlement.selection.remainingInvestmentMs, 15);
  assert.equal(scheduler.snapshot().investmentUsedMs, 10);
});

test('M8 rejects noncurrent, reversed, noninteger, and future elapsed intervals', () => {
  let at = 10;
  const scheduler = create([spec('first'), spec('second')], { now: () => at });
  assert.equal(scheduler.select().goalId, 'first');

  assert.throws(() => scheduler.recordElapsedInvestment({ goalId: 'second', startedAt: 8, endedAt: 9 }),
    /investment_not_current_goal/);
  assert.throws(() => scheduler.recordElapsedInvestment({ goalId: 'first', startedAt: 9, endedAt: 8 }),
    /invalid_elapsed_interval/);
  assert.throws(() => scheduler.recordElapsedInvestment({ goalId: 'first', startedAt: 8.5, endedAt: 9 }),
    /invalid_semantics/);
  assert.throws(() => scheduler.recordElapsedInvestment({ goalId: 'first', startedAt: 10, endedAt: 11 }),
    /invalid_elapsed_interval/);
  assert.equal(scheduler.snapshot().investmentUsedMs, 0);
});

test('M8 settles elapsed time after the run deadline without authorizing another operation', () => {
  let at = 100;
  const scheduler = create([spec('goal')], { now: () => at, runDeadlineAt: 110, maxInvestmentMs: 40 });
  assert.equal(scheduler.select().goalId, 'goal');
  at = 105;
  const startedAt = at;
  at = 115;

  const settlement = scheduler.recordElapsedInvestment({ goalId: 'goal', startedAt, endedAt: at });
  assert.equal(settlement.status, 'charged');
  assert.equal(settlement.amountMs, 10);
  assert.equal(settlement.selection.status, 'blocked');
  assert.equal(settlement.selection.reason, 'run_deadline');
  assert.equal(scheduler.snapshot().investmentUsedMs, 10);
});

test('M8 rejects elapsed time beyond the remaining goal or run investment allowance', () => {
  let at = 10;
  const scheduler = create([bundle(spec('goal'), { investmentLimitMs: 5 })], {
    now: () => at, maxInvestmentMs: 8,
  });
  assert.equal(scheduler.select().goalId, 'goal');
  at = 16;

  assert.throws(() => scheduler.recordElapsedInvestment({ goalId: 'goal', startedAt: 10, endedAt: 16 }),
    /investment_limit_exceeded/);
  assert.equal(scheduler.snapshot().investmentUsedMs, 0);
});

test('M8 snapshot round-trip preserves sequence cursor, current goal, block, and investment', () => {
  const scheduler = create([spec('first'), spec('second')], { maxInvestmentMs: 8 });
  scheduler.select();
  scheduler.recordInvestment({ goalId: 'first', amountMs: 1 });
  scheduler.handleEvent({ type: 'goal_blocked', goalId: 'first', reason: 'route_unavailable',
    semanticEvidence: { route: 'north', obstruction: 'lava' } });
  const restored = create(null, { snapshot: JSON.parse(JSON.stringify(scheduler.snapshot())) });

  assert.equal(restored.snapshot().investmentUsedMs, 1);
  assert.equal(restored.snapshot().cursor, 1);
  assert.equal(restored.select().reason, 'resources_unverified');
  assert.equal(restored.handleEvent({ type: 'resources_changed', goalId: 'first', resourceConflicts: [],
    resourceConflictsVerified: true }).reason, 'resources_unverified');
  assert.equal(restored.handleEvent({ type: 'resources_changed', goalId: 'second', resourceConflicts: [],
    resourceConflictsVerified: true }).goalId, 'second');
});

test('M8 rejects tampered negative, over-limit, and inconsistent restored investment counters', () => {
  const scheduler = create([spec('goal')], { maxInvestmentMs: 5 });
  scheduler.select();
  const baseline = scheduler.snapshot();

  const negative = structuredClone(baseline);
  negative.investmentUsedMs = -1;
  negative.investmentByGoalMs.goal = -1;
  assert.throws(() => create(null, { snapshot: negative }), /invalid_semantics/);

  const overLimit = structuredClone(baseline);
  overLimit.investmentUsedMs = 6;
  overLimit.investmentByGoalMs.goal = 6;
  assert.throws(() => create(null, { snapshot: overLimit }), /over_limit/);

  const mismatched = structuredClone(baseline);
  mismatched.investmentUsedMs = 1;
  assert.throws(() => create(null, { snapshot: mismatched }), /investment_mismatch/);
});

test('M8 sequence cursor never switches back to an earlier goal after advancing', () => {
  const scheduler = create([spec('first', { eligibility: 'unknown', eligibilityEvidenceIds: [] }), spec('second')]);
  assert.equal(scheduler.select().goalId, 'second');
  scheduler.handleEvent({ type: 'eligibility_changed', goalId: 'first', eligibility: 'eligible',
    eligibilityEvidenceIds: ['qualification:1'] });

  assert.equal(scheduler.select().goalId, 'second');
});

test('M8 exposes filtered macro candidates only for an explicit unresolved group', () => {
  const deterministic = create([spec('rule-first'), spec('rule-second')]);
  assert.equal(deterministic.select().goalId, 'rule-first');
  assert.equal(deterministic.macroCandidates().status, 'not_needed');

  const scheduler = create([
    bundle(spec('unknown', { eligibility: 'unknown', eligibilityEvidenceIds: [] }), { macroGroup: 'choice' }),
    bundle(spec('candidate-a'), { macroGroup: 'choice' }),
    bundle(spec('candidate-b', { requiredCapabilities: ['craft'] }), { macroGroup: 'choice' }),
  ], { capabilities: ['craft'] });
  const request = scheduler.select();
  assert.equal(request.status, 'needs_macro');
  assert.deepEqual(scheduler.macroCandidates().candidates.map(entry => entry.id), ['candidate-a', 'candidate-b']);
  assert.equal(scheduler.applyMacroSelection({ goalId: 'unknown', fingerprint: request.fingerprint }).status, 'blocked');
  assert.equal(scheduler.applyMacroSelection({ goalId: 'candidate-b', fingerprint: request.fingerprint }).goalId,
    'candidate-b');
});

test('M8 does not offer a later same-group goal across an intervening fixed-order goal', () => {
  const scheduler = create([
    bundle(spec('choice-first'), { macroGroup: 'choice' }),
    spec('fixed-middle'),
    bundle(spec('choice-later'), { macroGroup: 'choice' }),
  ]);

  const selection = scheduler.select();
  assert.equal(selection.status, 'selected');
  assert.equal(selection.goalId, 'choice-first');
  assert.equal(selection.remainingInvestmentMs, 20);
  assert.equal(selection.runDeadlineAt, 1000);
  assert.equal(scheduler.macroCandidates().status, 'not_needed');
});

test('M8 excludes goals with unknown or zero score from selectable and macro candidates', () => {
  const unknownScore = create([spec('unknown-score', { score: null })]);
  assert.equal(unknownScore.select().reason, 'no_eligible_goal');

  const zeroScore = create([bundle(spec('zero-score', { score: 0 }), { macroGroup: 'choice' }), spec('scored-next')]);
  assert.equal(zeroScore.select().goalId, 'scored-next');
});

test('M8 invalidates a macro candidate request when eligibility changes before application', () => {
  const scheduler = create([bundle(spec('a'), { macroGroup: 'choice' }),
    bundle(spec('b'), { macroGroup: 'choice' })]);
  const request = scheduler.select();
  scheduler.handleEvent({ type: 'eligibility_changed', goalId: 'b', eligibility: 'ineligible' });

  assert.equal(scheduler.applyMacroSelection({ goalId: 'a', fingerprint: request.fingerprint }).reason,
    'stale_macro_choice');
  assert.equal(scheduler.select().goalId, 'a');
});
