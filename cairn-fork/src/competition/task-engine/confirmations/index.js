import { createHash } from 'node:crypto';
import { PROTOCOL_VERSION } from '../protocol/schemas.js';

const SNAPSHOT_VERSION = 'confirmation-ledger/1';
const LOCAL_STATES = new Set(['pending', 'completed']);
const SERVER_STATES = new Set(['unknown', 'granted', 'not_granted']);
const COMPETITION_STATES = new Set(['unknown', 'scored', 'not_scored']);
const ELIGIBILITY_STATES = new Set(['eligible', 'ineligible', 'unknown']);
const WIRE_STATUSES = new Set(['completed', 'in_progress', 'not_started']);

export class ConfirmationLedgerError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ConfirmationLedgerError';
    this.code = code;
  }
}

const fail = (code, message) => { throw new ConfirmationLedgerError(code, message); };
const isTimestamp = value => Number.isSafeInteger(value) && value >= 0;
const isScore = value => Number.isSafeInteger(value) && value >= 0;
const clone = value => value === undefined ? undefined : structuredClone(value);
const unique = values => [...new Set(values)];

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function hash(value) {
  return createHash('sha256').update(typeof value === 'string' ? value : stableStringify(value)).digest('hex');
}

function validateScope(scope) {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)
    || ['worldId', 'sessionId', 'runId'].some(key => typeof scope[key] !== 'string' || !scope[key].trim())) {
    fail('invalid_scope', 'scope must identify worldId, sessionId, and runId');
  }
  return { worldId: scope.worldId, sessionId: scope.sessionId, runId: scope.runId };
}

function validateRunWindow(runStartedAt, runDeadlineAt) {
  if (!isTimestamp(runStartedAt) || !isTimestamp(runDeadlineAt) || runDeadlineAt < runStartedAt) {
    fail('invalid_run_window', 'runStartedAt and runDeadlineAt must be ordered Unix millisecond timestamps');
  }
}

function scopeKey(scope) {
  return stableStringify(validateScope(scope));
}

function assertScope(expected, supplied) {
  if (supplied !== undefined && scopeKey(expected) !== scopeKey(supplied)) {
    fail('scope_mismatch', 'confirmation evidence belongs to a different world, session, or run');
  }
}

function normalizeEvidenceIds(value, code = 'invalid_evidence') {
  if (!Array.isArray(value) || value.length === 0
    || value.some(id => typeof id !== 'string' || !id.trim())) {
    fail(code, 'at least one non-empty evidence ID is required');
  }
  return unique(value);
}

function timestampOrNull(value) {
  return isTimestamp(value) ? value : null;
}

function cloneState(state) {
  return {
    records: new Map([...state.records].map(([id, record]) => [id, clone(record)])),
    events: state.events.map(clone),
    eventIds: new Set(state.eventIds),
    cursor: clone(state.cursor),
    lastObservation: clone(state.lastObservation),
  };
}

function asVerifierMap(value) {
  if (value == null) return new Map();
  const entries = value instanceof Map ? [...value.entries()]
    : Array.isArray(value) ? value.map(item => [item?.id, item?.verify])
      : typeof value === 'object' ? Object.entries(value) : null;
  if (!entries || entries.some(([id, verifier]) => typeof id !== 'string' || !id.trim() || typeof verifier !== 'function')) {
    fail('invalid_competition_sources', 'trustedCompetitionSources must map source IDs to verifier functions');
  }
  return new Map(entries);
}

function makeRecord(achievementId) {
  return {
    achievementId,
    catalogContentStatus: null,
    local: 'pending',
    server: 'unknown',
    competition: 'unknown',
    eligibility: 'unknown',
    eligibilityEvidenceIds: [],
    estimatedScore: null,
    officialScore: null,
    localEvidenceIds: [],
    serverEvidenceIds: [],
    competitionEvidenceIds: [],
    localCompletedAt: null,
    serverCompletedAt: null,
    activeServerCompletedAt: null,
    serverGeneration: 0,
    completionTimeConflict: false,
    completionTimeIssue: null,
    serverCompletedEvidenceId: null,
    serverWireStatus: null,
    serverResetAt: null,
    competitionConfirmedAt: null,
    competitionSourceId: null,
    visibility: 'unknown',
    hidden: null,
    progress: null,
    requirements: null,
    criteriaTimestamps: null,
    sourceTimestamps: { completedAt: null, updatedAt: null, packetsReceived: null },
  };
}

