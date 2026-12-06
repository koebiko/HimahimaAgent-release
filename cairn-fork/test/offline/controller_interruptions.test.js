import assert from 'node:assert/strict';
import test from 'node:test';

const load = () => import('../../src/competition/task-engine/async-controller.js');

test('handoff aborts carry a structured error the loop can classify', async () => {
  const { interruptionError, interruptionDisposition } = await load();
  const aborted = interruptionError('water');
  assert.ok(aborted instanceof Error);
  assert.equal(aborted.code, 'interrupted');
  assert.equal(aborted.cause, 'water');
  assert.equal(interruptionDisposition({ handoff: true, code: 'water' }), 'retry');
  assert.equal(interruptionDisposition({ code: 'interrupted' }), 'retry');
  assert.equal(interruptionDisposition({ code: 'operation_aborted' }), 'retry');
  assert.equal(interruptionDisposition({ aborted: true, handoff: true }), 'stop');
  assert.equal(interruptionDisposition({ finished: true, handoff: true }), 'stop');
  assert.equal(interruptionDisposition({ code: 'deadline' }), 'fatal');
  assert.equal(interruptionDisposition({ code: 'unknown_error' }), 'fatal');
});

test('an empty biome is rendered as unknown instead of an empty planner field', async () => {
  const { worldBiomeLabel } = await load();
  assert.equal(worldBiomeLabel(''), 'unknown biome');
  assert.equal(worldBiomeLabel(undefined), 'unknown biome');
  assert.equal(worldBiomeLabel('minecraft:plains'), 'minecraft:plains');
});

test('guard keeps a 900ms emergency probe and hands off an in-wall hurt within 1.5s', async () => {
  const { runAsyncAchievementController } = await load();
  const started = Date.now();
  const abort = new AbortController();
  let eventCalls = 0;
  let handoffAt = null;
  const status = { alive: true, ready: true, busy: null, pos: [0.5, 64, 0.5], dimension: 'overworld',
    on_ground: true, in_water: false, health: 20, food: 20, time_of_day: 13000 };
  const timeouts = { status: [], events: [], getEntities: [] };
  const client = { async call(route, body, { timeoutMs = 5000 } = {}) {
    if (route === 'status') { timeouts.status.push(timeoutMs); return { ...status }; }
    if (route === 'inventory') return { items: [] };
    if (route === 'events') {
      timeouts.events.push(timeoutMs);
      eventCalls++;
      return { events: eventCalls >= 2 ? [{ type: 'hurt', source: 'in_wall', t: 1 }] : [], last_seq: eventCalls };
    }
    if (route === 'get_entities') {
      timeouts.getEntities.push(timeoutMs);
      if (body?.radius === 28) {
        await new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('request_timeout'),
          { code: 'request_timeout' })), timeoutMs));
      }
      return { entities: [] };
    }
    if (route === 'get_block') return { name: 'air' };
    if (route === 'find_blocks') return { blocks: [] };
    if (['stop', 'posture', 'chat'].includes(route)) return {};
    if (route === 'control' || route === 'move_to') {
      throw Object.assign(new Error('path_not_found'), { code: 'path_not_found' });
    }
    return {};
  } };
  await runAsyncAchievementController({
    client,
    task: { target: { item: 'oak_log', quantity: 1 }, goal: {} },
    scope: { worldId: 'guard-fast-timeout', sessionId: 'player' },
    signal: abort.signal,
    budget: { deadlineAt: Date.now() + 4000 },
    trace(event, data) {
      if (event === 'threat_detected' && data?.reason === 'in_wall') {
        handoffAt = Date.now();
        abort.abort();
      }
    },
  });
  assert.ok(handoffAt, 'expected an in_wall handoff');
  assert.ok(handoffAt - started < 1500, `in_wall handoff took ${handoffAt - started}ms`);
  assert.ok(timeouts.getEntities.includes(900), `guard get_entities timeouts: ${timeouts.getEntities}`);
  assert.ok(timeouts.status.includes(1000), `guard status timeouts: ${timeouts.status}`);
  assert.ok(timeouts.events.includes(1000), `guard events timeouts: ${timeouts.events}`);
});