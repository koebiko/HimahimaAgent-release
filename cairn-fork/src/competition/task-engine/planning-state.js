import { createHash } from 'node:crypto';
import { setImmediate as yieldImmediate } from 'node:timers/promises';
import { ITEM_CATALOG, RECIPES, ACQUISITION_SOURCES, SMELTING_RULES, allocateSmeltingInputs, KILL_SOURCES } from './catalog.js';
import { taskGoalSatisfied, lockedFurnaceKey, candidateFingerprint } from './resolver.js';
import { findReusableQuery } from './search-memory.js';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const copy = value => structuredClone(value);
const tools = { wooden_pickaxe: ['wooden_pickaxe', 'stone_pickaxe', 'iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe'],
  stone_pickaxe: ['stone_pickaxe', 'iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe'] };
// Contract §2.2: kill preconditions enforced on the planning side (the M0
// Condition schema has no entity-observation kind): a matching mob must be
// observed in the current dimension within the entity-query radius, and the
// planner must hold any sword. Sword detection follows engine.js tool suffix
// convention; a held sword is nonconsuming.
const KILL_SIGHT_RADIUS = 16;
const hasSword = available => Object.keys(available).some(item => /_sword$/.test(item));
const killTargetRecord = entity => ({ entityId: entity.entityId ?? null, name: entity.name,
  pos: [...entity.pos], dimension: entity.dimension ?? null, sourceEventId: entity.sourceEventId ?? null });
const defaults = { maxExpansions: 2000, maxDurationMs: 100, yieldEvery: 100,
  maxProblemExpansions: 20000, maxProblemDurationMs: 2000 };

