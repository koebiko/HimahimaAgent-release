import test from 'node:test';
import assert from 'node:assert/strict';
import { createConfirmationLedger } from '../../src/competition/task-engine/confirmations/index.js';

const scope = { worldId: 'world-1', sessionId: 'session-1', runId: 'run-1' };
const runStartedAt = 1_000;
const runDeadlineAt = 5_000;
const catalog = new Map([
  ['minecraft:story/root', { id: 'minecraft:story/root', score: 5, eligibility: 'eligible' }],
  ['minecraft:story/iron_tools', { id: 'minecraft:story/iron_tools', score: 10, eligibility: 'eligible' }],
  ['minecraft:story/side', { id: 'minecraft:story/side', score: 3, eligibility: 'eligible' }],
]);
const lookupAchievement = id => catalog.get(id) ?? null;
const resolveEligibility = ({ achievement }) => achievement?.eligibility === 'eligible'
  ? { status: 'eligible', evidenceIds: [`eligibility:${achievement.id}`] }
  : { status: 'unknown', evidenceIds: [] };
const evidence = (id, updatedAt, packetsReceived = 1) => ({
  ready: true,
  updated_at: updatedAt,
  packets_received: packetsReceived,
  summary: { total: 1, completed: 1, in_progress: 0, not_started: 0, recipes_included: false, recipes_hidden: 0 },
  advancements: [{
    id,
    parent: null,
    title: id,
    description: null,
    frame: 'task',
    hidden: false,
    status: 'completed',
    completed_at: 2_000,
    progress: { requirements_done: 1, requirements_total: 1, criteria_done: 1, criteria_total: 1 },
    requirements: [['criterion']],
    criteria: { criterion: 2_000 },
  }],
});
const create = (options = {}) => createConfirmationLedger({ scope, runStartedAt, runDeadlineAt,
  lookupAchievement, resolveEligibility, ...options });

test('ingests the session.js advancements wire shape and records side achievements', () => {
  const ledger = create();
  const response = evidence('minecraft:story/iron_tools', 3_100, 4);
  response.advancements.push({ ...evidence('minecraft:story/side', 2_100).advancements[0], completed_at: 3_000 });

  const result = ledger.ingestAdvancements(response, { evidenceId: 'api:advancements:4' });
  const snapshot = ledger.snapshot();

  assert.equal(result.status, 'ingested');
  assert.deepEqual(snapshot.records.map(record => record.achievementId), [
    'minecraft:story/iron_tools', 'minecraft:story/side',
  ]);
  const tools = snapshot.records[0];
  assert.equal(tools.server, 'granted');
  assert.equal(tools.local, 'pending');
  assert.equal(tools.competition, 'unknown');
  assert.equal(tools.eligibility, 'eligible');
  assert.equal(tools.estimatedScore, 10);
  assert.equal(tools.officialScore, null);
  assert.equal(tools.visibility, 'visible');
  assert.equal(tools.serverCompletedAt, 2_000);
  assert.equal(tools.sourceTimestamps.updatedAt, 3_100);
  assert.equal(tools.sourceTimestamps.packetsReceived, 4);
  assert.deepEqual(tools.criteriaTimestamps, { criterion: 2_000 });
  assert.equal(snapshot.records[1].serverCompletedAt, 3_000);
});

test('not-ready, absent ready, and missing advancement arrays stay unknown without clearing grants', () => {
  const ledger = create();
  ledger.ingestAdvancements(evidence('minecraft:story/root', 2_100), { evidenceId: 'api:1' });
  const before = ledger.snapshot();

  assert.equal(ledger.ingestAdvancements({ ready: false, updated_at: 9_000, packets_received: 9 }).status, 'unknown');
  assert.equal(ledger.ingestAdvancements({ error: { code: 'not_ready' } }).status, 'unknown');
  assert.equal(ledger.ingestAdvancements({ updated_at: 9_001, packets_received: 10, advancements: [] }).status, 'unknown');
  assert.equal(ledger.ingestAdvancements({ ready: true, updated_at: 9_002 }).status, 'unknown');
  const after = ledger.snapshot();

  assert.equal(after.records[0].server, 'granted');
  assert.deepEqual(after.events, before.events);
  assert.equal(after.lastObservation.status, 'unknown');
});

