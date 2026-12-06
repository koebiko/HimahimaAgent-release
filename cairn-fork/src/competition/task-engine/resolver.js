import { createHash } from 'node:crypto';
import { ITEM_CATALOG, RECIPES, ACQUISITION_SOURCES, SMELTING_RULES, allocateSmeltingInputs, KILL_SOURCES } from './catalog.js';
import { findReusableQuery } from './search-memory.js';
export const candidateFingerprint = candidate => JSON.stringify([candidate.dimension, candidate.pos]);
export const lockedFurnaceKey = goal => `locked-furnace:${goal.id}`;
const same = (a, b) => candidateFingerprint(a) === candidateFingerprint(b);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const clone = s => ({ available: { ...s.available }, leaves: [...s.leaves], cost: s.cost, reservations: { ...s.reservations } });
// Depth-first search uses these throws as backtrack signals. Building a real
// Error captures a stack snapshot each time, and catalog expansion (Odyssey
// batches) gives some products dozens of tag-expanded recipe variants, so the
// search raised thousands of them per resolve and burned the whole task
// deadline. The object keeps the Error prototype and every field callers read,
// but skips stack capture; it is only ever caught by this planner.
const failure = (status, reason, path) => {
  const error = Object.create(Error.prototype);
  error.name = 'ResolutionFailure';
  error.message = reason;
  error.status = status;
  error.reason = reason;
  error.path = path;
  throw error;
};
// Contract §2.2: kill preconditions enforced on the planning side (the M0
// Condition schema has no entity-observation kind). A sword is nonconsuming.
const KILL_SIGHT_RADIUS = 16;
const hasSword = available => Object.keys(available).some(item => /_sword$/.test(item));
const killTargetRecord = entity => ({ entityId: entity.entityId ?? null, name: entity.name,
  pos: [...entity.pos], dimension: entity.dimension ?? null, sourceEventId: entity.sourceEventId ?? null });

export function taskGoalSatisfied({ goal, facts, nodeStates = new Map() }) {
  if (!facts.inventory || (facts.inventory[goal.output.item] ?? 0) < goal.output.count
    || (goal.requirements.craftedThisRun && (facts.craftedThisRun[goal.output.item] ?? 0) < goal.output.count)) return false;
  const req = goal.requirements.smeltedThisRun;
  if (!req) return true;
  const lock = nodeStates.get(lockedFurnaceKey(goal));
  if (!lock) return false;
  const seen = new Set();
  let count = 0;
  for (const e of facts.events) if (e.kind === 'smelt' && e.item === req.item
    && e.source?.furnaceType === req.furnaceType && same(e.source, lock) && !seen.has(e.id)) {
    seen.add(e.id); count += e.count;
  }
  return count >= req.count;
}

