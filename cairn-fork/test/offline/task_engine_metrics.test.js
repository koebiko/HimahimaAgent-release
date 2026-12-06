import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunMetrics, classifyFailure, forecastSerialJobs, percentile, median } from '../../src/competition/task-engine/metrics/index.js';

test('T7 separates phases, input length and failed calls without inventing calibration', () => {
  let time = 0;
  const metrics = createRunMetrics({ now: () => time, provenance: { code: 'fixture' }, policy: { inputTokenBoundaries: [100, 1000] } });
  metrics.start({ id: 'prepare', phase: 'prepare' }); time = 20; metrics.finish({ id: 'prepare' });
  for (const [id, tokens, elapsed, outcome] of [['small', 50, 10, 'success'], ['large', 500, 60, 'success'], ['timeout', 500, 100, 'timeout']]) {
    metrics.start({ id, phase: 'model', inputTokens: tokens }); time += elapsed; metrics.finish({ id, outcome });
  }
  metrics.start({ id: 'unfinished', phase: 'cleanup' });
  const result = metrics.snapshot();
  assert.equal(result.phases.prepare.elapsedMs, 20); assert.equal(result.phases.model.count, 3);
  assert.equal(result.phases.model.medianMs, 35);
  assert.equal(result.modelByInput[1].count, 2); assert.equal(result.modelByInput[1].medianMs, 60);
  assert.equal(result.pending[0].id, 'unfinished'); assert.equal(result.phases.observe.medianMs, null);
  result.pending.length = 0; assert.equal(metrics.snapshot().pending.length, 1);
  assert.equal(percentile([1, 2, 3, 100], .95), 100);
  assert.equal(median([1, 2, 3, 100]), 2.5);
});
test('T7 timeout classification requires progress evidence, not a larger arbitrary limit', () => {
  assert.equal(classifyFailure({ code: 'deadline' }), 'no_progress');
  assert.equal(classifyFailure({ code: 'deadline', progressObserved: true }), 'budget_candidate');
  assert.equal(classifyFailure({ code: 'deadline', processingObserved: true }), 'processing_wait');
  assert.equal(classifyFailure({ code: 'timeout', category: 'infrastructure' }), 'infrastructure');
  assert.throws(() => forecastSerialJobs([{ id: 'x', taskBudgetMs: 10 }]), /setupBudgetMs/);
  const forecast = forecastSerialJobs([{ id: 'x', taskBudgetMs: 10, setupBudgetMs: 20, cleanupBudgetMs: 3, maxModelCalls: 0 }]);
  assert.equal(forecast.totalCeilingMs, 33); assert.equal(forecast.maxModelCalls, 0);
  assert.throws(() => forecastSerialJobs([{ id: 'overflow', taskBudgetMs: Number.MAX_SAFE_INTEGER,
    setupBudgetMs: 1, cleanupBudgetMs: 0, maxModelCalls: 0 }]), /budget_overflow/);
});
test('T7 provenance and token policy remain attached to the original measurement configuration', () => {
  const provenance = { code: 'before' }, policy = { inputTokenBoundaries: [100] };
  const metrics = createRunMetrics({ now: () => 1, provenance, policy });
  const original = metrics.snapshot(); provenance.code = 'after'; policy.inputTokenBoundaries.push(200);
  assert.equal(metrics.snapshot().provenance.code, 'before');
  assert.deepEqual(metrics.snapshot().modelByInput, original.modelByInput);
});