test('missing hidden visibility is unknown and response omission does not revoke a grant', () => {
  const ledger = create();
  const response = evidence('minecraft:story/root', 2_100);
  delete response.advancements[0].hidden;
  ledger.ingestAdvancements(response, { evidenceId: 'api:1' });
  const beforeEvents = ledger.snapshot().events.length;

  ledger.ingestAdvancements({ ready: true, updated_at: 2_200, packets_received: 2, advancements: [] }, { evidenceId: 'api:2' });

  const record = ledger.snapshot().records[0];
  assert.equal(record.visibility, 'unknown');
  assert.equal(record.server, 'granted');
  assert.equal(ledger.snapshot().events.length, beforeEvents);
});

test('duplicate completed_at across newer packet polls is one grant event', () => {
  const ledger = create();
  ledger.ingestAdvancements(evidence('minecraft:story/root', 2_100, 1), { evidenceId: 'api:1' });
  ledger.ingestAdvancements(evidence('minecraft:story/root', 2_200, 2), { evidenceId: 'api:2' });

  const snapshot = ledger.snapshot();
  assert.equal(snapshot.events.filter(event => event.type === 'server_granted').length, 1);
  assert.equal(snapshot.records[0].serverCompletedAt, 2_000);
  assert.equal(snapshot.records[0].sourceTimestamps.updatedAt, 2_200);
  assert.equal(snapshot.records[0].sourceTimestamps.packetsReceived, 2);
});

test('a delayed completed_at fills the first grant timestamp without creating a second grant', () => {
  const ledger = create();
  const first = evidence('minecraft:story/root', 2_100, 1);
  delete first.advancements[0].completed_at;
  ledger.ingestAdvancements(first, { evidenceId: 'api:first-without-time' });
  ledger.ingestAdvancements(evidence('minecraft:story/root', 2_200, 2), { evidenceId: 'api:time-arrived' });

  const snapshot = ledger.snapshot();
  assert.equal(snapshot.events.filter(event => event.type === 'server_granted').length, 1);
  assert.equal(snapshot.events.filter(event => event.type === 'server_completion_time_observed').length, 1);
  assert.equal(snapshot.events[0].completedAt, null);
  assert.equal(snapshot.records[0].serverGeneration, 0);
  assert.equal(snapshot.records[0].activeServerCompletedAt, 2_000);
  assert.equal(snapshot.records[0].serverCompletedAt, 2_000);
  assert.equal(snapshot.records[0].eligibility, 'eligible');
});

test('a changed completed_at without reset is audited as a conflict, not a new grant', () => {
  const ledger = create();
  ledger.ingestAdvancements(evidence('minecraft:story/root', 2_100, 1), { evidenceId: 'api:first' });
  const changed = evidence('minecraft:story/root', 2_600, 2);
  changed.advancements[0].completed_at = 2_500;
  ledger.ingestAdvancements(changed, { evidenceId: 'api:changed-time' });
  ledger.ingestAdvancements(changed, { evidenceId: 'api:repeated-changed-time' });

  const snapshot = ledger.snapshot();
  assert.equal(snapshot.events.filter(event => event.type === 'server_granted').length, 1);
  assert.equal(snapshot.events.filter(event => event.type === 'server_completion_time_conflict').length, 1);
  assert.equal(snapshot.records[0].serverGeneration, 0);
  assert.equal(snapshot.records[0].serverCompletedAt, 2_000);
  assert.equal(snapshot.records[0].activeServerCompletedAt, 2_000);
  assert.equal(snapshot.records[0].eligibility, 'unknown');
  assert.equal(snapshot.records[0].estimatedScore, null);
});

