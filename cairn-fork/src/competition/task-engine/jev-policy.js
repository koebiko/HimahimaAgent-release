import { packContextForBudget } from './jev-context.js';
import { distance } from './plan-ledger.js';
import { RETREAT_RADIUS } from './api-navigation.js';

export const MODULE_BUDGETS = Object.freeze({
  // Per-lane token and timeout budgets for the decision model.
  task: Object.freeze({ maxTokens: 3072, timeoutMs: 2068, lane: 'task', role: 'task' }),
  nav: Object.freeze({ maxTokens: 1536, timeoutMs: 900, lane: 'navigation', role: 'nav' }),
  combat: Object.freeze({ maxTokens: 1024, timeoutMs: 600, lane: 'survival', role: 'nav' }),
});

const DEFAULT_INSTRUCTIONS = Object.freeze({
  task: 'Choose the best immediate task action given goal deficits, facilities, nearby world evidence, and recent outcomes.',
  nav: 'Choose the safest, most effective local navigation recovery action based on local 3D geometry and recent failures.',
  combat: 'Choose the best immediate combat or survival tactic given current threats, cover, and health/equipment.',
});

const TASK_QUOTAS = Object.freeze({ pickup: 1, station: 2, hunt: 2, gather: 3, landmark: 2 });
const round1 = value => Number.isFinite(value) ? Math.round(value * 10) / 10 : null;
let decisionSeq = 0;

