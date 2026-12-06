import test from 'node:test';
import assert from 'node:assert/strict';
import { subject, records, method, operation, receipt } from './helpers.js';
import { validateProtocol } from '../../../src/competition/task-engine/protocol/index.js';
import { loadRecipeData } from '../../../src/competition/task-engine/recipe-data.js';
import { allocateSmeltingInputs } from '../../../src/competition/task-engine/catalog.js';

test('M6 existing production recipe data has independent quantity oracles', () => {
  const loaded = loadRecipeData({ supportedItems: ['oak_log', 'oak_planks', 'stick', 'iron_ingot', 'iron_pickaxe'] });
  const planks = loaded.recipesByProduct.oak_planks.find(entry => entry.status === 'ready');
  assert.deepEqual(planks.inputs, { oak_log: 1 }); assert.equal(planks.outputCount, 4);
  const pick = loaded.recipesByProduct.iron_pickaxe.find(entry => entry.status === 'ready');
  assert.deepEqual(pick.inputs, { iron_ingot: 3, stick: 2 }); assert.equal(pick.outputCount, 1);
  for (const count of [1, 8, 9]) {
    const result = allocateSmeltingInputs('iron_ingot', count, { raw_iron: 2, iron_ore: 3 });
    const units = Object.values(result.inputRequirements).reduce((a, b) => a + b, 0);
    assert.equal(units, count); assert.equal(result.gather?.count ?? 0, Math.max(0, count - 5));
  }
});

test('M6 recipe provider failure has no handwritten fallback; data version and digest are recorded', () => {
  assert.throws(() => loadRecipeData({ supportedItems: ['oak_planks'], dataFactory: () => { throw new Error('provider absent'); } }),
    { code: 'recipe_data_unavailable' });
  const loaded = loadRecipeData({ supportedItems: ['oak_log', 'oak_planks'] });
  assert.equal(loaded.metadata.provider, 'minecraft-data'); assert.equal(loaded.metadata.returnedGameVersion, '1.21.11');
  assert.ok(loaded.metadata.packageVersion); assert.match(loaded.metadata.recipeDigest, /^[a-f0-9]{64}$/);
});