test('a trusted official result is retained when a later packet exposes a timestamp conflict', () => {
  const ledger = create({ trustedCompetitionSources: { judge: () => true } });
  ledger.ingestAdvancements(evidence('minecraft:story/root', 2_100, 1), { evidenceId: 'api:first' });
  ledger.confirmCompetition({ achievementId: 'minecraft:story/root', status: 'scored', officialScore: 5,
    evidenceId: 'judge:official', sourceId: 'judge', observedAt: 2_500 });
  const changed = evidence('minecraft:story/root', 2_600, 2);
  changed.advancements[0].completed_at = 2_500;
  ledger.ingestAdvancements(changed, { evidenceId: 'api:conflict' });

  const record = ledger.snapshot().records[0];
  assert.equal(record.eligibility, 'eligible');
  assert.equal(record.competition, 'scored');
  assert.equal(record.officialScore, 5);
  assert.equal(ledger.toAchievementConfirmations()[0].competition, 'scored');
});

test('older updated_at/packets_received responses are ignored as late observations', () => {
  const ledger = create();
  ledger.ingestAdvancements(evidence('minecraft:story/root', 2_200, 5), { evidenceId: 'api:new' });
  const before = ledger.snapshot();
  const older = evidence('minecraft:story/side', 2_100, 4);

  assert.equal(ledger.ingestAdvancements(older, { evidenceId: 'api:late' }).status, 'stale');
  assert.deepEqual(ledger.snapshot().records, before.records);
  assert.deepEqual(ledger.snapshot().events, before.events);
});

test('packets_received orders advancement updates when updated_at has millisecond ties', () => {
  const ledger = create();
  ledger.ingestAdvancements(evidence('minecraft:story/root', 2_200, 5), { evidenceId: 'api:pkt-5' });
  assert.equal(ledger.ingestAdvancements(evidence('minecraft:story/side', 2_200, 4), { evidenceId: 'api:pkt-4' }).status, 'stale');
  assert.equal(ledger.ingestAdvancements(evidence('minecraft:story/side', 2_200, 6), { evidenceId: 'api:pkt-6' }).status, 'ingested');
  assert.deepEqual(ledger.snapshot().records.map(record => record.achievementId), [
    'minecraft:story/root', 'minecraft:story/side',
  ]);
});

test('qualification uses only reliable completed_at within the run and catalog window', () => {
  const ledger = create({ lookupAchievement: id => id === 'windowed'
    ? { id, score: 8, eligibility: 'eligible' }
    : lookupAchievement(id),
  lookupRuleMetadata: id => id === 'windowed' ? { qualificationWindow: { startAt: 1_500, endAt: 4_500 } } : null });
  const inWindow = evidence('windowed', 4_900);
  inWindow.advancements[0].completed_at = 1_500;
  ledger.ingestAdvancements(inWindow, { evidenceId: 'api:windowed' });

  const outside = evidence('minecraft:story/iron_tools', 5_101, 2);
  outside.advancements[0].completed_at = 5_001;
  ledger.ingestAdvancements(outside, { evidenceId: 'api:outside' });

  const missingTime = evidence('minecraft:story/side', 5_102, 3);
  delete missingTime.advancements[0].completed_at;
  missingTime.advancements[0].criteria = { criterion: 2_000 };
  ledger.ingestAdvancements(missingTime, { evidenceId: 'api:no-time' });

  const futureTime = evidence('minecraft:story/future', 5_103, 4);
  futureTime.advancements[0].completed_at = 5_150;
  ledger.ingestAdvancements(futureTime, { evidenceId: 'api:future-time' });

  const records = new Map(ledger.snapshot().records.map(record => [record.achievementId, record]));
  assert.equal(records.get('windowed').eligibility, 'eligible');
  assert.equal(records.get('windowed').estimatedScore, 8);
  assert.equal(records.get('minecraft:story/iron_tools').eligibility, 'ineligible');
  assert.equal(records.get('minecraft:story/iron_tools').estimatedScore, null);
  assert.equal(records.get('minecraft:story/side').server, 'granted');
  assert.equal(records.get('minecraft:story/side').eligibility, 'unknown');
  assert.equal(records.get('minecraft:story/side').estimatedScore, null);
  assert.equal(records.get('minecraft:story/future').serverCompletedAt, null);
  assert.equal(records.get('minecraft:story/future').sourceTimestamps.completedAt, 5_150);
  assert.equal(records.get('minecraft:story/future').eligibilityReason, 'completion_time_after_observation');
});

