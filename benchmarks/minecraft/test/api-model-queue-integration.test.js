import test from 'node:test';
import assert from 'node:assert/strict';
import { runApiAgent } from '../src/api-agent.js';

test('api-model acquires before observing and releases before executing actions', async () => {
  const events = [];
  let held = false, world = 'old';
  const client = { async call(route) {
    events.push(route);
    if (route === 'look') { assert.equal(held, false); return {}; }
    assert.equal(held, true);
    return { world };
  } };
  const result = await runApiAgent({ client, goal: 'look', signal: new AbortController().signal,
    maxModelCalls: 1, budgetMs: 10000,
    acquireModel: async ({ signal }) => {
      assert.ok(signal);
      events.push('acquire'); world = 'fresh'; held = true;
      return async () => { held = false; events.push('release'); };
    }, complete: async messages => {
      assert.equal(held, true);
      assert.equal(JSON.parse(messages[1].content).status.world, 'fresh');
      events.push('complete');
      return '{"route":"look","args":{"x":0,"y":64,"z":0}}';
    } });
  assert.equal(result.steps.length, 1);
  assert.deepEqual(events, ['acquire', 'status', 'inventory', 'get_entities', 'find_blocks', 'complete', 'release', 'look']);
});

test('api-model releases on observation/model errors and cancellation while waiting never observes', async () => {
  for (const failsAt of ['observe', 'complete', 'wait']) {
    let released = 0, observed = 0;
    const controller = new AbortController();
    const pending = runApiAgent({ client: { async call() { observed++; if (failsAt === 'observe') throw new Error('observe'); return {}; } },
      goal: 'test', signal: controller.signal, maxModelCalls: 1, budgetMs: 10000,
      acquireModel: async ({ signal }) => {
        if (failsAt === 'wait') return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('wait')), { once: true }));
        return async () => { released++; };
      }, complete: async () => { throw new Error('complete'); } });
    if (failsAt === 'wait') controller.abort();
    await assert.rejects(pending, new RegExp(failsAt));
    assert.equal(released, failsAt === 'wait' ? 0 : 1);
    if (failsAt === 'wait') assert.equal(observed, 0);
  }
});
