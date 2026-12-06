import { setTimeout as delay } from 'node:timers/promises';

const fail = (code, cause) => Object.assign(new Error(code, { cause }), { code });

export function createRecoveryPolicy({ snapshot, now = Date.now,
  sleep = (ms, signal) => delay(ms, undefined, { signal }), policy = {} } = {}) {
  const config = { observationDelays: [250, 500, 1000], maxReconcileRounds: 3,
    maxReconcileMs: 10000, maxValidationRetries: 1, maxLocalRetries: 1, ...policy };
  const state = structuredClone(snapshot ?? { operations: {}, localRetries: {}, observationFailures: 0 });
  const operation = id => state.operations[id] ??= { rounds: 0, startedAt: now(), validationFailures: 0, quarantined: false };
  async function observe(work, valid, { signal, deadlineAt = Infinity, onRetry = async () => {} } = {}) {
    while (true) {
      if (signal?.aborted) throw fail('operation_aborted');
      if (now() >= deadlineAt) throw fail('task_deadline_exceeded');
      let value, cause;
      try { value = await work(); }
      catch (error) {
        if (['operation_aborted', 'task_deadline_exceeded'].includes(error.code)) throw error;
        if (!['request_timeout', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'fetch_failed'].includes(error.code)) throw error;
        cause = error;
      }
      if (!cause && valid(value)) { state.observationFailures = 0; return value; }
      const attempt = state.observationFailures++;
      state.lastObservationError = cause?.code ?? 'unknown_public_observation';
      await onRetry({ attempt: attempt + 1, code: state.lastObservationError });
      if (attempt >= config.observationDelays.length) throw fail('observation_unavailable', cause);
      const waitMs = Math.min(config.observationDelays[attempt], Math.max(0, deadlineAt - now()));
      await sleep(waitMs, signal);
    }
  }
  return {
    observe,
    beginReconcile(id) {
      const entry = operation(id);
      if (entry.quarantined || entry.rounds >= config.maxReconcileRounds || now() - entry.startedAt >= config.maxReconcileMs)
        entry.quarantined = true;
      if (!entry.quarantined) entry.rounds++;
      return { allowed: !entry.quarantined, ...structuredClone(entry) };
    },
    validationFailure(id) {
      const entry = operation(id);
      entry.validationFailures++;
      if (entry.validationFailures > config.maxValidationRetries) entry.quarantined = true;
      return !entry.quarantined;
    },
    localRetry(key) {
      const attempts = state.localRetries[key] ?? 0;
      state.localRetries[key] = attempts + 1;
      return attempts < config.maxLocalRetries;
    },
    snapshot: () => structuredClone(state),
  };
}
