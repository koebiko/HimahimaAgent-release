import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

const clone = value => structuredClone(value);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const pointInside = (point, region) => Array.isArray(point) && point.length === 3
  && point.every((value, index) => Number.isFinite(value)
    && value >= region.min[index] && value <= region.max[index]);
const sameScope = (left, right) => ['worldId', 'sessionId', 'runId'].every(key => left?.[key] === right?.[key]);

function validateRoute(route) {
  if (!route || typeof route.id !== 'string' || !route.id || route.kind !== 'explore_resource'
    || !route.target || typeof route.target.item !== 'string'
    || !Number.isSafeInteger(route.target.quantity) || route.target.quantity < 1
    || !route.region || !Array.isArray(route.region.min) || !Array.isArray(route.region.max)
    || route.region.min.length !== 3 || route.region.max.length !== 3
    || route.region.min.some((value, index) => !Number.isFinite(value) || value > route.region.max[index])
    || !Number.isSafeInteger(route.maxSearches) || route.maxSearches < 1
    || (route.searchSpacing !== undefined && (!Number.isFinite(route.searchSpacing) || route.searchSpacing < 1))) {
    throw new TypeError('invalid_resource_route');
  }
}
function makeSearchPoints(route, startPosition) {
  const { min, max } = route.region;
  const configuredSpacing = Math.max(1, Math.floor(route.searchSpacing ?? route.searchRadius ?? 16));
  const maxAxisPoints = Math.max(1, Math.ceil(Math.sqrt(route.maxSearches)));
  const axis = (low, high, spacing) => {
    const values = [];
    for (let value = low; value < high; value += spacing) values.push(value);
    values.push(high);
    return [...new Set(values)];
  };
  const y = Number.isFinite(route.searchY) ? route.searchY
    : Number.isFinite(startPosition?.[1]) ? Math.max(min[1], Math.min(max[1], Math.floor(startPosition[1]))) : min[1];
  const points = [];
  const xSpacing = Math.max(configuredSpacing, Math.ceil((max[0] - min[0]) / maxAxisPoints) || 1);
  const zSpacing = Math.max(configuredSpacing, Math.ceil((max[2] - min[2]) / maxAxisPoints) || 1);
  for (const x of axis(min[0], max[0], xSpacing)) for (const z of axis(min[2], max[2], zSpacing)) points.push([x, y, z]);
  const origin = Array.isArray(startPosition) ? startPosition : min.map((value, index) => (value + max[index]) / 2);
  return points.sort((left, right) => Math.hypot(...left.map((value, index) => value - origin[index]))
    - Math.hypot(...right.map((value, index) => value - origin[index]))
    || left[0] - right[0] || left[2] - right[2]).slice(0, route.maxSearches);
}