test('local completion is sticky history and independent of server and competition state', () => {
  const ledger = create();
  ledger.markLocal({ achievementId: 'minecraft:story/iron_tools', evidenceIds: ['local:complete'], observedAt: 2_500 });
  ledger.markLocal({ achievementId: 'minecraft:story/iron_tools', evidenceIds: ['local:complete'], observedAt: 2_500 });
  ledger.ingestAdvancements({ ready: false });

  const record = ledger.snapshot().records[0];
  assert.equal(record.local, 'completed');
  assert.equal(record.localCompletedAt, 2_500);
  assert.equal(record.server, 'unknown');
  assert.equal(record.competition, 'unknown');
  assert.equal(ledger.snapshot().events.filter(event => event.type === 'local_completed').length, 1);
});

test('a later explicit not_started observation records reset without deleting grant history', () => {
  const ledger = create();
  ledger.ingestAdvancements(evidence('minecraft:story/root', 2_100, 1), { evidenceId: 'api:grant' });
  const reset = evidence('minecraft:story/root', 3_000, 2);
  reset.advancements[0].status = 'not_started';
  reset.advancements[0].completed_at = null;
  reset.advancements[0].progress = { requirements_done: 0, requirements_total: 1, criteria_done: 0, criteria_total: 1 };
  reset.advancements[0].criteria = { criterion: null };
  ledger.ingestAdvancements(reset, { evidenceId: 'api:reset' });

  const snapshot = ledger.snapshot();
  assert.equal(snapshot.records[0].server, 'not_granted');
  assert.equal(snapshot.records[0].serverCompletedAt, 2_000);
  assert.deepEqual(snapshot.events.map(event => event.type), ['server_granted', 'server_reset']);
});

test('server reset preserves historical qualification for a later official confirmation', () => {
  const ledger = create({ trustedCompetitionSources: { judge: () => true } });
  ledger.ingestAdvancements(evidence('minecraft:story/root', 2_100, 1), { evidenceId: 'api:grant' });
  const reset = evidence('minecraft:story/root', 3_000, 2);
  reset.advancements[0].status = 'not_started';
  reset.advancements[0].completed_at = null;
  reset.advancements[0].progress = { requirements_done: 0, requirements_total: 1, criteria_done: 0, criteria_total: 1 };
  reset.advancements[0].criteria = { criterion: null };
  ledger.ingestAdvancements(reset, { evidenceId: 'api:reset' });
  ledger.confirmCompetition({ achievementId: 'minecraft:story/root', status: 'scored', officialScore: 5,
    evidenceId: 'judge:result', sourceId: 'judge', observedAt: 3_100 });
  const grantAgain = evidence('minecraft:story/root', 3_200, 3);
  delete grantAgain.advancements[0].completed_at;
  ledger.ingestAdvancements(grantAgain, { evidenceId: 'api:grant-again' });

  const record = ledger.snapshot().records[0];
  assert.equal(record.server, 'granted');
  assert.equal(record.eligibility, 'eligible');
  assert.equal(record.competition, 'scored');
  assert.equal(record.officialScore, 5);
});

