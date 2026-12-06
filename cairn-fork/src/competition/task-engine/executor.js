import { executePlan, executeRuntimeSkill } from '../runtime.js';
import { setTimeout as delay } from 'node:timers/promises';
import { createTaskFacts, readTaskFacts, createVerifiedProgressEvidence, recordTaskProgress } from './facts.js';
import { SMELTING_RULES } from './catalog.js';
import { normalizeCollectLeaf } from './bridge/plan.js';
export { createExecutionBoundary } from './execution-boundary.js';

const API_LIMIT_MS = 30000;
const runtimeStates = new WeakMap();
const boundedClientOrigins = new WeakMap();
let sequence = 0;
const error = code => Object.assign(new Error(code), { code });
const positive = n => Number.isSafeInteger(n) && n > 0;
const position = value => Array.isArray(value) ? [...value] : value && [value.x, value.y, value.z];
const validPos = value => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
const equalPos = (a, b) => validPos(position(a)) && validPos(position(b)) && position(a).every((v, i) => v === position(b)[i]);
const codeOf = err => /^[a-z0-9_]{1,80}$/.test(err?.code || '') ? err.code : 'execution_failed';

function remaining(deadlineAt, now, signal) {
  if (signal?.aborted) throw error('operation_aborted');
  const left = deadlineAt - now();
  if (left <= 0) throw error('task_deadline_exceeded');
  return left;
}

// Promise races alone do not cancel an API. Abort its signal as well, and keep
// a rejection handler on late work from clients which ignore cancellation.
async function boundedWork(work, { signal, deadlineAt, now, timeoutMs = Infinity, cap = API_LIMIT_MS }) {
  const left = remaining(deadlineAt, now, signal);
  const ms = Math.max(1, Math.ceil(Math.min(cap, timeoutMs, left)));
  const controller = new AbortController();
  let timer, onAbort;
  const failure = new Promise((_, reject) => {
    onAbort = () => { controller.abort(); reject(error('operation_aborted')); };
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(() => {
      controller.abort();
      reject(error(left <= Math.min(cap, timeoutMs) ? 'task_deadline_exceeded' : 'request_timeout'));
    }, ms);
  });
  try {
    const result = await Promise.race([Promise.resolve().then(() => {
      remaining(deadlineAt, now, signal);
      return work(controller.signal, ms);
    }), failure]);
    remaining(deadlineAt, now, signal);
    return result;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/** Bound every API, including APIs nested inside snapshot/settledSnapshot.
 * Calls retain the original client as their receiver; snapshot methods see a
 * forwarding receiver so their this.call cannot bypass the bounded call.
 */
export function createBoundedClient(client, { signal, deadlineAt, now = Date.now } = {}) {
  if (!client || typeof client.call !== 'function') throw new TypeError('invalid_competition_client');
  if (!Number.isFinite(deadlineAt)) throw new TypeError('invalid_task_deadline');
  const methods = new Map();
  const proxy = new Proxy(client, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      if (!methods.has(key)) {
        if (key === 'call') methods.set(key, (route, body, options = {}) => {
          const combined = signal && options.signal ? AbortSignal.any([signal, options.signal]) : signal || options.signal;
          return boundedWork((boundedSignal, ms) => Reflect.apply(value, target,
            [route, body, { ...options, timeoutMs: ms, signal: boundedSignal }]),
          { signal: combined, deadlineAt, now, timeoutMs: options.timeoutMs ?? API_LIMIT_MS });
        });
        else if (key === 'snapshot' || key === 'settledSnapshot') methods.set(key, (options = {}) => {
          const combined = signal && options.signal ? AbortSignal.any([signal, options.signal]) : signal || options.signal;
          return boundedWork((boundedSignal, ms) => Reflect.apply(value,
            createBoundedClient(target, { signal: boundedSignal, deadlineAt, now }),
            [{ ...options, signal: boundedSignal, timeoutMs: ms }]),
          { signal: combined, deadlineAt, now, timeoutMs: options.timeoutMs ?? API_LIMIT_MS });
        });
        else methods.set(key, value.bind(proxy));
      }
      return methods.get(key);
    },
  });
  boundedClientOrigins.set(proxy, boundedClientOrigins.get(client) ?? client);
  return proxy;
}

