import { createHash } from 'node:crypto';

const PHASES = new Set(['prepare', 'observe', 'execute', 'processing_wait', 'model', 'recovery', 'cleanup']);
const copy = value => structuredClone(value);
const finite = value => Number.isFinite(value) && value >= 0;
export function percentile(values, probability) {
  if (!Number.isFinite(probability) || probability < 0 || probability > 1) throw new TypeError('invalid_percentile');
  if (!values.length) return null;
  if (values.some(value => !finite(value))) throw new TypeError('invalid_measurement');
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(probability * sorted.length) - 1)];
}
export function median(values) {
  if (!values.length) return null;
  if (values.some(value => !finite(value))) throw new TypeError('invalid_measurement');
  const sorted = [...values].sort((a, b) => a - b), mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : sorted[mid - 1] / 2 + sorted[mid] / 2;
}
export function classifyFailure({ category, code = '', progressObserved = false, processingObserved = false } = {}) {
  if (['infrastructure', 'code', 'capability', 'contract', 'observation', 'safety', 'cancelled'].includes(category)) return category;
  if (/timeout|deadline/.test(code)) return processingObserved ? 'processing_wait'
    : progressObserved ? 'budget_candidate' : 'no_progress';
  return category === 'game' ? 'game' : 'unknown';
}
export function forecastSerialJobs(jobs) {
  if (!Array.isArray(jobs) || !jobs.length) throw new TypeError('jobs_required');
  const result = jobs.map(job => {
    for (const key of ['taskBudgetMs', 'setupBudgetMs', 'cleanupBudgetMs', 'maxModelCalls']) {
      if (!Number.isSafeInteger(job[key]) || job[key] < 0) throw new TypeError(`missing_or_invalid_${key}`);
    }
    if (!job.id || job.taskBudgetMs === 0) throw new TypeError('invalid_job');
    const totalCeilingMs = job.taskBudgetMs + job.setupBudgetMs + job.cleanupBudgetMs;
    if (!Number.isSafeInteger(totalCeilingMs)) throw new TypeError('budget_overflow');
    return { ...copy(job), totalCeilingMs };
  });
  const totalCeilingMs = result.reduce((sum, job) => sum + job.totalCeilingMs, 0);
  const maxModelCalls = result.reduce((sum, job) => sum + job.maxModelCalls, 0);
  if (![totalCeilingMs, maxModelCalls].every(Number.isSafeInteger)) throw new TypeError('budget_overflow');
  return { serial: true, jobs: result, totalCeilingMs, maxModelCalls,
    interpretation: 'Configured upper bounds, not measured runtime or statistical confidence intervals.' };
}
export function createRunMetrics({ now = Date.now, provenance = {}, policy = {} } = {}) {
  provenance = copy(provenance); policy = copy(policy);
  const startedAt = now(), active = new Map(), samples = [], failures = [];
  const policyHash = createHash('sha256').update(JSON.stringify(policy)).digest('hex');
  return Object.freeze({
    start({ id, phase, inputTokens = null }) {
      if (!id || active.has(id) || !PHASES.has(phase)) throw new TypeError('invalid_phase_start');
      if (inputTokens !== null && (!Number.isSafeInteger(inputTokens) || inputTokens < 0)) throw new TypeError('invalid_tokens');
      active.set(id, { id, phase, startedAt: now(), inputTokens });
    },
    finish({ id, outcome = 'success' }) {
      const sample = active.get(id);
      if (!sample) throw new TypeError('phase_not_started');
      const endedAt = now();
      if (!finite(endedAt - sample.startedAt)) throw new TypeError('nonmonotonic_clock');
      samples.push({ ...sample, endedAt, elapsedMs: endedAt - sample.startedAt, outcome }); active.delete(id);
    },
    failure(value) { failures.push({ ...copy(value), classification: classifyFailure(value), at: now() }); },
    snapshot() {
      const phases = Object.fromEntries([...PHASES].map(phase => {
        const group = samples.filter(sample => sample.phase === phase);
        const successful = group.filter(sample => sample.outcome === 'success').map(sample => sample.elapsedMs);
        return [phase, { count: group.length, successCount: successful.length,
          elapsedMs: group.reduce((sum, sample) => sum + sample.elapsedMs, 0),
          medianMs: median(successful), p95Ms: percentile(successful, .95) }];
      }));
      const model = samples.filter(sample => sample.phase === 'model');
      const boundaries = policy.inputTokenBoundaries ?? [];
      if (!Array.isArray(boundaries) || boundaries.some((n, i) => !Number.isSafeInteger(n) || n < 0 || (i > 0 && n <= boundaries[i - 1]))) {
        throw new TypeError('invalid_token_boundaries');
      }
      const modelByInput = [...boundaries, Infinity].map((upper, index) => {
        const lower = index ? boundaries[index - 1] : -1;
        const group = model.filter(sample => sample.inputTokens !== null && sample.inputTokens > lower && sample.inputTokens <= upper);
        const successful = group.filter(sample => sample.outcome === 'success').map(sample => sample.elapsedMs);
        return { lowerExclusive: lower, upperInclusive: upper === Infinity ? null : upper, count: group.length,
          successCount: successful.length, medianMs: median(successful), p95Ms: percentile(successful, .95) };
      });
      return copy({ schemaVersion: 1, provenance, policyHash, startedAt, sampledAt: now(), phases, modelByInput,
        samples, failures, pending: [...active.values()],
        note: 'Phases may overlap; sums are not total wall time. Failed/time-limited calls are retained, excluded from success latency quantiles. No automated timeout increase.' });
    },
  });
}
