import test from 'node:test';
import assert from 'node:assert/strict';
import { createContextCompiler } from '../../src/competition/task-engine/context/index.js';
import { createDecisionCoordinator } from '../../src/competition/task-engine/decision/index.js';
import { createGoalScheduler } from '../../src/competition/task-engine/scheduler/index.js';
import {
  createStagePlanDecisionInput,
  createGoalReselectDecisionInput,
  createExceptionReplanDecisionInput,
} from '../../src/competition/task-engine/bridge/decision-inputs.js';
import { contextFixture } from '../acceptance/task-engine/m4-fixture.js';
import { triggers, replyFor } from '../acceptance/task-engine/helpers.js';

const clone = value => structuredClone(value);


async function prepare(env, kind, input) {
  const compiler = createContextCompiler({
    ...env.options,
    readDecisionInput: async requested => {
      assert.equal(requested, kind);
      return input;
    },
  });
  return compiler.prepare(env.request(kind));
}

async function coordinate(env, expectedKind, input) {
  const compiler = createContextCompiler({
    ...env.options,
    readDecisionInput: async requested => {
      assert.equal(requested, expectedKind);
      return input;
    },
  });
  const applied = [];
  const coordinator = createDecisionCoordinator({
    now: env.options.now,
    requestTimeoutMs: 1000,
    readState: async () => {
      const state = env.runtime.snapshot();
      return {
        safe: true,
        idle: true,
        stopped: false,
        reconcileRequired: false,
        planRevision: state.run.planRevision,
        factRevision: state.run.factRevision,
        eventSequence: state.run.eventSequence,
        semanticKey: `bridge:${expectedKind}`,
        budget: state.run.budget,
      };
    },
    prepareDecision: async requestedKind => {
      assert.equal(requestedKind, expectedKind);
      return await compiler.prepare(env.request(requestedKind));
    },
    consumeModelCall: request => env.runtime.consumeModelRequest({
      id: request.id,
      nodeId: env.rootId,
      problemFingerprint: request.problemFingerprint,
    }),
    model: { complete: async request => JSON.stringify(replyFor(request)) },
    applyDecision: async (decision, context) => applied.push({ decision, context }),
  });
  const result = await coordinator.evaluate({
    cycleId: `bridge:${expectedKind}`,
    signals: triggers(expectedKind),
  });
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.equal(applied.length, 1);
  return applied[0];
}

test('stage builder emits only explicit task.routes with actual leaves and stage projection', async t => {
  const env = contextFixture(t);
  const stage = env.sample.StageSpec[0];
  const craft = env.sample.MethodSpec[0];
  const smelt = env.sample.MethodSpec[1];
  const task = {
    goal: { ...env.sample.AchievementSpec[0], completion: env.sample.StageSpec[0].completion },
    stage: clone(stage),
    dependenciesExpanded: true,
    capabilitiesAvailable: true,
    cheapObservationAvailable: false,
    retainResources: [],
    routes: [
      { id: 'route:direct-craft', summary: 'Craft from the verified workshop input.',
        leaves: [{ kind: 'craft', item: 'iron_boots', count: 1, methodId: craft.id }],
        methodIds: [craft.id] },
      { id: 'route:smelt-then-craft', summary: 'Use the observed furnace route before crafting.',
        leaves: [
          { kind: 'smelt', item: 'iron_ingot', count: 4, methodId: smelt.id },
          { kind: 'craft', item: 'iron_boots', count: 1, methodId: craft.id },
        ],
        methodIds: [smelt.id, craft.id] },
    ],
  };
  const before = clone(task);
  const input = await createStagePlanDecisionInput({
    snapshot: env.runtime.snapshot(), task, registry: env.registry,
    rulesCanChoose: false, validRoute: false,
  });
  assert.deepEqual(task, before);
  assert.equal(input.projection.stage !== null, true);
  assert.equal(input.projection.exception, null);
  assert.equal(input.projection.macro, null);
  assert.deepEqual(input.candidates.map(entry => entry.candidate.id), task.routes.map(route => route.id));
  assert.ok(!JSON.stringify(input).includes('skillId'));
  assert.equal(task.routes[1].leaves.length, 2);
  const prepared = await prepare(env, 'stage_plan', input);
  assert.deepEqual(Object.keys(prepared.context.projection)
    .filter(key => prepared.context.projection[key] !== null), ['stage']);
  await coordinate(env, 'stage_plan', input);
});

