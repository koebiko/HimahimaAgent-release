import { appendFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { validateTaskGoal, validateTaskEngineLimits, validateDeadlineAt } from './contracts.js';
import { createTaskFacts, readTaskFacts, setTaskReservations } from './facts.js';
import { resolveTask, lockedFurnaceKey, candidateFingerprint } from './resolver.js';
import { createBoundedClient, executeLeaf } from './executor.js';
import { ACQUISITION_SOURCES, ITEM_CATALOG, KILL_SOURCES } from './catalog.js';
import { createReplanState, tryReplan } from './replan.js';

// Hard stop independent of fingerprints, exclusions and the deadline: a retry
// defect must never grow the in-memory journal without bound (2026-11-20 OOM
// incident, ~60GB commit). Legitimate tasks finish far below this ceiling.
const MAX_ENGINE_ITERATIONS = 10000;

function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, stable(value[k])]));
  return value;
}

export function retryFingerprint(leaf, facts, reason) {
  const candidate = leaf.source ?? leaf.facility ?? null;
  return createHash('sha256').update(JSON.stringify(stable({
    node: leaf.key, candidate: candidate ? candidateFingerprint(candidate) : (leaf.pos ?? null),
    inventory: relevantCounts(facts.inventory), dimension: facts.position?.dimension, reason,
  }))).digest('hex');
}

// Raw kill drops are intentionally absent from ITEM_CATALOG (locked decision,
// discrepancies #4), but a successful kill changes their stock. The retry
// fingerprint must observe that change so blocked kill nodes and excluded
// candidates clear after real progress; this whitelist only feeds the
// fingerprint set and does not make raw meat a top-level goal.
const KILL_DROPS = new Set(Object.keys(KILL_SOURCES));

function relevantCounts(inventory) {
  return Object.fromEntries(Object.entries(inventory ?? {}).filter(([item]) =>
    ITEM_CATALOG.includes(item) || KILL_DROPS.has(item)
    || /_(pickaxe|axe|shovel|hoe|sword)$/.test(item)));
}

export function taskProgress(goal, facts, nodeStates = new Map()) {
  const inventory = facts.inventory;
  const outputReached = inventory !== null && (inventory?.[goal.output.item] ?? 0) >= goal.output.count;
  const craftedReached = (facts.craftedThisRun?.[goal.output.item] ?? 0) >= goal.output.count;
  const requirement = goal.requirements.smeltedThisRun;
  const seen = new Set();
  const groups = new Map();
  const locked = nodeStates.get(lockedFurnaceKey(goal));
  for (const event of facts.events ?? []) {
    if (!requirement || event.kind !== 'smelt' || event.item !== requirement.item
      || event.source?.furnaceType !== requirement.furnaceType || seen.has(event.id)) continue;
    if (locked && (event.source.dimension !== locked.dimension
      || JSON.stringify(event.source.pos) !== JSON.stringify(locked.pos))) continue;
    seen.add(event.id);
    const key = JSON.stringify([event.source.dimension, event.source.pos]);
    groups.set(key, (groups.get(key) ?? 0) + event.count);
  }
  const smeltedCount = Math.max(0, ...groups.values());
  const sourceReached = !requirement || smeltedCount >= requirement.count;
  return { outputReached, craftedReached, sourceReached, smeltedCount,
    contractSatisfied: outputReached && craftedReached && sourceReached,
    judgeVerified: false };
}

function danger(status) {
  return status && (status.alive === false || status.health <= 0 || status.in_lava === true
    || status.on_fire === true || (Number.isFinite(status.health) && status.health <= 8)
    || (status.in_water && status.oxygen <= 4) || status.nearest_hostile?.dist <= 16
    || (status.on_ground === false && status.in_water !== true));
}

