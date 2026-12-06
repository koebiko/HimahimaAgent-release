import test from 'node:test';
import assert from 'node:assert/strict';

const protocolUrl = new URL('../../src/competition/task-engine/protocol/index.js', import.meta.url);
let protocol;
try { protocol = await import(protocolUrl.href); } catch (error) {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
}

test('M0 exposes a standalone versioned protocol', () => {
  assert.ok(protocol, 'M0 protocol module must exist');
  assert.equal(protocol.PROTOCOL_VERSION, '1.0.0');
});

test('handoff examples validate and survive JSON round trips', async () => {
  assert.ok(protocol, 'M0 protocol module must exist');
  const { HANDOFF_EXAMPLES } = await import('../../src/competition/task-engine/protocol/examples.js');
  for (const example of HANDOFF_EXAMPLES) {
    for (const [type, records] of Object.entries(example.records)) {
      for (const record of records) {
        assert.deepEqual(protocol.validateProtocol(type, JSON.parse(JSON.stringify(record))), record);
      }
    }
    const records = example.records;
    const ids = new Set(Object.values(records).flat().map(record => record.id).filter(Boolean));
    const hasIds = values => values.forEach(id => assert.ok(ids.has(id), `${example.id}: missing ${id}`));
    for (const stage of records.StageSpec) {
      hasIds([stage.achievementId, ...stage.methodIds]);
    }
    for (const node of records.TaskNode) {
      hasIds([node.stageId, ...node.dependencyIds, ...node.candidateMethodIds, ...node.evidenceIds]);
      if (node.methodId) hasIds([node.methodId]);
    }
    for (const snapshot of records.RunSnapshot) {
      hasIds([snapshot.achievementId, snapshot.stageId, ...snapshot.nodeIds, ...snapshot.activePath]);
      assert.equal(snapshot.eventSequence, records.FactSnapshot[0].eventSequence);
    }
    for (const receipt of records.ExecutionReceipt) {
      hasIds([receipt.nodeId, ...receipt.effectFactIds, ...receipt.evidenceIds]);
      assert.equal(receipt.operationId, records.OperationIntent[0].id);
    }
    for (const context of records.DecisionContext) {
      const decision = records.Decision.find(value => value.contextId === context.id);
      assert.ok(protocol.validateDecisionForContext(decision, context));
      hasIds(context.evidenceIds);
    }
  }
});

test('strict wire validation rejects future versions, privileged fields and non-JSON input', async () => {
  assert.ok(protocol, 'M0 protocol module must exist');
  const { HANDOFF_EXAMPLES } = await import('../../src/competition/task-engine/protocol/examples.js');
  const original = HANDOFF_EXAMPLES[0].records.AchievementSpec[0];
  const rejects = (value, code = 'invalid_schema') => assert.throws(
    () => protocol.validateProtocol('AchievementSpec', value), { code });
  rejects({ ...original, schemaVersion: '2.0.0' }, 'incompatible_schema');
  rejects({ ...original, initialState: { inventory: { iron_pickaxe: 1 } } });
  rejects({ ...original, eligibility: 'eligible_without_evidence' });
  rejects({ ...original, completion: { kind: 'all', conditions: [] } });
  rejects({ ...original, requiredCapabilities: ['craft', 'craft'] });
  rejects({ ...original, title: undefined }, 'invalid_wire_value');
  const getter = { ...original };
  Object.defineProperty(getter, 'title', { enumerable: true, get() { throw new Error('getter executed'); } });
  rejects(getter, 'invalid_wire_value');
  const cyclic = { ...original };
  cyclic.completion = cyclic;
  rejects(cyclic, 'invalid_wire_value');
  assert.throws(() => protocol.validateProtocol('toString', original), { code: 'unknown_schema' });
});

test('unknown capabilities and declared content are not executable', async () => {
  assert.ok(protocol, 'M0 protocol module must exist');
  const { HANDOFF_EXAMPLES } = await import('../../src/competition/task-engine/protocol/examples.js');
  const registry = protocol.createProtocolRegistry();
  const example = HANDOFF_EXAMPLES[0].records;
  for (const capability of example.CapabilitySpec) registry.register('CapabilitySpec', capability);
  for (const method of example.MethodSpec) registry.register('MethodSpec', method);
  const method = example.MethodSpec[0];
  assert.equal(registry.checkSupport(method).status, 'supported');
  assert.equal(registry.checkSupport({ ...method, contentStatus: 'declared' }).status, 'unsupported');
  assert.deepEqual(registry.checkSupport({ ...method, requiredCapabilities: ['future:teleport'] }).missingCapabilities,
    ['future:teleport']);
  const unsupported = HANDOFF_EXAMPLES[2].records.StageSpec[0];
  assert.equal(registry.checkSupport(unsupported).status, 'unsupported');
  assert.throws(() => registry.register('MethodSpec', method), { code: 'duplicate_registration' });
  assert.throws(() => registry.register('TaskNode', {}), { code: 'invalid_registration_type' });
  assert.equal(registry.get('MethodSpec', 'missing'), null);
  assert.ok(Object.isFrozen(registry.get('MethodSpec', method.id)));
  assert.equal(registry.checkSupport({ ...method, requiredCapabilities: ['toString'] }).status, 'unsupported');
});

