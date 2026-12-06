import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, expand, observe, intent, node, fact, scope, wrap } from './task_engine_runtime.test.js';

const reservation = (id, ownerNodeId, factId, quantity, extra = {}) => wrap({ id, ownerNodeId, factId,
  quantity, status: 'active', operationId: null, ...extra });
const query = (runtime, ownerNodeId = 'first', extra = {}) => runtime.query(wrap({ id: 'query', scope,
  factRevision: runtime.snapshot().run.factRevision, ownerNodeId, subjects: ['iron_ore'],
  kinds: ['inventory', 'in_process', 'event'], eventTypes: [], includeStale: true, subtractOtherReservations: true, ...extra }));

test('M3 prevents double reservations and treats unknown/stale quantities as unknown', context => {
  const { open } = fixture(context);
  const runtime = open();
  expand(runtime, [node('first'), node('second')]);
  observe(runtime, [fact('ore', 'iron_ore', 4, 0)]);
  runtime.reserve([reservation('reserve:first', 'first', 'ore', 3)]);
  assert.equal(query(runtime, 'second').facts[0].availableQuantity, 1);
  assert.equal(query(runtime, 'first').facts[0].availableQuantity, 4);
  const before = runtime.snapshot();
  assert.throws(() => runtime.reserve([reservation('reserve:second', 'second', 'ore', 2)]), /insufficient/);
  assert.deepEqual(runtime.snapshot(), before);
  observe(runtime, [fact('ore', 'iron_ore', null, 0, { knowledge: 'unknown' })]);
  assert.equal(query(runtime).facts[0].availableQuantity, null);
  assert.throws(() => runtime.reserve([reservation('reserve:second', 'second', 'ore', 1)]), /unknown/);
});

test('M3 atomically converts reserved inputs into furnace WIP and releases them after processing', context => {
  const { open } = fixture(context);
  const runtime = open();
  expand(runtime, [node('first')]);
  observe(runtime, [fact('ore', 'iron_ore', 4, 0)]);
  runtime.reserve([reservation('reserve:first', 'first', 'ore', 4)]);
  runtime.begin(intent(runtime, 'first'));
  const sequence = runtime.snapshot().run.eventSequence + 1;
  const location = { dimension: 'minecraft:overworld', coordinates: [1, 64, 2] };
  const processing = fact('furnace-input', 'iron_ore', 4, sequence, { kind: 'in_process', ownerId: 'first',
    facilityBindingId: 'furnace:1', operationId: 'operation:1', location });
  observe(runtime, [fact('ore', 'iron_ore', 0, sequence), processing,
    fact('furnace', 'blast_furnace', null, sequence, { kind: 'facility', location, facilityBindingId: 'furnace:1' })],
  { reservations: [reservation('reserve:first', 'first', 'furnace-input', 4,
    { status: 'converted', operationId: 'operation:1' })] });
  const entries = query(runtime).facts;
  assert.equal(entries.find(entry => entry.id === 'ore').quantity, 0);
  assert.equal(entries.find(entry => entry.id === 'furnace-input').quantity, 4);
  assert.equal(query(runtime, 'other').facts.find(entry => entry.id === 'furnace-input').availableQuantity, 0);
  observe(runtime, [fact('furnace-input', 'iron_ore', 0, 0, { ...processing, quantity: 0 }),
    fact('ingots', 'iron_ingot', 4, 0), fact('smelt-event', 'iron_ingot', 4, 0,
      { kind: 'event', eventType: 'smelt_output_taken', facilityBindingId: 'furnace:1', operationId: 'operation:1', location })],
  { reservations: [reservation('reserve:first', 'first', 'furnace-input', 4,
    { status: 'released', operationId: 'operation:1' })] });
  observe(runtime, [fact('ingots', 'iron_ingot', 0, 0)]);
  assert.equal(query(runtime, 'first', { subjects: ['iron_ingot'], kinds: ['event'] }).facts[0].quantity, 4);
});

