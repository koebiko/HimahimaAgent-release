import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { HANDOFF_EXAMPLES } from '../../../src/competition/task-engine/protocol/examples.js';
import { createModelRequest } from '../../../src/competition/task-engine/context/model-view.js';

export const clone = value => structuredClone(value);
export const records = () => clone(HANDOFF_EXAMPLES[0].records);
export const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
export const turn = () => new Promise(resolve => setImmediate(resolve));

// Only the import path is adaptable. The adapter must delegate to production
// logic, never implement decisions, planning, serialization or reconciliation.
export async function subject(moduleId, relative, name) {
  const configured = process.env[`TASK_ENGINE_${moduleId}_SUBJECT`];
  const url = configured ? pathToFileURL(configured) : new URL(relative, import.meta.url);
  let exports;
  try { exports = await import(url.href); }
  catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
    assert.fail(`${moduleId}: missing production acceptance subject ${url.pathname}; ${error.message}`);
  }
  assert.equal(typeof exports[name], 'function', `${moduleId}: ${url.pathname} must export ${name}`);
  return exports[name];
}

export function context(kind, state) {
  const source = records().DecisionContext.find(entry => entry.kind === kind);
  if (!state) return source;
  source.budget = clone(state.budget);
  source.planRevision = state.planRevision;
  source.factRevision = state.factRevision;
  source.eventSequence = state.eventSequence;
  source.problemFingerprint = `${kind}:${state.semanticKey}`;
  for (const candidate of source.candidates) candidate.proposal.budget = clone(state.budget);
  return source;
}

export function decisionFor(request, changes = {}) {
  return {
    schemaVersion: request.schemaVersion, id: `${request.id}:response`, contextId: request.id,
    kind: request.kind, promptVersion: request.promptVersion,
    planRevision: request.planRevision, factRevision: request.factRevision,
    eventSequence: request.eventSequence, problemFingerprint: request.problemFingerprint,
    action: 'select', candidateId: request.candidates[0].id, reason: 'Select an offered supported alternative.',
    ...changes,
  };
}

export function preparedFor(context, capturedAt = 0) {
  return { context, modelRequest: createModelRequest({context,capturedAt}), audit:{} };
}

export function replyFor(request, changes = {}) {
  const {action='select',candidateId=request.context.candidates[0].id,...extra}=changes;
  const binding=request.bindings.find(b=>b.candidateId===candidateId);
  return {decision:action==='select'?'set_goal':action,
    target:['blocked','end'].includes(action)?null:binding?.target ?? {type:'stage_route',option:candidateId},
    reasonCode:'route_alternative',...extra};
}

export function decisionFixture() {
  const state = {
    now: 1000, safe: true, idle: true, stopped: false, reconcileRequired: false,
    planRevision: 1, factRevision: 1, eventSequence: 3, semanticKey: 'problem-v1',
    budget: { runDeadlineAt: 120000, deadlineAt: 120000, maxAttempts: 2,
      attemptsUsed: 0, maxModelCalls: 3, modelCallsUsed: 0 },
  };
  const sent = [], consumed = [], applied = [], builds = [];
  let respond = async request => JSON.stringify(replyFor(request));
  let consume = async request => {
    assert.ok(state.budget.modelCallsUsed < state.budget.maxModelCalls, 'persisted model budget exhausted');
    state.budget.modelCallsUsed++;
    consumed.push(clone(request));
  };
  const options = {
    now: () => state.now, requestTimeoutMs: 40,
    readState: async () => clone(state),
    prepareDecision: async kind => { builds.push(kind); return preparedFor(context(kind,state),state.now); },
    consumeModelCall: request => consume(request),
    model: { complete: async request => {
      assert.equal(consumed.length, sent.length + 1, 'consume durably before network send');
      sent.push(request); return respond(request);
    } },
    applyDecision: async (decision, request) => { applied.push({ decision: clone(decision), context: clone(request) }); },
  };
  return { state, sent, consumed, applied, builds, options,
    respondWith: fn => { respond = fn; }, consumeWith: fn => { consume = fn; } };
}

export function triggers(kind) {
  return {
    stage: { needsChoice: kind === 'stage_plan', validRoute: false, dependenciesExpanded: true,
      capabilitiesAvailable: true, rulesCanChoose: false, cheapObservationAvailable: false,
      hasLegalCandidates: true },
    exception: { present: kind === 'exception_replan', verified: true, category: 'game',
      recoveryExhausted: true, parentAlternativeAvailable: false, hasEffectiveRevision: true },
    macro: { event: kind === 'goal_reselect' ? 'goal_completed' : null,
      rulesCanChoose: false, hasLegalCandidates: true },
  };
}

export function method(item = 'fixture_planks') {
  const template = records().MethodSpec[0];
  return { ...template, id: `method:${item}`, skillId: 'fixture:craft', requiredCapabilities: ['fixture:craft'],
    preconditions: [], inputs: [{ item: 'fixture_log', quantity: 1, consumed: true }],
    outputs: [{ item, quantity: 4 }], outputPerExecution: 4, quantitySemantics: 'executions' };
}

export function operation(id = 'acceptance:operation') {
  const r = records();
  return { schemaVersion: r.RunSnapshot[0].schemaVersion, id, scope: r.RunSnapshot[0].scope,
    eventSequence: 3, nodeId: r.TaskNode[0].id, methodId: r.MethodSpec[0].id,
    planRevision: 1, budget: clone(r.TaskNode[0].budget), requestedAt: 1000 };
}

export function receipt(intent, changes = {}) {
  return { schemaVersion: intent.schemaVersion, id: `${intent.id}:receipt`, scope: intent.scope,
    eventSequence: 4, operationId: intent.id, nodeId: intent.nodeId, status: 'success',
    effectFactIds: [], evidenceIds: ['public:effect'], residualFactIds: [], error: null,
    recovery: 'none', startedAt: 1000, endedAt: 1001, ...changes };
}

let laneSequence = 0;
export function executionFixture() {
  const state = { now: 1000, safe: true, idle: true, stopped: false, effect: false, known: true };
  const dispatched = [], persisted = [], stopped = [], observed = [];
  let perform = async intent => { state.effect = true; return receipt(intent); };
  let stop = async () => { state.idle = true; };
  const options = {
    laneKey: `acceptance-lane:${++laneSequence}`,
    now: () => state.now, apiTimeoutMs: 40, cleanupTimeoutMs: 40,
    readState: async () => { observed.push(state.now); return clone(state); },
    persistIntent: async intent => { persisted.push(clone(intent)); },
    perform: async (intent, control) => {
      assert.ok(persisted.some(entry => entry.id === intent.id), 'intent must be durable before dispatch');
      dispatched.push({ intent: clone(intent), control });
      state.idle = false;
      const result = await perform(intent, control); state.idle = true; return result;
    },
    verifyEffect: async () => ({ known: state.known, satisfied: state.effect,
      evidenceIds: state.known ? ['public:effect'] : [] }),
    stop: async control => { stopped.push(control); return stop(control); },
  };
  return { state, dispatched, persisted, stopped, observed, options,
    performWith: fn => { perform = fn; }, stopWith: fn => { stop = fn; } };
}