async function stopAfterBoundary(client) {
  // Cleanup has its own one-second signal. Using the action's bounded proxy
  // here would reject stop once cancellation or the task deadline has fired.
  const original = boundedClientOrigins.get(client) ?? client;
  await boundedWork((cleanupSignal, timeoutMs) => original.call('stop', {}, { signal: cleanupSignal, timeoutMs }),
    { deadlineAt: Date.now() + 1000, now: Date.now, cap: 1000 }).catch(() => {});
}

function safety(facts) {
  const s = facts.status;
  if (!s || facts.inventory === null || !facts.position) return 'facts_unknown';
  if (s.alive === false) return 'dead';
  if (s.ready !== true || s.busy) return 'bot_not_ready_alive_idle';
  return null;
}

function emptyFurnace(view, type) {
  if (view?.window !== type || view.info?.burning !== false
    || !['input', 'fuel', 'output'].every(key => Array.isArray(view.sections?.[key]))) return false;
  return ['input', 'fuel', 'output'].every(key => view.sections[key].length === 0);
}

function ownCoolingState(view, type, owner, previous) {
  if (view?.window !== type || !['input', 'fuel', 'output'].every(k => Array.isArray(view.sections?.[k]))
    || view.sections.input.length || view.sections.output.length || typeof view.info?.burning !== 'boolean'
    || !['coal', 'charcoal'].includes(owner.fuelName) && !owner.fuelName?.endsWith('_planks')
    || !positive(owner.fuelLoaded)) return null;
  if (view.sections.fuel.some(stack => stack.name !== owner.fuelName || !positive(stack.count))) return null;
  const fuel = view.sections.fuel.reduce((sum, stack) => sum + stack.count, 0);
  // At least one fuel item was consumed by the verified completed batch.
  if (fuel > owner.fuelLoaded - 1 || (previous && fuel > previous.fuel)) return null;
  const fraction = view.info.fuel_left;
  if (view.info.burning && (!Number.isFinite(fraction) || fraction < 0 || fraction > 1)) return null;
  if (previous && fuel === previous.fuel && view.info.burning
    && (!previous.burning || fraction > previous.fraction + 0.001)) return null;
  if (!view.info.burning && fuel > 0) return null;
  return { fuel, fraction, burning: view.info.burning };
}

function inventoryChanges(before, after) {
  if (!before || !after) return {};
  return Object.fromEntries([...new Set([...Object.keys(before), ...Object.keys(after)])]
    .map(item => [item, (after[item] ?? 0) - (before[item] ?? 0)]).filter(([, n]) => n !== 0));
}

// The collect runtime searches again on each dig. Keep that search constrained
// to the source bound by the task; a later source is selected only by the
// resolver after this bound source is publicly found exhausted.
function sourceClient(client, source) {
  if (!source) return client;
  return new Proxy(client, {
    get(target, key) {
      if (key !== 'call') return Reflect.get(target, key);
      return async (route, body, options) => {
        if (route === 'dig' && !equalPos(body?.pos, source.pos)) throw error('collect_source_mismatch');
        const value = await target.call(route, body, options);
        if (route === 'find_blocks' && Array.isArray(value?.blocks)) {
          const blocks = value.blocks.filter(block => equalPos(block.pos, source.pos) && block.name === source.block);
          return { ...value, truncated: value.truncated === true || blocks.length !== value.blocks.length, blocks };
        }
        return value;
      };
    },
  });
}