// The supplied trace is awaited and flushed at every event. A tracePath provides
// an incremental JSONL journal when the caller does not already own a journal.
export async function runTaskEngine({ client, goal: rawGoal, signal, deadlineAt,
  trace, tracePath, requestReplan, limits: rawLimits, now = Date.now,
  readFacts = readTaskFacts, resolve = resolveTask, execute = executeLeaf } = {}) {
  const goal = validateTaskGoal(rawGoal);
  const limits = validateTaskEngineLimits(rawLimits);
  validateDeadlineAt(deadlineAt);
  const bounded = createBoundedClient(client, { signal, deadlineAt, now });
  let facts = createTaskFacts({ now });
  const nodeStates = new Map();
  const excludedCandidates = new Set();
  const attempts = new Map();
  const replanState = createReplanState();
  const exceptionFingerprints = [];
  let retryState = null;
  const events = [];
  let sequence = 0;
  let activeLeaf = null;
  const emit = async (type, fields = {}) => {
    const event = { eventId: `task-event-${++sequence}`, type, at: now(),
      remainingMs: Math.max(0, deadlineAt - now()), ...fields };
    events.push(event);
    if (tracePath) await appendFile(tracePath, `${JSON.stringify(event)}\n`, 'utf8');
    if (trace) await trace(type, event);
    if (trace?.flush) await trace.flush();
  };
  const end = async (status, reason) => {
    const progress = taskProgress(goal, facts, nodeStates);
    await emit('task_end', { status, reason, progress, modelCalls: replanState.modelCalls });
    return { ok: status === 'success', status, reason, progress,
      evidence: { events, production: facts.events, judgeVerified: false },
      exceptionFingerprints, modelCalls: replanState.modelCalls, finalFacts: facts };
  };
  const boundary = () => now() >= deadlineAt ? ['deadline', 'deadline']
    : signal?.aborted ? ['blocked', 'cancelled'] : null;
  const stop = async () => {
    // Cancellation may already have ended the bounded session; stopping is a
    // separate, bounded cleanup request and never restarts the task budget.
    const cleanupSignal = AbortSignal.timeout(1000);
    await Promise.race([Promise.resolve().then(() => client.call('stop', {}, { timeoutMs: 1000, signal: cleanupSignal })).catch(() => {}),
      new Promise(resolve => { const timer = setTimeout(resolve, 1000); timer.unref?.(); })]);
  };
  await emit('task_start', { goal, limits, deadlineAt });
  try {
    let iterations = 0;
    while (true) {
      if (++iterations > MAX_ENGINE_ITERATIONS) return await end('blocked', 'iteration_cap');
      let terminal = boundary();
      if (terminal) { await stop(); return await end(...terminal); }
      facts = await readFacts(bounded, { previousFacts: facts, signal, now });
      terminal = boundary();
      if (terminal) { await stop(); return await end(...terminal); }
      if (danger(facts.status)) { await stop(); return await end('blocked', 'survival'); }
      if (!facts.status || !facts.inventory || !facts.position || facts.status.ready === false) {
        return await end('infra_error', 'observation_unavailable');
      }
      if (taskProgress(goal, facts, nodeStates).contractSatisfied) return await end('success', 'goal_contract_satisfied');
      const currentRetryState = JSON.stringify(stable({ inventory: relevantCounts(facts.inventory),
        dimension: facts.position.dimension }));
      if (retryState !== null && retryState !== currentRetryState) {
        excludedCandidates.clear();
        for (const [key, value] of nodeStates) if (value.status === 'blocked') nodeStates.delete(key);
      }
      retryState = currentRetryState;
      let selected = resolve({ goal, facts, limits, nodeStates, excludedCandidates });
      if (selected.reservations) setTaskReservations(facts, selected.reservations);
      if (selected.status !== 'ready' || !selected.leaf) {
        if (selected.status === 'blocked' && selected.reason === 'unresolved_route' && requestReplan) {
          const blocked = { reason: 'unresolved_route', node: activeLeaf
            ?? events.findLast(event => event.type === 'node_selected')?.leaf
            ?? { key: goal.id, item: selected.tree?.path?.at(-1) ?? selected.tree?.item },
            evidence: [...events.filter(event => event.type === 'node_blocked').slice(-8),
              ...facts.observations.filter(observation => observation.outcome === 'known'
                && observation.query === 'find_blocks').slice(-8)],
            failedCandidates: [...excludedCandidates] };
          const revision = await tryReplan({ client: bounded, goal, facts, blocked, requestReplan,
            limits, signal, deadlineAt, now, state: replanState, readFacts });
          if (revision.facts) facts = revision.facts;
          if (revision.fingerprint) exceptionFingerprints.push(revision.fingerprint);
          await emit('route_revision', { ok: revision.ok, reason: revision.reason,
            fingerprint: revision.fingerprint, modelCalls: replanState.modelCalls, leaf: revision.leaf });
          if (revision.ok && revision.leaf) selected = { status: 'ready', leaf: revision.leaf };
          else return await end(boundary()?.[0] ?? (revision.reason === 'model_error' ? 'infra_error' : 'blocked'),
            boundary()?.[1] ?? revision.reason ?? 'unresolved_route');
        }
      }
      if (selected.status !== 'ready' || !selected.leaf) {
        const status = selected.status === 'unsupported' ? 'unsupported' : 'blocked';
        return await end(status, selected.reason ?? (selected.status === 'success' ? 'contract_not_verified' : 'unresolved_route'));
      }
      activeLeaf = selected.leaf;
      await emit('node_selected', { nodeKey: activeLeaf.key, leaf: activeLeaf });
      await emit('leaf_start', { nodeKey: activeLeaf.key, leaf: activeLeaf });
      terminal = boundary();
      if (terminal) { await stop(); return await end(...terminal); }
      const beforeInventory = { ...facts.inventory };
      const result = await execute({ client: bounded, leaf: activeLeaf, facts, signal, deadlineAt, now });
      if (result.facts) facts = result.facts;
      if (activeLeaf.kind === 'collect' && activeLeaf.source && !boundary()) {
        facts = await readFacts(bounded, { previousFacts: facts, signal, now,
          getBlocks: [{ pos: activeLeaf.source.pos, dimension: activeLeaf.source.dimension }],
          findBlocks: [{ types: ACQUISITION_SOURCES[activeLeaf.item].map(source => source.block), radius: 16, limit: 64 }],
        });
      }
      await emit('leaf_end', { nodeKey: activeLeaf.key, ok: result.ok, status: result.status,
        reason: result.reason, beforeInventory, afterInventory: facts.inventory,
        actionResult: result.actionResult, changes: result.changes, evidence: result.evidence });
      terminal = boundary();
      if (terminal) { await stop(); return await end(...terminal); }
      if (result.ok) {
        nodeStates.set(activeLeaf.key, { status: 'completed' });
        await emit('node_completed', { nodeKey: activeLeaf.key, progress: taskProgress(goal, facts, nodeStates) });
        // Successful no-op receipts are not permission for an unbounded loop.
        const fingerprint = retryFingerprint(activeLeaf, facts, 'no_observed_change');
        const unchanged = JSON.stringify(stable(beforeInventory)) === JSON.stringify(stable(facts.inventory))
          && !['discover', 'deploy', 'navigate'].includes(activeLeaf.kind);
        if (unchanged) {
          attempts.set(fingerprint, (attempts.get(fingerprint) ?? 0) + 1);
          if (attempts.get(fingerprint) >= limits.maxLocalAttemptsPerProblem) return await end('blocked', 'no_observed_change');
        }
      } else {
        const reason = result.reason ?? 'execution_failed';
        await emit('node_blocked', { nodeKey: activeLeaf.key, reason });
        if (['infra_error', 'deadline', 'unsupported'].includes(result.status)) return await end(result.status, reason);
        if (reason.startsWith('survival')) { await stop(); return await end('blocked', 'survival'); }
        const fingerprint = retryFingerprint(activeLeaf, facts, reason);
        const count = (attempts.get(fingerprint) ?? 0) + 1;
        attempts.set(fingerprint, count);
        if (count >= limits.maxLocalAttemptsPerProblem) {
          const candidate = activeLeaf.source ?? activeLeaf.facility;
          nodeStates.set(activeLeaf.key, { status: 'blocked', reason });
          if (candidate?.pos) excludedCandidates.add(JSON.stringify([
            activeLeaf.item, activeLeaf.methodId ?? null, candidate.dimension, candidate.pos,
          ]));
          else {
            const alternate = resolve({ goal, facts, limits, nodeStates, excludedCandidates });
            if (alternate.status === 'ready' && alternate.leaf?.key === activeLeaf.key) {
              return await end('blocked', 'unresolved_route');
            }
          }
        }
      }
      activeLeaf = null;
    }
  } catch (error) {
    await stop();
    const terminal = boundary();
    if (terminal) return await end(...terminal);
    return await end('infra_error', error?.code ?? 'engine_error');
  }
}