test('goal builder expands scheduler needs_macro candidates and drops blocked expansions without registering methods', async t => {
  const env = contextFixture(t);
  const base = { ...env.sample.AchievementSpec[0], contentStatus: 'implemented', score: 1,
    eligibility: 'eligible', eligibilityEvidenceIds: ['judge:eligibility'] };
  const goalA = { ...base, id: 'macro:alpha', title: 'Alpha target',
    completion: { kind: 'item', item: 'iron_ingot', quantity: 4, scope: 'current' } };
  const goalB = { ...base, id: 'macro:beta', title: 'Beta target',
    completion: { kind: 'item', item: 'iron_boots', quantity: 1, scope: 'current' } };
  const view = goal => ({
    contentStatus: 'implemented', eligibility: 'eligible',
    eligibilityEvidenceIds: ['judge:eligibility'], requiredCapabilities: goal.requiredCapabilities,
    resourceConflicts: [], resourceConflictsVerified: true,
  });
  const scheduler = createGoalScheduler({
    goals: [goalA, goalB].map(goal => ({
      spec: goal, ruleMetadata: { macroGroup: 'offline-choice' },
    })),
    executionViews: { [goalA.id]: view(goalA), [goalB.id]: view(goalB) },
    capabilities: [...new Set([...goalA.requiredCapabilities, ...goalB.requiredCapabilities])],
    runDeadlineAt: env.runtime.snapshot().run.budget.runDeadlineAt,
    maxInvestmentMs: env.runtime.snapshot().run.budget.runDeadlineAt - env.clock.value,
    now: env.options.now,
  });
  const selection = scheduler.select();
  assert.equal(selection.status, 'needs_macro', selection.reason);
  const tasks = [
    { goal: goalA, sourceConstraints: [], methodIds: [env.sample.MethodSpec[0].id] },
    { goal: goalB, sourceConstraints: clone(env.sample.StageSpec[0].sourceConstraints),
      methodIds: [env.sample.MethodSpec[0].id] },
  ];
  const registeredBefore = env.sample.MethodSpec.map(method => env.registry.getMethod(method.id));
  const input = await createGoalReselectDecisionInput({
    snapshot: env.runtime.snapshot(), tasks, selection, registry: env.registry,
    currentTaskId: goalA.id,
    expandCandidate: async ({ goal }) => goal.id === goalB.id
      ? { status: 'blocked', reason: 'source_facility_unverified' }
      : {
        leaves: [{ kind: 'smelt', item: 'iron_ingot', count: 4,
          methodId: env.sample.MethodSpec[1].id }],
        methodIds: [env.sample.MethodSpec[1].id],
      },
  }).catch(error => error);
  assert.equal(input.code, 'unsupported_capability');
  assert.deepEqual(env.sample.MethodSpec.map(method => env.registry.getMethod(method.id)),
    registeredBefore, 'the builder must never register placeholder methods');

  const successful = await createGoalReselectDecisionInput({
    snapshot: env.runtime.snapshot(), tasks, selection, registry: env.registry,
    currentTaskId: goalA.id,
    expandCandidate: async ({ goal }) => ({
      leaves: [{ kind: 'craft', item: goal.id, count: 1,
        methodId: env.sample.MethodSpec[0].id }],
      methodIds: [env.sample.MethodSpec[0].id],
    }),
  });
  assert.equal(successful.projection.macro.remainingGoalIds.length, 2);
  assert.equal(successful.projection.stage, null);
  assert.equal(successful.candidates[0].candidate.proposal.completion.item, 'iron_ingot');
  assert.equal(successful.candidates[1].candidate.proposal.completion.item, 'iron_boots');
  assert.deepEqual(successful.candidates[0].candidate.proposal.budget,
    env.runtime.snapshot().run.budget);
  assert.deepEqual(successful.candidates[1].candidate.proposal.sourceConstraints,
    env.sample.StageSpec[0].sourceConstraints);
  assert.ok(!JSON.stringify(successful).includes('skillId'));
  const prepared = await prepare(env, 'goal_reselect', successful);
  assert.deepEqual(Object.keys(prepared.context.projection)
    .filter(key => prepared.context.projection[key] !== null), ['macro']);
  await coordinate(env, 'goal_reselect', successful);
});

test('exception builder reuses the controller route shape and compiles through the same bridge contract', async t => {
  const env = contextFixture(t);
  const input = await createExceptionReplanDecisionInput({
    snapshot: env.runtime.snapshot(),
    registry: env.registry,
    completion: env.sample.StageSpec[0].completion,
    sourceConstraints: env.sample.StageSpec[0].sourceConstraints,
    failure: 'verified_resource_route_blocked',
    activePath: env.runtime.snapshot().run.activePath,
    candidates: [
      { route: { id: 'revision:north', summary: 'Move to a newly verified safe cell.' },
        binding: { methodId: env.sample.MethodSpec[0].id } },
      { candidate: {
        id: 'revision:east', kind: 'revision', targetId: env.sample.StageSpec[0].id,
        summary: 'Try the other verified adjacent cell.',
        requiredCapabilities: [],
        proposal: {
          completion: env.sample.StageSpec[0].completion,
          exitCondition: null,
          sourceConstraints: env.sample.StageSpec[0].sourceConstraints,
          retainResources: [],
          budget: env.runtime.snapshot().run.budget,
        },
        goal: null,
      }, methodIds: [env.sample.MethodSpec[0].id] },
    ],
  });
  assert.equal(input.projection.exception !== null, true);
  assert.equal(input.projection.stage, null);
  assert.equal(input.projection.macro, null);
  assert.deepEqual(input.candidates.map(entry => entry.candidate.id),
    ['revision:north', 'revision:east']);
  const prepared = await prepare(env, 'exception_replan', input);
  assert.deepEqual(Object.keys(prepared.context.projection)
    .filter(key => prepared.context.projection[key] !== null), ['exception']);
  await coordinate(env, 'exception_replan', input);
});

test('stage route methods must be registered and match the actual leaf closure', async t => {
  const env = contextFixture(t);
  const task = {
    goal: env.sample.AchievementSpec[0],
    stage: env.sample.StageSpec[0],
    dependenciesExpanded: true,
    capabilitiesAvailable: true,
    cheapObservationAvailable: false,
    routes: [
      { id: 'route:a', summary: 'A', leaves: [{ kind: 'craft', methodId: 'skill:raw' }],
        methodIds: ['skill:raw'] },
      { id: 'route:b', summary: 'B', leaves: [{ kind: 'craft', methodId: env.sample.MethodSpec[0].id }],
        methodIds: [env.sample.MethodSpec[0].id] },
    ],
  };
  await assert.rejects(
    createStagePlanDecisionInput({ snapshot: env.runtime.snapshot(), task, registry: env.registry }),
    { code: 'unsupported_capability' },
  );
});