export function createTaskResolver({ recipes = RECIPES, onExpand = () => {} } = {}) {
  return function resolve({ goal, facts, limits = {}, nodeStates = new Map(), excludedCandidates = new Set() }) {
    if (!facts.inventory || !facts.position) return { status: 'unknown', reason: 'unknown_fact' };
    if (!ITEM_CATALOG.includes(goal.output.item)) return { status: 'unsupported', reason: 'unsupported_item' };
    const dim = facts.position.dimension;
    const depthLimit = limits.maxDependencyDepth ?? 16;
    const scope = goal.requirements.smeltedThisRun ?? null;
    const keyFor = (kind, item, methodId, count, candidate) => hash([goal, kind, item, methodId, dim, count,
      candidate ? candidateFingerprint(candidate)
        : kind === 'deploy' ? [dim, facts.position.x, facts.position.y, facts.position.z] : null, scope]);
    const excluded = (c, item, method) => excludedCandidates.has(candidateFingerprint(c))
      || excludedCandidates.has(JSON.stringify([item, method ?? null, c.dimension, c.pos]));
    const validCandidate = c => c.dimension === dim && Array.isArray(c.pos) && c.sourceEventId
      && c.status !== 'exhausted'
      && !facts.blockObservations.some(b => b.dimension === dim && same(b, c)
        && b.observedAt >= (c.observedAt ?? 0) && b.name !== (c.block ?? c.type));
    const distance = c => Math.hypot(c.pos[0] - facts.position.x, c.pos[1] - facts.position.y, c.pos[2] - facts.position.z);
    const sameQueryOrigin = observation => !observation.origin || (observation.origin.dimension === dim
      && observation.origin.pos.every((v, i) => v === [facts.position.x, facts.position.y, facts.position.z][i]));
    const queryObservation = (types, radius) => {
      const queryKey = `find_blocks:${[...types].sort().join(',')}:${radius}:64`;
      return findReusableQuery(facts.observations, { types, radius, position: facts.position,
        now: facts.sampledAt?.end ?? Date.now(), invalidatedAt: facts.searchInvalidatedAt ?? 0 })
        ?? facts.observations.findLast(o => o.queryKey === queryKey && sameQueryOrigin(o)
          && o.observedAt == null && o.endedAt == null);
    };
    const leaf = (s, data) => {
      const candidate = data.source ?? data.facility ?? data.target;
      const key = keyFor(data.kind, data.item, data.methodId, data.radius ?? data.count, candidate);
      if (nodeStates.get(key)?.status === 'blocked') failure('blocked', 'candidate_failed', [data.item, data.methodId]);
      const result = { ...data, key, state: nodeStates.get(key) };
      s.leaves.push(result);
      return result;
    };
    const discovery = (s, types, reason) => {
      const requestedTypes = [...types];
      if (types.some(type => type.endsWith('_log') || type.endsWith('_stem'))) {
        types = [...new Set(Object.values(ACQUISITION_SOURCES).flat().map(source => source.block)
          .filter(type => type.endsWith('_log') || type.endsWith('_stem')))];
      }
      const unknown = facts.observations.findLast(observation => {
        if (!sameQueryOrigin(observation)) return false;
        const fields = observation.queryKey?.split(':') ?? [];
        if (observation.query && observation.query !== 'find_blocks') return false;
        if (!observation.query && fields[0] !== 'find_blocks') return false;
        const observedTypes = observation.types ?? fields[1]?.split(',') ?? [];
        return requestedTypes.every(type => observedTypes.includes(type));
      });
      if (unknown?.outcome === 'unknown') failure('unknown', 'unknown_fact', requestedTypes);
      for (const radius of (reason === 'unresolved_route' ? [64] : [32])) {
        const observation = queryObservation(types, radius);
        if (observation?.outcome === 'unknown') failure('unknown', 'unknown_fact', types);
        if (observation) continue;
        leaf(s, { kind: 'discover', types, radius, limit: 64, item: types[0], methodId: `find:${types.join(',')}` });
        s.cost += 1000;
        return;
      }
      failure('blocked', reason === 'unresolved_route' ? 'resource_search_exhausted' : reason, types);
    };
    const s0 = { available: { ...facts.inventory }, leaves: [], cost: 0, reservations: {} };
    const rejectedMethods = [];
    let lock = nodeStates.get(lockedFurnaceKey(goal));
    if (scope) {
      const candidates = facts.facilities.filter(c => c.type === scope.furnaceType && validCandidate(c));
      if (!lock && candidates.length > 1) return { status: 'blocked', reason: 'ambiguous_blast_furnace' };
      if (!lock && candidates.length === 1) { lock = candidates[0]; nodeStates.set(lockedFurnaceKey(goal), lock); }
      if (lock && !candidates.some(c => same(c, lock))) return { status: 'blocked', reason: 'locked_blast_furnace_unavailable' };
    }
    if (taskGoalSatisfied({ goal, facts, nodeStates })) return { status: 'success', tree: null, reservations: {} };
    const tools = { wooden_pickaxe: ['wooden_pickaxe', 'stone_pickaxe', 'iron_pickaxe'],
      stone_pickaxe: ['stone_pickaxe', 'iron_pickaxe'] };
    const requireTool = (tool, s, path) => {
      if (!tool || tools[tool].some(t => (s.available[t] ?? 0) > 0)) return;
      need(tool, 1, s, path, false, false);
    };
    const facility = (type, s, path, item, methodId) => {
      const candidates = facts.facilities.filter(c => c.type === type && validCandidate(c)
        && !excluded(c, item, methodId)).sort((a, b) => distance(a) - distance(b) || candidateFingerprint(a).localeCompare(candidateFingerprint(b)));
      if (type === 'blast_furnace' && lock) {
        if (excluded(lock, item, methodId)) failure('blocked', 'locked_blast_furnace_blocked', path);
        return candidates.find(c => same(c, lock)) ?? lock;
      }
      if (candidates.length) return candidates[0];
      if (type === 'blast_furnace') {
        discovery(s, [type], 'blast_furnace_not_found');
        return { pending: true };
      }
      if ((s.available[type] ?? 0) > 0) {
        s.available[type]--;
        leaf(s, { kind: 'deploy', item: type, count: 1, methodId: `deploy:${type}` });
        s.cost += 1;
        return null;
      }
      const query = queryObservation([type], 16);
      if (!query) { discovery(s, [type], `${type}_not_found`); return null; }
      if (query.outcome === 'unknown') failure('unknown', 'unknown_fact', path);
      need(type, 1, s, path, false, true);
      leaf(s, { kind: 'deploy', item: type, count: 1, methodId: `deploy:${type}` });
      s.cost += 1;
      return null;
    };
    // Reserve every existing parent ingredient before expanding any missing
    // sibling or nonconsuming prerequisite; trials never mutate real facts.
    const inputs = (requirements, s, path, prerequisites) => {
      const missing = [];
      for (const [item, count] of Object.entries(requirements)) {
        const held = Math.min(count, s.available[item] ?? 0);
        s.available[item] = (s.available[item] ?? 0) - held;
        if (held) s.reservations[item] = (s.reservations[item] ?? 0) + held;
        if (count > held) missing.push([item, count - held]);
      }
      prerequisites?.();
      for (const [item, count] of missing) need(item, count, s, path, false, true);
    };
    function need(item, requested, state, path = [], force = false, consume = true) {
      onExpand({ item, requested, path });
      if (!Number.isSafeInteger(requested) || requested < 0) failure('unsupported', 'invalid_quantity', path);
      const held = force ? 0 : Math.min(requested, state.available[item] ?? 0);
      if (consume) state.available[item] = (state.available[item] ?? 0) - held;
      const deficit = requested - held;
      if (deficit === 0) return;
      if (path.includes(item)) failure('blocked', 'dependency_cycle', [...path, item]);
      if (path.length >= depthLimit) failure('blocked', 'dependency_depth', [...path, item]);
      const nextPath = [...path, item];
      const methods = (recipes[item] ?? []).filter(r => r.status === 'ready').map(r => ({ ...r, kind: 'craft' }));
      if (ACQUISITION_SOURCES[item]) {
        methods.push(...ACQUISITION_SOURCES[item].map(source => ({ kind: 'collect',
          methodId: `collect:${item}:${source.block}`, sourceBlock: source.block })));
      }
      if (SMELTING_RULES[item]) methods.push({ kind: 'smelt', methodId: `smelt:${item}` });
      const killRule = KILL_SOURCES[item];
      const killViable = candidate => candidate.name === killRule.mob && candidate.dimension === dim
        && Array.isArray(candidate.pos) && candidate.sourceEventId && candidate.entityId != null
        && distance(candidate) <= KILL_SIGHT_RADIUS;
      if (killRule && facts.inventory && hasSword(facts.inventory)
        && facts.knownEntities?.some(killViable)) {
        methods.push({ kind: 'kill', methodId: `kill:${item}`, mob: killRule.mob });
      }
      if (!methods.length) failure('unsupported', 'unsupported_method', nextPath);
      const accepted = [], rejected = [];
      for (const method of methods) {
        if (force && scope && item === scope.item && method.kind !== 'smelt') continue;
        const s = clone(state);
        try {
          if (method.kind === 'craft') {
            const count = Math.ceil(deficit / method.outputCount);
            const req = Object.fromEntries(Object.entries(method.inputs).map(([name, n]) => [name, n * count]));
            let station;
            inputs(req, s, nextPath, () => {
              if (method.facility === 'crafting_table') station = facility('crafting_table', s, nextPath, item, method.methodId);
            });
            leaf(s, { kind: 'craft', item, count, outputCount: count * method.outputCount, inputs: req,
              facility: station, methodId: method.methodId });
            s.available[item] = (s.available[item] ?? 0) + count * method.outputCount - (consume ? deficit : 0);
            s.cost += count;
          } else if (method.kind === 'collect') {
            const boundSources = method.sourceBlock
              ? ACQUISITION_SOURCES[item].filter(source => source.block === method.sourceBlock)
              : ACQUISITION_SOURCES[item];
            const sources = boundSources;
            const candidates = facts.knownSources.filter(c => validCandidate(c)
              && sources.some(rule => rule.block === c.block) && !excluded(c, item, method.methodId))
              .sort((a, b) => distance(a) - distance(b) || candidateFingerprint(a).localeCompare(candidateFingerprint(b)));
            const availableCandidates = candidates.filter(candidate =>
              nodeStates.get(keyFor('collect', item, method.methodId, deficit, candidate))?.status !== 'blocked'
              && nodeStates.get(keyFor('collect', item, method.methodId, 1, candidate))?.status !== 'blocked');
            if (!availableCandidates.length) {
              const previouslyObserved = facts.knownSources.some(candidate => sources.some(rule => rule.block === candidate.block));
              if (previouslyObserved) failure('blocked', 'all_sources_exhausted_or_excluded', nextPath);
              discovery(s, sources.map(c => c.block), 'unresolved_route');
            } else {
              let chosen;
              const candidateErrors = [];
              for (const candidate of availableCandidates) {
                const trial = clone(s);
                try {
                  requireTool(sources.find(rule => rule.block === candidate.block).requiredTool, trial, nextPath);
                  leaf(trial, { kind: 'collect', item, count: Math.min(deficit, 1), outputCount: Math.min(deficit, 1),
                    source: candidate, methodId: method.methodId });
                  chosen = trial; break;
                } catch (err) {
                  if (err.planningControl) throw err;
                  candidateErrors.push({ status: err.status, reason: err.reason, path: err.path });
                }
              }
              if (!chosen) {
                const cause = candidateErrors.find(err => err.status === 'unknown') ?? candidateErrors[0];
                failure(cause?.status ?? 'blocked', cause?.reason ?? 'unresolved_route', cause?.path ?? nextPath);
              }
              Object.assign(s, chosen);
            }
            s.available[item] = (s.available[item] ?? 0) + (consume ? 0 : deficit);
            s.cost += deficit * 10;
          } else if (method.kind === 'kill') {
            const candidates = facts.knownEntities.filter(candidate => candidate.name === method.mob
              && candidate.dimension === dim && Array.isArray(candidate.pos) && candidate.sourceEventId
              && candidate.entityId != null
              && distance(candidate) <= KILL_SIGHT_RADIUS && !excluded(candidate, item, method.methodId))
              .sort((a, b) => distance(a) - distance(b) || candidateFingerprint(a).localeCompare(candidateFingerprint(b)));
            const availableCandidates = candidates.filter(candidate =>
              nodeStates.get(keyFor('kill', item, method.methodId, deficit, candidate))?.status !== 'blocked'
              && nodeStates.get(keyFor('kill', item, method.methodId, 1, candidate))?.status !== 'blocked');
            if (!availableCandidates.length) {
              const previouslyObserved = facts.knownEntities.some(candidate => candidate.name === method.mob);
              failure('blocked', previouslyObserved ? 'all_targets_excluded_or_stale' : 'kill_target_not_found', nextPath);
            }
            let chosen;
            const candidateErrors = [];
            for (const candidate of availableCandidates) {
              const trial = clone(s);
              try {
                leaf(trial, { kind: 'kill', item, count: Math.min(deficit, 1), outputCount: Math.min(deficit, 1),
                  target: killTargetRecord(candidate), methodId: method.methodId });
                chosen = trial; break;
              } catch (err) {
                if (err.planningControl) throw err;
                candidateErrors.push({ status: err.status, reason: err.reason, path: err.path });
              }
            }
            if (!chosen) {
              const cause = candidateErrors.find(err => err.status === 'unknown') ?? candidateErrors[0];
              failure(cause?.status ?? 'blocked', cause?.reason ?? 'unresolved_route', cause?.path ?? nextPath);
            }
            Object.assign(s, chosen);
            s.available[item] = (s.available[item] ?? 0) + (consume ? 0 : deficit);
            s.cost += deficit * 10;
          } else {
            const allocation = allocateSmeltingInputs(item, deficit, s.available);
            const perFuel = SMELTING_RULES[item].itemsPerFuelEstimate;
            const fuelTotal = Object.values(allocation.inputRequirements).reduce((n, count) => n + Math.ceil(count / perFuel), 0);
            const fuel = (SMELTING_RULES[item].fuels ?? [SMELTING_RULES[item].fuel])
              .find(name => (s.available[name] ?? 0) >= fuelTotal) ?? SMELTING_RULES[item].fuel;
            const req = { ...allocation.inputRequirements, [fuel]: fuelTotal };
            let furnace;
            if (scope?.furnaceType === 'blast_furnace' && !lock) {
              furnace = facility('blast_furnace', s, nextPath, item, method.methodId);
              if (furnace?.pending) {
                accepted.push({ s, method });
                continue;
              }
            }
            inputs(req, s, nextPath, () => { furnace = facility(scope?.furnaceType ?? 'furnace', s, nextPath, item, method.methodId); });
            for (const [input, count] of Object.entries(allocation.inputRequirements)) {
              leaf(s, { kind: 'smelt', item, input, fuel, count, outputCount: count,
                inputs: { [input]: count, [fuel]: Math.ceil(count / perFuel) }, facility: furnace, methodId: method.methodId });
            }
            s.available[item] = (s.available[item] ?? 0) + (consume ? 0 : deficit);
            s.cost += deficit * 2;
          }
          accepted.push({ s, method });
        } catch (err) {
          if (err.planningControl) throw err;
          const rejection = { methodId: method.methodId, status: err.status, reason: err.reason, path: err.path };
          rejected.push(rejection); rejectedMethods.push(rejection);
        }
      }
      if (!accepted.length) {
        const unknown = rejected.find(e => e.status === 'unknown');
        const err = unknown ?? rejected.find(e => e.status === 'blocked') ?? rejected[0];
        failure(err?.status ?? 'unsupported', err?.reason ?? 'unsupported_method', err?.path ?? nextPath);
      }
      accepted.sort((a, b) => (a.s.cost - state.cost) - (b.s.cost - state.cost)
        || a.method.methodId.localeCompare(b.method.methodId));
      Object.assign(state, accepted[0].s);
    }
    try {
      if (scope) {
        let smelted = 0;
        const seen = new Set();
        for (const e of facts.events) if (lock && e.kind === 'smelt' && e.item === scope.item
          && e.source?.furnaceType === scope.furnaceType && same(e.source, lock) && !seen.has(e.id)) {
          seen.add(e.id); smelted += e.count;
        }
        if (smelted < scope.count) need(scope.item, scope.count - smelted, s0, [], true, false);
      }
      const craftMissing = goal.requirements.craftedThisRun
        ? Math.max(0, goal.output.count - (facts.craftedThisRun[goal.output.item] ?? 0)) : 0;
      need(goal.output.item, Math.max(goal.output.count, craftMissing), s0, [], craftMissing > 0, true);
      const first = s0.leaves[0];
      return { status: first ? 'ready' : 'success', leaf: first, reservations: s0.reservations,
        tree: { item: goal.output.item, children: s0.leaves, rejectedMethods } };
    } catch (err) {
      return { status: err.status ?? 'unsupported', reason: err.reason ?? 'unsupported_method',
        reservations: s0.reservations, tree: { item: goal.output.item, reason: err.reason, path: err.path,
          children: s0.leaves, rejectedMethods } };
    }
  };
}
export const resolveTask = createTaskResolver();