function statePath(directory) { return path.join(path.resolve(directory), 'resource-routes.json'); }
function loadState(directory, scope) {
  const filename = statePath(directory);
  if (!existsSync(filename)) return { filename, value: { version: 1, scope: clone(scope), routes: {} } };
  const value = JSON.parse(readFileSync(filename, 'utf8'));
  if (value?.version !== 1 || !sameScope(value.scope, scope) || !value.routes || typeof value.routes !== 'object') {
    throw new Error('resource_route_state_contract_mismatch');
  }
  return { filename, value };
}
function persist(filename, state) {
  const temporary = `${filename}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(state), 'utf8');
  try { renameSync(temporary, filename); }
  catch (error) {
    if (process.platform !== 'win32') throw error;
    const previous = `${filename}.${process.pid}.previous`;
    try {
      if (existsSync(filename)) renameSync(filename, previous);
      renameSync(temporary, filename);
      if (existsSync(previous)) unlinkSync(previous);
    } catch (nested) {
      if (existsSync(previous) && !existsSync(filename)) renameSync(previous, filename);
      throw nested;
    }
  }
}

function mergeBudget(instance, candidate) {
  if (!candidate || typeof candidate !== 'object') return;
  for (const field of ['attemptsUsed', 'modelCallsUsed']) {
    if (Number.isSafeInteger(candidate[field]) && candidate[field] >= 0) {
      instance.budget[field] = Math.max(instance.budget[field] ?? 0, candidate[field]);
    }
  }
  for (const field of ['runDeadlineAt', 'deadlineAt']) {
    if (Number.isSafeInteger(candidate[field]) && candidate[field] >= 0) {
      instance.budget[field] = Math.min(instance.budget[field] ?? candidate[field], candidate[field]);
    }
  }
  for (const field of ['maxAttempts', 'maxModelCalls']) {
    if (Number.isSafeInteger(candidate[field]) && candidate[field] >= 0) {
      instance.budget[field] = Math.min(instance.budget[field] ?? candidate[field], candidate[field]);
    }
  }
  instance.budget.deadlineAt = Math.min(instance.budget.deadlineAt, instance.budget.runDeadlineAt);
}

function accountRouteAction(instance, previousBudget, reportedBudget) {
  mergeBudget(instance, reportedBudget);
  instance.budget.attemptsUsed = Math.max(instance.budget.attemptsUsed ?? 0,
    (previousBudget.attemptsUsed ?? 0) + 1);
}

/** Execute a durable, task-level resource route. Selection happens once per
 * route instance; local search points and source choices remain deterministic.
 */
export async function runResourceRoute(options = {}) {
  const { directory, scope, route, budget: suppliedBudget, selectRoute, search, executeSource,
    moveTo, startPosition, stopAfterSteps = Infinity,
    initialProgress = { quantity: 0, evidenceIds: [] }, now = Date.now } = options;
  const budget = suppliedBudget ?? route?.budget;
  validateRoute(route);
  if (typeof directory !== 'string' || !directory || !scope || !budget
    || typeof search !== 'function' || typeof executeSource !== 'function'
    || (moveTo !== undefined && typeof moveTo !== 'function')
    || (selectRoute !== undefined && typeof selectRoute !== 'function')
    || !Number.isSafeInteger(initialProgress?.quantity) || initialProgress.quantity < 0
    || !Array.isArray(initialProgress?.evidenceIds)
    || (initialProgress.quantity > 0 && !initialProgress.evidenceIds.length)
    || !(stopAfterSteps === Infinity || (Number.isSafeInteger(stopAfterSteps) && stopAfterSteps >= 0))) {
    throw new TypeError('invalid_resource_route_options');
  }
  mkdirSync(path.resolve(directory), { recursive: true });
  const { filename, value: persisted } = loadState(directory, scope);
  const routeKey = hash([scope, route.id]);
  let instance = persisted.routes[routeKey];
  const routeContract = { ...route };
  delete routeContract.budget;
  if (instance && hash(instance.contract) !== hash(routeContract)) throw new Error('resource_route_contract_changed');
  if (!instance) {
    const selectedId = selectRoute ? await selectRoute({ id: route.id, kind: route.kind }) : route.id;
    if (selectedId !== route.id) return { status: 'blocked', reason: 'route_not_selected', routeInstanceId: null,
      budget: clone(budget), progress: { quantity: 0, evidenceIds: [] }, visited: [], recoveryScope: 'parent_route' };
    instance = { id: `route-instance:${routeKey}`, contract: clone(routeContract), status: 'active',
      progress: clone(initialProgress), visited: [], sourceFingerprints: [], createdAt: now(),
      budget: clone(budget), steps: 0, searchPoints: makeSearchPoints(route, startPosition) };
    persisted.routes[routeKey] = instance; persist(filename, persisted);
  }
  if (!Array.isArray(instance.searchPoints)) {
    instance.searchPoints = makeSearchPoints(route, startPosition);
    persist(filename, persisted);
  }
  instance.budget.attemptsUsed = Math.max(instance.budget.attemptsUsed ?? 0, budget.attemptsUsed ?? 0);
  instance.budget.modelCallsUsed = Math.max(instance.budget.modelCallsUsed ?? 0, budget.modelCallsUsed ?? 0);
  instance.budget.runDeadlineAt = Math.min(instance.budget.runDeadlineAt, budget.runDeadlineAt);
  instance.budget.deadlineAt = Math.min(instance.budget.deadlineAt, budget.deadlineAt,
    instance.budget.runDeadlineAt);
  instance.budget.maxAttempts = Math.min(instance.budget.maxAttempts, budget.maxAttempts);
  instance.budget.maxModelCalls = Math.min(instance.budget.maxModelCalls, budget.maxModelCalls);
  persist(filename, persisted);

  const originalDeadline = Math.min(instance.budget.runDeadlineAt, instance.budget.deadlineAt,
    budget.runDeadlineAt, budget.deadlineAt);
  const remaining = () => now() < Math.min(originalDeadline, instance.budget.deadlineAt, instance.budget.runDeadlineAt)
    && (instance.budget.attemptsUsed ?? 0) < instance.budget.maxAttempts
    && (instance.budget.modelCallsUsed ?? 0) <= instance.budget.maxModelCalls;
  let steps = 0;
  while (instance.status === 'active' && steps < stopAfterSteps) {
    if (!remaining()) {
      instance.status = 'blocked'; instance.reason = 'budget_exhausted'; instance.recoveryScope = 'parent_route';
      persist(filename, persisted); break;
    }
    if (instance.progress.quantity >= route.target.quantity) {
      instance.status = 'completed'; instance.reason = 'target_satisfied'; instance.recoveryScope = 'none';
      persist(filename, persisted); break;
    }
    if (instance.visited.filter(entry => entry.kind === 'search'
      && ['explored', 'unreachable', 'unsafe'].includes(entry.knowledge)).length
      >= route.maxSearches) {
      instance.status = 'blocked'; instance.reason = 'region_exhausted'; instance.recoveryScope = 'parent_route';
      persist(filename, persisted); break;
    }

    const searchEntries = instance.visited.filter(entry => entry.kind === 'search');
    const attemptedPoints = new Set(searchEntries.filter(entry => Array.isArray(entry.point))
      .map(entry => JSON.stringify(entry.point)));
    const searchPoint = instance.searchPoints.find(point => !attemptedPoints.has(JSON.stringify(point)))
      ?? instance.searchPoints[searchEntries.length % instance.searchPoints.length];
    if (moveTo && Array.isArray(searchPoint)) {
      const previousBudget = clone(instance.budget);
      const travel = await moveTo({ route: clone(route), point: [...searchPoint],
        remainingBudget: clone(instance.budget) });
      accountRouteAction(instance, previousBudget, travel?.budget);
      steps++; instance.steps++;
      if (travel?.status !== 'reached') {
        instance.visited.push({ kind: 'search', key: `search:${instance.visited.length}`,
          point: [...searchPoint], knowledge: travel?.unsafe ? 'unsafe'
            : travel?.reachable === false ? 'unreachable' : 'unknown',
          evidenceIds: [...new Set(travel?.evidenceIds ?? [])] });
        persist(filename, persisted); continue;
      }
      if (!remaining()) {
        instance.status = 'blocked'; instance.reason = 'budget_exhausted'; instance.recoveryScope = 'parent_route';
        persist(filename, persisted); break;
      }
    }
    const previousBudget = clone(instance.budget);
    const observation = await search({ route: clone(route), index: searchEntries.length,
      searchPoint: Array.isArray(searchPoint) ? [...searchPoint] : null,
      visited: clone(instance.visited), remainingBudget: clone(instance.budget) });
    accountRouteAction(instance, previousBudget, observation?.budget);
    steps++; instance.steps++;
    const evidenceIds = [...new Set(observation?.evidenceIds ?? [])];
    if (!observation || observation.outcome === 'unknown') {
      instance.visited.push({ kind: 'search', key: `search:${instance.visited.length}`,
        ...(Array.isArray(searchPoint) ? { point: [...searchPoint] } : {}), knowledge: 'unknown', evidenceIds });
      persist(filename, persisted); continue;
    }
    const sources = Array.isArray(observation.sources) ? observation.sources
      .filter(source => source && pointInside(source.pos, route.region)
        && (!source.dimension || !route.region.dimension || source.dimension === route.region.dimension))
      .map(source => ({ ...source, dimension: source.dimension ?? route.region.dimension })) : [];
    if (!sources.length) {
      instance.visited.push({ kind: 'search', key: `search:${instance.visited.length}`,
        ...(Array.isArray(searchPoint) ? { point: [...searchPoint] } : {}), knowledge: observation.outcome === 'known'
          ? 'explored' : 'unknown', evidenceIds });
      persist(filename, persisted); continue;
    }
    sources.sort((left, right) => JSON.stringify(left.pos).localeCompare(JSON.stringify(right.pos))
      || String(left.block).localeCompare(String(right.block)));
    instance.visited.push({ kind: 'search', key: `search:${instance.visited.length}`,
      ...(Array.isArray(searchPoint) ? { point: [...searchPoint] } : {}), knowledge: 'explored', evidenceIds });
    persist(filename, persisted);
    let collected = false;
    for (const source of sources) {
      if (!remaining()) break;
      const fingerprint = hash([route.target.item, source.dimension ?? route.region.dimension ?? null,
        source.pos, source.block ?? source.name]);
      if (instance.sourceFingerprints.includes(fingerprint)) continue;
      const previousBudget = clone(instance.budget);
      const result = await executeSource({ source: clone(source), target: clone(route.target),
        remaining: route.target.quantity - instance.progress.quantity, budget: clone(instance.budget) });
      accountRouteAction(instance, previousBudget, result?.budget);
      steps++; instance.steps++;
      const receiptIds = [...new Set(result?.evidenceIds ?? [])];
      if (Number.isSafeInteger(result?.quantity) && result.quantity > 0 && receiptIds.length > 0) {
        instance.progress.quantity += Math.min(route.target.quantity - instance.progress.quantity, result.quantity);
        instance.progress.evidenceIds = [...new Set([...instance.progress.evidenceIds, ...receiptIds])];
        instance.sourceFingerprints.push(fingerprint);
        instance.visited.push({ kind: 'source', key: `source:${fingerprint}`, knowledge: 'explored', evidenceIds: receiptIds });
        collected = true; persist(filename, persisted); break;
      }
      const knowledge = result?.unsafe ? 'unsafe' : result?.reachable === false ? 'unreachable' : 'unknown';
      instance.visited.push({ kind: 'source', key: `source:${fingerprint}`, knowledge, evidenceIds: receiptIds });
      if (knowledge === 'unknown') { persist(filename, persisted); break; }
      instance.sourceFingerprints.push(fingerprint); persist(filename, persisted);
    }
    if (collected) { persist(filename, persisted); continue; }
    if (!remaining()) continue;
  }

  if (instance.progress.quantity >= route.target.quantity) {
    instance.status = 'completed'; instance.reason = 'target_satisfied'; instance.recoveryScope = 'none'; persist(filename, persisted);
  } else if (instance.status === 'active' && steps >= stopAfterSteps) {
    instance.reason = 'checkpoint'; persist(filename, persisted);
  }
  return { status: instance.status === 'completed' ? 'completed' : instance.status === 'blocked' ? 'blocked' : 'running',
    reason: instance.reason ?? null, routeInstanceId: instance.id,
    progress: clone(instance.progress), budget: { ...clone(instance.budget), runDeadlineAt: originalDeadline,
      deadlineAt: Math.min(instance.budget.deadlineAt, originalDeadline) },
    visited: clone(instance.visited), recoveryScope: instance.recoveryScope ?? 'local' };
}
