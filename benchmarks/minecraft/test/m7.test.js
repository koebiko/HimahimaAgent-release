import test from 'node:test';
import assert from 'node:assert/strict';
import { ProgressWindow, survivalDecision } from '../../../cairn-fork/src/competition/m7.js';
import { fixtureSpec } from '../src/fixtures.js';
import { getTask } from '../src/tasks.js';
import { evaluate } from '../src/evaluator.js';
import { signalEvent } from '../src/scene-admin.js';

test('nearby enemy alone does not cancel combat; hunger and critical health differ', () => {
  const s = { ready: true, alive: true, health: 20, food: 20, nearest_hostile: { dist: 3 } };
  assert.equal(survivalDecision(s, { items: [] }, { combat: true }), null);
  assert.equal(survivalDecision({ ...s, health: 3 }, { items: [] }, { combat: true }).kind, 'halt');
  assert.equal(survivalDecision({ ...s, food: 10, nearest_hostile: null },
    { items: [{ name: 'bread', count: 1 }] }, { combat: true }).kind, 'consume');
});

test('repeated reach errors are blocked only while the failed state is unchanged', () => {
  const p = new ProgressWindow();
  const action = { route: 'dig', args: { pos: [75, 90, 24] } };
  for (let i = 0; i < 2; i++) assert.equal(p.record(action, 'same', { error: 'out_of_reach' }), null);
  assert.equal(p.record(action, 'same', { error: 'out_of_reach' }).stalled, true);
  assert.equal(p.inspect(action, 'same').stalled, true);
  assert.equal(p.inspect(action, 'closer'), null);
  const waiting = new ProgressWindow();
  for (let i = 0; i < 6; i++) assert.equal(waiting.record({ route: 'window/act', args: {} }, 'same', {}), null);
});

test('three skeletons require three distinct player-kill signals', () => {
  const task = getTask('15_three_skeletons');
  const spec = fixtureSpec(task, 'default');
  assert.equal(spec.signals.length, 3);
  assert.equal(spec.activateCommands.length, 3);
  const evidence = [0, 1, 2].map(i => ({ ...signalEvent(task.id, `killed_${i}`), runId: 'r', atMs: i }));
  const state = { ready: true, alive: true, health: 20, counts: {}, evidence };
  assert.equal(evaluate(task, state, { runId: 'r' }).outcome, 'success');
  assert.notEqual(evaluate(task, { ...state, evidence: [evidence[0], evidence[0], evidence[0]] }, { runId: 'r' }).outcome, 'success');
});
