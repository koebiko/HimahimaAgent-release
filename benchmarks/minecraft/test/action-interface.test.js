import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyDecision, executeDecision } from '../src/action-interface.js';
import { runApiAgent } from '../src/api-agent.js';

test('observations are shared; execution permissions and runtime skills cannot leak', () => {
  for (const mode of ['raw', 'skills', 'mixed']) {
    assert.equal(classifyDecision({ route: 'get_block', args: { pos: [1, 2, 3] } }, mode).kind, 'observation');
    assert.equal(classifyDecision({ kind: 'observation', route: 'dig', args: { pos: [1, 2, 3] } }, mode), null);
    assert.equal(classifyDecision({ skill: 'logout', params: {} }, mode), null);
    assert.equal(classifyDecision({ skill: 'observe', params: {} }, mode), null);
  }
  const raw = { route: 'dig', args: { pos: [1, 2, 3] } };
  const high = { skill: 'collect', params: { block: 'oak_log', count: 1 } };
  assert.equal(classifyDecision(raw, 'skills'), null);
  assert.equal(classifyDecision(high, 'raw'), null);
  assert.equal(classifyDecision(raw, 'mixed').kind, 'raw');
  assert.equal(classifyDecision(high, 'mixed').kind, 'skill');
  assert.equal(classifyDecision({ kind: 'observation', route: 'window/view', args: {} }, 'skills'), null);
});

test('skill dispatch executes one validated call without the original planner', async () => {
  const selected = classifyDecision({ skill: 'collect', params: { block: 'oak_log', count: 1 } }, 'skills');
  const result = await executeDecision({}, selected, { remainingMs: 60000, state: {},
    runSkill: async (_client, plan, options) => {
      assert.deepEqual(plan, [{ skill: 'collect', params: { block: 'oak_log', count: 1 } }]);
      assert.equal(options.reactive, false);
      assert.equal(options.apiTimeoutMs, 30000);
      return { ok: true, steps: [], finalSnapshot: { privateToExecutor: true } };
    } });
  assert.equal(result.finalSnapshot, undefined);
});

test('all three interfaces use the same initial observation and single-decision loop', async () => {
  const observed = [];
  for (const mode of ['raw', 'skills', 'mixed']) {
    const calls = [];
    const client = { call: async route => { calls.push(route); return { fixed: route }; } };
    const result = await runApiAgent({ client, actionInterface: mode, goal: 'same goal', signal: new AbortController().signal,
      budgetMs: 60000, maxModelCalls: 1, complete: async messages => {
        const input = JSON.parse(messages[1].content);
        delete input.remainingMs;
        observed.push(input);
        return '{"done":true}';
      } });
    assert.deepEqual(calls, ['status', 'inventory', 'get_entities', 'find_blocks']);
    assert.equal(result.reason, 'agent_declared_done');
  }
  assert.deepEqual(observed[0], observed[1]);
  assert.deepEqual(observed[1], observed[2]);
});

test('mining skill snapshots never reach model history, including nested and error paths', async () => {
  const snapshot = { position: { x: 1, y: 2, z: 3, dimension: 'overworld' }, inventory: [], equipment: {},
    nearbyBlocks: { stone: [{ pos: [1, 2, 4] }] }, activeEffects: [], hazardFlags: {}, http: { ready: true, busy: null } };
  const selected = classifyDecision({ skill: 'collect', params: { block: 'oak_log', count: 1 } }, 'skills');
  const ok = await executeDecision({}, selected, { remainingMs: 60000, state: {},
    runSkill: async () => ({ ok: true, finalSnapshot: snapshot, steps: [{ call: { skill: 'mine_with_progression' }, ok: true,
      state: { preparation: { steps: [{ action: 'mine', result: { minedCounts: { iron_ore: 1 }, state: snapshot } }] },
        finalResult: { stopReason: 'target_count_reached', state: snapshot }, state: snapshot } }] }) });
  assert.equal(ok.finalSnapshot, undefined);
  assert.equal(JSON.stringify(ok).includes('nearbyBlocks'), false);
  assert.equal(ok.steps[0].state.finalResult.stopReason, 'target_count_reached');
  assert.equal(ok.steps[0].state.preparation.steps[0].result.minedCounts.iron_ore, 1);
  await assert.rejects(executeDecision({}, selected, { remainingMs: 60000, state: {},
    runSkill: async () => ({ ok: false, reason: 'mining_incomplete',
      details: { stopReason: 'duration_elapsed', mineResult: { state: snapshot }, preparation: { steps: [{ result: { state: snapshot } }] } } }) }),
    error => {
      assert.equal(error.code, 'mining_incomplete');
      assert.equal(error.details.stopReason, 'duration_elapsed');
      assert.equal(JSON.stringify(error.details).includes('nearbyBlocks'), false);
      return true;
    });
});

test('a literal null model decision is rejected, not crashed', async () => {
  const client = { call: async route => ({ fixed: route }) };
  const result = await runApiAgent({ client, goal: 'g', signal: new AbortController().signal, budgetMs: 60000, maxModelCalls: 1,
    complete: async () => 'null' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'model_call_limit');
  assert.deepEqual(result.steps, [{ error: 'invalid_public_api_call' }]);
});
