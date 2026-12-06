import { createHash } from 'node:crypto';
import { ProtocolError, validateProtocol } from './protocol/index.js';

const lanes = new Map();
const failure = code => Object.assign(new Error(code), { code });
const positive = value => Number.isSafeInteger(value) && value > 0;
const uncertainPrimitive = new Set(['deadline', 'cancelled', 'request_timeout', 'operation_aborted',
  'request_failed', 'interrupted', 'dead', 'not_connected', 'gateway_request_failed']);

async function bounded(work, { signal, timeoutMs }) {
  if (signal?.aborted) throw failure('cancelled');
  const controller = new AbortController();
  let timer, abort;
  const interrupted = new Promise((resolve, reject) => {
    abort = () => { controller.abort(); reject(failure('cancelled')); };
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => { controller.abort(); reject(failure('deadline')); }, timeoutMs);
  });
  try {
    return await Promise.race([interrupted, Promise.resolve().then(() => {
      if (signal?.aborted || controller.signal.aborted) throw failure('cancelled');
      return work({ signal: controller.signal, timeoutMs });
    })]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export function createExecutionBoundary(options = {}) {
  const { laneKey, now = Date.now, apiTimeoutMs = 30000, cleanupTimeoutMs = 1000,
    readState, persistIntent, perform, verifyEffect, stop, restoreUnresolved = [], restoreSettled = [] } = options;
  if (typeof laneKey !== 'string' || !laneKey || !positive(apiTimeoutMs) || !positive(cleanupTimeoutMs)
    || [now, readState, persistIntent, perform, verifyEffect, stop].some(callback => typeof callback !== 'function')) {
    throw new ProtocolError('invalid_semantics', '$.executionBoundary');
  }
  const restored = restoreUnresolved.map(intent => validateProtocol('OperationIntent', intent));
  if (!lanes.has(laneKey)) lanes.set(laneKey, { active: null, unresolved: new Map(), completed: new Map(),
    completedIntents: new Map(), quarantined: false });
  const lane = lanes.get(laneKey);
  lane.prepared ??= new Map();
  lane.scoped ??= new Map();
  for (const operation of restoreSettled) {
    const intent = validateProtocol('OperationIntent', operation.intent);
    lane.unresolved.delete(intent.id);
    lane.prepared.delete(intent.id);
    // A durable lost close restores as the same terminal failed receipt: the
    // effect stays unknown forever and the intent must never re-enter the lane
    // (kill-collect-mine-design-2026-11-19.md §3.4). Restoring it as the generic
    // failed/effect_not_satisfied receipt would falsely claim known effect knowledge.
    lane.completed.set(intent.id, operation.outcome === 'lost'
      ? receipt(intent, 'failed', 'reconciliation_exhausted', 'terminal', { evidenceIds: operation.evidenceIds })
      : receipt(intent, operation.outcome === 'completed' ? 'success' : 'failed',
        operation.outcome === 'completed' ? null : 'effect_not_satisfied',
        'none', { evidenceIds: operation.evidenceIds }));
    lane.completedIntents.set(intent.id, intent);
  }
  const sameIntent = (left, right) => left.id === right.id && left.nodeId === right.nodeId
    && left.methodId === right.methodId && left.planRevision === right.planRevision
    && Object.keys(left.scope).every(key => left.scope[key] === right.scope[key]);
  for (const intent of restored) {
    const existing = lane.unresolved.get(intent.id) ?? lane.completedIntents.get(intent.id);
    if (existing && !sameIntent(existing, intent)) throw new ProtocolError('invalid_semantics', '$.restoreUnresolved');
    // Durable unresolved state is authoritative after recovery. An in-memory
    // receipt from an earlier controller cannot resolve a restored intent.
    lane.completed.delete(intent.id);
    lane.completedIntents.delete(intent.id);
    lane.prepared.delete(intent.id);
    lane.unresolved.set(intent.id, intent);
  }
  const deadlineFor = (intent, requested) => {
    if (!Number.isSafeInteger(requested) || requested < 0) throw new ProtocolError('invalid_semantics', '$.deadlineAt');
    return Math.min(requested, intent.budget.deadlineAt, intent.budget.runDeadlineAt);
  };
  const timeLeft = deadlineAt => Math.min(apiTimeoutMs, deadlineAt - now());
  const within = async (work, deadlineAt, signal) => {
    const timeoutMs = timeLeft(deadlineAt);
    if (timeoutMs <= 0) throw failure('deadline');
    const result = await bounded(work, { timeoutMs, signal });
    if (signal?.aborted) throw failure('cancelled');
    if (now() >= deadlineAt) throw failure('deadline');
    return result;
  };
  function receipt(intent, status, code, recovery = 'none', extra = {}) {
    const stamp = now();
    return validateProtocol('ExecutionReceipt', {
      schemaVersion: intent.schemaVersion,
      id: `receipt:${createHash('sha256').update(`${intent.id}:${status}:${stamp}`).digest('hex')}`,
      scope: intent.scope, eventSequence: intent.eventSequence + 1,
      operationId: intent.id, nodeId: intent.nodeId, status,
      effectFactIds: [], evidenceIds: [], residualFactIds: [],
      error: code ? { code, category: code === 'dead' ? 'game' : code === 'deadline' ? 'budget'
        : code === 'cancelled' ? 'cancelled' : code === 'infrastructure_error' ? 'infrastructure'
          : code === 'invalid_receipt' ? 'contract' : 'observation', message: code } : null,
      recovery, startedAt: Math.min(intent.requestedAt, stamp), endedAt: stamp, ...extra,
    });
  }
  const gate = (state, signal, deadlineAt) => signal?.aborted ? 'cancelled'
    : now() >= deadlineAt ? 'deadline' : state?.stopped ? 'cancelled'
      : state?.alive === false ? 'dead' : state?.safe !== true ? 'state_unavailable' : state.idle !== true ? 'not_idle'
        : state.reconcileRequired === true ? 'reconcile_required' : null;
  function cleanup(active) {
    if (active.ownerCleanup) return active.ownerCleanup();
    return ownedCleanup(active);
  }
  function ownedCleanup(active) {
    if (!active.cleanup) active.cleanup = (async () => {
      const cleanupDeadline = Date.now() + cleanupTimeoutMs;
      try {
        const receipt = await bounded(control => stop(control), { timeoutMs: cleanupTimeoutMs });
        const remaining = cleanupDeadline - Date.now();
        if (remaining <= 0) throw failure('deadline');
        const state = await bounded(() => readState(), { timeoutMs: remaining });
        lane.quarantined = receipt?.stopped === false || receipt?.released === false || state?.idle !== true;
      } catch { lane.quarantined = true; }
    })();
    return active.cleanup;
  }
  async function execute({ intent: input, deadlineAt: requested, signal } = {}) {
    const intent = validateProtocol('OperationIntent', input);
    const deadlineAt = deadlineFor(intent, requested);
    const unresolved = lane.unresolved.get(intent.id);
    if (unresolved && !sameIntent(unresolved, intent)) throw new ProtocolError('invalid_semantics', '$.intent.identity');
    const completed = lane.completed.get(intent.id);
    if (completed && !sameIntent(lane.completedIntents.get(intent.id), intent)) {
      throw new ProtocolError('invalid_semantics', '$.intent.identity');
    }
    if (lane.active) return receipt(intent, 'failed', 'not_idle', 'retry_allowed');
    if (lane.unresolved.size || lane.quarantined) return receipt(intent, 'unknown', 'reconcile_required', 'reconcile_required');
    if (lane.completed.has(intent.id)) return lane.completed.get(intent.id);
    const controller = new AbortController();
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const active = { controller, cleanup: null, dispatched: false };
    active.ownerCleanup = () => ownedCleanup(active);
    lane.active = active;
    try {
      const state = await within(() => readState(), deadlineAt, combined);
      const denied = gate(state, combined, deadlineAt);
      if (denied) return receipt(intent, denied === 'cancelled' ? 'cancelled' : 'failed', denied, 'retry_allowed');
      await within(() => persistIntent(intent), deadlineAt, combined);
      lane.unresolved.set(intent.id, intent);
      const current = await within(() => readState(), deadlineAt, combined);
      const changed = gate(current, combined, deadlineAt);
      if (changed) {
        lane.unresolved.delete(intent.id);
        return receipt(intent, changed === 'cancelled' ? 'cancelled' : 'failed', changed, 'retry_allowed');
      }
      const raw = await within(control => {
        active.dispatched = true;
        return perform(intent, { ...control, deadlineAt });
      }, deadlineAt, combined);
      let result;
      try {
        result = validateProtocol('ExecutionReceipt', raw);
        if (result.operationId !== intent.id || result.nodeId !== intent.nodeId
          || Object.keys(intent.scope).some(key => result.scope[key] !== intent.scope[key])) throw failure('invalid_receipt');
      } catch { throw failure('invalid_receipt'); }
      const observed = await within(() => readState(), deadlineAt, combined);
      const afterGate = gate(observed, combined, deadlineAt);
      if (afterGate) throw failure(afterGate);
      const effect = await within(() => verifyEffect(intent), deadlineAt, combined);
      if (effect?.known !== true || typeof effect.satisfied !== 'boolean'
        || !Array.isArray(effect.evidenceIds) || !effect.evidenceIds.length) {
        throw failure('unknown_effect');
      }
      if (result.status === 'unknown' || result.recovery === 'reconcile_required') return result;
      if (result.status === 'success' && effect.satisfied !== true) {
        result = receipt(intent, 'failed', 'effect_not_satisfied', 'retry_allowed', { evidenceIds: effect.evidenceIds });
      } else {
        result = validateProtocol('ExecutionReceipt', { ...result,
          evidenceIds: [...new Set([...result.evidenceIds, ...effect.evidenceIds])] });
      }
      lane.unresolved.delete(intent.id);
      lane.completed.set(intent.id, result);
      lane.completedIntents.set(intent.id, intent);
      return result;
    } catch (error) {
      if (active.dispatched) {
        controller.abort();
        await cleanup(active);
        return receipt(intent, 'unknown', error.code === 'invalid_receipt' ? 'invalid_receipt'
          : ['dead', 'state_unavailable', 'not_idle', 'reconcile_required'].includes(error.code) ? error.code : combined.aborted && signal?.aborted ? 'cancelled'
            : error.code === 'deadline' ? 'deadline' : 'infrastructure_error', 'reconcile_required');
      }
      lane.unresolved.delete(intent.id);
      return receipt(intent, error.code === 'cancelled' ? 'cancelled' : 'failed',
        ['deadline', 'cancelled'].includes(error.code) ? error.code : 'infrastructure_error', 'retry_allowed');
    } finally {
      if (lane.active === active) lane.active = null;
    }
  }
  async function interrupt({ reason = 'cancelled' } = {}) {
    const active = lane.active;
    if (!active) {
      const confirmed = await confirmStop({ onlyIfNeeded: true });
      return { status: confirmed ? 'idle' : 'reconcile_required', reason };
    }
    active.controller?.abort(reason);
    if (active.dispatched) await cleanup(active);
    return { status: lane.quarantined ? 'reconcile_required' : 'stopped', reason };
  }

  async function confirmStop({ onlyIfNeeded = false } = {}) {
    if (lane.active) return false;
    const active = { controller: new AbortController(), dispatched: true };
    lane.active = active;
    try {
      if (onlyIfNeeded && !lane.quarantined) {
        const state = await bounded(() => readState(), { timeoutMs: cleanupTimeoutMs }).catch(() => null);
        if (state?.idle === true) return true;
      }
      await ownedCleanup(active);
      return !lane.quarantined;
    } finally {
      lane.active = null;
    }
  }
  async function confirmIdle() {
    if (lane.active) return false;
    const active = {};
    lane.active = active;
    try {
      const state = await bounded(() => readState(), { timeoutMs: cleanupTimeoutMs }).catch(() => null);
      if (state?.idle !== true) return false;
      lane.quarantined = false;
      return true;
    } finally {
      lane.active = null;
    }
  }

  async function reconcile({ operationId, deadlineAt: requested, deferCommit = false } = {}) {
    if (lane.completed.has(operationId)) return lane.completed.get(operationId);
    const intent = lane.unresolved.get(operationId);
    if (!intent) throw new ProtocolError('invalid_semantics', '$.operationId');
    if (!Number.isSafeInteger(requested) || requested < 0) throw new ProtocolError('invalid_semantics', '$.deadlineAt');
    const deadlineAt = Math.min(requested, now() + apiTimeoutMs);
    if (lane.active) return receipt(intent, 'unknown', 'not_idle', 'reconcile_required');
    const active = { controller: new AbortController(), cleanup: null, dispatched: false };
    lane.active = active;
    try {
      const state = await within(() => readState(), deadlineAt, active.controller.signal);
      if (state?.idle !== true) return receipt(intent, 'unknown', 'not_idle', 'reconcile_required');
      const effect = await within(() => verifyEffect(intent), deadlineAt, active.controller.signal);
      if (effect?.known !== true || typeof effect.satisfied !== 'boolean'
        || !Array.isArray(effect.evidenceIds) || !effect.evidenceIds.length) {
        return receipt(intent, 'unknown', 'unknown_effect', 'reconcile_required');
      }
      const result = effect.satisfied === true
        ? receipt(intent, 'success', null, 'none', { evidenceIds: effect.evidenceIds })
        : receipt(intent, 'failed', 'effect_not_satisfied', 'retry_allowed', { evidenceIds: effect.evidenceIds });
      if (deferCommit) {
        lane.prepared.set(operationId, result);
        return result;
      }
      lane.unresolved.delete(operationId);
      lane.completed.set(operationId, result);
      lane.completedIntents.set(operationId, intent);
      lane.quarantined = false;
      return result;
    } catch {
      return receipt(intent, 'unknown', 'unknown_effect', 'reconcile_required');
    } finally {
      if (lane.active === active) lane.active = null;
    }
  }
  function commitReconciliation({ operationId }) {
    const result = lane.prepared.get(operationId);
    if (!result) {
      if (lane.completed.has(operationId)) return lane.completed.get(operationId);
      throw failure('reconciliation_not_prepared');
    }
    const intent = lane.unresolved.get(operationId);
    lane.unresolved.delete(operationId);
    lane.completed.set(operationId, result);
    lane.completedIntents.set(operationId, intent);
    lane.prepared.delete(operationId);
    lane.quarantined = false;
    return result;
  }
  // Terminal lost close (kill-collect-mine-design-2026-11-19.md §3.1): the bounded
  // reconciliation budget exhausted without effect knowledge. This is the only
  // exit from unresolved besides a known reconcile settlement. It never produces
  // success/partial and never writes effect facts (effectFactIds stays empty).
  // The audit fields {lost, lostReason} cannot ride ExecutionReceipt because the
  // protocol object schema sets additionalProperties:false; they persist through
  // the controller's reconciliation settlement (outcome 'lost' + lostReason).
  function closeLost({ operationId, reason, evidenceIds } = {}) {
    const intent = lane.unresolved.get(operationId);
    if (!intent) throw new ProtocolError('invalid_semantics', '$.operationId');
    if (lane.active) throw failure('not_idle');
    if (typeof reason !== 'string' || !reason) throw new ProtocolError('invalid_semantics', '$.reason');
    if (!Array.isArray(evidenceIds) || !evidenceIds.length
      || evidenceIds.some(id => typeof id !== 'string' || !id)) {
      throw new ProtocolError('invalid_semantics', '$.evidenceIds');
    }
    const result = receipt(intent, 'failed', 'reconciliation_exhausted', 'terminal',
      { evidenceIds: [...new Set(evidenceIds)] });
    lane.unresolved.delete(operationId);
    lane.prepared.delete(operationId);
    lane.completed.set(operationId, result);
    lane.completedIntents.set(operationId, intent);
    if (!lane.unresolved.size) lane.quarantined = false;
    return result;
  }
  async function executePrimitive({ deadlineAt, signal, perform: action, effect } = {}) {
    if (lane.active) throw failure('not_idle');
    if (lane.quarantined || lane.unresolved.size || effect && lane.scoped.has(effect.key)) throw failure('reconcile_required');
    const controller = new AbortController();
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const active = { controller, cleanup: null, dispatched: false };
    active.ownerCleanup = () => ownedCleanup(active);
    lane.active = active;
    try {
      const state = await within(() => readState(), deadlineAt, combined);
      const denied = gate(state, combined, deadlineAt);
      if (denied) throw failure(denied);
      lane.quarantined = false;
      try {
        const result = await within(control => {
          active.dispatched = true;
          return action(control);
        }, deadlineAt, combined);
        if (result?.interrupted_by) throw failure('interrupted');
        return result;
      } catch (error) {
        if (active.dispatched && (combined.aborted || uncertainPrimitive.has(error.code))) {
          if (effect) lane.scoped.set(effect.key, effect);
          await cleanup(active);
        }
        throw error;
      }
    } finally {
      if (lane.active === active) lane.active = null;
    }
  }

  async function reconcilePrimitives(observation) {
    if (lane.active || observation.status?.busy != null || observation.status?.held_controls?.keys?.length || observation.status?.ready !== true
      || observation.status?.alive !== true) return;
    for (const [key, effect] of lane.scoped) {
      if (effect.verifying) continue;
      effect.verifying = true;
      try {
        if (await effect.reconcile(observation)) lane.scoped.delete(key);
      } finally {
        effect.verifying = false;
      }
    }
  }

  return Object.freeze({ execute, interrupt, confirmStop, confirmIdle, reconcile, commitReconciliation, closeLost, executePrimitive, reconcilePrimitives,
    primitivePending: key => lane.scoped.has(key),
    get actionInFlight() { return lane.active !== null; } });
}