function deduplicateCandidates(candidates) {
  const seen = new Set();
  const out = [];
  for (const candidate of candidates) {
    if (!candidate?.id || seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    out.push(candidate);
  }
  return out;
}

/** Map task candidates plus explore, retreat, facility-wait, and replan options into a bounded menu. */
export function buildTaskCandidates({
  selectable = [],
  goal,
  work,
  world,
  ledger,
  exploreOptions = [],
  retreatStand = null,
  lockedId = null,
  allowReplan = false,
  allowReturn = false,
} = {}) {
  const pos = world?.status?.pos;
  const counts = new Map();
  const mapped = [];

  for (const candidate of selectable) {
    const count = counts.get(candidate.kind) ?? 0;
    if (count >= (TASK_QUOTAS[candidate.kind] ?? 1)) continue;
    counts.set(candidate.kind, count + 1);
    const dist = round1(candidate.distance ?? (candidate.pos && pos ? distance(pos, candidate.pos) : null));
    const reach = candidate.reachability ?? (candidate.kind === 'station' ? 'local' : 'confirmed');
    const lockTag = candidate.id === lockedId ? ' [current]' : '';
    const distTag = dist !== null ? ` (${dist}m, ${reach})` : '';
    mapped.push({
      id: candidate.id,
      kind: candidate.kind,
      label: `${candidate.label}${distTag}${lockTag}`,
      params: {
        ...(candidate.pos ? { pos: candidate.pos } : {}),
        ...(candidate.entityId !== undefined ? { entityId: candidate.entityId } : {}),
        ...(candidate.op ? { op: candidate.op } : {}),
      },
      raw: candidate,
      evidence: reach,
      preconditions: {
        ...(candidate.pos ? { pos: candidate.pos, name: candidate.name } : {}),
        ...(candidate.entityId !== undefined ? { entityId: candidate.entityId } : {}),
        ...(goal?.item ? { item: goal.item } : {}),
      },
    });
  }

  if (work?.waiting && !work?.station) {
    const burning = [...(ledger?.facilities?.values() ?? [])].find(facility => facility.state !== 'idle');
    mapped.push({
      id: 'wait:facility',
      kind: 'wait_facility',
      label: burning
        ? `Wait briefly for active ${burning.type} (${burning.output ?? 'smelting'}) to progress`
        : 'Wait briefly for active facility processing',
      params: { durationMs: 1200, ...(burning?.pos ? { pos: burning.pos } : {}) },
      evidence: 'facility_burning',
      preconditions: { waiting: true },
    });
  }

  for (const option of exploreOptions.slice(0, 2)) {
    if (!option?.pos) continue;
    const dist = round1(option.dist ?? (pos ? distance(pos, option.pos) : null));
    mapped.push({
      id: `explore:${option.name}:${option.pos.map(Math.floor).join(',')}`,
      kind: 'explore_direction',
      label: `Explore ${option.name}${dist !== null ? ` (${dist}m` : ' ('}${option.seenCount !== undefined ? `, seen ${option.seenCount}x` : ''})`,
      params: { direction: option.name, pos: option.pos },
      evidence: 'unexplored_anchor',
      preconditions: { pos: option.pos },
    });
  }

  if (Array.isArray(retreatStand) && pos
    && !ledger?.blockedAnchor?.(world?.status?.dimension, 'retreat', retreatStand)) {
    const retreatDist = round1(distance(pos, retreatStand));
    if (retreatDist !== null && retreatDist >= 1.5 && retreatDist <= RETREAT_RADIUS) {
      mapped.push({
        id: `retreat:${retreatStand.map(Math.floor).join(',')}`,
        kind: 'retreat_stand',
        label: `Retreat to verified safe stand at [${retreatStand.map(Math.floor).join(',')}] (${retreatDist}m)`,
        params: { pos: retreatStand },
        evidence: 'verified_stand',
        preconditions: { pos: retreatStand },
      });
    }
  }

  if (allowReturn) {
    mapped.push({
      id: 'return:route',
      kind: 'return_route',
      label: 'Return along verified expedition route',
      params: {},
      evidence: 'verified_route',
      preconditions: {},
    });
  }

  const deduped = deduplicateCandidates(mapped);
  if (allowReplan) {
    const replanEntry = {
      id: 'replan',
      kind: 'replan',
      label: 'Current candidates cannot help; replan or switch method',
      params: {},
      evidence: 'menu_escape',
      preconditions: {},
    };
    return [...deduped.slice(0, 7), replanEntry];
  }
  return deduped.slice(0, 8);
}

/** Build verified local navigation recovery candidates without raw coordinates from the model. */
export function buildNavCandidates({
  objective = {},
  shore = null,
  openDirections = [],
  clearCuts = [],
  placeSupport = null,
  retreatStand = null,
  canContinue = false,
  failedTargets = [],
} = {}) {
  const failedKeys = new Set(failedTargets.filter(Array.isArray).map(pos => pos.map(Math.floor).join(',')));
  const candidates = [];
  if (shore?.pos && !failedKeys.has(shore.pos.map(Math.floor).join(','))) {
    const dist = round1(shore.dist);
    const coord = shore.pos.map(Math.round).join(',');
    candidates.push({
      id: canContinue ? 'nav:continue' : `nav:shore:${shore.pos.map(Math.floor).join(',')}`,
      kind: canContinue ? 'continue_move' : 'move_to_shore',
      label: canContinue
        ? `Continue advancing to confirmed shore [${coord}]${dist !== null ? ` (${dist}m)` : ''}`
        : `Swim/move to confirmed dry shore [${coord}]${dist !== null ? ` (${dist}m)` : ''}`,
      params: { pos: shore.pos },
      evidence: canContinue ? 'making_progress' : 'confirmed_dry_shore',
      preconditions: { pos: shore.pos },
    });
  }

  for (const dir of openDirections.slice(0, 2)) {
    const name = typeof dir === 'string' ? dir : dir?.name;
    const pos = typeof dir === 'object' ? dir.pos : null;
    if (!name) continue;
    candidates.push({
      id: `nav:drift:${name}`,
      kind: 'drift_direction',
      label: `Swim ${name} toward open water`,
      params: { direction: name, ...(pos ? { pos } : {}) },
      evidence: 'open_water',
      preconditions: {},
    });
  }

  for (const cut of clearCuts.slice(0, 2)) {
    if (!Array.isArray(cut?.pos)) continue;
    candidates.push({
      id: `nav:clear:${cut.pos.join(',')}`,
      kind: 'clear_obstacle',
      label: `Clear ${cut.name ?? 'obstacle'} at [${cut.pos.join(',')}] (${cut.role ?? 'exit'})`,
      params: {
        pos: cut.pos,
        cuts: cut.cuts ?? [cut.pos],
        ...(cut.shorePos ? { shorePos: cut.shorePos } : {}),
      },
      evidence: 'verified_clearable',
      preconditions: { pos: cut.pos },
    });
  }

  if (placeSupport?.pos && placeSupport?.item) {
    candidates.push({
      id: `nav:place:${placeSupport.pos.join(',')}`,
      kind: 'place_support',
      label: `Place ${placeSupport.item} at [${placeSupport.pos.join(',')}] (${placeSupport.reason ?? 'step'})`,
      params: {
        pos: placeSupport.pos,
        item: placeSupport.item,
        ...(placeSupport.shorePos ? { shorePos: placeSupport.shorePos } : {}),
        jump: Boolean(placeSupport.jump),
      },
      evidence: 'verified_support_site',
      preconditions: { pos: placeSupport.pos, item: placeSupport.item },
    });
  }

  if (Array.isArray(retreatStand) && !failedKeys.has(retreatStand.map(Math.floor).join(','))) {
    candidates.push({
      id: `nav:retreat:${retreatStand.map(Math.floor).join(',')}`,
      kind: 'retreat_stand',
      label: `Move back to verified dry stand [${retreatStand.map(Math.round).join(',')}]`,
      params: { pos: retreatStand },
      evidence: 'verified_stand',
      preconditions: { pos: retreatStand },
    });
  }

  if (objective.allowAbandon) {
    candidates.push({
      id: 'nav:abandon',
      kind: 'abandon_target',
      label: 'Abandon current blocked navigation target',
      params: {},
      evidence: 'fallback_to_task',
      preconditions: {},
    });
  }

  return deduplicateCandidates(candidates).slice(0, 8);
}

/** Build immediate tactical combat options mapped to tactical-combat modes. */
export function buildCombatCandidates({
  mobs = [],
  hasFood = false,
  canSeal = false,
  hasRetreat = false,
  hasCover = false,
  weapon = null,
} = {}) {
  const candidates = [];
  const sorted = [...mobs].sort((a, b) =>
    (a.name === 'creeper' ? 0 : 1) - (b.name === 'creeper' ? 0 : 1) || (a.dist ?? Infinity) - (b.dist ?? Infinity));

  if (weapon) {
    for (const mob of sorted.slice(0, 2)) {
      candidates.push({
        id: `combat:engage:${mob.id}`,
        kind: 'engage',
        label: `Engage ${mob.name}#${mob.id} (${round1(mob.dist)}m${Number.isFinite(mob.health) ? `, ${round1(mob.health)}hp` : ''}) with ${weapon}`,
        params: { entityId: mob.id, name: mob.name },
        evidence: mob.los ?? 'threat_scan',
        preconditions: { entityId: mob.id },
      });
    }
  }

  if (hasRetreat || hasFood) {
    candidates.push({
      id: 'combat:retreat_heal',
      kind: 'retreat_and_heal',
      label: hasFood
        ? 'Retreat from threat/LOS and eat food to recover health'
        : 'Retreat along safe route away from hostiles',
      params: {},
      evidence: hasRetreat ? 'retreat_route' : 'food_available',
      preconditions: {},
    });
  }

  if (canSeal) {
    candidates.push({
      id: 'combat:seal',
      kind: 'seal_shelter',
      label: 'Seal 1x2 shelter to block projectiles and recover',
      params: {},
      evidence: 'shelter_plan_verified',
      preconditions: {},
    });
  }

  if (hasCover) {
    candidates.push({
      id: 'combat:cover',
      kind: 'take_cover',
      label: 'Take arrow cover behind nearby terrain block',
      params: {},
      evidence: 'arrow_cover_verified',
      preconditions: {},
    });
  }

  // Empty-handed, unfed and without a recorded retreat still has one useful move: evade locally.
  // Without this candidate selectJevAction burned a decision on no_candidates for every threat.
  if (!candidates.length && mobs.length) {
    candidates.push({
      id: 'combat:local_evade',
      kind: 'retreat_and_heal',
      label: 'Evade nearby hostiles locally away from hazards',
      params: {},
      evidence: 'local_escape',
      preconditions: {},
    });
  }

  return deduplicateCandidates(candidates).slice(0, 6);
}

/** Pack module context, enforce generation/abort safety, and run observe or active Jev selection. */
export async function selectJevAction({
  module,
  mode = 'active',
  jev,
  context,
  candidates = [],
  instructions,
  maxTokens,
  timeoutMs,
  lane,
  role,
  generation,
  isCurrent = () => true,
  signal,
  trace = () => {},
  now = Date.now,
} = {}) {
  const budget = MODULE_BUDGETS[module] ?? MODULE_BUDGETS.task;
  const effectiveMaxTokens = maxTokens ?? budget.maxTokens;
  const effectiveTimeoutMs = timeoutMs ?? budget.timeoutMs;
  const effectiveLane = lane ?? budget.lane;
  const effectiveRole = role ?? budget.role;
  const decisionId = `${module}-${++decisionSeq}-${now()}`;
  const menu = deduplicateCandidates(candidates).slice(0, 8);

  if (!menu.length) {
    trace('jev_decision', { decisionId, module, mode, status: 'no_candidates', generation });
    return { kind: 'fallback', reason: 'no_candidates', decisionId };
  }

  if (mode === 'active' && menu.length === 1) {
    trace('jev_decision', {
      decisionId,
      module,
      mode,
      status: 'single_candidate',
      candidateId: menu[0].id,
      candidateKind: menu[0].kind,
      generation,
    });
    return { kind: 'single', decisionId, key: 'a0', value: menu[0] };
  }

  const criteria = Object.fromEntries(menu.map((candidate, index) => [`a${index}`, candidate.label]));
  const questions = {
    action: {
      type: 'choice',
      instructions: instructions ?? DEFAULT_INSTRUCTIONS[module] ?? DEFAULT_INSTRUCTIONS.task,
      criteria,
    },
  };

  const packed = await packContextForBudget({
    context,
    questions,
    maxTokens: effectiveMaxTokens,
    countTokens: jev?.countTokens,
    signal,
    role: effectiveRole,
  });

  if (!packed.ok) {
    trace('jev_decision', {
      decisionId,
      module,
      mode,
      status: 'context_over_budget',
      generation,
      inputTokens: packed.inputTokens,
      maxTokens: effectiveMaxTokens,
      trimmedFields: packed.trimmedFields,
      countedBy: packed.countedBy,
    });
    return { kind: 'fallback', reason: 'context_over_budget', decisionId, inputTokens: packed.inputTokens };
  }

  if (mode === 'observe') {
    trace('jev_decision_observed', {
      decisionId,
      module,
      generation,
      inputTokens: packed.inputTokens,
      rawBytes: packed.rawBytes,
      tierIndex: packed.tierIndex,
      trimmedFields: packed.trimmedFields,
      countedBy: packed.countedBy,
      candidates: menu.map((candidate, index) => ({
        key: `a${index}`,
        id: candidate.id,
        kind: candidate.kind,
        label: candidate.label,
        evidence: candidate.evidence,
      })),
      context: JSON.parse(packed.body.state),
    });
    return {
      kind: 'observe',
      decisionId,
      inputTokens: packed.inputTokens,
      trimmedFields: packed.trimmedFields,
    };
  }

  if (!jev || (typeof jev.decide !== 'function' && typeof jev.choose !== 'function')) {
    trace('jev_decision', { decisionId, module, mode, status: 'jev_unavailable', generation });
    return { kind: 'fallback', reason: 'jev_unavailable', decisionId };
  }

  if (signal?.aborted || !isCurrent(generation)) {
    trace('jev_decision', { decisionId, module, mode, status: 'stale_before_request', generation });
    return { kind: 'fallback', reason: 'stale', decisionId };
  }

  const startedAt = now();
  let result;
  try {
    result = typeof jev.decide === 'function'
      ? await jev.decide(packed.body, { signal, timeoutMs: effectiveTimeoutMs, lane: effectiveLane, role: effectiveRole })
      : await jev.choose(packed.body, { signal, timeoutMs: effectiveTimeoutMs, lane: effectiveLane, role: effectiveRole });
  } catch (error) {
    const reason = signal?.aborted ? 'cancelled' : error?.message || 'request_failed';
    trace('jev_decision', {
      decisionId,
      module,
      mode,
      status: 'request_failed',
      reason,
      generation,
      inputTokens: packed.inputTokens,
      elapsedMs: now() - startedAt,
    });
    return { kind: 'fallback', reason, decisionId };
  }

  const key = typeof result === 'string' ? result : result?.choice;
  if (signal?.aborted) {
    trace('jev_decision', { decisionId, module, mode, status: 'cancelled', generation, key });
    return { kind: 'fallback', reason: 'cancelled', decisionId };
  }
  if (!isCurrent(generation)) {
    trace('jev_decision', { decisionId, module, mode, status: 'stale', generation, key });
    return { kind: 'fallback', reason: 'stale', decisionId };
  }
  if (result === null || key === null || key === undefined) {
    trace('jev_decision', { decisionId, module, mode, status: 'empty_response', generation });
    return { kind: 'fallback', reason: 'empty_response', decisionId };
  }
  if (typeof key !== 'string' || !Object.hasOwn(criteria, key)) {
    trace('jev_decision', { decisionId, module, mode, status: 'invalid_choice', generation, key });
    return { kind: 'fallback', reason: 'invalid_choice', decisionId };
  }

  const chosen = menu[Number(key.slice(1))];
  trace('jev_decision', {
    decisionId,
    module,
    mode,
    status: 'selected',
    generation,
    key,
    candidateId: chosen.id,
    candidateKind: chosen.kind,
    inputTokens: packed.inputTokens,
    rawBytes: packed.rawBytes,
    tierIndex: packed.tierIndex,
    trimmedFields: packed.trimmedFields,
    countedBy: packed.countedBy,
    elapsedMs: now() - startedAt,
    model: typeof result === 'object' ? result.model ?? null : null,
    encoder: typeof result === 'object' ? result.encoder ?? null : null,
    probabilities: typeof result === 'object' ? result.probabilities ?? null : null,
  });

  return {
    kind: 'selected',
    decisionId,
    key,
    value: chosen,
    decision: typeof result === 'object' ? result : { choice: key },
    inputTokens: packed.inputTokens,
  };
}