function appendEvent(state, event) {
  const existing = state.events.find(item => item.id === event.id);
  if (existing) {
    if (stableStringify(existing) !== stableStringify(event)) {
      fail('event_conflict', `event ${event.id} was replayed with different content`);
    }
    return false;
  }
  state.events.push(clone(event));
  state.eventIds.add(event.id);
  return true;
}

function compareCursor(next, current) {
  if (!current) return 1;
  if (next.updatedAt < current.updatedAt) return -1;
  if (next.updatedAt > current.updatedAt) return 1;
  if (next.packetsReceived < current.packetsReceived) return -1;
  if (next.packetsReceived > current.packetsReceived) return 1;
  return 0;
}

function defaultEvidenceId(scope, cursor, response) {
  return `evidence:advancements:${hash({ scope, cursor, response })}`;
}

export function createConfirmationLedger({
  scope,
  runStartedAt,
  runDeadlineAt,
  lookupAchievement,
  lookupRuleMetadata,
  resolveEligibility,
  trustedCompetitionSources = [],
  snapshot,
} = {}) {
  const ledgerScope = validateScope(scope);
  validateRunWindow(runStartedAt, runDeadlineAt);
  if (typeof lookupAchievement !== 'function') {
    fail('invalid_catalog_lookup', 'lookupAchievement(id) must be injected');
  }
  if (lookupRuleMetadata !== undefined && typeof lookupRuleMetadata !== 'function') {
    fail('invalid_rule_metadata_lookup', 'lookupRuleMetadata(id), when supplied, must be a function');
  }
  if (resolveEligibility !== undefined && typeof resolveEligibility !== 'function') {
    fail('invalid_eligibility_resolver', 'resolveEligibility(input), when supplied, must be a function');
  }
  const competitionVerifiers = asVerifierMap(trustedCompetitionSources);
  let state = {
    records: new Map(),
    events: [],
    eventIds: new Set(),
    cursor: null,
    lastObservation: { status: 'unknown', reason: 'no_observation' },
  };

  function getRecord(target, achievementId) {
    let record = target.records.get(achievementId);
    if (!record) {
      record = makeRecord(achievementId);
      target.records.set(achievementId, record);
    }
    return record;
  }

  function readCatalog(achievementId) {
    let achievement;
    let ruleMetadata = null;
    try {
      achievement = lookupAchievement(achievementId) ?? null;
      if (achievement && achievement.id !== achievementId) {
        fail('catalog_contract', `lookupAchievement(${achievementId}) returned a different ID`);
      }
      ruleMetadata = lookupRuleMetadata?.(achievementId) ?? null;
    } catch (error) {
      if (error instanceof ConfirmationLedgerError) throw error;
      fail('catalog_lookup_failed', `catalog lookup failed for ${achievementId}: ${error.message}`);
    }
    return { achievement: clone(achievement), ruleMetadata: clone(ruleMetadata) };
  }

  function resolveRecordEligibility(record, evidenceId) {
    const { achievement, ruleMetadata } = readCatalog(record.achievementId);
    record.catalogContentStatus = achievement?.contentStatus ?? null;
    record.eligibility = 'unknown';
    record.eligibilityEvidenceIds = [];
    record.estimatedScore = null;
    record.eligibilityReason = null;

    const completedAt = record.activeServerCompletedAt;
    if (!isTimestamp(completedAt)) {
      if (record.completionTimeIssue) record.eligibilityReason = record.completionTimeIssue;
      return;
    }
    if (record.completionTimeConflict) {
      record.eligibilityReason = record.completionTimeIssue ?? 'conflicting_completion_timestamps';
      return;
    }

    const evidenceIds = [record.serverCompletedEvidenceId, evidenceId].filter(Boolean);
    if (completedAt < runStartedAt || completedAt > runDeadlineAt) {
      record.eligibility = 'ineligible';
      record.eligibilityEvidenceIds = unique(evidenceIds);
      record.eligibilityReason = 'outside_run_window';
      return;
    }

    const qualificationWindow = ruleMetadata?.qualificationWindow;
    if (qualificationWindow !== undefined) {
      if (!qualificationWindow || !isTimestamp(qualificationWindow.startAt)
        || !isTimestamp(qualificationWindow.endAt) || qualificationWindow.endAt < qualificationWindow.startAt) {
        record.eligibilityReason = 'invalid_qualification_window';
        return;
      }
      if (completedAt < qualificationWindow.startAt || completedAt > qualificationWindow.endAt) {
        record.eligibility = 'ineligible';
        record.eligibilityEvidenceIds = unique(evidenceIds);
        record.eligibilityReason = 'outside_qualification_window';
        return;
      }
    }

    let resolution;
    if (resolveEligibility) {
      try {
        resolution = resolveEligibility({
          achievement,
          ruleMetadata,
          completedAt,
          scope: clone(ledgerScope),
          runWindow: { startAt: runStartedAt, endAt: runDeadlineAt },
          serverEvidenceIds: unique(evidenceIds),
        });
      } catch (error) {
        record.eligibilityReason = 'eligibility_resolver_failed';
        return;
      }
    } else {
      resolution = { status: 'unknown', evidenceIds: [] };
    }

    const status = resolution?.status;
    const resolvedEvidenceIds = Array.isArray(resolution?.evidenceIds)
      ? resolution.evidenceIds.filter(id => typeof id === 'string' && id.trim()) : [];
    if (!ELIGIBILITY_STATES.has(status) || status === 'unknown' || resolvedEvidenceIds.length === 0) {
      record.eligibilityReason = 'missing_runtime_qualification_evidence';
      return;
    }
    record.eligibility = status;
    record.eligibilityEvidenceIds = unique([...evidenceIds, ...resolvedEvidenceIds]);
    if (status === 'eligible' && isScore(achievement?.score)) record.estimatedScore = achievement.score;
  }

  function recordServerRow(target, row, response, evidenceId, cursor) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string' || !row.id.trim()
      || !WIRE_STATUSES.has(row.status)) return false;
    const record = getRecord(target, row.id);
    const hadGrant = record.server === 'granted';
    const completedAt = timestampOrNull(row.completed_at);
    record.serverWireStatus = row.status;
    record.visibility = typeof row.hidden === 'boolean' ? (row.hidden ? 'hidden' : 'visible') : 'unknown';
    record.hidden = typeof row.hidden === 'boolean' ? row.hidden : null;
    record.progress = row.progress === undefined ? null : clone(row.progress);
    record.requirements = row.requirements === undefined ? null : clone(row.requirements);
    record.criteriaTimestamps = row.criteria === undefined ? null : clone(row.criteria);
    record.sourceTimestamps = {
      completedAt: row.completed_at === undefined ? null : clone(row.completed_at),
      updatedAt: response.updated_at,
      packetsReceived: response.packets_received,
    };

    if (row.status === 'completed') {
      const generation = record.serverGeneration;
      const timeAfterObservation = completedAt !== null && completedAt > response.updated_at;
      const grantId = `event:server-granted:${hash({ scope: ledgerScope, achievementId: row.id, generation })}`;
      if (!target.eventIds.has(grantId)) {
        appendEvent(target, {
          id: grantId,
          type: 'server_granted',
          achievementId: row.id,
          generation,
          scope: clone(ledgerScope),
          completedAt,
          evidenceId,
          sourceTimestamps: {
            completedAt: row.completed_at === undefined ? null : clone(row.completed_at),
            updatedAt: response.updated_at,
            packetsReceived: response.packets_received,
            criteria: row.criteria === undefined ? null : clone(row.criteria),
          },
        });
      }
      record.server = 'granted';
      record.serverEvidenceIds = unique([...record.serverEvidenceIds, evidenceId]);
      if (!hadGrant) {
        record.activeServerCompletedAt = timeAfterObservation ? null : completedAt;
        record.completionTimeConflict = timeAfterObservation;
        record.completionTimeIssue = timeAfterObservation ? 'completion_time_after_observation' : null;
        record.eligibilityReason = record.completionTimeIssue;
        if (completedAt !== null) {
          if (!timeAfterObservation) {
            record.serverCompletedAt = completedAt;
            record.serverCompletedEvidenceId = evidenceId;
          } else if (!record.serverCompletedEvidenceId) {
            record.serverCompletedEvidenceId = evidenceId;
          }
        } else if (!record.serverCompletedEvidenceId) {
          record.serverCompletedEvidenceId = evidenceId;
        }
      } else if (timeAfterObservation) {
        const invalidTimeId = `event:server-time-invalid:${hash({
          scope: ledgerScope, achievementId: row.id, generation, completedAt, updatedAt: response.updated_at,
        })}`;
        if (!target.eventIds.has(invalidTimeId)) {
          appendEvent(target, { id: invalidTimeId, type: 'server_completion_time_invalid',
            achievementId: row.id, generation, scope: clone(ledgerScope), completedAt,
            updatedAt: response.updated_at, evidenceId, sourceTimestamps: clone(record.sourceTimestamps) });
        }
        record.completionTimeConflict = true;
        record.completionTimeIssue = 'completion_time_after_observation';
        if (record.competition !== 'scored') {
          record.eligibility = 'unknown';
          record.eligibilityEvidenceIds = [];
          record.estimatedScore = null;
          record.eligibilityReason = record.completionTimeIssue;
        } else {
          record.eligibilityReason = 'timestamp_conflict_after_official_score';
        }
      } else if (completedAt !== null && record.activeServerCompletedAt === null) {
        const refinementId = `event:server-time-observed:${hash({
          scope: ledgerScope, achievementId: row.id, generation, completedAt,
        })}`;
        if (!target.eventIds.has(refinementId)) {
          appendEvent(target, { id: refinementId, type: 'server_completion_time_observed',
            achievementId: row.id, generation, scope: clone(ledgerScope), previousCompletedAt: null,
            completedAt, evidenceId, sourceTimestamps: clone(record.sourceTimestamps) });
        }
        record.activeServerCompletedAt = completedAt;
        record.serverCompletedAt = completedAt;
        record.serverCompletedEvidenceId = evidenceId;
        record.completionTimeConflict = false;
        record.completionTimeIssue = null;
        record.eligibilityReason = null;
      } else if (completedAt !== null && completedAt !== record.activeServerCompletedAt) {
        const conflictId = `event:server-time-conflict:${hash({
          scope: ledgerScope, achievementId: row.id, generation,
          previousCompletedAt: record.activeServerCompletedAt, completedAt,
        })}`;
        if (!target.eventIds.has(conflictId)) {
          appendEvent(target, { id: conflictId, type: 'server_completion_time_conflict',
            achievementId: row.id, generation, scope: clone(ledgerScope),
            previousCompletedAt: record.activeServerCompletedAt, completedAt, evidenceId,
            sourceTimestamps: clone(record.sourceTimestamps) });
        }
        record.completionTimeConflict = true;
        record.completionTimeIssue = 'conflicting_completion_timestamps';
        if (record.competition !== 'scored') {
          record.eligibility = 'unknown';
          record.eligibilityEvidenceIds = [];
          record.estimatedScore = null;
          record.eligibilityReason = record.completionTimeIssue;
        } else {
          record.eligibilityReason = 'timestamp_conflict_after_official_score';
        }
      } else if (completedAt !== null && record.completionTimeIssue === 'completion_time_after_observation') {
        record.completionTimeConflict = false;
        record.completionTimeIssue = null;
        record.eligibilityReason = null;
      }
      if (!record.completionTimeConflict && record.competition !== 'scored') {
        resolveRecordEligibility(record, record.serverCompletedEvidenceId);
      }
    } else {
      const resetId = `event:server-reset:${hash({
        scope: ledgerScope, achievementId: row.id, generation: record.serverGeneration, status: row.status,
        updatedAt: response.updated_at, packetsReceived: response.packets_received,
      })}`;
      if (hadGrant) {
        appendEvent(target, {
          id: resetId,
          type: 'server_reset',
          achievementId: row.id,
          scope: clone(ledgerScope),
          observedStatus: row.status,
          observedAt: response.updated_at,
          packetsReceived: response.packets_received,
          evidenceId,
          generation: record.serverGeneration,
          previousCompletedAt: record.serverCompletedAt,
        });
        record.serverResetAt = response.updated_at;
        record.serverGeneration++;
        record.activeServerCompletedAt = null;
        record.completionTimeConflict = false;
        record.completionTimeIssue = null;
      } else {
        const observedId = `event:server-not-granted:${hash({ scope: ledgerScope, achievementId: row.id })}`;
        if (!target.eventIds.has(observedId)) {
          appendEvent(target, { id: observedId, type: 'server_observed_not_granted',
            achievementId: row.id, scope: clone(ledgerScope), observedStatus: row.status, evidenceId });
        }
      }
      record.server = 'not_granted';
      record.serverEvidenceIds = unique([...record.serverEvidenceIds, evidenceId]);
    }
    return true;
  }

  function snapshotValue(target = state) {
    return clone({
      snapshotVersion: SNAPSHOT_VERSION,
      schemaVersion: PROTOCOL_VERSION,
      scope: ledgerScope,
      runStartedAt,
      runDeadlineAt,
      cursor: target.cursor,
      lastObservation: target.lastObservation,
      records: [...target.records.values()].sort((a, b) => a.achievementId.localeCompare(b.achievementId)),
      events: target.events,
    });
  }

  function restoreSnapshot(saved) {
    if (!saved || typeof saved !== 'object' || saved.snapshotVersion !== SNAPSHOT_VERSION
      || saved.schemaVersion !== PROTOCOL_VERSION || !Array.isArray(saved.records) || !Array.isArray(saved.events)) {
      fail('invalid_snapshot', 'confirmation snapshot has an unsupported shape or version');
    }
    assertScope(ledgerScope, saved.scope);
    if (saved.runStartedAt !== runStartedAt || saved.runDeadlineAt !== runDeadlineAt) {
      fail('run_window_mismatch', 'confirmation snapshot belongs to a different run time window');
    }
    const restored = {
      records: new Map(),
      events: [],
      eventIds: new Set(),
      cursor: null,
      lastObservation: clone(saved.lastObservation ?? { status: 'unknown', reason: 'restored_without_observation' }),
    };
    for (const record of saved.records) {
      if (!record || typeof record.achievementId !== 'string' || !record.achievementId.trim()
        || !LOCAL_STATES.has(record.local) || !SERVER_STATES.has(record.server)
        || !COMPETITION_STATES.has(record.competition) || !ELIGIBILITY_STATES.has(record.eligibility)
        || restored.records.has(record.achievementId)) {
        fail('invalid_snapshot', 'confirmation snapshot contains an invalid or duplicate record');
      }
      restored.records.set(record.achievementId, clone(record));
    }
    for (const event of saved.events) {
      if (!event || typeof event.id !== 'string' || !event.id.trim() || restored.eventIds.has(event.id)) {
        fail('invalid_snapshot', 'confirmation snapshot contains an invalid or duplicate event');
      }
      if (event.scope !== undefined) assertScope(ledgerScope, event.scope);
      restored.events.push(clone(event));
      restored.eventIds.add(event.id);
    }
    if (saved.cursor !== null && saved.cursor !== undefined) {
      if (!isTimestamp(saved.cursor.updatedAt) || !Number.isSafeInteger(saved.cursor.packetsReceived)
        || saved.cursor.packetsReceived < 0) fail('invalid_snapshot', 'confirmation snapshot cursor is invalid');
      restored.cursor = clone(saved.cursor);
    }
    state = restored;
    return snapshotValue();
  }

  const api = {
    ingestAdvancements(response, options = {}) {
      assertScope(ledgerScope, options.scope ?? response?.scope);
      const notReady = response?.ready === false || response?.error?.code === 'not_ready';
      if (!response || typeof response !== 'object' || response.ready !== true
        || !Array.isArray(response.advancements)) {
        state.lastObservation = { status: 'unknown', reason: notReady ? 'not_ready' : 'incomplete_response' };
        return { status: 'unknown', reason: state.lastObservation.reason };
      }
      if (!isTimestamp(response.updated_at) || !Number.isSafeInteger(response.packets_received)
        || response.packets_received < 0) {
        state.lastObservation = { status: 'unknown', reason: 'invalid_observation_cursor' };
        return { status: 'unknown', reason: 'invalid_observation_cursor' };
      }
      const cursor = { updatedAt: response.updated_at, packetsReceived: response.packets_received };
      const cursorOrder = compareCursor(cursor, state.cursor);
      if (cursorOrder < 0) return { status: 'stale', cursor };
      if (cursorOrder === 0) return { status: 'duplicate', cursor };

      const working = cloneState(state);
      const evidenceId = typeof options.evidenceId === 'string' && options.evidenceId.trim()
        ? options.evidenceId : defaultEvidenceId(ledgerScope, cursor, response);
      let accepted = 0;
      for (const row of response.advancements) {
        if (recordServerRow(working, row, response, evidenceId, cursor)) accepted++;
      }
      working.cursor = cursor;
      working.lastObservation = { status: 'ready', updatedAt: cursor.updatedAt, packetsReceived: cursor.packetsReceived };
      state = working;
      return { status: 'ingested', accepted, cursor };
    },

    markLocal({ achievementId, evidenceIds, observedAt, scope: suppliedScope } = {}) {
      assertScope(ledgerScope, suppliedScope);
      if (typeof achievementId !== 'string' || !achievementId.trim()) fail('invalid_achievement_id', 'achievementId is required');
      if (!isTimestamp(observedAt)) fail('invalid_timestamp', 'observedAt must be a Unix millisecond timestamp');
      const ids = normalizeEvidenceIds(evidenceIds);
      const working = cloneState(state);
      const record = getRecord(working, achievementId);
      const eventId = `event:local-completed:${hash({ scope: ledgerScope, achievementId, evidenceIds: [...ids].sort() })}`;
      appendEvent(working, { id: eventId, type: 'local_completed', achievementId,
        scope: clone(ledgerScope), observedAt, evidenceIds: ids });
      record.local = 'completed';
      record.localCompletedAt ??= observedAt;
      record.localEvidenceIds = unique([...record.localEvidenceIds, ...ids]);
      const { achievement } = readCatalog(achievementId);
      record.catalogContentStatus = achievement?.contentStatus ?? record.catalogContentStatus;
      state = working;
      return clone(record);
    },

    confirmCompetition({ achievementId, status, officialScore = null, evidenceId, sourceId,
      observedAt, scope: suppliedScope, ...proof } = {}) {
      assertScope(ledgerScope, suppliedScope);
      if (typeof achievementId !== 'string' || !achievementId.trim()) fail('invalid_achievement_id', 'achievementId is required');
      if (!COMPETITION_STATES.has(status) || status === 'unknown') fail('invalid_competition_status', 'status must be scored or not_scored');
      if (typeof evidenceId !== 'string' || !evidenceId.trim()) fail('invalid_evidence', 'evidenceId is required');
      if (typeof sourceId !== 'string' || !sourceId.trim()) fail('untrusted_competition_source', 'sourceId is required');
      if (!isTimestamp(observedAt)) fail('invalid_timestamp', 'observedAt must be a Unix millisecond timestamp');
      if (status === 'scored' && !isScore(officialScore)) fail('invalid_official_score', 'scored confirmation requires a non-negative integer officialScore');
      if (status === 'not_scored' && officialScore !== null) fail('invalid_official_score', 'not_scored confirmation must have officialScore=null');
      const verify = competitionVerifiers.get(sourceId);
      let verified = false;
      if (verify) {
        try {
          const result = verify({ ...clone(proof), achievementId, status, officialScore, evidenceId,
            sourceId, observedAt, scope: clone(ledgerScope) });
          verified = result === true;
        } catch {}
      }
      if (!verified) fail('untrusted_competition_source', `competition source ${sourceId} was not verified`);

      const working = cloneState(state);
      const record = getRecord(working, achievementId);
      if (record.competitionConfirmedAt !== null && observedAt < record.competitionConfirmedAt) {
        return { status: 'stale', record: clone(record) };
      }
      if (record.competitionConfirmedAt === observedAt
        && (record.competition !== status || record.officialScore !== officialScore)) {
        fail('competition_observation_conflict', 'conflicting competition confirmations share the same observedAt');
      }
      if (status === 'scored') {
        if (record.server === 'granted' && !(record.competition === 'scored' && record.eligibility === 'eligible')) {
          resolveRecordEligibility(record, record.serverCompletedEvidenceId);
        }
        if (record.eligibility === 'unknown') fail('eligibility_unknown', 'scoring cannot be confirmed without reliable completion time and qualification evidence');
        if (record.eligibility !== 'eligible') fail('ineligible', 'scoring cannot be confirmed outside the eligible run window');
      }
      const outcomeId = `event:competition-outcome:${hash({ scope: ledgerScope, achievementId, sourceId, status, officialScore })}`;
      if (!working.eventIds.has(outcomeId)) {
        appendEvent(working, { id: outcomeId, type: 'competition_confirmation', achievementId,
          scope: clone(ledgerScope), status, officialScore, sourceId, evidenceId, observedAt });
      }
      const evidenceEventId = `event:competition-evidence:${hash({ scope: ledgerScope, achievementId, evidenceId })}`;
      appendEvent(working, { id: evidenceEventId, type: 'competition_confirmation_observed', achievementId,
        scope: clone(ledgerScope), status, officialScore, sourceId, evidenceId, observedAt });
      record.competition = status;
      record.officialScore = officialScore;
      record.competitionConfirmedAt = observedAt;
      record.competitionSourceId = sourceId;
      record.competitionEvidenceIds = unique([...record.competitionEvidenceIds, evidenceId]);
      state = working;
      return clone(record);
    },

    snapshot() { return snapshotValue(); },

    restore(saved) {
      if (state.records.size || state.events.length || state.cursor) {
        fail('restore_requires_empty_ledger', 'restore is only allowed on an empty confirmation ledger');
      }
      return restoreSnapshot(saved);
    },

    toAchievementConfirmations() {
      return [...state.records.values()].sort((a, b) => a.achievementId.localeCompare(b.achievementId)).map(record => ({
        schemaVersion: PROTOCOL_VERSION,
        id: `confirmation:${hash(record.achievementId)}`,
        achievementId: record.achievementId,
        scope: clone(ledgerScope),
        local: record.local,
        server: record.server,
        competition: record.competition,
        eligibility: record.eligibility,
        localEvidenceIds: [...record.localEvidenceIds],
        serverEvidenceIds: [...record.serverEvidenceIds],
        competitionEvidenceIds: [...record.competitionEvidenceIds],
      }));
    },
  };

  if (snapshot !== undefined) restoreSnapshot(snapshot);
  return api;
}

