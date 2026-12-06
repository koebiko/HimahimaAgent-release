import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const clone = value => structuredClone(value);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validScope = scope => scope && typeof scope === 'object'
  && ['worldId', 'sessionId', 'runId'].every(key => typeof scope[key] === 'string' && scope[key]);

const SAFETY_REASONS = new Set(['survival_blocked', 'unsafe', 'in_lava', 'on_fire', 'hostile_nearby',
  'retreat_health', 'unsafe_hostile_near']);
const TERMINAL_REASONS = new Set(['invalid_api_parameters', 'invalid_parameters', 'unsupported_leaf',
  'unsupported_method', 'invalid_api_route', 'controller_options_required']);
const INFRA_REASONS = new Set(['request_timeout', 'request_failed', 'connection_refused', 'connection_reset',
  'service_exited', 'infrastructure_error', 'api_unavailable']);

/** Preserve the concrete failure reason independently of effect certainty,
 * partial progress, residuals and the level allowed to recover it.
 */
export function classifyExecutionFailure(input = {}) {
  const failureReason = String(input.reason ?? input.failureReason ?? 'execution_failed');
  const residualEvidenceIds = [...new Set(Array.isArray(input.residualEvidenceIds)
    ? input.residualEvidenceIds.filter(value => typeof value === 'string' && value) : [])];
  const dispatched = input.dispatched === true;
  const hasProgress = Number.isSafeInteger(input.targetGained) && input.targetGained > 0;
  const partial = input.partial === true || hasProgress || (input.blockChanged === true && residualEvidenceIds.length > 0);
  const explicitKnowledge = ['known', 'unknown'].includes(input.effectKnowledge) ? input.effectKnowledge : null;
  const effectKnowledge = explicitKnowledge ?? (partial ? 'known' : dispatched && input.effectKnown !== true ? 'unknown' : 'known');
  const status = effectKnowledge === 'unknown' ? 'unknown' : partial ? 'partial' : 'failed';
  const recoveryScope = effectKnowledge === 'unknown' ? 'local'
    : SAFETY_REASONS.has(failureReason) ? 'local'
      : TERMINAL_REASONS.has(failureReason) ? 'terminal'
        : ['missing_tool', 'missing_materials', 'missing_smelting_materials'].includes(failureReason) ? 'replan'
          : ['collect_source_unverified', 'collect_target_not_found', 'source_exhausted', 'path_blocked',
            'collect_no_inventory_gain', 'drop_not_picked_up', 'kill_target_unverified',
            'kill_target_survived', 'kill_no_inventory_gain'].includes(failureReason) ? 'local'
            : INFRA_REASONS.has(failureReason) ? 'local' : 'parent_route';
  return { failureReason, effectKnowledge, status, recoveryScope, residualEvidenceIds,
    progress: { quantity: Number.isSafeInteger(input.targetGained) && input.targetGained > 0 ? input.targetGained : 0,
      evidenceIds: [...new Set(Array.isArray(input.progressEvidenceIds)
        ? input.progressEvidenceIds.filter(value => typeof value === 'string' && value) : [])] } };
}
function readRecoveryState(directory, scope) {
  const filename = path.join(path.resolve(directory), 'resource-recovery.json');
  if (!existsSync(filename)) return { filename, state: { version: 1, scope: clone(scope), operations: {}, fingerprints: {} } };
  const state = JSON.parse(readFileSync(filename, 'utf8'));
  if (state?.version !== 1 || JSON.stringify(state.scope) !== JSON.stringify(scope)
    || !state.operations || !state.fingerprints) throw new Error('recovery_state_contract_mismatch');
  return { filename, state };
}

function persistRecoveryState(filename, state) {
  const temporary = `${filename}.${process.pid}.tmp`;
  const previous = `${filename}.${process.pid}.previous`;
  writeFileSync(temporary, JSON.stringify(state), { encoding: 'utf8', flag: 'w' });
  try { renameSync(temporary, filename); }
  catch (error) {
    if (process.platform !== 'win32') { if (existsSync(temporary)) unlinkSync(temporary); throw error; }
    try {
      if (existsSync(filename)) renameSync(filename, previous);
      renameSync(temporary, filename);
      if (existsSync(previous)) unlinkSync(previous);
    } catch (nested) {
      if (existsSync(previous) && !existsSync(filename)) renameSync(previous, filename);
      throw nested ?? error;
    }
  }
}