test('unknown effects, unknown quantities and inherited deadlines retain their safety semantics', async () => {
  assert.ok(protocol, 'M0 protocol module must exist');
  const { HANDOFF_EXAMPLES } = await import('../../src/competition/task-engine/protocol/examples.js');
  const records = HANDOFF_EXAMPLES[1].records;
  const receipt = records.ExecutionReceipt[0];
  assert.throws(() => protocol.validateProtocol('ExecutionReceipt', {
    ...receipt, status: 'unknown', recovery: 'retry_allowed',
  }), { code: 'invalid_semantics' });
  const fact = records.Fact.find(value => value.kind === 'inventory');
  assert.throws(() => protocol.validateProtocol('Fact', { ...fact, knowledge: 'unknown', quantity: 0 }),
    { code: 'invalid_semantics' });
  const node = records.TaskNode[0];
  assert.throws(() => protocol.validateProtocol('TaskNode', { ...node,
    budget: { ...node.budget, deadlineAt: node.budget.runDeadlineAt + 1 } }), { code: 'invalid_semantics' });
  const reservation = records.Reservation[0];
  assert.throws(() => protocol.validateProtocol('Reservation', { ...reservation, quantity: -1 }),
    { code: 'invalid_schema' });
});

test('decision outputs are candidate-only and bound to their request versions', async () => {
  assert.ok(protocol, 'M0 protocol module must exist');
  const { HANDOFF_EXAMPLES } = await import('../../src/competition/task-engine/protocol/examples.js');
  const records = HANDOFF_EXAMPLES[0].records;
  const context = records.DecisionContext[0];
  const decision = records.Decision[0];
  assert.throws(() => protocol.validateDecisionForContext({ ...decision, candidateId: 'not-offered' }, context),
    { code: 'invalid_candidate' });
  assert.throws(() => protocol.validateDecisionForContext({ ...decision, planRevision: 2 }, context),
    { code: 'stale_decision' });
  assert.throws(() => protocol.validateDecisionForContext({ ...decision, code: 'client.call()' }, context),
    { code: 'invalid_schema' });
  assert.throws(() => protocol.validateProtocol('DecisionContext', { ...context,
    candidates: [{ ...context.candidates[0], kind: 'goal' }] }), { code: 'invalid_semantics' });
});

test('event facts preserve event types and event-specific queries', async () => {
  const { HANDOFF_EXAMPLES } = await import('../../src/competition/task-engine/protocol/examples.js');
  const base = HANDOFF_EXAMPLES[1].records.Fact[0];
  const event = { ...base, kind: 'event', eventType: 'smelt_output_taken', quantity: 4 };
  assert.equal(protocol.validateProtocol('Fact', event).eventType, 'smelt_output_taken');
  assert.throws(() => protocol.validateProtocol('Fact', { ...base, kind: 'event' }), { code: 'invalid_semantics' });
  assert.throws(() => protocol.validateProtocol('Fact', { ...base, eventType: 'crafted' }), { code: 'invalid_semantics' });
  const query = { ...HANDOFF_EXAMPLES[1].records.LedgerQuery[0], eventTypes: ['smelt_output_taken'] };
  assert.equal(protocol.validateProtocol('LedgerQuery', query).eventTypes[0], 'smelt_output_taken');
});

test('contexts carry resource state and constrained candidate proposals', async () => {
  const { HANDOFF_EXAMPLES } = await import('../../src/competition/task-engine/protocol/examples.js');
  const records = HANDOFF_EXAMPLES[1].records;
  for (const context of records.DecisionContext) {
    assert.ok(context.resources.length > 0);
    const candidate = context.candidates[0];
    assert.ok(candidate.proposal.completion);
    assert.equal(candidate.proposal.budget.deadlineAt <= context.budget.deadlineAt, true);
    const changed = JSON.parse(JSON.stringify(context));
    changed.candidates[0].proposal.budget.deadlineAt = context.budget.deadlineAt + 1;
    assert.throws(() => protocol.validateProtocol('DecisionContext', changed), { code: 'invalid_semantics' });
    if (context.kind === 'goal_reselect') {
      assert.equal(candidate.goal.eligibility, 'eligible');
      assert.equal(candidate.goal.competition, 'unknown');
      changed.candidates[0].proposal.budget.deadlineAt = context.budget.deadlineAt;
      changed.candidates[0].goal = null;
      assert.throws(() => protocol.validateProtocol('DecisionContext', changed), { code: 'invalid_semantics' });
    }
  }
  assert.deepEqual(records.MethodSpec.find(method => method.skillId === 'craft').sourceConstraints, []);
});

test('persistent budgets distinguish limits from consumed allowance', async () => {
  const { HANDOFF_EXAMPLES } = await import('../../src/competition/task-engine/protocol/examples.js');
  const snapshot = HANDOFF_EXAMPLES[0].records.RunSnapshot[0];
  assert.equal(snapshot.budget.modelCallsUsed, 0);
  assert.equal(snapshot.budget.attemptsUsed, 0);
  assert.throws(() => protocol.validateProtocol('RunSnapshot', { ...snapshot,
    budget: { ...snapshot.budget, modelCallsUsed: snapshot.budget.maxModelCalls + 1 } }), { code: 'invalid_semantics' });
  for (const key of ['attemptsUsed', 'modelCallsUsed']) {
    const context = JSON.parse(JSON.stringify(HANDOFF_EXAMPLES[0].records.DecisionContext[0]));
    context.candidates[0].proposal.budget[key] = 1;
    assert.throws(() => protocol.validateProtocol('DecisionContext', context), { code: 'invalid_semantics' });
  }
});