test('only an explicit reset opens a new grant generation, with one score record per advancement', () => {
  const ledger = create();
  ledger.ingestAdvancements(evidence('minecraft:story/root', 2_100, 1), { evidenceId: 'api:generation-0' });
  const reset = evidence('minecraft:story/root', 3_000, 2);
  reset.advancements[0].status = 'not_started';
  reset.advancements[0].completed_at = null;
  reset.advancements[0].progress = { requirements_done: 0, requirements_total: 1, criteria_done: 0, criteria_total: 1 };
  reset.advancements[0].criteria = { criterion: null };
  ledger.ingestAdvancements(reset, { evidenceId: 'api:reset' });
  ledger.ingestAdvancements(evidence('minecraft:story/root', 3_100, 3), { evidenceId: 'api:generation-1' });

  const snapshot = ledger.snapshot();
  assert.equal(snapshot.events.filter(event => event.type === 'server_granted').length, 2);
  assert.deepEqual(snapshot.events.filter(event => event.type === 'server_granted').map(event => event.generation), [0, 1]);
  assert.equal(snapshot.records[0].serverGeneration, 1);
  assert.equal(snapshot.records[0].estimatedScore, 5);
  assert.equal(ledger.toAchievementConfirmations().length, 1);
});

test('competition confirmations require configured verifier and keep official score separate', () => {
  const ledger = create({ trustedCompetitionSources: {
    'official-judge': confirmation => confirmation.signature === 'valid',
  } });
  ledger.ingestAdvancements(evidence('minecraft:story/iron_tools', 2_100), { evidenceId: 'api:grant' });

  assert.throws(() => ledger.confirmCompetition({ achievementId: 'minecraft:story/iron_tools', status: 'scored',
    officialScore: 10, evidenceId: 'judge:1', sourceId: 'unknown', signature: 'valid', observedAt: 3_000 }),
  { code: 'untrusted_competition_source' });
  assert.throws(() => ledger.confirmCompetition({ achievementId: 'minecraft:story/iron_tools', status: 'scored',
    officialScore: 10, evidenceId: 'judge:1', sourceId: 'official-judge', signature: 'invalid', observedAt: 3_000 }),
  { code: 'untrusted_competition_source' });
  ledger.confirmCompetition({ achievementId: 'minecraft:story/iron_tools', status: 'scored', officialScore: 7,
    evidenceId: 'judge:1', sourceId: 'official-judge', signature: 'valid', observedAt: 3_000 });

  const record = ledger.snapshot().records[0];
  assert.equal(record.competition, 'scored');
  assert.equal(record.estimatedScore, 10);
  assert.equal(record.officialScore, 7);
  assert.deepEqual(ledger.toAchievementConfirmations()[0].competitionEvidenceIds, ['judge:1']);
});

test('repeat official polls retain evidence without creating another score outcome', () => {
  const ledger = create({ trustedCompetitionSources: { judge: () => true } });
  ledger.ingestAdvancements(evidence('minecraft:story/root', 2_100), { evidenceId: 'api:grant' });
  for (const evidenceId of ['judge:poll-1', 'judge:poll-2']) {
    ledger.confirmCompetition({ achievementId: 'minecraft:story/root', status: 'scored', officialScore: 5,
      evidenceId, sourceId: 'judge', observedAt: 3_000 });
  }

  const snapshot = ledger.snapshot();
  assert.equal(snapshot.events.filter(event => event.type === 'competition_confirmation').length, 1);
  assert.equal(snapshot.records[0].competition, 'scored');
  assert.equal(snapshot.records[0].officialScore, 5);
  assert.deepEqual(snapshot.records[0].competitionEvidenceIds, ['judge:poll-1', 'judge:poll-2']);
  assert.equal(ledger.toAchievementConfirmations().filter(item => item.competition === 'scored').length, 1);
});