function budgetAllows(budget) {
  if (!budget) return true;
  const deadlineAt = Math.min(budget.deadlineAt ?? Infinity, budget.runDeadlineAt ?? Infinity);
  return Number.isFinite(deadlineAt) && Date.now() < deadlineAt;
}

/** Deterministic bounded recovery for one persisted operation. Callbacks are
 * only world observation and skill/API boundaries; this module owns the state,
 * fingerprint de-duplication and attempt budget across process restarts.
 */
export async function recoverResourceOperation(options = {}) {
  const { directory, scope, operationId, failureReason, effectKnowledge, fingerprint,
    maxLocalAttempts = 2, observe, pickup, retry, progress = {}, residualEvidenceIds = [],
    budget, target } = options;
  if (typeof directory !== 'string' || !directory || !validScope(scope) || typeof operationId !== 'string'
    || !operationId || typeof fingerprint !== 'string' || !fingerprint
    || !Number.isSafeInteger(maxLocalAttempts) || maxLocalAttempts < 0
    || typeof observe !== 'function' || typeof retry !== 'function'
    || (pickup !== undefined && typeof pickup !== 'function')) throw new TypeError('invalid_recovery_options');
  if (budget && !budgetAllows(budget)) return { status: 'blocked', recovery: 'terminal', reason: 'budget_exhausted', progress: clone(progress) };

  mkdirSync(path.resolve(directory), { recursive: true });
  const { filename, state } = readRecoveryState(directory, scope);
  const prior = state.operations[operationId];
  if (prior?.fingerprint && prior.fingerprint !== fingerprint) {
    return { status: 'blocked', recovery: 'terminal', reason: 'operation_fingerprint_changed', progress: clone(progress) };
  }
  const record = prior ?? { fingerprint, attempts: 0, status: 'classified', progress: clone(progress), residualEvidenceIds: [] };
  const group = state.fingerprints[fingerprint] ?? { attempts: 0, excludedEvidenceIds: [], operations: [] };
  if (!group.operations.includes(operationId)) group.operations.push(operationId);
  record.progress = { quantity: Math.max(record.progress?.quantity ?? 0, progress?.quantity ?? 0),
    evidenceIds: [...new Set([...(record.progress?.evidenceIds ?? []), ...(progress?.evidenceIds ?? [])])] };
  record.residualEvidenceIds = [...new Set([...(record.residualEvidenceIds ?? []), ...residualEvidenceIds])];
  record.status = 'observing';
  state.operations[operationId] = record;
  state.fingerprints[fingerprint] = group;
  persistRecoveryState(filename, state);

  const observed = await observe({ operationId, failureReason, effectKnowledge, fingerprint,
    progress: clone(record.progress), residualEvidenceIds: [...record.residualEvidenceIds] });
  if (!observed || observed.safe !== true || observed.idle !== true) {
    record.status = 'blocked'; record.recovery = 'terminal'; record.reason = observed?.safe !== true ? 'unsafe' : 'observation_unknown';
    persistRecoveryState(filename, state);
    return { status: 'blocked', recovery: 'terminal', reason: record.reason, progress: clone(record.progress) };
  }

  if (observed.furnace && (observed.furnace.ownership !== 'owned' || observed.furnace.known !== true)) {
    record.status = 'blocked'; record.recovery = 'reconcile_required'; record.reason = 'furnace_ownership_unknown';
    persistRecoveryState(filename, state);
    return { status: 'blocked', recovery: 'reconcile_required', reason: record.reason, progress: clone(record.progress) };
  }

  const drop = observed.drop;
  if (drop && (drop.quantity ?? 0) > 0) {
    if (typeof pickup !== 'function' || !Array.isArray(drop.evidenceIds) || !drop.evidenceIds.length) {
      record.status = 'blocked'; record.recovery = 'local'; record.reason = 'residual_pickup_unavailable';
      persistRecoveryState(filename, state);
      return { status: 'blocked', recovery: 'local', reason: record.reason, progress: clone(record.progress), residualEvidenceIds: record.residualEvidenceIds };
    }
    record.status = 'recovering'; persistRecoveryState(filename, state);
    const picked = await pickup({ drop: clone(drop), operationId, fingerprint });
    if (!picked || !Array.isArray(picked.evidenceIds) || !picked.evidenceIds.length
      || !Number.isSafeInteger(picked.quantity) || picked.quantity <= 0) {
      record.status = 'blocked'; record.recovery = 'local'; record.reason = picked?.reason ?? 'residual_pickup_unverified';
      persistRecoveryState(filename, state);
      return { status: 'blocked', recovery: 'local', reason: record.reason, progress: clone(record.progress), residualEvidenceIds: record.residualEvidenceIds };
    }
    record.progress.quantity += picked.quantity;
    record.progress.evidenceIds = [...new Set([...record.progress.evidenceIds, ...picked.evidenceIds])];
    record.residualEvidenceIds = record.residualEvidenceIds.filter(id => !drop.evidenceIds.includes(id));
    record.status = target?.quantity && record.progress.quantity < target.quantity ? 'partial' : 'verified';
    record.recovery = record.status === 'verified' ? 'none' : 'local';
    persistRecoveryState(filename, state);
    return { status: record.status, recovery: record.recovery, progress: clone(record.progress),
      residualEvidenceIds: [...record.residualEvidenceIds] };
  }

  if (effectKnowledge === 'unknown' || observed.effectKnowledge === 'unknown') {
    if (observed.noEffect !== true || observed.noEffectKnown !== true
      || !Array.isArray(observed.evidenceIds) || !observed.evidenceIds.length) {
      record.status = 'blocked'; record.recovery = 'reconcile_required'; record.reason = 'effect_unresolved';
      persistRecoveryState(filename, state);
      return { status: 'blocked', recovery: 'reconcile_required', reason: record.reason, progress: clone(record.progress) };
    }
  }

  const relevant = [...new Set(observed.relevantEvidence ?? observed.evidenceIds ?? [])].sort();
  const attemptFingerprint = digest([fingerprint, failureReason, relevant]);
  const attemptGroup = state.fingerprints[attemptFingerprint] ?? { attempts: 0, excludedEvidenceIds: relevant, operations: [] };
  if (!attemptGroup.operations.includes(operationId)) attemptGroup.operations.push(operationId);
  const limit = Math.min(maxLocalAttempts, budget?.maxAttempts ?? maxLocalAttempts);
  if (attemptGroup.attempts >= limit || group.attempts >= limit) {
    record.status = 'blocked'; record.recovery = 'parent_route'; record.reason = 'local_retry_budget_exhausted';
    state.fingerprints[attemptFingerprint] = attemptGroup; persistRecoveryState(filename, state);
    return { status: 'blocked', recovery: 'parent_route', reason: record.reason, progress: clone(record.progress),
      attemptsUsed: Math.max(attemptGroup.attempts, group.attempts) };
  }

  record.status = 'recovering'; record.attempts += 1;
  attemptGroup.attempts += 1; group.attempts += 1;
  state.fingerprints[attemptFingerprint] = attemptGroup;
  persistRecoveryState(filename, state);
  const result = await retry({ operationId, fingerprint, failureReason,
    attempt: record.attempts, evidenceIds: relevant, progress: clone(record.progress) });
  if (result?.status === 'verified' || result?.status === 'success') {
    record.status = 'verified'; record.recovery = 'none';
    record.progress.quantity += Number.isSafeInteger(result.quantity) ? result.quantity : 0;
    record.progress.evidenceIds = [...new Set([...record.progress.evidenceIds, ...(result.evidenceIds ?? [])])];
  } else {
    record.status = 'blocked'; record.recovery = 'local'; record.reason = result?.reason ?? failureReason;
  }
  persistRecoveryState(filename, state);
  return { status: record.status, recovery: record.recovery, reason: record.reason,
    progress: clone(record.progress), attemptsUsed: Math.max(attemptGroup.attempts, group.attempts),
    fingerprint: attemptFingerprint };
}
