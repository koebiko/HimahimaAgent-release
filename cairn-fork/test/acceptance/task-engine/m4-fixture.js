import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { HANDOFF_EXAMPLES } from '../../../src/competition/task-engine/protocol/examples.js';
import { openTaskRuntime } from '../../../src/competition/task-engine/runtime/index.js';
import { createMethodRegistry } from '../../../src/competition/task-engine/registry/index.js';
import { clone } from './helpers.js';

// Only observation input, candidate input, time and token counting are controlled.
// Runtime transactions, ledger semantics, method metadata and capability checks
// are the actual production modules. No context builder is implemented here.
export const testTokenCount = messages => Math.ceil(Buffer.byteLength(JSON.stringify(messages), 'utf8') / 4);

export function contextFixture(t, { worldId = 'm4:world' } = {}) {
  const sample = clone(HANDOFF_EXAMPLES.find(example => example.id === 'workshop').records);
  const tempBase = path.resolve(tmpdir());
  const directory = mkdtempSync(path.join(tempBase, 'task-context-fixture-'));
  const scope = { ...sample.RunSnapshot[0].scope, worldId };
  const clock = { value: 1000 };
  const budget = { runDeadlineAt: 20000, deadlineAt: 10000, maxAttempts: 10, maxModelCalls: 3,
    attemptsUsed: 0, modelCallsUsed: 0 };
  const runtime = openTaskRuntime({ directory, scope, versions: sample.RunSnapshot[0].versions,
    achievementId: sample.RunSnapshot[0].achievementId, stageId: sample.StageSpec[0].id,
    budget, now: () => clock.value });
  t.after(() => {
    runtime.close();
    const absolute = path.resolve(directory);
    assert.equal(path.dirname(absolute), tempBase);
    assert.ok(path.basename(absolute).startsWith('task-context-fixture-'));
    rmSync(absolute, { recursive: true, force: true });
  });

  const nodes = sample.TaskNode.map(node => ({ ...node, budget: clone(budget), status: 'pending',
    recovery: 'none', operationId: null, attempts: [], evidenceIds: [], excludedCandidateIds: [] }));
  const rootId = nodes[0].id, processingNodeId = nodes[1].id;
  const otherId = 'm4:other-owner';
  nodes.push({ ...clone(nodes[0]), id: otherId, instanceKey: 'm4:other-owner:instance', dependencyIds: [],
    completion: { kind: 'item', item: 'unrelated_product', quantity: 1, scope: 'current' } });

  function expand(newNodes) {
    const snapshot = runtime.snapshot();
    const revision = snapshot.run.planRevision + 1;
    runtime.expand({ expansion: { ...sample.PlanExpansion[0], id: `expansion:${revision}`,
      status: 'ready', error: null, planRevision: revision, factRevision: snapshot.run.factRevision,
      nodeIds: newNodes.map(node => node.id), rootNodeIds: newNodes.filter(node => node.parentId === null).map(node => node.id),
      frontierNodeIds: newNodes.filter(node => !node.dependencyIds.length).map(node => node.id), reservationIds: [],
      budget: snapshot.run.budget }, nodes: newNodes.map(node => ({ ...clone(node), planRevision: revision })), reservations: [] });
  }
  expand(nodes);

  const registry = createMethodRegistry();
  for (const capability of sample.CapabilitySpec) registry.registerCapability(capability);
  for (const id of ['craft', 'smelt']) registry.registerSkill({ id, execute: async () => { throw new Error('M4 cannot execute skills'); } });
  registry.registerStage(sample.StageSpec[0]);
  for (const method of sample.MethodSpec) {
    // The M0 handoff is a synthetic schema fixture. M6 additionally enforces
    // consistency between per-execution output and the declared output vector.
    if (method.outputs.length === 1) method.outputPerExecution = method.outputs[0].quantity;
    registry.registerMethod(method);
  }

  const stock = (subject, quantity, extra = {}) => ({ schemaVersion: '1.0.0', id: `stock:${subject}`, scope,
    eventSequence: 0, kind: 'inventory', subject, knowledge: 'known', quantity,
    ownerId: null, location: null, facilityBindingId: null, operationId: null,
    evidenceIds: [], observedAt: clock.value, expiresAt: clock.value + 1000, ...extra });
  function observe(facts) {
    const sequence = runtime.snapshot().run.eventSequence + 1;
    const evidenceId = `public:observation:${sequence}`;
    runtime.observe({ evidence: [{ schemaVersion: '1.0.0', id: evidenceId, scope, eventSequence: sequence,
      origin: 'public_api', reference: `fixture://controlled-api/${sequence}`, observedAt: clock.value }],
    facts: facts.map(fact => ({ ...clone(fact), scope, eventSequence: sequence, evidenceIds: [evidenceId], observedAt: clock.value })) });
  }
  const binding = sample.StageSpec[0].sourceConstraints[0];
  observe([stock('iron_ingot', 4), stock('iron_ore', 4), stock('coal', 1), stock('iron_boots', 0),
    stock('blast_furnace', null, { id: 'facility:blast', kind: 'facility',
      facilityBindingId: binding.bindingId, location: { dimension: 'minecraft:overworld', coordinates: [3, 64, 2] } }),
    stock('iron_boots', 1, { id: 'history:boots', kind: 'event', eventType: 'crafted', expiresAt: null })]);
  const qualificationSequence = runtime.snapshot().run.eventSequence + 1;
  runtime.observe({ evidence: [{ schemaVersion: '1.0.0', id: 'judge:eligibility', scope,
    eventSequence: qualificationSequence, origin: 'competition_judge',
    reference: 'fixture://controlled-qualification', observedAt: clock.value }], facts: [] });

  const stats = { reads: 0, counters: [], lastSnapshot: null };
  const policy = { maxInputTokens: 16000, modelContextTokens: 32768, reservedOutputTokens: 1024,
    templateMarginTokens: 128, maxPackingPasses: 8,
    invalidationEventTypes: { facility_invalidated: 'facility' } };
  const optionalDetails = [];
  let snapshotOverride = null;
  const options = {
    now: () => clock.value, registry, policy, tokenizerId: 'test-byte-counter-v1',
    readSnapshot: () => { stats.reads++; return stats.lastSnapshot = snapshotOverride ? snapshotOverride() : runtime.snapshot(); },
    countMessages: messages => { stats.counters.push(clone(messages)); return testTokenCount(messages); },
    readDecisionInput: (kind, snapshot) => {
      const template = sample.DecisionContext.find(context => context.kind === kind);
      assert.ok(template, `unknown decision kind ${kind}`);
      const candidates = ['primary', 'alternative'].map(suffix => {
        const candidate = clone(template.candidates[0]);
        candidate.id = `${kind}:${suffix}`; candidate.summary = `Supported ${suffix} option with unknown travel cost.`;
        candidate.proposal.budget = clone(snapshot.run.budget);
        if (candidate.goal) candidate.goal.eligibilityEvidenceIds = ['judge:eligibility'];
        return { candidate, methodIds: sample.MethodSpec.map(method => method.id) };
      });
      return { achievementId: snapshot.run.achievementId, stageId: snapshot.run.stageId,
        trigger: `${kind}:controlled-fixture`, completion: clone(sample.StageSpec[0].completion),
        sourceConstraints: clone(sample.StageSpec[0].sourceConstraints),
        safetyRules: ['Retain source binding, owner reservations, safety and the original deadline.'],
        candidates, projection: clone(template.projection), optionalDetails: [...optionalDetails] };
    },
  };

  function reserve(ownerNodeId, quantity, suffix) {
    runtime.reserve([{ schemaVersion: '1.0.0', id: `reserve:${suffix}`, ownerNodeId, factId: 'stock:iron_ingot',
      quantity, status: 'active', operationId: null }]);
  }
  function changeStock(subject, quantity) {
    const prior = runtime.snapshot().ledger.facts.find(fact => fact.id === `stock:${subject}`);
    observe([prior ? { ...prior, quantity, expiresAt: clock.value + 1000 } : stock(subject, quantity)]);
  }
  function startProcessing() {
    const snapshot = runtime.snapshot(), node = snapshot.nodes.find(node => node.id === processingNodeId);
    const id = 'm4:smelt-operation';
    runtime.begin({ schemaVersion: '1.0.0', id, scope, eventSequence: snapshot.run.eventSequence + 1,
      nodeId: node.id, methodId: node.methodId, planRevision: snapshot.run.planRevision,
      budget: node.budget, requestedAt: clock.value });
    observe([stock('iron_ore', 0), stock('iron_ore', 4, { id: 'wip:iron', kind: 'in_process', ownerId: node.id,
      operationId: id, facilityBindingId: binding.bindingId,
      location: { dimension: 'minecraft:overworld', coordinates: [3, 64, 2] } })]);
  }
  function refreshMutable() {
    observe(runtime.snapshot().ledger.facts.filter(fact => fact.kind !== 'event')
      .map(fact => ({ ...fact, expiresAt: clock.value + 1000 })));
  }
  function addCancelledHistoryNodes(count) {
    const snapshot = runtime.snapshot();
    const revision = snapshot.run.planRevision + 1;
    const historyNodes = Array.from({ length: count }, (_, index) => ({
      ...clone(nodes[0]),
      id: `m4:cancelled-history:${index}`,
      instanceKey: `m4:cancelled-history:${index}:instance`,
      planRevision: revision,
      stageId: snapshot.run.stageId,
      parentId: rootId,
      dependencyIds: [],
      methodId: null,
      completion: { kind: 'item', item: `fixture:cancelled_${index}`, quantity: 1, scope: 'current' },
      budget: clone(snapshot.run.budget),
      status: 'pending',
      recovery: 'none',
      operationId: null,
      attempts: [],
      evidenceIds: [],
      excludedCandidateIds: [],
    }));
    const originalNodes = snapshot.nodes.map(node => ({ ...clone(node), planRevision: revision }));
    const combined = [...originalNodes, ...historyNodes];
    runtime.expand({ expansion: { ...sample.PlanExpansion[0], id: `expansion:${revision}`,
      status: 'ready', error: null, planRevision: revision, factRevision: snapshot.run.factRevision,
      nodeIds: combined.map(node => node.id), rootNodeIds: combined.filter(node => node.parentId === null).map(node => node.id),
      frontierNodeIds: combined.filter(node => !node.dependencyIds.length).map(node => node.id), reservationIds: [],
      budget: snapshot.run.budget }, nodes: combined, reservations: [] });
    for (const node of historyNodes) runtime.setNodeState({ nodeId: node.id, status: 'cancelled' });
    return historyNodes.map(node => node.id);
  }
  return { sample, scope, runtime, registry, clock, stats, options, policy, rootId, processingNodeId, otherId,
    optionalDetails, observe, stock, reserve, changeStock, startProcessing, refreshMutable, addCancelledHistoryNodes,
    request: kind => ({ kind, ownerNodeId: rootId }),
    invalidateFacility: () => observe([stock('blast_furnace', 1, { id: 'event:facility-invalidated',
      kind: 'event', eventType: 'facility_invalidated', facilityBindingId: binding.bindingId, expiresAt: null })]),
    replan: () => expand(runtime.snapshot().nodes),
    switchSnapshotTo: read => { snapshotOverride = read; },
  };
}