test('M6 complete executable registry acceptance', { timeout: 10000 }, async t => {
  const create = await subject('M6', '../../../src/competition/task-engine/registry/index.js', 'createMethodRegistry');
  const build = () => {
    const registry = create(), executed = [];
    const cap = { ...records().CapabilitySpec[0], id: 'fixture:craft' };
    registry.registerCapability(cap);
    registry.registerSkill({ id: 'fixture:craft', execute: async input => {
      executed.push(input); return receipt(input.intent);
    } });
    return { registry, executed };
  };
  const request = changes => ({ target: { item: 'fixture_planks', quantity: 5, mode: 'total' },
    inventory: { fixture_log: 2 }, otherReservations: {}, inProcess: {}, facilities: [], sourceConstraints: [],
    maxDependencyDepth: 8, ...changes });
  const stepFor = (plan, id) => {
    assert.equal(plan.status, 'ready', plan.reason);
    const step = plan.steps.find(entry => entry.methodId === id); assert.ok(step, `missing selected method ${id}`);
    return step;
  };

  await t.test('M6-C01: newly registered outputs work without modifying old item whitelists', async () => {
    for (const item of ['fixture_planks', 'acceptance_planks_b', 'renamed_output_c']) {
      const { registry, executed } = build(), spec = method(item); registry.registerMethod(spec);
      const plan = await registry.resolve(request({ target: { item, quantity: 5, mode: 'total' } }));
      const step = stepFor(plan, spec.id);
      assert.equal(step.executions, 2); assert.deepEqual(step.inputs, [{ item: 'fixture_log', quantity: 2, consumed: true }]);
      assert.deepEqual(step.outputs, [{ item, quantity: 8 }]); assert.equal(executed.length, 0, 'planning is pure');
    }
  });

  await t.test('M6-C02: metadata alone, missing skills, missing capabilities and declared content fail closed', async () => {
    for (const variant of ['skill', 'capability', 'declared', 'unreviewed']) {
      const { registry, executed } = build(), spec = method();
      if (variant === 'skill') spec.skillId = 'not-registered';
      if (variant === 'capability') spec.requiredCapabilities = ['not-registered'];
      if (['declared', 'unreviewed'].includes(variant)) spec.contentStatus = variant;
      registry.registerMethod(spec);
      const result = await registry.resolve(request());
      assert.equal(result.status, 'unsupported', variant); assert.equal(executed.length, 0);
    }
  });

  await t.test('M6-C03: immutable registration, duplicate rejection and invalid data cannot mutate registry', async () => {
    const { registry } = build(), spec = method(); registry.registerMethod(spec);
    spec.outputs[0].quantity = 999;
    assert.throws(() => registry.registerMethod(method()), /duplicate/i);
    for (const quantity of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      const invalid = method(`invalid_${String(quantity).replaceAll(/[^a-z0-9]/gi, '_')}`);
      invalid.outputPerExecution = quantity;
      assert.throws(() => registry.registerMethod(invalid));
    }
    assert.equal(stepFor(await registry.resolve(request()), method().id).outputs[0].quantity, 8);
  });

  await t.test('M6-C04: total and incremental targets have distinct arithmetic, including surplus', async () => {
    for (const [mode, held, amount, expectedExecutions] of [
      ['total', 2, 5, 1], ['incremental', 2, 5, 2], ['total', 5, 5, 0], ['total', 0, 9, 3],
    ]) {
      const { registry } = build(); registry.registerMethod(method());
      const result = await registry.resolve(request({ target: { item: 'fixture_planks', quantity: amount, mode },
        inventory: { fixture_planks: held, fixture_log: 10 } }));
      if (!expectedExecutions) { assert.equal(result.status, 'satisfied'); assert.deepEqual(result.steps, []); }
      else assert.equal(stepFor(result, method().id).executions, expectedExecutions);
    }
  });

  await t.test('M6-C05: other reservations and owned in-process output are not free inventory twice', async () => {
    const { registry } = build(); registry.registerMethod(method());
    const blocked = await registry.resolve(request({ inventory: { fixture_log: 2 }, otherReservations: { fixture_log: 2 } }));
    assert.equal(blocked.status, 'blocked');
    const waiting = await registry.resolve(request({ inProcess: { fixture_planks: 8 } }));
    assert.equal(waiting.status, 'waiting'); assert.deepEqual(waiting.steps, []);
  });

  await t.test('M6-C06: chooses a feasible alternative rather than blindly using first registration', async () => {
    for (const reversed of [false, true]) {
      const { registry } = build(), unavailable = method(), available = method();
      unavailable.id = 'method:unavailable'; unavailable.inputs[0].item = 'missing_material';
      available.id = 'method:available';
      for (const entry of reversed ? [available, unavailable] : [unavailable, available]) registry.registerMethod(entry);
      const plan = await registry.resolve(request());
      assert.equal(stepFor(plan, available.id).executions, 2);
      assert.ok(!plan.steps.some(step => step.methodId === unavailable.id));
    }
  });

  await t.test('M6-C07: active dependency cycles terminate; the same resource is reusable in another branch', async () => {
    const { registry } = build(), a = method('cycle_a'), b = method('cycle_b');
    a.inputs = [{ item: 'cycle_b', quantity: 1, consumed: true }];
    b.inputs = [{ item: 'cycle_a', quantity: 1, consumed: true }];
    registry.registerMethod(a); registry.registerMethod(b);
    const cycle = await registry.resolve(request({ target: { item: 'cycle_a', quantity: 1, mode: 'total' }, inventory: {} }));
    assert.ok(['blocked', 'unsupported'].includes(cycle.status)); assert.match(cycle.reason, /cycle|dependency/i);
    const { registry: second } = build(), left = method('left'), right = method('right'), root = method('root');
    for (const entry of [left, right]) { entry.inputs = [{ item: 'fixture_log', quantity: 1, consumed: true }]; entry.outputPerExecution = 1; entry.outputs[0].quantity = 1; }
    root.inputs = [{ item: 'left', quantity: 1, consumed: true }, { item: 'right', quantity: 1, consumed: true }];
    root.outputPerExecution = 1; root.outputs[0].quantity = 1;
    for (const entry of [left, right, root]) second.registerMethod(entry);
    const plan = await second.resolve(request({ target: { item: 'root', quantity: 1, mode: 'total' } }));
    assert.equal(plan.status, 'ready'); assert.equal(plan.steps.filter(step => [left.id, right.id].includes(step.methodId)).length, 2);
  });

  await t.test('M6-C08: nonconsuming prerequisites are required but not multiplied into consumption', async () => {
    const { registry } = build(), spec = method();
    spec.inputs.push({ item: 'fixture_tool', quantity: 1, consumed: false }); registry.registerMethod(spec);
    assert.equal((await registry.resolve(request())).status, 'blocked');
    const step = stepFor(await registry.resolve(request({ inventory: { fixture_log: 2, fixture_tool: 1 } })), spec.id);
    assert.deepEqual(step.inputs.find(entry => entry.item === 'fixture_tool'), { item: 'fixture_tool', quantity: 1, consumed: false });
  });

  await t.test('M6-C09: source-bound methods cannot use wrong facility or unverified bindings', async () => {
    const { registry } = build(), spec = method();
    const source = { facilityType: 'blast_furnace', bindingId: 'source:required', sameFacility: true, scope: 'run' };
    spec.sourceConstraints = [source]; registry.registerMethod(spec);
    for (const facility of [{ type: 'furnace', bindingId: source.bindingId, verified: true },
      { type: 'blast_furnace', bindingId: 'source:other', verified: true },
      { type: 'blast_furnace', bindingId: source.bindingId, verified: false }]) {
      assert.equal((await registry.resolve(request({ facilities: [facility], sourceConstraints: [source] }))).status, 'blocked');
    }
    assert.equal((await registry.resolve(request({ facilities: [{ type: 'blast_furnace', bindingId: source.bindingId, verified: true }],
      sourceConstraints: [source] }))).status, 'ready');
  });

  await t.test('M6-C10: executable binding dispatches normalized quantity, propagates controls and validates receipts', async () => {
    const { registry, executed } = build(), spec = method(); registry.registerMethod(spec);
    const intent = operation(), controller = new AbortController(); intent.methodId = spec.id;
    const input = { methodId: spec.id, executions: 2, intent, deadlineAt: 120000, signal: controller.signal };
    const result = await registry.dispatch(input);
    assert.equal(executed.length, 1); assert.equal(executed[0].executions, 2);
    assert.equal(executed[0].signal, controller.signal); assert.equal(executed[0].deadlineAt, 120000);
    assert.deepEqual(validateProtocol('ExecutionReceipt', result), result);
    assert.equal(result.operationId, intent.id);
    const bad = create(); bad.registerCapability({ ...records().CapabilitySpec[0], id: 'fixture:craft' });
    bad.registerSkill({ id: 'fixture:craft', execute: async () => ({ ok: true }) }); bad.registerMethod(method());
    await assert.rejects(async () => bad.dispatch(input), /receipt|schema|contract/i);
  });

  await t.test('M6-C11: stage capability checks are transitive through selected methods and skill bindings', async () => {
    const { registry } = build(), spec = method(); spec.requiredCapabilities = ['missing:backend']; registry.registerMethod(spec);
    const stage = records().StageSpec[0]; stage.methodIds = [spec.id]; stage.requiredCapabilities = ['fixture:craft'];
    registry.registerStage(stage);
    const result = await registry.checkSupport({ stageId: stage.id, methodId: spec.id });
    assert.equal(result.status, 'unsupported');
    assert.ok(result.missingCapabilities.includes('missing:backend'));
  });

  await t.test('M6-C12: invalid targets and overflow never dispatch or manufacture a free plan', async () => {
    const { registry, executed } = build(); registry.registerMethod(method());
    for (const quantity of [0, -1, 1.1, NaN, Infinity, Number.MAX_SAFE_INTEGER]) {
      await assert.rejects(async () => registry.resolve(request({ target: { item: 'fixture_planks', quantity, mode: 'total' } })));
    }
    assert.equal(executed.length, 0);
  });

  await t.test('M6-C13: skill quantity semantics are adapted from executions, not blindly forwarded', async () => {
    for (const [semantics, quantity] of [['executions', 2], ['output_delta', 8], ['inventory_target', 10]]) {
      const { registry, executed } = build(), spec = method(); spec.quantitySemantics = semantics;
      registry.registerMethod(spec); const intent = operation(); intent.methodId = spec.id;
      await registry.dispatch({ methodId: spec.id, executions: 2, inventory: { fixture_planks: 2 },
        intent, deadlineAt: 120000, signal: new AbortController().signal });
      assert.equal(executed[0].quantity, quantity, semantics); assert.equal(executed[0].executions, 2);
    }
  });
});
