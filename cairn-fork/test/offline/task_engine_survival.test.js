import test from 'node:test';
import assert from 'node:assert/strict';
import { recoverFromSubmersion } from '../../src/competition/survival-recovery.js';

test('submerged survival suspends ordinary action, swims up, and waits for oxygen recovery', async () => {
  const calls = [];
  const statuses = [
    { submerged: true, in_water: true, oxygen: 8, pos: [0, 60, 0] },
    { submerged: false, in_water: false, oxygen: 8, pos: [0, 62, 0] },
    { submerged: false, in_water: false, oxygen: 9, pos: [0, 62, 0] },
  ];
  const client = {
    async snapshot() { return statuses[0]; },
    async call(route, body) {
      calls.push([route, body]);
      if (route === 'status') return calls.filter(([name]) => name === 'status').length === 1 ? statuses[0] : statuses.shift();
      return {};
    },
  };
  const result = await recoverFromSubmersion(client, { maxChecks: 4, pollMs: 0 });
  assert.equal(result.recovered, true);
  assert.equal(calls.filter(([route]) => route === 'move').length, 3);
  assert.ok(calls.filter(([route]) => route === 'move').every(([, body]) => body.jump === true && body.ms === 500));
  assert.equal(calls.at(-1)[0], 'status');
});

test('low oxygen without submerged flag still triggers ascent', async () => {
  const calls = [];
  const client = {
    async snapshot() { return { submerged: false, in_water: true, oxygen: 8, pos: [1, 50, 1] }; },
    async call(route, body) {
      calls.push([route, body]);
      return route === 'status' ? calls.filter(([name]) => name === 'status').length === 1
        ? { submerged: false, in_water: true, oxygen: 8, pos: [1, 50, 1] }
        : { submerged: false, in_water: false, oxygen: 9, pos: [1, 52, 1] } : {};
    },
  };
  await recoverFromSubmersion(client, { maxChecks: 2, pollMs: 0 });
  assert.ok(calls.some(([route, body]) => route === 'move' && body.jump === true));
});

test('task runtime preempts low oxygen so the active action stops before recovery', async () => {
  const { taskEngineShouldPreempt } = await import('../../src/competition/runtime.js');
  assert.equal(taskEngineShouldPreempt({ ready: true, alive: true, health: 20, in_water: true, oxygen: 8, pos: [0, 60, 0] }, { taskEngine: true }), true);
  assert.equal(taskEngineShouldPreempt({ ready: true, alive: true, health: 20, in_water: true, submerged: true, oxygen: 20, pos: [0, 60, 0] }, { taskEngine: true }), true);
  assert.equal(taskEngineShouldPreempt({ ready: true, alive: true, health: 20, in_water: true, submerged: false, pos: [0, 60, 0] }, { taskEngine: true }), false);
  assert.equal(taskEngineShouldPreempt({ ready: true, alive: true, health: 20, in_water: true, oxygen: 8, pos: [0, 60, 0] }, { taskEngine: false }), true);
});

test('survival recovery accepts a dry head and recovered oxygen while feet remain in water', async () => {
  const calls = [];
  const statuses = [
    { in_water: true, submerged: true, oxygen: 20, pos: [0, 64, 0] },
    { in_water: true, submerged: false, oxygen: 12, pos: [0, 65, 0] },
  ];
  const client = { async snapshot() { return {}; }, async call(route, body) {
    calls.push([route, body]); return route === 'status' ? statuses.shift() : {};
  } };
  const result = await recoverFromSubmersion(client, { maxChecks: 2, pollMs: 0 });
  assert.equal(result.recovered, true);
  assert.equal(result.status.in_water, true);
  assert.equal(calls.filter(([route]) => route === 'move').length, 1);
});

test('missing oxygen is unknown and dry status reports the out-of-water condition', async () => {
  const client = { async snapshot() { return {}; }, async call(route) {
    return route === 'status' ? { in_water: false, submerged: false, pos: [0, 64, 0] } : {};
  } };
  const result = await recoverFromSubmersion(client, { pollMs: 0 });
  assert.equal(result.recovered, true);
  assert.equal(result.oxygen, 'unknown');
  assert.equal(result.warning, 'oxygen_unknown');
  assert.equal(result.condition, 'out_of_water');
});

test('survival recovery reads raw status instead of treating snapshot position as status', async () => {
  const calls = [];
  const client = {
    async snapshot() { return { position: { x: 1, y: 50, z: 1 }, http: { oxygen: 8 } }; },
    async call(route, body) {
      calls.push([route, body]);
      if (route === 'status') return { in_water: true, submerged: true, oxygen: 8, pos: [1, 50, 1] };
      return {};
    },
  };
  const result = await recoverFromSubmersion(client, { maxChecks: 1, pollMs: 0 });
  assert.equal(result.recovered, false);
  assert.deepEqual(calls[0], ['status', undefined]);
  assert.ok(calls.some(([route, body]) => route === 'move' && body.jump === true));
});
