import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatNarrator, narrateEvent } from '../src/chat-narrator.js';

const flush = () => new Promise(resolve => setImmediate(resolve));

function harness({ enabled = true, fail = null, signal } = {}) {
  let current = 0, nextId = 1;
  const timers = new Map(), sent = [], records = [];
  const narrator = createChatNarrator({
    enabled, signal, now: () => current, startedAt: 0,
    call: async (route, body) => {
      sent.push({ at: current, route, message: body.message });
      if (fail) throw Object.assign(new Error(fail), { code: fail });
      return { sent: true };
    },
    record: (type, data) => records.push({ type, ...data }),
    setTimeoutFn: (fn, ms) => { const handle = { id: nextId++, unref() {} }; timers.set(handle.id, { fn, at: current + ms }); return handle; },
    clearTimeoutFn: handle => { timers.delete(handle.id); },
  });
  const advance = async ms => {
    const target = current + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, entry]) => entry.at <= target).sort((left, right) => left[1].at - right[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      current = due[1].at;
      due[1].fn();
      await flush();
    }
    current = target;
    await flush();
  };
  return { narrator, sent, records, advance };
}

const collectPlan = { status: 'ready', tree: { item: 'iron_pickaxe', children: [{ kind: 'collect', item: 'oak_log', count: 1 }] } };

test('narrates plans, operations and results as short readable lines', () => {
  assert.equal(narrateEvent('task_resolution', collectPlan).text, '计划：采集 橡木原木');
  assert.equal(narrateEvent('task_resolution', { status: 'blocked', reason: 'all_sources_exhausted_or_excluded' }).text,
    '暂无路线：all_sources_exhausted_or_excluded');
  assert.equal(narrateEvent('task_operation', { intent: { methodId: 'resource:craft:abc' }, receipt: { status: 'success' } }).text,
    '执行：制作 成功');
  assert.equal(narrateEvent('operation_reconciled', { outcome: 'no_effect' }).text, '核对：无效果');
  assert.equal(narrateEvent('terrain_recovery', { recovered: true, method: 'dirt_stair' }).text, '地形：挖台阶');
  assert.equal(narrateEvent('survival_recovery', { recovered: false, reason: 'still_submerged' }).text, '生存：未脱险 (still_submerged)');
  assert.equal(narrateEvent('exploration_step', { destination: [48.2, 70, -96.7], reason: 'segment_completed' }).text,
    '探索：前往 48,-97 (segment_completed)');
  assert.equal(narrateEvent('controller_started', {}, { goalLabel: 'minecraft:iron_pickaxe' }).text, '开始任务：铁镐');
  assert.equal(narrateEvent('controller_result', { status: 'blocked', reason: 'no_progress' }).text, '结束：blocked (no_progress)');
  assert.equal(narrateEvent('decision_gate', { kind: 'stage_plan', outcome: 'suppressed' }), null);
  assert.equal(narrateEvent('client_request', { route: 'status' }), null);
});

test('sends at most one message per second and keeps the highest-priority pending line', async () => {
  const { narrator, sent, advance } = harness();
  narrator.observe('task_resolution', collectPlan);
  await flush();
  assert.equal(sent.length, 1);
  assert.match(sent[0].message, /^\[0s\] 计划：采集 橡木原木$/);

  narrator.observe('task_resolution', { status: 'ready', tree: { children: [{ kind: 'discover', item: 'furnace' }] } });
  narrator.observe('task_operation', { intent: { methodId: 'resource:collect:abc' }, receipt: { status: 'blocked', error: { code: 'collect_no_inventory_gain' } } });
  narrator.observe('controller_result', { status: 'blocked', reason: 'reconcile_required' });
  narrator.observe('task_resolution', collectPlan);
  await advance(600);
  assert.equal(sent.length, 1, 'nothing else may be sent inside the same second');
  await advance(600);
  assert.equal(sent.length, 2);
  assert.match(sent[1].message, /结束：blocked \(reconcile_required\)/);
  assert.ok(sent[1].at - sent[0].at >= 1000);
  await advance(5000);
  assert.equal(sent.length, 2, 'lower-priority duplicates are dropped, not queued');
  narrator.close();
});

test('chat failures are recorded and never propagate into the run', async () => {
  const { narrator, sent, records, advance } = harness({ fail: 'busy' });
  narrator.observe('controller_result', { status: 'blocked', reason: 'no_progress' });
  await advance(3000);
  assert.equal(sent.length, 1);
  assert.deepEqual(records.map(entry => [entry.type, entry.sent, entry.code]), [['chat_narration', false, 'busy']]);
  narrator.observe('controller_error', { code: 'reconciliation_evidence_unrelated' });
  await advance(3000);
  assert.equal(sent.length, 2);
  narrator.close();
});

test('messages stay within the API length limit and are never commands', async () => {
  const { narrator, sent, advance } = harness();
  narrator.observe('task_resolution', { status: 'blocked', reason: 'x'.repeat(400) });
  await advance(2000);
  assert.equal(sent.length, 1);
  assert.ok(sent[0].message.length <= 100);
  assert.ok(!sent[0].message.trimStart().startsWith('/'));
  narrator.close();
});

test('disabled or aborted narration never calls chat', async () => {
  const disabled = harness({ enabled: false });
  disabled.narrator.observe('controller_result', { status: 'blocked' });
  await disabled.advance(3000);
  assert.equal(disabled.sent.length, 0);

  const abort = new AbortController();
  const aborted = harness({ signal: abort.signal });
  aborted.narrator.observe('controller_result', { status: 'blocked' });
  await flush();
  assert.equal(aborted.sent.length, 1);
  abort.abort();
  aborted.narrator.observe('controller_error', { code: 'deadline' });
  await aborted.advance(3000);
  assert.equal(aborted.sent.length, 1);
  aborted.narrator.close();
});