test('late competition confirmations do not overwrite a newer official decision', () => {
  const ledger = create({ trustedCompetitionSources: { judge: () => true } });
  ledger.ingestAdvancements(evidence('minecraft:story/root', 2_100), { evidenceId: 'api:grant' });
  ledger.confirmCompetition({ achievementId: 'minecraft:story/root', status: 'scored', officialScore: 5,
    evidenceId: 'judge:new', sourceId: 'judge', observedAt: 3_000 });
  const result = ledger.confirmCompetition({ achievementId: 'minecraft:story/root', status: 'not_scored',
    officialScore: null, evidenceId: 'judge:late', sourceId: 'judge', observedAt: 2_999 });

  assert.equal(result.status, 'stale');
  assert.equal(ledger.snapshot().records[0].competition, 'scored');
  assert.equal(ledger.snapshot().records[0].officialScore, 5);
});

test('competition score cannot be confirmed when completed_at leaves eligibility unknown or outside the run', () => {
  const ledger = create({ trustedCompetitionSources: { judge: () => true } });
  const noTime = evidence('minecraft:story/side', 2_100);
  delete noTime.advancements[0].completed_at;
  ledger.ingestAdvancements(noTime, { evidenceId: 'api:no-time' });
  assert.throws(() => ledger.confirmCompetition({ achievementId: 'minecraft:story/side', status: 'scored',
    officialScore: 3, evidenceId: 'judge:1', sourceId: 'judge', observedAt: 3_000 }), { code: 'eligibility_unknown' });

  const outside = evidence('minecraft:story/iron_tools', 2_200);
  outside.advancements[0].completed_at = 999;
  ledger.ingestAdvancements(outside, { evidenceId: 'api:outside' });
  assert.throws(() => ledger.confirmCompetition({ achievementId: 'minecraft:story/iron_tools', status: 'scored',
    officialScore: 10, evidenceId: 'judge:2', sourceId: 'judge', observedAt: 3_000 }), { code: 'ineligible' });
});

test('raw M1 AchievementSpec eligibility unknown never becomes eligible without runtime qualification evidence', () => {
  const ledger = create({ resolveEligibility: undefined,
    lookupAchievement: id => ({ id, score: 20, contentStatus: 'declared', eligibility: 'unknown',
      eligibilityEvidenceIds: [] }) });
  ledger.ingestAdvancements(evidence('minecraft:story/root', 2_100), { evidenceId: 'api:grant' });

  const record = ledger.snapshot().records[0];
  assert.equal(record.catalogContentStatus, 'declared');
  assert.equal(record.server, 'granted');
  assert.equal(record.eligibility, 'unknown');
  assert.equal(record.estimatedScore, null);
});

test('snapshot restoration preserves histories and rejects a different scope or run window', () => {
  const ledger = create();
  ledger.ingestAdvancements(evidence('minecraft:story/root', 2_100), { evidenceId: 'api:1' });
  ledger.markLocal({ achievementId: 'minecraft:story/iron_tools', evidenceIds: ['local:1'], observedAt: 2_500 });
  const saved = ledger.snapshot();
  const restored = create({ snapshot: saved });

  assert.deepEqual(restored.snapshot(), saved);
  assert.throws(() => create({ scope: { ...scope, runId: 'other-run' }, snapshot: saved }), { code: 'scope_mismatch' });
  assert.throws(() => create({ runDeadlineAt: 5_001, snapshot: saved }), { code: 'run_window_mismatch' });
});

test('scope mismatches are rejected before mutating any confirmation state', () => {
  const ledger = create();
  assert.throws(() => ledger.ingestAdvancements(evidence('minecraft:story/root', 2_100), {
    scope: { ...scope, sessionId: 'other-session' }, evidenceId: 'api:1',
  }), { code: 'scope_mismatch' });
  assert.deepEqual(ledger.snapshot().records, []);
  assert.throws(() => ledger.markLocal({ scope: { ...scope, worldId: 'other-world' },
    achievementId: 'minecraft:story/root', evidenceIds: ['local:1'], observedAt: 2_500 }), { code: 'scope_mismatch' });
});