test('M3 rejects duplicate stock, unproven transfers and mutable historical events', context => {
  const { open } = fixture(context);
  const runtime = open();
  expand(runtime, [node('first')]);
  observe(runtime, [fact('ore', 'iron_ore', 4, 0), fact('history', 'iron_ore', 1, 0, { kind: 'event', eventType: 'collected' })]);
  assert.throws(() => observe(runtime, [fact('duplicate', 'iron_ore', 4, 0)]), /duplicate_stock/);
  assert.throws(() => observe(runtime, [fact('history', 'iron_ore', 9, 0, { kind: 'event', eventType: 'collected' })]), /immutable_event/);
  runtime.reserve([reservation('reserve:first', 'first', 'ore', 4)]);
  assert.throws(() => runtime.reserve([reservation('reserve:first', 'first', 'ore', 4,
    { status: 'converted', operationId: 'operation:missing' })]), /conversion/);
});

test('M3 does not count identical production evidence under multiple event IDs', context => {
  const { open } = fixture(context);
  const runtime = open();
  expand(runtime, [node('first')]);
  assert.throws(() => observe(runtime, [fact('history:1', 'iron_ore', 1, 0, { kind: 'event', eventType: 'collected' }),
    fact('history:2', 'iron_ore', 1, 0, { kind: 'event', eventType: 'collected' })]), /duplicate_event/);
});

test('M3 blocks owners whose reservations lost backing and never equates stale stock with zero', context => {
  let clock = 1000;
  const { open } = fixture(context);
  const runtime = open({ now: () => clock });
  expand(runtime, [node('first')]);
  observe(runtime, [fact('ore', 'iron_ore', 4, 0, { expiresAt: 1100 })]);
  runtime.reserve([reservation('reserve:first', 'first', 'ore', 4)]);
  clock = 1200;
  assert.equal(query(runtime).facts[0].knowledge, 'stale');
  assert.equal(query(runtime).facts[0].availableQuantity, null);
  assert.throws(() => runtime.begin({ ...intent(runtime, 'first'), requestedAt: clock }), /reservation/);
  observe(runtime, [fact('ore', 'iron_ore', 1, 0, { observedAt: clock })]);
  assert.throws(() => runtime.begin({ ...intent(runtime, 'first'), requestedAt: clock }), /reservation/);
});

test('M3 keeps facility bindings immutable and exposes current invalidation', context => {
  const { open } = fixture(context);
  const runtime = open();
  const location = { dimension: 'minecraft:overworld', coordinates: [1, 64, 2] };
  observe(runtime, [fact('furnace', 'blast_furnace', null, 0,
    { kind: 'facility', facilityBindingId: 'binding:1', location })]);
  assert.throws(() => observe(runtime, [fact('other-furnace', 'blast_furnace', null, 0,
    { kind: 'facility', facilityBindingId: 'binding:1', location: { ...location, coordinates: [2, 64, 2] } })]), /binding/);
});

test('M3 isolates an unbacked reservation from an independent ready node', context => {
  const { open } = fixture(context);
  const runtime = open();
  expand(runtime, [node('first'), node('independent')]);
  observe(runtime, [fact('ore', 'iron_ore', 4, 0)]);
  runtime.reserve([reservation('reserve:first', 'first', 'ore', 4)]);
  observe(runtime, [fact('ore', 'iron_ore', 0, 0)]);
  assert.throws(() => runtime.begin(intent(runtime, 'first')), /reservation_unbacked/);
  assert.deepEqual(runtime.progress().readyNodeIds, ['independent']);
  runtime.begin(intent(runtime, 'independent'));
});

test('M3 cannot spend one inventory decrease twice in a batch conversion', context => {
  const { open } = fixture(context);
  const runtime = open();
  expand(runtime, [node('first')]);
  observe(runtime, [fact('ore', 'iron_ore', 8, 0)]);
  runtime.reserve([reservation('reserve:1', 'first', 'ore', 4), reservation('reserve:2', 'first', 'ore', 4)]);
  runtime.begin(intent(runtime, 'first'));
  const before = runtime.snapshot();
  const location = { dimension: 'minecraft:overworld', coordinates: [1, 64, 2] };
  assert.throws(() => observe(runtime, [fact('ore', 'iron_ore', 4, 0), fact('wip', 'iron_ore', 8, 0,
    { kind: 'in_process', location, facilityBindingId: 'furnace:1', ownerId: 'first', operationId: 'operation:1' })],
  { reservations: ['reserve:1', 'reserve:2'].map(id => reservation(id, 'first', 'wip', 4,
    { status: 'converted', operationId: 'operation:1' })) }), /conversion/);
  assert.deepEqual(runtime.snapshot(), before);
});
