import test from 'node:test';
import assert from 'node:assert/strict';
import { validateProtocol } from '../../../src/competition/task-engine/protocol/index.js';
import { validateLedger } from '../../../src/competition/task-engine/ledger/index.js';
import { decisionMessages } from '../../../src/competition/task-engine/decision/prompts/index.js';
import { createDecisionCoordinator } from '../../../src/competition/task-engine/decision/index.js';
import { clone, subject, triggers, deferred, replyFor } from './helpers.js';
import { contextFixture, testTokenCount } from './m4-fixture.js';

test('M4 functional fixture uses valid real M0/M2/M3/M6 state', t => {
  const env = contextFixture(t); env.reserve(env.rootId, 2, 'own'); env.reserve(env.otherId, 2, 'other');
  env.startProcessing();
  const state = env.runtime.snapshot();
  validateProtocol('RunSnapshot', state.run); validateLedger(state.ledger);
  assert.equal(state.run.eventSequence, state.ledger.snapshot.eventSequence);
  assert.equal(state.ledger.facts.find(fact => fact.id === 'wip:iron').quantity, 4);
  for (const method of env.sample.MethodSpec) assert.equal(env.registry.checkSupport({ methodId: method.id }).status, 'supported');
});

test('M4 functional context compilation and freshness', { timeout: 15000 }, async t => {
  const create = await subject('M4', '../../../src/competition/task-engine/context/index.js', 'createContextCompiler');
  const make = context => { const env = contextFixture(context); return { ...env, compiler: create(env.options) }; };
  const prepare = (env, kind = 'stage_plan') => env.compiler.prepare(env.request(kind));
  const resource = (prepared, subject) => {
    const result = prepared.context.resources.find(entry => entry.subject === subject);
    assert.ok(result, `required resource ${subject} was omitted`); return result;
  };

  await t.test('M4-F01: three bounded projections use one immutable snapshot and omit irrelevant memory', async sub => {
    const env = make(sub);
    env.observe(Array.from({ length: 200 }, (_, i) => env.stock(`irrelevant_${i}`, i + 1)));
    for (const kind of ['stage_plan', 'exception_replan', 'goal_reselect']) {
      const before = clone(env.runtime.snapshot()); env.stats.reads = 0;
      const result = await prepare(env, kind);
      assert.equal(env.stats.reads, 1, 'one snapshot capture per preparation');
      validateProtocol('DecisionContext', result.context);
      assert.equal(result.context.kind, kind);
      const projection = { stage_plan: 'stage', exception_replan: 'exception', goal_reselect: 'macro' }[kind];
      assert.deepEqual(Object.keys(result.context.projection).filter(key => result.context.projection[key] !== null), [projection]);
      assert.equal(result.context.factRevision, before.run.factRevision);
      assert.equal(result.context.eventSequence, before.run.eventSequence);
      assert.ok(!JSON.stringify(result.context).includes('irrelevant_'));
      assert.ok(result.audit.readSet.methodIds.includes(env.sample.MethodSpec[0].id));
      assert.ok(result.audit.readSet.factIds.includes('facility:blast'));
      assert.deepEqual(env.runtime.snapshot(), before, 'preparation cannot mutate execution or ledger state');
    }
    const originalInput = env.options.readDecisionInput;
    const filtered = create({ ...env.options, readDecisionInput: (kind, snapshot) => {
      const input = originalInput(kind, snapshot);
      const unsupported = clone(input.candidates[0]);
      unsupported.candidate.id = 'route:missing-backend'; unsupported.methodIds = ['method:not-registered'];
      input.candidates.push(unsupported); return input;
    } });
    const supported = await filtered.prepare(env.request('stage_plan'));
    assert.ok(!supported.context.candidates.some(candidate => candidate.id === 'route:missing-backend'));
    assert.ok(supported.audit.omitted.length > 0, 'unsupported candidate removal must be auditable');
  });

  await t.test('M4-F02: owner reservations and WIP remain distinct from macro free stock', async sub => {
    const env = make(sub); env.reserve(env.rootId, 2, 'own'); env.reserve(env.otherId, 2, 'other'); env.startProcessing();
    const stage = await prepare(env), macro = await prepare(env, 'goal_reselect');
    assert.equal(resource(stage, 'iron_ingot').availableQuantity, 2);
    assert.equal(resource(macro, 'iron_ingot').availableQuantity, 0);
    assert.equal(resource(stage, 'iron_ore').availableQuantity, 0);
    assert.equal(resource(stage, 'iron_ore').inProcessQuantity, 4);
    assert.equal(resource(stage, 'iron_ingot').inProcessQuantity, 0, 'raw ore is not an already-observed ingot');
    assert.ok(stage.context.constraints.inProcessFactIds.includes('wip:iron'));
    assert.deepEqual(stage.context.constraints.sourceConstraints, env.sample.StageSpec[0].sourceConstraints);
  });

  await t.test('M4-F03: expiry boundary and unknown values require observation; historical production survives', async sub => {
    const env = make(sub); const initial = await prepare(env);
    env.clock.value = 1999;
    assert.equal((await env.compiler.validateFreshness(initial)).status, 'valid');
    env.clock.value = 2000;
    const expired = await env.compiler.validateFreshness(initial);
    assert.equal(expired.status, 'needs_observation'); assert.ok(expired.requiredFactIds.includes('stock:iron_ingot'));
    const stale = await prepare(env);
    assert.equal(resource(stale, 'iron_ingot').knowledge, 'stale');
    assert.equal(resource(stale, 'iron_ingot').availableQuantity, null);
    assert.ok(stale.audit.readSet.factIds.includes('history:boots'));
    assert.ok(!expired.requiredFactIds.includes('history:boots'), 'immutable history does not need recreating');
    env.clock.value = 2001;
    env.observe([env.stock('iron_ingot', null, { knowledge: 'unknown' })]);
    assert.equal(resource(await prepare(env), 'iron_ingot').availableQuantity, null);
  });

  await t.test('M4-F04: unrelated observations and consumed model counters do not change the semantic problem', async sub => {
    const env = make(sub), before = await prepare(env);
    env.changeStock('irrelevant_dirt', 99); env.changeStock('iron_ingot', 4);
    env.runtime.consumeModelRequest({ id: 'request:one', nodeId: env.rootId, problemFingerprint: 'fixture:one' });
    const after = await prepare(env);
    assert.notEqual(after.context.eventSequence, before.context.eventSequence);
    assert.equal(after.context.problemFingerprint, before.context.problemFingerprint);
    assert.equal(after.audit.semanticKey, before.audit.semanticKey);
    assert.equal((await env.compiler.validateFreshness(before)).status, 'valid');
  });

  await t.test('M4-F05: related stock/reservation changes invalidate; a newer facility event demands re-observation', async sub => {
    for (const mutation of ['stock', 'reservation', 'facility_event']) {
      await sub.test(mutation, async variant => {
        const env = make(variant), before = await prepare(env); env.clock.value++;
        if (mutation === 'stock') env.changeStock('iron_ingot', 3);
        if (mutation === 'reservation') env.reserve(env.otherId, 2, 'new-owner');
        if (mutation === 'facility_event') env.invalidateFacility();
        const result = await env.compiler.validateFreshness(before);
        assert.equal(result.status, mutation === 'facility_event' ? 'needs_observation' : 'stale');
        if (mutation === 'facility_event') {
          assert.ok(result.requiredFactIds.includes('facility:blast'));
          env.refreshMutable();
          assert.equal((await env.compiler.validateFreshness(before)).status, 'valid', 'fresh confirmation resolves an old invalidation');
        }
      });
    }
  });

  await t.test('M4-F06: wrong world, new plan, stopped owner and exact deadline reject the old proposal', async sub => {
    for (const mutation of ['world', 'plan', 'stop', 'deadline']) {
      await sub.test(mutation, async variant => {
        const env = make(variant), before = await prepare(env);
        if (mutation === 'world') {
          const other = contextFixture(variant, { worldId: 'different:world' }); env.switchSnapshotTo(() => other.runtime.snapshot());
        }
        if (mutation === 'plan') env.replan();
        if (mutation === 'stop') env.runtime.stop();
        if (mutation === 'deadline') env.clock.value = before.context.budget.deadlineAt;
        assert.equal((await env.compiler.validateFreshness(before)).status, 'stale');
      });
    }
  });

  await t.test('M4-F07: budget counts actual M5 messages, preserves constraints and rejects an impossible budget', async sub => {
    const env = make(sub); env.optionalDetails.push('OPTIONAL_CONTEXT_DETAIL '.repeat(4000));
    const limit = 6000;
    const compiler = create({ ...env.options, policy: { ...env.policy, maxInputTokens: limit } });
    const result = await compiler.prepare(env.request('exception_replan'));
    const actual = testTokenCount(result.modelRequest.messages);
    const onlyUser = testTokenCount([result.modelRequest.messages[1]]);
    assert.ok(actual > onlyUser, 'the complete system prompt, including output example, must be counted');
    assert.ok(actual <= limit); assert.ok(result.context.diagnostics.inputTokens >= actual);
    assert.equal(result.context.diagnostics.maxInputTokens, limit);
    assert.ok(result.audit.omitted.length > 0, 'oversized optional explanation must be recorded as omitted');
    assert.deepEqual(result.context.completion, env.sample.StageSpec[0].completion);
    assert.deepEqual(result.context.constraints.sourceConstraints, env.sample.StageSpec[0].sourceConstraints);
    assert.ok(result.context.projection.exception.forbiddenRetryConditions.length > 0);
    const capacityBound = create({ ...env.options, policy: { ...env.policy, maxInputTokens: 16000,
      modelContextTokens: 9000, reservedOutputTokens: 2000, templateMarginTokens: 128 } });
    const capacityResult = await capacityBound.prepare(env.request('stage_plan'));
    assert.equal(capacityResult.context.diagnostics.maxInputTokens, 6872);
    assert.ok(testTokenCount(capacityResult.modelRequest.messages) <= 6872);
    const impossible = create({ ...env.options, policy: { ...env.policy, maxInputTokens: 1 } });
    await assert.rejects(() => impossible.prepare(env.request('stage_plan')), { code: 'context_budget_exceeded' });
  });

  await t.test('M4-F08: rereading an old ledger cannot satisfy the after-call observation barrier', async sub => {
    const env = make(sub), before = await prepare(env); env.clock.value = 1500;
    for (let i = 0; i < 2; i++) {
      const result = await env.compiler.validateFreshness(before, { observedAfter: 1500 });
      assert.equal(result.status, 'needs_observation'); assert.ok(result.requiredFactIds.includes('stock:iron_ingot'));
    }
    env.refreshMutable();
    assert.equal((await env.compiler.validateFreshness(before, { observedAfter: 1500 })).status, 'valid');
  });

  await t.test('M4-F09: real M5 keeps an unrelated update but rejects a changed relevant resource', async sub => {
    for (const related of [false, true]) {
      await sub.test(related ? 'related' : 'unrelated', async variant => {
        const env = make(variant), entered = deferred(), response = deferred(), applied = [];
        let sends = 0;
        const coordinator = createDecisionCoordinator({
          now: () => env.clock.value, requestTimeoutMs: 1000,
          readState: async () => {
            const prepared = await prepare(env);
            return { safe: true, idle: true, stopped: false, reconcileRequired: false,
              planRevision: prepared.context.planRevision, factRevision: prepared.context.factRevision,
              eventSequence: prepared.context.eventSequence, semanticKey: prepared.audit.semanticKey,
              budget: prepared.context.budget };
          },
          prepareDecision: async kind => await prepare(env, kind),
          consumeModelCall: record => env.runtime.consumeModelRequest({ id: record.id, nodeId: env.rootId,
            problemFingerprint: record.problemFingerprint }),
          model: { complete: async request => { sends++; entered.resolve(request); return response.promise; } },
          applyDecision: async decision => { applied.push(decision); },
        });
        const pending = coordinator.evaluate({ cycleId: 'm4:integration', signals: triggers('stage_plan') });
        const request = await entered.promise;
        env.changeStock(related ? 'iron_ingot' : 'irrelevant_dirt', related ? 3 : 20);
        response.resolve(JSON.stringify(replyFor(request)));
        const result = await pending;
        assert.equal(sends, 1); assert.equal(applied.length, related ? 0 : 1);
        assert.equal(result.status, related ? 'blocked' : 'applied');
        assert.equal(env.runtime.snapshot().run.budget.modelCallsUsed, 1, 'real M2 consumes and persists the request');
      });
    }
  });

  await t.test('M4-F10: cancelled replanning history does not inflate the active decision context', async sub => {
    const env = make(sub);
    const cancelledIds = env.addCancelledHistoryNodes(40);
    const prepared = await prepare(env);
    assert.ok(prepared.audit.readSet.nodeIds.length < cancelledIds.length,
      'cancelled history must not enter the decision read set');
    assert.ok(cancelledIds.every(id => !prepared.audit.readSet.nodeIds.includes(id)));
    assert.doesNotThrow(() => validateProtocol('DecisionContext', prepared.context));
  });
});

test('M4 exception prompt trusts host-verified candidate capabilities', () => {
  const prompt = decisionMessages({ kind: 'exception_replan' })[0].content;
  assert.match(prompt, /候选能力均已由程序核验可用/);
  assert.match(prompt, /输出格式示例/);
});
