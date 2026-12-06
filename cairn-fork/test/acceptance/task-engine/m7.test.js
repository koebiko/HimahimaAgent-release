import test from 'node:test';
import assert from 'node:assert/strict';
import { createBoundedClient } from '../../../src/competition/task-engine/executor.js';
import { validateProtocol } from '../../../src/competition/task-engine/protocol/index.js';
import { subject, executionFixture, operation, receipt, deferred, turn } from './helpers.js';

test('M7 existing bounded client: pre-abort does not dispatch; nested snapshots inherit deadline', async () => {
  const controller = new AbortController(); controller.abort(); let dispatched = 0;
  const client = createBoundedClient({ call() { dispatched++; } }, { signal: controller.signal, deadlineAt: Date.now() + 1000 });
  await assert.rejects(client.call('craft', {}), { code: 'operation_aborted' }); assert.equal(dispatched, 0);
  let received;
  const origin = {
    call(route, body, control) { received = control; return { ready: true }; },
    snapshot() { return this.call('status', {}, { timeoutMs: 99999 }); },
  };
  const bounded = createBoundedClient(origin, { deadlineAt: 1040, now: () => 1000 });
  await bounded.snapshot();
  assert.ok(received.signal instanceof AbortSignal); assert.ok(received.timeoutMs <= 40);
});