/** Execute one resolver leaf, then establish progress using public facts. */
export async function executeLeaf({ client, leaf, facts = createTaskFacts(), signal,
  deadlineAt, now = Date.now, executePlanFn = executePlan,
  executeRuntimeSkillFn = executeRuntimeSkill, trace, state,
  sleepFn = (ms, sleepSignal) => delay(ms, undefined, { signal: sleepSignal }),
  onProcessingCheckpoint } = {}) {
  let current = facts, before, actionResult, attempt, residualEvidenceIds = [], killRecord = null;
  for (const entry of facts.events ?? []) {
    const suffix = /^task-(?:output|smelt-attempt)-(\d+)$/.exec(entry.id ?? '');
    if (suffix && Number.isSafeInteger(Number(suffix[1]))) sequence = Math.max(sequence, Number(suffix[1]));
  }
  const result = (ok, status, reason, extra = {}) => ({ ok, status, ...(reason ? { reason } : {}),
    facts: current, ...(actionResult ? { actionResult } : {}),
    changes: inventoryChanges(before?.inventory, current.inventory),
    ...(residualEvidenceIds.length ? { residualEvidenceIds: [...new Set(residualEvidenceIds)] } : {}), ...extra });
  try {
    const bounded = createBoundedClient(client, { signal, deadlineAt, now });
    remaining(deadlineAt, now, signal);
    if (!leaf || !['discover', 'collect', 'craft', 'deploy', 'smelt', 'navigate', 'kill'].includes(leaf.kind))
      return result(false, 'unsupported', 'unsupported_leaf');
    if (onProcessingCheckpoint !== undefined && typeof onProcessingCheckpoint !== 'function')
      return result(false, 'unsupported', 'invalid_processing_checkpoint');
    const refresh = async (queries = {}) => {
      current = await readTaskFacts(bounded, { previousFacts: current, signal, now, ...queries });
      remaining(deadlineAt, now, signal);
      return current;
    };
    if (leaf.kind === 'discover') {
      await refresh({ findBlocks: [{ types: leaf.types, radius: leaf.radius ?? 16, limit: leaf.limit ?? 64 }] });
      const unknown = current.unknownQueries.find(q => q.query === 'find_blocks');
      if (unknown) return result(false, 'blocked', unknown.reason);
      return safety(current) ? result(false, 'blocked', safety(current)) : result(true, 'success');
    }
    await refresh();
    before = current;
    const unsafe = safety(current);
    if (unsafe) return result(false, 'blocked', unsafe);
    if (['collect', 'craft', 'smelt', 'kill'].includes(leaf.kind)
      && (!positive(leaf.count) || (leaf.outputCount !== undefined && !positive(leaf.outputCount))))
      return result(false, 'unsupported', 'invalid_leaf_count');
    const facility = leaf.facility;
    const checkpoint = async (phase, extra = {}) => {
      if (!onProcessingCheckpoint) return;
      const preInventoryObservation = before?.inventoryObservations?.at(-1);
      const currentInventoryObservation = current.inventoryObservations?.at(-1);
      await onProcessingCheckpoint({
        phase,
        leaf: structuredClone(leaf),
        attempt: attempt ? structuredClone(attempt) : null,
        preFacts: before ? structuredClone(before) : null,
        preInventory: before?.inventory === null || before?.inventory === undefined
          ? null : structuredClone(before.inventory),
        preInventoryObservation: preInventoryObservation ? structuredClone(preInventoryObservation) : null,
        facts: structuredClone(current),
        inventory: current.inventory === null || current.inventory === undefined
          ? null : structuredClone(current.inventory),
        inventoryObservation: currentInventoryObservation ? structuredClone(currentInventoryObservation) : null,
        facility: facility ? structuredClone(facility) : null,
        window: extra.window === undefined ? null : structuredClone(extra.window),
        failureReason: extra.failureReason ?? null,
        observedAt: now(),
      });
    };
    if (facility && typeof facility === 'object') {
      if (!validPos(facility.pos) || facility.dimension !== current.position.dimension
        || !current.facilities.some(f => f.sourceEventId === facility.sourceEventId && f.type === facility.type
          && f.dimension === facility.dimension && equalPos(f.pos, facility.pos)))
        return result(false, 'blocked', 'facility_unverified');
      await refresh({ getBlocks: [{ pos: facility.pos, dimension: facility.dimension }] });
      const observed = current.blockObservations.find(b => equalPos(b.pos, facility.pos) && b.dimension === facility.dimension);
      if (!observed || observed.name !== facility.type || current.unknownQueries.some(q => q.queryKey === `get_block:${facility.pos.join(',')}:${facility.dimension}`))
        return result(false, 'blocked', 'facility_changed_or_unknown');
    }
    if (leaf.kind === 'collect' && leaf.source) {
      if (leaf.source.dimension !== current.position.dimension || !validPos(leaf.source.pos)
        || !current.knownSources.some(s => s.sourceEventId === leaf.source.sourceEventId
          && s.dimension === leaf.source.dimension && s.block === leaf.source.block && equalPos(s.pos, leaf.source.pos)))
        return result(false, 'blocked', 'collect_source_unverified');
      await refresh({ getBlocks: [{ pos: leaf.source.pos, dimension: leaf.source.dimension }] });
      const checked = current.blockObservations.find(block => block.dimension === leaf.source.dimension
        && equalPos(block.pos, leaf.source.pos));
      if (!checked) return result(false, 'blocked', 'collect_source_observation_unknown');
      if (checked.name !== leaf.source.block) return result(false, 'blocked', 'collect_source_exhausted');
      const refreshedSource = current.knownSources.find(source => source.dimension === leaf.source.dimension
        && source.block === leaf.source.block && equalPos(source.pos, leaf.source.pos)
        && source.status !== 'exhausted');
      if (!refreshedSource) return result(false, 'blocked', 'collect_source_exhausted');
      leaf = { ...leaf, source: structuredClone(refreshedSource) };
    }
    if (leaf.kind === 'kill') {
      const target = leaf.target ?? {};
      if (!target.entityId || typeof target.entityId !== 'string') {
        return result(false, 'blocked', 'kill_target_unverified');
      }
      await refresh({ getEntities: [{ radius: 16, types: ['animal'] }] });
      // Only observations produced by this refresh decide known/unknown;
      // observations retained from an earlier scan must not count as a fresh
      // snapshot.
      const freshObservations = current.observations.filter(entry =>
        !before.observations.some(old => old.eventId === entry.eventId));
      const latestEntityEvent = freshObservations.filter(entry =>
        entry.query === 'get_entities' && entry.outcome === 'known').at(-1);
      const entityScanUnknown = freshObservations.some(entry =>
        entry.query === 'get_entities' && entry.outcome === 'unknown');
      const entityUnknown = !latestEntityEvent && entityScanUnknown;
      // Hard gate: without a fresh known scan, never act on a stale roster
      // record. A failed/unknown observation must block dispatch instead of
      // attacking a target recorded by an earlier observation.
      if (!latestEntityEvent) {
        return result(false, 'blocked', entityUnknown ? 'kill_target_observation_unknown' : 'kill_target_unverified');
      }
      const freshRecord = entry => entry.sourceEventId === latestEntityEvent.eventId;
      const exact = current.knownEntities.find(entry => entry.entityId === target.entityId && freshRecord(entry));
      const loose = current.knownEntities.find(entry => entry.name === target.name && freshRecord(entry)
        && (!target.dimension || entry.dimension === target.dimension)
        && (!target.pos || equalPos(entry.pos, target.pos)));
      const record = exact ?? loose;
      if (!record) {
        return result(false, 'blocked', 'kill_target_unverified');
      }
      if ((target.name && record.name !== target.name)
        || (target.dimension && record.dimension !== target.dimension)
        || (target.pos && !equalPos(record.pos, target.pos))) {
        if (record.sourceEventId) residualEvidenceIds.push(record.sourceEventId);
        return result(false, 'blocked', 'kill_target_unverified');
      }
      killRecord = record;
      leaf = { ...leaf, target: structuredClone(record) };
    }
    const options = { reactive: true, apiTimeoutMs: API_LIMIT_MS,
      timeoutMs: remaining(deadlineAt, now, signal), signal, trace,
      state: state || runtimeStates.get(client) || {} };
    runtimeStates.set(client, options.state);
    let call;
    if (leaf.kind === 'craft') call = { skill: 'craft', params: { item: leaf.item, count: leaf.count } };
    if (leaf.kind === 'collect') {
      const collectLeaf = normalizeCollectLeaf(leaf);
      const params = {
        block: collectLeaf.block ?? collectLeaf.item,
        count: leaf.count,
        maxDigs: leaf.maxDigs ?? 1,
      };
      if (collectLeaf.dropItem !== undefined) params.dropItem = collectLeaf.dropItem;
      call = { skill: 'collect', params };
    }
    if (leaf.kind === 'kill') {
      call = { skill: 'hunt', params: { entity_id: killRecord.entityId, name: killRecord.name,
        item: leaf.item, count: leaf.count, max_hits: leaf.maxHits ?? 2 } };
    }
    if (leaf.kind === 'navigate') {
      const pos = position(leaf.pos);
      if (!validPos(pos) || (leaf.dimension && leaf.dimension !== current.position.dimension))
        return result(false, 'blocked', 'navigation_position_unverified');
      call = { skill: 'goto', params: { x: pos[0], y: pos[1], z: pos[2], range: leaf.range ?? 1 } };
    }
    if (leaf.kind === 'smelt') {
      if (!facility || !['furnace', 'blast_furnace'].includes(facility.type))
        return result(false, 'blocked', 'smelt_facility_required');
      const pending = current.events.find(e => e.kind === 'smelt_attempt' && e.status === 'pending'
        && e.dimension === facility.dimension && equalPos(e.pos, facility.pos));
      if (pending) {
        let reconciliation;
        try { reconciliation = await bounded.call('window/view', { target: { pos: facility.pos } }); }
        catch (err) { reconciliation = { unknown: codeOf(err) }; }
        return result(false, 'blocked', 'smelt_reconciliation_required', { evidence: { attemptId: pending.id, reconciliation } });
      }
      const fuel = leaf.fuel ?? (leaf.inputs?.charcoal ? 'charcoal' : 'coal');
      const input = leaf.input ?? Object.keys(leaf.inputs || {}).find(name => name !== fuel);
      const rule = SMELTING_RULES[leaf.item];
      const fuelNeeded = leaf.inputs?.[fuel] ?? Math.ceil(leaf.count / (rule?.itemsPerFuelEstimate ?? 8));
      if (!rule || !rule.inputSources.some(source => source.item === input)
        || !rule.furnaceTypes.includes(facility.type))
        return result(false, 'unsupported', 'unsupported_smelting_input');
      if ((current.inventory[input] ?? 0) < leaf.count || (current.inventory[fuel] ?? 0) < fuelNeeded)
        return result(false, 'blocked', 'missing_smelting_materials');
      let view = await bounded.call('window/view', { target: { pos: facility.pos } });
      if (!emptyFurnace(view, facility.type)) {
        const owner = current.events.findLast(e => e.kind === 'smelt_attempt' && e.status === 'verified'
          && e.dimension === facility.dimension && equalPos(e.pos, facility.pos)
          && current.events.some(output => output.id === e.outputEventId && output.kind === 'smelt'
            && output.source?.dimension === facility.dimension && equalPos(output.source?.pos, facility.pos)));
        let previousCooling;
        if (!owner) return result(false, 'blocked', 'furnace_busy_or_ownership_unknown', { evidence: { view } });
        // Coal burns for at most 80 seconds each in an ordinary furnace. This
        // local ceiling can only shorten the original shared task deadline.
        const coolingDeadline = Math.min(deadlineAt, now() + owner.fuelLoaded * 80000 + 1000);
        while (!emptyFurnace(view, facility.type)) {
          const cooling = ownCoolingState(view, facility.type, owner, previousCooling);
          if (!cooling) return result(false, 'blocked', 'furnace_changed_or_ownership_unknown', { evidence: { view, attemptId: owner.id } });
          await boundedWork(sleepSignal => sleepFn(Math.min(500, remaining(coolingDeadline, now, signal)), sleepSignal),
            { signal, deadlineAt: coolingDeadline, now, cap: Infinity });
          await refresh();
          const unsafeDuringWait = safety(current);
          if (unsafeDuringWait) return result(false, 'blocked', unsafeDuringWait);
          previousCooling = cooling;
          view = await bounded.call('window/view', { target: { pos: facility.pos } });
        }
      }
      if ((current.inventory[input] ?? 0) < leaf.count || (current.inventory[fuel] ?? 0) < fuelNeeded)
        return result(false, 'blocked', 'missing_smelting_materials');
      before = current;
      call = { skill: 'smelt', params: { input, output: leaf.item, count: leaf.count, fuel,
        furnace: { x: facility.pos[0], y: facility.pos[1], z: facility.pos[2] },
        waitTimeoutMs: Math.max(1, Math.floor(remaining(deadlineAt, now, signal))) } };
      attempt = { id: `task-smelt-attempt-${++sequence}`, kind: 'smelt_attempt', status: 'pending',
        key: leaf.key, input, count: leaf.count, pos: [...facility.pos], dimension: facility.dimension,
        facilitySourceEventId: facility.sourceEventId };
      current.events.push(attempt);
      await checkpoint('before_smelt');
    }
    if (leaf.kind === 'deploy') {
      if (!['crafting_table', 'furnace'].includes(leaf.item)) return result(false, 'unsupported', 'unsupported_workstation');
      if (!(current.inventory[leaf.item] > 0)) return result(false, 'blocked', 'missing_workstation_item');
      const pos = leaf.pos && position(leaf.pos);
      if (pos && (!validPos(pos) || !pos.every(Number.isSafeInteger))) return result(false, 'unsupported', 'invalid_deploy_position');
      call = { skill: 'place_workstation', params: { workstation: leaf.item, action: 'place',
        ...(pos ? { x: pos[0], y: pos[1], z: pos[2], searchRadius: 0, verticalRadius: 0 }
          : { searchRadius:4, verticalRadius:2 }) } };
      actionResult = await boundedWork((actionSignal) => executeRuntimeSkillFn(
        createBoundedClient(client, { signal: actionSignal, deadlineAt, now }), call, { ...options, taskEngine: true, signal: actionSignal }),
      { signal, deadlineAt, now, cap: Infinity });
      const placedPos = position(actionResult?.state?.position ?? actionResult?.state?.pos);
      await refresh(validPos(placedPos) && placedPos.every(Number.isSafeInteger)
        ? { getBlocks: [{ pos: placedPos, dimension: before.position.dimension }] } : {});
      if (!actionResult?.ok) return result(false, 'blocked', actionResult?.reason ?? 'deployment_failed');
      const observed = current.blockObservations.find(b => equalPos(b.pos, placedPos)
        && b.dimension === before.position.dimension && b.name === leaf.item
        && current.observations.some(o => o.eventId === b.sourceEventId && o.outcome === 'known'
          && !before.observations.some(old => old.eventId === o.eventId)));
      if (!observed || current.position?.dimension !== before.position.dimension
        || (before.inventory[leaf.item] ?? 0) - (current.inventory?.[leaf.item] ?? 0) !== 1)
        return result(false, 'blocked', 'deployment_unverified');
      current.facilities.push({ type: observed.name, pos: [...observed.pos], dimension: observed.dimension,
        sourceEventId: observed.sourceEventId, observedAt: observed.observedAt });
      return result(true, 'success', undefined, { evidence: { blockEventId: observed.sourceEventId } });
    }
    const actionClient = sourceClient(createBoundedClient(client, { signal, deadlineAt, now }), leaf.kind === 'collect' ? leaf.source : null);
    const runtimeOnlyLeaf = leaf.kind === 'kill';
    try {
      actionResult = await boundedWork(actionSignal => {
        const boundedClient = createBoundedClient(actionClient, { signal: actionSignal, deadlineAt, now });
        return runtimeOnlyLeaf
          ? executeRuntimeSkillFn(boundedClient, call, { ...options, taskEngine: true, signal: actionSignal })
          : executePlanFn(boundedClient, [call],
            { ...options, taskEngine: true, timeoutMs: remaining(deadlineAt, now, signal), signal: actionSignal });
      }, { signal, deadlineAt, now, cap: Infinity });
    } catch (err) {
      remaining(deadlineAt, now, signal);
      actionResult = { ok: false, reason: codeOf(err), steps: [], ...(err.details ? { details: err.details } : {}) };
    }
    // executeRuntimeSkill returns { ok, state } without the steps envelope the
    // facts evidence validator expects; wrap it into the single-step shape.
    if (runtimeOnlyLeaf && actionResult?.ok) {
      actionResult = { ok: true, steps: [{ call, ok: true, state: actionResult.state }] };
    }
    await refresh();
    if (leaf.kind === 'collect' && leaf.source) {
      await refresh({ getBlocks: [{ pos: leaf.source.pos, dimension: leaf.source.dimension }] });
      const sourceObservation = current.blockObservations.find(block => block.dimension === leaf.source.dimension
        && equalPos(block.pos, leaf.source.pos));
      const sourceEvidence = sourceObservation && current.observations.find(observation =>
        observation.eventId === sourceObservation.sourceEventId && observation.outcome === 'known');
      if (sourceObservation && sourceObservation.name !== leaf.source.block && sourceEvidence) {
        residualEvidenceIds.push(sourceEvidence.eventId);
      }
    }
    if (!actionResult?.ok) {
      let reconciliation;
      if (attempt) {
        try { reconciliation = await bounded.call('window/view', { target: { pos: facility.pos } }); }
        catch (err) { reconciliation = { unknown: codeOf(err) }; }
        try {
          await checkpoint('failed_window', { window: reconciliation,
            failureReason: actionResult?.reason ?? 'leaf_execution_failed' });
        } catch (err) {
          return result(false, 'blocked', 'processing_checkpoint_failed',
            { evidence: { attemptId: attempt.id, reconciliation }, checkpointError: codeOf(err) });
        }
      }
      const reason = attempt ? 'smelt_reconciliation_required' : actionResult?.reason ?? 'leaf_execution_failed';
      const partialCollection = leaf.kind === 'collect' && residualEvidenceIds.length > 0;
      return result(false, partialCollection ? 'partial' : 'blocked', reason,
        attempt ? { evidence: { attemptId: attempt.id, reconciliation } } : {});
    }
    if (leaf.kind === 'navigate') {
      const pos = position(leaf.pos), actual = position(current.position);
      const verified = actual && current.position.dimension === before.position.dimension
        && Math.hypot(...pos.map((v, i) => v - actual[i])) <= (leaf.range ?? 1) + 1;
      return verified ? result(true, 'success') : result(false, 'blocked', 'navigation_unverified');
    }
    const step = actionResult.steps?.[0];
    if (leaf.kind === 'kill' && (step?.state?.killed !== true
      || step?.state?.entityId !== killRecord?.entityId)) {
      if (killRecord?.sourceEventId) residualEvidenceIds.push(killRecord.sourceEventId);
      return result(false, 'blocked', 'leaf_receipt_unverified');
    }
    const delta = (current.inventory?.[leaf.item] ?? 0) - (before.inventory?.[leaf.item] ?? 0);
    const expected = leaf.outputCount ?? leaf.count;
    if (current.inventory === null || delta < expected) return result(false, 'blocked', 'leaf_output_unverified');
    const gained = leaf.kind === 'craft' ? step?.state?.gained : leaf.kind === 'smelt'
      ? step?.state?.outputTaken : step?.state?.gained?.[leaf.item];
    if (!positive(gained) || gained < expected) {
      if (leaf.kind === 'collect' && residualEvidenceIds.length) {
        return result(false, 'partial', 'collect_no_inventory_gain', { progress: { quantity: Math.max(0, delta), evidenceIds: [] } });
      }
      return result(false, 'blocked', 'leaf_receipt_unverified');
    }
    const beforeObservation = before.inventoryObservations.at(-1);
    const afterObservation = current.inventoryObservations.at(-1);
    const eventId = `task-output-${++sequence}`;
    const token = createVerifiedProgressEvidence(current, { item: leaf.item, count: gained, kind: leaf.kind,
      eventId, actionResult, beforeInventoryEventId: beforeObservation?.eventId,
      afterInventoryEventId: afterObservation?.eventId,
      ...(attempt ? { furnaceType: facility.type, facilitySourceEventId: facility.sourceEventId } : {}) });
    recordTaskProgress(current, token);
    if (attempt) current.events = current.events.map(e => e.id === attempt.id ? { ...e, status: 'verified', outputEventId: eventId,
      fuelName: step.state.fuelName, fuelLoaded: step.state.fuelLoaded, completedAt: now() } : e);
    return result(true, 'success', undefined, { evidence: { eventId, beforeInventoryEventId: beforeObservation.eventId,
      afterInventoryEventId: afterObservation.eventId } });
  } catch (err) {
    const code = codeOf(err);
    if (signal?.aborted || code === 'operation_aborted' || code === 'task_deadline_exceeded'
      || (Number.isFinite(deadlineAt) && now() >= deadlineAt)) await stopAfterBoundary(client);
    if (signal?.aborted || code === 'operation_aborted') return result(false, 'blocked', 'operation_aborted');
    if (code === 'task_deadline_exceeded' || (Number.isFinite(deadlineAt) && now() >= deadlineAt)) return result(false, 'deadline', 'task_deadline_exceeded');
    return result(false, 'blocked', code, attempt ? { evidence: { attemptId: attempt.id } } : {});
  }
}
