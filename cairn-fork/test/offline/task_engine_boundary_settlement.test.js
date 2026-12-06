import test from 'node:test';
import assert from 'node:assert/strict';
import { createExecutionBoundary } from '../../src/competition/task-engine/execution-boundary.js';
import { executionFixture, operation, receipt } from '../acceptance/task-engine/helpers.js';

test('prepared reconciliation keeps the write lane closed until durable settlement is committed', async () => {
  const env = executionFixture();
  env.state.known = false;
  env.performWith(async intent => receipt(intent, { status: 'unknown', recovery: 'reconcile_required' }));
  const boundary = createExecutionBoundary(env.options), intent = operation('operation:lost');
  await boundary.execute({ intent, deadlineAt: 120000 });
  env.state.known = true;
  const prepared = await boundary.reconcile({ operationId: intent.id, deadlineAt: 120000, deferCommit: true });
  assert.equal(prepared.status, 'failed');
  const blocked = await boundary.execute({ intent: operation('operation:new'), deadlineAt: 120000 });
  assert.equal(blocked.recovery, 'reconcile_required');
  assert.equal(env.dispatched.length, 1);
  boundary.commitReconciliation({ operationId: intent.id });
  assert.equal(boundary.commitReconciliation({ operationId: intent.id }).id, prepared.id);
  const duplicate = await boundary.execute({ intent, deadlineAt: 120000 });
  assert.equal(duplicate.id, prepared.id);
  assert.equal(env.dispatched.length, 1);
});

test('restoring a durable settlement closes the pre-crash unresolved lane without replay', async () => {
  const env = executionFixture();
  env.state.known = false;
  env.performWith(async intent => receipt(intent, { status: 'unknown', recovery: 'reconcile_required' }));
  const original = createExecutionBoundary(env.options), intent = operation('operation:crashed');
  await original.execute({ intent, deadlineAt: 120000 });
  env.state.known = true;
  await original.reconcile({ operationId: intent.id, deadlineAt: 120000, deferCommit: true });
  const restored = createExecutionBoundary({ ...env.options,
    restoreSettled: [{ intent, outcome: 'no_effect', evidenceIds: ['public:effect'] }] });
  const duplicate = await restored.execute({ intent, deadlineAt: 120000 });
  assert.equal(duplicate.status, 'failed');
  assert.equal(env.dispatched.length, 1);
});