test('M7 complete execution boundary acceptance', { timeout: 15000 }, async t => {
  const create = await subject('M7', '../../../src/competition/task-engine/executor.js', 'createExecutionBoundary');
  const make = () => { const env = executionFixture(); return { ...env, boundary: create(env.options) }; };
  const execute = (env, intent = operation(), extra = {}) => env.boundary.execute({ intent, deadlineAt: 120000, ...extra });
  const canonical = result => validateProtocol('ExecutionReceipt', result);

  await t.test('M7-C01: a verified action returns a canonical correlated receipt; planning cannot forge progress', async () => {
    const env = make(), intent = operation();
    const result = canonical(await execute(env, intent));
    assert.equal(result.operationId, intent.id); assert.equal(result.nodeId, intent.nodeId);
    assert.equal(result.status, 'success'); assert.equal(env.dispatched.length, 1);
    assert.ok(result.evidenceIds.includes('public:effect')); assert.equal(env.persisted.length, 1);
    assert.ok(env.observed.length >= 2, 'read actual state before and after action');
  });

  await t.test('M7-C02: serialize concurrent calls, including a second boundary sharing the endpoint lane', async () => {
    const env = make(), entered = deferred(), release = deferred();
    env.performWith(async intent => { entered.resolve(); await release.promise; env.state.effect = true; return receipt(intent); });
    const first = execute(env, operation('op:one')); await entered.promise;
    const other = create(env.options);
    const second = other.execute({ intent: operation('op:two'), deadlineAt: 120000 });
    await turn(); assert.equal(env.dispatched.length, 1, 'another instance must not bypass active lane');
    release.resolve();
    const results = await Promise.all([first, second]); results.forEach(canonical);
    assert.ok(env.dispatched.length <= 2);
    if (env.dispatched.length === 1) assert.notEqual(results[1].status, 'success', 'busy rejection cannot claim execution');
  });

  await t.test('M7-C03: unsafe, unavailable, stopped, pre-aborted and expired calls never dispatch', async () => {
    for (const changes of [{ safe: false }, { idle: false }, { stopped: true }, { now: 120000 }]) {
      const env = make(); Object.assign(env.state, changes);
      const result = canonical(await execute(env)); assert.notEqual(result.status, 'success'); assert.equal(env.dispatched.length, 0);
    }
    const env = make(), controller = new AbortController(); controller.abort();
    canonical(await execute(env, operation(), { signal: controller.signal })); assert.equal(env.dispatched.length, 0);
  });

  await t.test('M7-C04: accepted action with no verified effect cannot return success', async () => {
    for (const known of [true, false]) {
      const env = make(); env.state.known = known;
      env.performWith(async intent => receipt(intent));
      const result = canonical(await execute(env)); assert.notEqual(result.status, 'success');
      if (!known) { assert.equal(result.status, 'unknown'); assert.equal(result.recovery, 'reconcile_required'); }
    }
  });

  await t.test('M7-C05: partial progress survives as partial with residual evidence, not full completion', async () => {
    const env = make(); env.performWith(async intent => receipt(intent, {
      status: 'partial', effectFactIds: ['fact:part'], residualFactIds: ['fact:remaining'],
      recovery: 'retry_allowed',
    }));
    const result = canonical(await execute(env));
    assert.equal(result.status, 'partial'); assert.deepEqual(result.effectFactIds, ['fact:part']);
    assert.deepEqual(result.residualFactIds, ['fact:remaining']);
  });

  await t.test('M7-C06: effective deadline is minimum of request, node, run; signal reaches backend', async () => {
    const env = make(), intent = operation(); intent.budget.runDeadlineAt = 1050; intent.budget.deadlineAt = 1020;
    canonical(await execute(env, intent, { deadlineAt: 1010 }));
    const control = env.dispatched[0].control;
    assert.ok(control.signal instanceof AbortSignal); assert.ok(control.timeoutMs > 0 && control.timeoutMs <= 10);
    assert.ok(control.deadlineAt <= 1010); assert.equal(intent.budget.runDeadlineAt, 1050);
  });

  await t.test('M7-C07: mid-action abort sends bounded stop with an independent signal and requires reconciliation', async () => {
    const env = make(), entered = deferred(), late = deferred(), controller = new AbortController();
    env.performWith(async () => { entered.resolve(); return late.promise; });
    const pending = execute(env, operation(), { signal: controller.signal }); await entered.promise; controller.abort();
    const result = canonical(await pending);
    assert.equal(result.recovery, 'reconcile_required'); assert.ok(['unknown', 'cancelled'].includes(result.status));
    assert.equal(env.dispatched[0].control.signal.aborted, true); assert.equal(env.stopped.length, 1);
    assert.equal(env.stopped[0].signal.aborted, false, 'cleanup cannot reuse already-aborted action signal');
    assert.ok(env.stopped[0].timeoutMs <= env.options.cleanupTimeoutMs);
    late.resolve(receipt(operation())); await turn();
    assert.notEqual(result.status, 'success', 'late backend reply cannot rewrite the returned outcome');
  });

  await t.test('M7-C08: unconfirmed stop quarantines lane even for another execution instance', async () => {
    const env = make(), entered = deferred(), late = deferred(), controller = new AbortController();
    env.performWith(async () => { entered.resolve(); return late.promise; });
    env.stopWith(async () => { throw new Error('stop transport lost'); });
    const first = execute(env, operation(), { signal: controller.signal }); await entered.promise; controller.abort();
    canonical(await first); assert.equal(env.state.idle, false);
    const other = create(env.options);
    const result = canonical(await other.execute({ intent: operation('op:new'), deadlineAt: 120000 }));
    assert.notEqual(result.status, 'success'); assert.equal(env.dispatched.length, 1);
    late.resolve(receipt(operation())); await turn();
  });

  await t.test('M7-C09: lost response is reconciled before retry; known completion is never executed twice', async () => {
    const env = make();
    env.performWith(async () => { env.state.effect = true; throw Object.assign(new Error('lost after commit'), { code: 'ECONNRESET' }); });
    const intent = operation(); const first = canonical(await execute(env, intent));
    assert.equal(first.status, 'unknown'); assert.equal(first.recovery, 'reconcile_required');
    const duplicate = canonical(await execute(env, intent)); assert.notEqual(duplicate.status, 'success');
    assert.equal(env.dispatched.length, 1, 'no blind retry');
    env.state.idle = true;
    const reconciled = canonical(await env.boundary.reconcile({ operationId: intent.id, deadlineAt: 120000 }));
    assert.equal(reconciled.status, 'success');
    canonical(await execute(env, intent)); assert.equal(env.dispatched.length, 1, 'completed operation is deduplicated');
  });

  await t.test('M7-C10: uncooperative timeout is bounded and late work cannot release an unknown operation', async () => {
    const env = make(), late = deferred(); env.performWith(async () => late.promise);
    const result = canonical(await execute(env));
    assert.equal(result.status, 'unknown'); assert.equal(result.recovery, 'reconcile_required');
    assert.equal(env.dispatched[0].control.signal.aborted, true); assert.ok(env.stopped.length > 0);
    late.resolve(receipt(operation())); await turn(); assert.equal(result.status, 'unknown');
  });

  await t.test('M7-C11: failed durable intent prevents side effects; malformed or mismatched backend receipts fail closed', async () => {
    const env = make(); const boundary = create({ ...env.options, persistIntent: async () => { throw new Error('disk full'); } });
    try { const result = await boundary.execute({ intent: operation(), deadlineAt: 120000 }); assert.notEqual(result.status, 'success'); }
    catch (error) { assert.match(error.message, /disk|persist|journal/i); }
    assert.equal(env.dispatched.length, 0);
    for (const bad of [{ ok: true }, receipt(operation('op:someone-else')), receipt(operation(), { evidenceIds: [] })]) {
      const broken = make(); broken.performWith(async () => bad);
      const result = canonical(await execute(broken)); assert.notEqual(result.status, 'success');
    }
  });

  await t.test('M7-C12: danger interrupts an active operation; clearing danger is not permission to skip recheck', async () => {
    const env = make(), entered = deferred(), late = deferred();
    env.performWith(async () => { entered.resolve(); return late.promise; });
    const pending = execute(env); await entered.promise; env.state.safe = false;
    await env.boundary.interrupt({ reason: 'danger' }); const result = canonical(await pending);
    assert.notEqual(result.status, 'success'); assert.equal(env.stopped.length, 1);
    assert.equal(env.dispatched[0].control.signal.aborted, true);
    late.resolve(receipt(operation())); await turn();
    const unsafe = canonical(await execute(env, operation('op:after-danger')));
    assert.notEqual(unsafe.status, 'success'); assert.equal(env.dispatched.length, 1);
  });

  await t.test('M7-C13: restored unresolved intent blocks dispatch until fresh reconciliation', async () => {
    const env = make(), intent = operation(); env.state.effect = true;
    const restored = create({ ...env.options, restoreUnresolved: [intent] });
    const before = canonical(await restored.execute({ intent: operation('op:after-restart'), deadlineAt: 120000 }));
    assert.notEqual(before.status, 'success'); assert.equal(env.dispatched.length, 0);
    const result = canonical(await restored.reconcile({ operationId: intent.id, deadlineAt: 120000 }));
    assert.equal(result.status, 'success'); assert.equal(env.dispatched.length, 0);
    assert.ok(env.observed.length > 0);
  });

  await t.test('M7-C14: unknown reconciliation stays blocked; proven no-effect allows a fresh operation', async () => {
    for (const known of [false, true]) {
      const env = make(), intent = operation(); env.state.effect = false; env.state.known = known;
      const restored = create({ ...env.options, restoreUnresolved: [intent] });
      const result = canonical(await restored.reconcile({ operationId: intent.id, deadlineAt: 120000 }));
      if (!known) {
        assert.equal(result.status, 'unknown'); assert.equal(result.recovery, 'reconcile_required');
        const blocked = canonical(await restored.execute({ intent: operation('op:still-unknown'), deadlineAt: 120000 }));
        assert.notEqual(blocked.status, 'success'); assert.equal(env.dispatched.length, 0);
      } else {
        assert.equal(result.recovery, 'retry_allowed');
        const retried = canonical(await restored.execute({ intent: operation('op:proven-no-effect'), deadlineAt: 120000 }));
        assert.equal(retried.status, 'success'); assert.equal(env.dispatched.length, 1);
      }
    }
  });
});
