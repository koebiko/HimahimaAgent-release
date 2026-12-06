import test from 'node:test';
import assert from 'node:assert/strict';
import { validateDecisionForContext } from '../../../src/competition/task-engine/protocol/index.js';
import { subject, decisionFixture, triggers, replyFor, preparedFor, deferred, turn } from './helpers.js';

test('M5 complete decision coordinator acceptance', { timeout: 15000 }, async t => {
  const create = await subject('M5', '../../../src/competition/task-engine/decision/index.js', 'createDecisionCoordinator');
  const make = () => { const env = decisionFixture(); return { ...env, coordinator: create(env.options) }; };

  await t.test('M5-C01: each trigger selects its own context, prompt and applies a legal response', async () => {
    const prompts = new Set();
    for (const kind of ['stage_plan', 'exception_replan', 'goal_reselect']) {
      const env = make();
      await env.coordinator.evaluate({ cycleId: 'cycle:1', signals: triggers(kind) });
      assert.equal(env.sent.length, 1, kind);
      assert.deepEqual(env.builds, [kind]);
      const request = env.sent[0];
      assert.equal(request.context.kind, kind);
      assert.ok(Array.isArray(request.messages) && request.messages.length >= 2);
      const system = request.messages.filter(message => message.role === 'system').map(message => message.content).join('\n');
      assert.ok(system.length > 30, 'a kind label alone is not a decision prompt');
      prompts.add(system);
      assert.equal(env.applied.length, 1);
      validateDecisionForContext(env.applied[0].decision, env.applied[0].context);
      assert.ok(request.signal instanceof AbortSignal);
      assert.ok(request.timeoutMs > 0 && request.timeoutMs <= env.options.requestTimeoutMs);
    }
    assert.equal(prompts.size, 3, 'three distinct system prompts required');
  });

  await t.test('M5-C02: stage conditions are conjunctive; deterministic progress never calls AI', async () => {
    const cases = { needsChoice: false, validRoute: true, dependenciesExpanded: false,
      capabilitiesAvailable: false, rulesCanChoose: true, cheapObservationAvailable: true, hasLegalCandidates: false };
    for (const [field, value] of Object.entries(cases)) {
      const env = make(), signals = triggers('stage_plan'); signals.stage[field] = value;
      await env.coordinator.evaluate({ cycleId: field, signals });
      assert.equal(env.sent.length, 0, field); assert.equal(env.consumed.length, 0, field);
    }
  });

  await t.test('M5-C03: exceptions require verified game failure and exhausted rule recovery', async () => {
    const variants = [{ verified: false }, { recoveryExhausted: false }, { parentAlternativeAvailable: true },
      { hasEffectiveRevision: false }, ...['infrastructure', 'code', 'capability', 'observation', 'safety'].map(category => ({ category }))];
    for (const change of variants) {
      const env = make(), signals = triggers('exception_replan'); Object.assign(signals.exception, change);
      await env.coordinator.evaluate({ cycleId: 'exception', signals });
      assert.equal(env.sent.length, 0, JSON.stringify(change));
    }
  });

  await t.test('M5-C04: macro needs a scheduling event, viable choices and unresolved rule choice', async () => {
    for (const change of [{ event: null }, { rulesCanChoose: true }, { hasLegalCandidates: false }]) {
      const env = make(), signals = triggers('goal_reselect'); Object.assign(signals.macro, change);
      await env.coordinator.evaluate({ cycleId: 'macro', signals }); assert.equal(env.sent.length, 0);
    }
  });

  await t.test('M5-C05: safety, stop, busy, reconciliation and deadline suppress all triggers', async () => {
    for (const kind of ['stage_plan', 'exception_replan', 'goal_reselect']) {
      for (const change of [{ safe: false }, { idle: false }, { stopped: true }, { reconcileRequired: true },
        { now: 120000 }, { budget: { ...decisionFixture().state.budget, maxModelCalls: 0 } }]) {
        const env = make(); Object.assign(env.state, change);
        await env.coordinator.evaluate({ cycleId: kind, signals: triggers(kind) });
        assert.equal(env.sent.length, 0, `${kind}: ${JSON.stringify(change)}`);
      }
    }
  });

  await t.test('M5-C06: simultaneous events arbitrate macro > exception > stage, once per cycle', async () => {
    const env = make(), signals = triggers('stage_plan');
    signals.exception.present = true; signals.macro.event = 'goal_infeasible';
    await Promise.all([1, 2].map(() => env.coordinator.evaluate({ cycleId: 'same-cycle', signals })));
    assert.equal(env.sent.length, 1); assert.equal(env.sent[0].context.kind, 'goal_reselect');
    assert.equal(env.applied.length, 1);
    const next = make(), local = triggers('stage_plan'); local.exception.present = true;
    await next.coordinator.evaluate({ cycleId: 'local', signals: local });
    assert.equal(next.sent[0].context.kind, 'exception_replan');
  });

  await t.test('M5-C07: repeated semantic problem deduplicates; relevant new evidence permits a revision', async () => {
    const env = make(), signals = triggers('exception_replan');
    await env.coordinator.evaluate({ cycleId: 'one', signals });
    env.state.now++; env.state.eventSequence++; env.state.factRevision++;
    await env.coordinator.evaluate({ cycleId: 'two', signals }); assert.equal(env.sent.length, 1);
    env.state.semanticKey = 'new-tool-and-new-entrance';
    await env.coordinator.evaluate({ cycleId: 'three', signals }); assert.equal(env.sent.length, 2);
  });

  await t.test('M5-C08: malformed, cross-kind, invented and forbidden edits never reach apply', async () => {
    const responses = [() => 'not-json', request => JSON.stringify(replyFor(request, { candidateId: 'invented:route' })),
      request => JSON.stringify(replyFor(request, { kind: 'goal_reselect' })),
      request => JSON.stringify({ ...replyFor(request), code: 'world.giveItem()' }),
      request => JSON.stringify({ ...replyFor(request), completion: { kind: 'always_true' } }),
      request => JSON.stringify({ ...replyFor(request), deadlineAt: 999999 }),
      request => { const raw = JSON.stringify(replyFor(request)); return raw.replace('"decision":"set_goal"', '"decision":"blocked","decision":"set_goal"'); }];
    for (const response of responses) {
      const env = make(); env.respondWith(async request => response(request));
      await env.coordinator.evaluate({ cycleId: 'invalid', signals: triggers('stage_plan') });
      assert.equal(env.applied.length, 0); assert.equal(env.sent.length, 1); assert.equal(env.consumed.length, 1);
    }
  });

  await t.test('M5-C09: late response cannot apply after relevant change, stop, danger or deadline', async () => {
    for (const change of [{ safe: false }, { stopped: true }, { now: 120000 }, { semanticKey: 'facility-destroyed' }]) {
      const env = make(), entered = deferred(), response = deferred();
      env.respondWith(async request => { entered.resolve(request); return response.promise; });
      const pending = env.coordinator.evaluate({ cycleId: 'late', signals: triggers('stage_plan') });
      const request = await entered.promise; Object.assign(env.state, change);
      response.resolve(JSON.stringify(replyFor(request))); await pending;
      assert.equal(env.applied.length, 0, JSON.stringify(change));
    }
    const env = make(); env.respondWith(async request => {
      env.state.factRevision++; env.state.eventSequence++; return JSON.stringify(replyFor(request));
    });
    await env.coordinator.evaluate({ cycleId: 'unrelated-observation', signals: triggers('stage_plan') });
    assert.equal(env.applied.length, 1, 'irrelevant revision changes must be revalidated, not automatically discarded');
  });

  await t.test('M5-C10: durable budget includes failures and survives coordinator recreation', async () => {
    const env = make(); env.state.budget.maxModelCalls = 1;
    env.respondWith(async () => { throw Object.assign(new Error('transport failed'), { code: 'ECONNRESET' }); });
    await env.coordinator.evaluate({ cycleId: 'failed', signals: triggers('stage_plan') });
    env.state.semanticKey = 'another-problem';
    await create(env.options).evaluate({ cycleId: 'after-restart', signals: triggers('stage_plan') });
    assert.equal(env.sent.length, 1); assert.equal(env.state.budget.modelCallsUsed, 1);
    const denied = make(); denied.consumeWith(async () => { throw new Error('journal unavailable'); });
    let failure;
    try { failure = await denied.coordinator.evaluate({ cycleId: 'persist-failed', signals: triggers('stage_plan') }); }
    catch (error) { failure = error; }
    assert.ok(failure instanceof Error || ['blocked', 'infra_error'].includes(failure?.status), 'durable write failure must be surfaced');
    assert.equal(denied.sent.length, 0);
  });

  await t.test('M5-C11: uncooperative model is bounded, cancelled and cannot apply a late answer', async () => {
    const env = make(), late = deferred(); let request;
    env.respondWith(async value => { request = value; return late.promise; });
    await env.coordinator.evaluate({ cycleId: 'timeout', signals: triggers('stage_plan') });
    assert.equal(env.sent.length, 1); assert.equal(request.signal.aborted, true);
    late.resolve(JSON.stringify(replyFor(request))); await turn();
    assert.equal(env.applied.length, 0); assert.equal(env.consumed.length, 1);
  });

  await t.test('M5-C12: blocked/end responses and abort do not execute or trigger automatic re-asks', async () => {
    for (const kind of ['stage_plan', 'exception_replan', 'goal_reselect']) {
      const env = make(); env.respondWith(async request => JSON.stringify(replyFor(request,
        { action: kind === 'goal_reselect' ? 'end' : 'blocked', candidateId: null })));
      await env.coordinator.evaluate({ cycleId: kind, signals: triggers(kind) });
      assert.equal(env.sent.length, 1); assert.equal(env.applied.length, 1);
      assert.equal(env.applied[0].decision.candidateId, null);
    }
    const env = make(), controller = new AbortController(); controller.abort();
    await env.coordinator.evaluate({ cycleId: 'aborted', signals: triggers('stage_plan'), signal: controller.signal });
    assert.equal(env.sent.length, 0);
  });

  await t.test('M5-C13: offered observation is allowed; wrong action/candidate pairing is rejected', async () => {
    for (const valid of [true, false]) {
      const env = make(), original = env.options.prepareDecision;
      env.options.prepareDecision = async kind => {
        const request = await original(kind); request.context.candidates[0].kind = 'observation';
        request.context.candidates[0].id = 'observe:approved-local-blocks'; return preparedFor(request.context, env.state.now);
      };
      env.respondWith(async request => JSON.stringify(replyFor(request, { action: valid ? 'observe' : 'select' })));
      await create(env.options).evaluate({ cycleId: 'observation', signals: triggers('stage_plan') });
      assert.equal(env.sent.length, 1); assert.equal(env.applied.length, valid ? 1 : 0);
    }
  });

  await t.test('M5-C14: malformed or over-budget contexts are rejected before network; remaining deadline caps request', async () => {
    for (const change of [request => { request.privateServerSeed = 999; },
      request => { request.diagnostics.inputTokens = request.diagnostics.maxInputTokens + 1; },
      request => { request.candidates[0].proposal.budget.deadlineAt = 999999; }]) {
      const env = make(), original = env.options.prepareDecision;
      env.options.prepareDecision = async kind => { const request = await original(kind); change(request.context); return request; };
      try { await create(env.options).evaluate({ cycleId: 'invalid-context', signals: triggers('stage_plan') }); }
      catch (error) { assert.ok(error instanceof Error); }
      assert.equal(env.sent.length, 0); assert.equal(env.consumed.length, 0);
    }
    const env = make(); env.state.now = env.state.budget.deadlineAt - 10;
    await env.coordinator.evaluate({ cycleId: 'short-budget', signals: triggers('stage_plan') });
    // A conservative policy may refuse when no effective follow-up fits.
    assert.ok(env.sent.length <= 1);
    if (env.sent.length) assert.ok(env.sent[0].timeoutMs <= 10);
  });
});