export function createResourcePlanner({ recipes = RECIPES, policy = {}, snapshot, clock = () => performance.now(),
  yieldFn = yieldImmediate } = {}) {
  const budget = { ...defaults, ...policy };
  for (const [name, value] of Object.entries(budget)) {
    if (!Number.isFinite(value) || value <= 0) throw new TypeError(`invalid_planning_budget:${name}`);
  }
  const methodsByItem = new Map();
  let state = snapshot?.version === 1 ? copy(snapshot) : { version: 1, fingerprint: null };
  let cached = null;
  const methodsFor = item => {
    if (!methodsByItem.has(item)) methodsByItem.set(item, [
      ...(recipes[item] ?? []).filter(entry => entry.status === 'ready').map(entry => ({ ...entry, kind: 'craft' })),
      ...(ACQUISITION_SOURCES[item] ?? []).map(entry => ({ kind: 'collect', ...entry,
        methodId: `collect:${item}:${entry.block}` })),
      ...(SMELTING_RULES[item] ? [{ kind: 'smelt', methodId: `smelt:${item}` }] : []),
      ...(KILL_SOURCES[item] ? [{ kind: 'kill', mob: KILL_SOURCES[item].mob, methodId: `kill:${item}` }] : []),
    ]);
    return methodsByItem.get(item);
  };
  async function resolve({ goal, facts, limits = {}, nodeStates = new Map(), excludedCandidates = new Set(),
    signal, deadlineAt = Infinity, now = Date.now } = {}) {
    const started = clock();
    let expansions = 0;
    const stats = cacheHits => ({ expansions, totalExpansions: state.expansions ?? 0,
      durationMs: clock() - started, totalDurationMs: state.durationMs ?? 0, cacheHits,
      currentStage: state.currentStage ?? [], frontierDepth: state.stack?.length ?? 0 });
    const outcome = (status, reason, extra = {}) => ({ status, ...(reason ? { reason } : {}),
      reservations: copy(state.reservations ?? {}), planning: stats(0), ...extra });
    if (signal?.aborted || now() >= deadlineAt) return outcome('blocked', signal?.aborted ? 'cancelled' : 'deadline');
    if (!facts?.inventory || !facts.position) return outcome('unknown', 'unknown_fact');
    if (!ITEM_CATALOG.includes(goal.output.item)) return outcome('unsupported', 'unsupported_item');
    const dimension = facts.position.dimension;
    const excluded = (candidate, item, method) => excludedCandidates.has(candidateFingerprint(candidate))
      || excludedCandidates.has(JSON.stringify([item, method ?? null, candidate.dimension, candidate.pos]));
    const valid = candidate => candidate.dimension === dimension && Array.isArray(candidate.pos)
      && candidate.sourceEventId && candidate.status !== 'exhausted'
      && !facts.blockObservations.some(block => block.dimension === dimension
        && candidateFingerprint(block) === candidateFingerprint(candidate)
        && block.observedAt >= (candidate.observedAt ?? 0) && block.name !== (candidate.block ?? candidate.type));
    const distance = candidate => Math.hypot(candidate.pos[0] - facts.position.x,
      candidate.pos[1] - facts.position.y, candidate.pos[2] - facts.position.z);
    const killApplicable = (method, item) => hasSword(state.available) && facts.knownEntities.some(entry =>
      entry.name === method.mob && entry.dimension === dimension && Array.isArray(entry.pos)
      && entry.sourceEventId && entry.entityId != null && distance(entry) <= KILL_SIGHT_RADIUS
      && !excluded(entry, item, method.methodId));
    const scope = goal.requirements.smeltedThisRun;
    if (scope) {
      const facilities = facts.facilities.filter(entry => entry.type === scope.furnaceType && valid(entry));
      let lock = nodeStates.get(lockedFurnaceKey(goal));
      if (!lock && facilities.length > 1) return outcome('blocked', 'ambiguous_blast_furnace');
      if (!lock && facilities.length === 1) { lock = facilities[0]; nodeStates.set(lockedFurnaceKey(goal), lock); }
      if (lock && !facilities.some(entry => candidateFingerprint(entry) === candidateFingerprint(lock)))
        return outcome('blocked', 'locked_blast_furnace_unavailable');
      if (lock && excluded(lock, scope.item, `smelt:${scope.item}`)) return outcome('blocked', 'locked_blast_furnace_blocked');
    }
    if (taskGoalSatisfied({ goal, facts, nodeStates })) return outcome('success');
    const fingerprint = hash([goal, facts.inventory, facts.position, facts.facilities, facts.knownSources,
      facts.blockObservations, facts.observations, facts.sampledAt, facts.searchInvalidatedAt,
      facts.craftedThisRun, facts.events, [...nodeStates], [...excludedCandidates], limits]);
    if (state.fingerprint !== fingerprint) {
      state = { version: 1, fingerprint, stack: [], choices: [], available: { ...facts.inventory },
        reservations: {}, expansions: 0, durationMs: 0, currentStage: [], failed: {}, exhausted: false };
      cached = null;
      const force = goal.requirements.craftedThisRun
        && (facts.craftedThisRun[goal.output.item] ?? 0) < goal.output.count;
      state.stack.push({ type: 'need', item: goal.output.item, count: goal.output.count, path: [], force: Boolean(force), consume: true });
      if (scope) {
        const lock = nodeStates.get(lockedFurnaceKey(goal));
        const seen = new Set();
        const produced = facts.events.reduce((total, event) => {
          if (event.kind !== 'smelt' || event.item !== scope.item || seen.has(event.id)
            || !lock || event.source?.furnaceType !== scope.furnaceType
            || candidateFingerprint(event.source) !== candidateFingerprint(lock)) return total;
          seen.add(event.id); return total + event.count;
        }, 0);
        if (produced < scope.count) state.stack.push({ type: 'need', item: scope.item, count: scope.count - produced,
          path: [], force: true, consume: false, smeltOnly: true });
      }
    }
    if (cached || state.result) return { ...copy(cached ?? state.result), planning: stats(1) };
    if (state.exhausted) return outcome('blocked', state.reason ?? 'planning_budget_exhausted');
    const query = (types, radius) => findReusableQuery(facts.observations, { types, radius,
      position: facts.position, now: facts.sampledAt?.end ?? now(), invalidatedAt: facts.searchInvalidatedAt ?? 0 })
      ?? facts.observations.findLast(entry => entry.queryKey === `find_blocks:${[...types].sort().join(',')}:${radius}:64`
        && entry.observedAt == null && entry.endedAt == null && (!entry.origin
          || entry.origin.dimension === dimension && entry.origin.pos.every((value, index) =>
            value === [facts.position.x, facts.position.y, facts.position.z][index])));
    const makeLeaf = data => {
      const candidate = data.source ?? data.facility ?? data.target;
      const key = hash([goal, data.kind, data.item, data.methodId, dimension, data.radius ?? data.count,
        candidate ? candidateFingerprint(candidate) : data.kind === 'deploy'
          ? [dimension, facts.position.x, facts.position.y, facts.position.z] : null, scope ?? null]);
      return { ...data, key, state: nodeStates.get(key) };
    };
    const backtrack = reason => {
      state.reason = reason;
      while (state.choices.length) {
        const choice = state.choices.pop();
        state.failed[choice.key] = true;
        if (!choice.remaining.length) continue;
        state.stack = choice.stack;
        state.available = choice.available;
        state.reservations = choice.reservations;
        state.stack.push({ type: 'choose', task: choice.task, methods: choice.remaining });
        return;
      }
      state.exhausted = true;
    };
    const reserve = requirements => {
      const missing = [];
      for (const [item, count] of Object.entries(requirements)) {
        const held = Math.min(count, state.available[item] ?? 0);
        state.available[item] = (state.available[item] ?? 0) - held;
        if (held) state.reservations[item] = (state.reservations[item] ?? 0) + held;
        if (count > held) missing.push({ type: 'need', item, count: count - held, reserved: true, consume: true });
      }
      return missing;
    };
    const discovery = (types, radius, reason) => {
      if (types.some(type => /_(log|stem)$/.test(type))) types = [...new Set(Object.values(ACQUISITION_SOURCES)
        .flat().map(entry => entry.block).filter(type => /_(log|stem)$/.test(type)))];
      const recentUnknown = facts.observations.findLast(entry => entry.outcome === 'unknown'
        && (!entry.origin || entry.origin.dimension === dimension && Math.hypot(...entry.origin.pos.map((value, index) =>
          value - [facts.position.x, facts.position.y, facts.position.z][index])) <= 8)
        && types.includes((entry.types ?? entry.queryKey?.split(':')[1]?.split(',') ?? [])[0]));
      if (recentUnknown && !query(types, radius)) { backtrack('unknown_fact'); return; }
      if (query(types, radius)) { backtrack(reason); return; }
      state.stack.push({ type: 'emit', leaf: { kind: 'discover', item: types[0], types, radius, limit: 64,
        methodId: `find:${types.join(',')}` } });
    };
    while (state.stack.length && !state.exhausted) {
      if (signal?.aborted || now() >= deadlineAt) return outcome('blocked', signal?.aborted ? 'cancelled' : 'deadline');
      if (expansions >= budget.maxExpansions || clock() - started >= budget.maxDurationMs) break;
      if (state.expansions - (state.candidateExpansions ?? 0) >= budget.maxProblemExpansions
        || state.durationMs + clock() - started - (state.candidateDurationMs ?? 0) >= budget.maxProblemDurationMs) {
        backtrack('planning_budget_exhausted');
        state.candidateExpansions = state.expansions;
        state.candidateDurationMs = state.durationMs + clock() - started;
        if (state.exhausted) break;
      }
      const task = state.stack.pop();
      expansions++; state.expansions++;
      state.currentStage = task.path ?? state.currentStage;
      if (task.type === 'need') {
        if (!Number.isSafeInteger(task.count) || task.count <= 0) { backtrack('invalid_quantity'); continue; }
        const held = task.force || task.reserved ? 0 : Math.min(task.count, state.available[task.item] ?? 0);
        if (task.consume && held) {
          state.available[task.item] -= held;
          state.reservations[task.item] = (state.reservations[task.item] ?? 0) + held;
        }
        const deficit = task.count - held;
        if (!deficit) continue;
        if (task.path.includes(task.item)) { backtrack('dependency_cycle'); continue; }
        if (task.path.length >= (limits.maxDependencyDepth ?? 16)) { backtrack('dependency_depth'); continue; }
        let methods = methodsFor(task.item).filter(method => !task.smeltOnly || method.kind === 'smelt');
        // Kill candidates fail closed unless the matching mob is observed in
        // reachable range and a sword is held; preconditions are recorded on
        // the MethodSpec as empty by schema limitation (see legacy-backend).
        methods = methods.filter(method => method.kind !== 'kill' || killApplicable(method, task.item));
        const rank = method => method.kind === 'craft'
          ? Object.entries(method.inputs).every(([item, count]) => (state.available[item] ?? 0) >= count) ? 0
            : 3 + Object.entries(method.inputs).reduce((total, [item, count]) => total
              + Math.max(0, count - (state.available[item] ?? 0)) / count
              * (facts.knownSources.some(entry => (ACQUISITION_SOURCES[item] ?? []).some(rule => rule.block === entry.block)
                && valid(entry)) ? 1 : 2), 0)
          : method.kind === 'kill' ? 2
            : method.kind === 'smelt' ? 2 : facts.knownSources.some(entry => entry.block === method.block && valid(entry)
            && !excluded(entry, task.item, method.methodId)) ? 1 : 4;
        const ranked = methods.map((method, index) => ({ method, index, rank: rank(method) }))
          .sort((left, right) => left.rank - right.rank || left.index - right.index).map(entry => entry.method);
        if (!ranked.length) { backtrack('unsupported_method'); continue; }
        state.stack.push({ type: 'choose', task: { ...task, count: deficit, path: [...task.path, task.item] }, methods: ranked });
      } else if (task.type === 'choose') {
        const [method, ...remaining] = task.methods;
        const key = hash([task.task, method, state.available, state.reservations]);
        if (state.failed[key]) {
          if (remaining.length) state.stack.push({ ...task, methods: remaining });
          else backtrack(state.reason ?? 'unresolved_route');
          continue;
        }
        state.choices.push({ key, task: task.task, remaining, stack: copy(state.stack),
          available: { ...state.available }, reservations: { ...state.reservations } });
        const need = task.task, path = need.path;
        if (method.kind === 'craft') {
          const count = Math.ceil(need.count / method.outputCount);
          const requirements = Object.fromEntries(Object.entries(method.inputs).map(([item, quantity]) => [item, quantity * count]));
          const missing = reserve(requirements).map(entry => ({ ...entry, path }));
          const leaf = { kind: 'craft', item: need.item, count, outputCount: count * method.outputCount,
            inputs: requirements, methodId: method.methodId };
          state.stack.push({ type: 'emit', leaf, path });
          for (const dependency of [...missing].reverse()) state.stack.push(dependency);
          if (method.facility === 'crafting_table') state.stack.push({ type: 'facility', facilityType: 'crafting_table', path,
            item: need.item, methodId: method.methodId });
        } else if (method.kind === 'collect') {
          const candidates = facts.knownSources.filter(entry => entry.block === method.block && valid(entry)
            && !excluded(entry, need.item, method.methodId)).sort((left, right) => distance(left) - distance(right));
          const leaves = candidates.map(candidate => ({ kind: 'collect', item: need.item, count: 1, outputCount: 1,
            source: candidate, methodId: method.methodId })).filter(leaf => nodeStates.get(makeLeaf(leaf).key)?.status !== 'blocked');
          if (leaves.length) state.stack.push({ type: 'emit', leaf: leaves[0], path });
          else if (candidates.length || facts.knownSources.some(entry => entry.block === method.block)) {
            backtrack('all_sources_exhausted_or_excluded'); continue;
          }
          else state.stack.push({ type: 'discover', types: [method.block], radius: 64, path, reason: 'resource_search_exhausted' });
          if (!state.exhausted && method.requiredTool && !(tools[method.requiredTool] ?? [method.requiredTool])
            .some(item => (state.available[item] ?? 0) > 0)) state.stack.push({ type: 'need', item: method.requiredTool,
              count: 1, consume: false, path });
        } else if (method.kind === 'kill') {
          const targets = facts.knownEntities.filter(entry => entry.name === method.mob
            && entry.dimension === dimension && entry.sourceEventId && entry.entityId != null
            && Array.isArray(entry.pos) && distance(entry) <= KILL_SIGHT_RADIUS
            && !excluded(entry, need.item, method.methodId))
            .sort((left, right) => distance(left) - distance(right));
          const leaves = targets.map(target => ({ kind: 'kill', item: need.item, count: 1, outputCount: 1,
            target: killTargetRecord(target), methodId: method.methodId }))
            .filter(leaf => nodeStates.get(makeLeaf(leaf).key)?.status !== 'blocked');
          if (leaves.length) state.stack.push({ type: 'emit', leaf: leaves[0], path });
          else if (targets.length || facts.knownEntities.some(entry => entry.name === method.mob)) {
            backtrack('all_targets_excluded_or_stale'); continue;
          } else backtrack('kill_target_not_found');
        } else {
          const rule = SMELTING_RULES[need.item];
          const allocation = allocateSmeltingInputs(need.item, need.count, state.available);
          const fuelCount = Object.values(allocation.inputRequirements).reduce((total, count) => total + Math.ceil(count / rule.itemsPerFuelEstimate), 0);
          const fuel = (rule.fuels ?? [rule.fuel]).find(item => (state.available[item] ?? 0) >= fuelCount) ?? rule.fuel;
          const requirements = { ...allocation.inputRequirements, [fuel]: fuelCount };
          const missing = reserve(requirements).map(entry => ({ ...entry, path }));
          const [input, count] = Object.entries(allocation.inputRequirements)[0];
          state.stack.push({ type: 'emit', path, leaf: { kind: 'smelt', item: need.item, input, fuel, count, outputCount: count,
            inputs: { [input]: count, [fuel]: Math.ceil(count / rule.itemsPerFuelEstimate) }, methodId: method.methodId } });
          state.stack.push({ type: 'facility', facilityType: scope?.furnaceType ?? 'furnace', path, item: need.item, methodId: method.methodId });
          for (const dependency of [...missing].reverse()) state.stack.push(dependency);
          if (scope?.furnaceType === 'blast_furnace' && !nodeStates.get(lockedFurnaceKey(goal)))
            state.stack.push({ type: 'discover', types: ['blast_furnace'], radius: 32, path, reason: 'blast_furnace_not_found' });
        }
      } else if (task.type === 'facility') {
        const lock = task.facilityType === 'blast_furnace' ? nodeStates.get(lockedFurnaceKey(goal)) : null;
        const facility = facts.facilities.filter(entry => entry.type === task.facilityType && valid(entry)
          && !excluded(entry, task.item, task.methodId) && (!lock || candidateFingerprint(entry) === candidateFingerprint(lock)))
          .sort((left, right) => distance(left) - distance(right))[0];
        if (facility) {
          const pending = state.stack.findLast(entry => entry.type === 'emit' && entry.leaf.methodId === task.methodId);
          if (pending) pending.leaf.facility = facility;
        } else if ((state.available[task.facilityType] ?? 0) > 0) {
          state.stack.push({ type: 'emit', path: task.path, leaf: { kind: 'deploy', item: task.facilityType,
            count: 1, methodId: `deploy:${task.facilityType}` } });
        } else if (!query([task.facilityType], 16)) {
          state.stack.push({ type: 'discover', types: [task.facilityType], radius: 32,
            reason: `${task.facilityType}_not_found`, path: task.path });
        } else if (task.facilityType === 'blast_furnace') backtrack('blast_furnace_not_found');
        else state.stack.push({ type: 'need', item: task.facilityType, count: 1, consume: true, path: task.path });
      } else if (task.type === 'discover') discovery(task.types, task.radius, task.reason);
      else if (task.type === 'emit') {
        const leaf = makeLeaf(task.leaf);
        if (leaf.state?.status === 'blocked') { backtrack('candidate_failed'); continue; }
        state.durationMs += clock() - started;
        cached = outcome('ready', null, { leaf, tree: { item: goal.output.item, children: [leaf], rejectedMethods: [] } });
        state.result = copy(cached);
        return copy(cached);
      }
      if (expansions % budget.yieldEvery === 0) await yieldFn();
    }
    state.durationMs += clock() - started;
    if (state.exhausted || !state.stack.length) {
      state.exhausted = true;
      return outcome(state.reason === 'unknown_fact' ? 'unknown' : state.reason === 'unsupported_method' ? 'unsupported' : 'blocked',
        state.reason ?? 'planning_budget_exhausted');
    }
    return outcome('planning_yielded', 'planning_slice_exhausted');
  }
  return { resolve, snapshot: () => JSON.parse(JSON.stringify(state)) };
}
