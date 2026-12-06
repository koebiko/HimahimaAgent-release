import test from 'node:test';
import assert from 'node:assert/strict';
import { createTaskEngineModelSession, validateModelBilling, createLocalCostGuard } from '../src/task-engine-model.js';

test('model session exposes queue acquisition and instruments the broker-wrapped provider', async () => {
  const records = [];
  let wrapped = false, forwarded = false;
  const acquire = async () => async () => {};
  const modelQueue = { acquire, wrapProvider(provider, options) {
    assert.equal(options.baseUrl, 'http://localhost:8000/v1');
    assert.equal(options.apiKey, 'local-task-engine');
    wrapped = true;
    return { chat: { completions: { async create(body) {
      forwarded = true;
      return { choices: [{ message: { content: 'queued' } }] };
    } } } };
  } };
  const session = await createTaskEngineModelSession({ maxModelCalls: 1, modelBilling: 'local', modelQueue,
    record: (type, data) => records.push({ type, ...data }),
    loadDependencies: async () => ({ config: { baseUrl: 'http://localhost:8000/v1', model: 'Qwen3' },
      OpenAI: class { constructor() { this.chat = { completions: { create() { throw new Error('direct upstream forbidden'); } } }; } },
      completeWithMetrics: async (messages, { client }) => ({ content: (await client.chat.completions.create({ messages })).choices[0].message.content }) }) });
  assert.equal(session.acquire, acquire);
  assert.equal(wrapped, true);
  assert.equal(await session.complete({ messages: [{ role: 'user', content: 'fresh' }] }), 'queued');
  assert.equal(forwarded, true);
  assert.ok(records.some(entry => entry.type === 'model_request'));
  assert.ok(records.some(entry => entry.type === 'model_response'));
});

test('model output defaults to the approved 256 token cap', async () => {
  let requestOptions;
  const session=await createTaskEngineModelSession({maxModelCalls:1,modelBilling:'local',
    loadDependencies:async()=>({config:{baseUrl:'http://localhost:8000/v1',model:'Qwen3'},
      OpenAI:class{constructor(){this.chat={completions:{create:async()=>({choices:[{message:{content:'ok'}}]})}};}},
      completeWithMetrics:async(_messages,options)=>{requestOptions=options;return {content:'ok'};}})});
  await session.complete({messages:[{role:'user',content:'hello'}]});
  assert.equal(requestOptions.maxTokens,256);
});

test('legacy queue wait precedes transport timeout and cancellation does not consume a call', async () => {
  let releaseCount = 0, dispatched = 0;
  const modelQueue = { acquire: async ({ signal }) => {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(resolve, 35);
      signal?.addEventListener('abort', () => { clearTimeout(timer); reject(Object.assign(new Error('operation_aborted'), { code: 'operation_aborted' })); }, { once: true });
    });
    return async () => { releaseCount++; };
  }, wrapProvider: provider => provider };
  const make = signal => createTaskEngineModelSession({ maxModelCalls: 1, protocol: 'v1', modelBilling: 'local', signal, modelQueue,
    loadDependencies: async () => ({ config: { baseUrl: 'http://localhost:8000/v1' },
      OpenAI: class { constructor() { this.chat = { completions: { create() {} } }; } },
      completeWithMetrics: async () => { dispatched++; return { content: 'ok' }; } }) });
  const session = await make();
  assert.equal(await session.requestReplan({}, { timeoutMs: 10 }), 'ok');
  assert.equal(releaseCount, 1);
  const controller = new AbortController();
  const cancelled = await make(controller.signal);
  const pending = cancelled.requestReplan({});
  controller.abort();
  await assert.rejects(pending, { code: 'operation_aborted' });
  assert.equal(cancelled.modelCalls, 0);
  assert.equal(dispatched, 1);
});

test('zero-call task engine never loads model dependencies; local billing requires an explicit loopback URL', async () => {
  let loaded = 0;
  const session = await createTaskEngineModelSession({ maxModelCalls: 0, deadlineAt: Date.now() + 1000,
    loadDependencies: () => { loaded++; throw new Error('must not initialize'); } });
  assert.equal(loaded, 0);
  assert.equal(session.requestReplan, undefined);
  assert.equal(session.modelCalls, 0);
  for (const endpoint of ['http://127.0.0.1:8000/v1', 'http://localhost:8000/v1', 'http://[::1]:8000/v1']) {
    assert.equal(validateModelBilling('local', endpoint), 'local');
  }
  for (const endpoint of ['https://api.example.com/v1', 'http://127.0.0.1.example.com/v1', 'http://127.0.0.2:8000/v1']) {
    assert.throws(() => validateModelBilling('local', endpoint), { code: 'local_model_requires_loopback' });
  }
  const guard = createLocalCostGuard();
  assert.equal(guard.recordCall({ promptTokens: 42 }).usageStatus, 'partial');
  assert.equal(guard.recordCall({ totalTokens: 100 }).usageStatus, 'partial');
  assert.equal(guard.recordCall({ promptTokens: 40, completionTokens: 2 }).usageStatus, 'exact');
  assert.equal(guard.snapshot().sessionCostUsd, 0);
});

test('local real completion wrapper preserves usage and exact journal IO while charging zero, and enforces one request', async () => {
  const { completeWithMetrics } = await import('../../../cairn-fork/src/advisor/deepseek.js');
  const records = [];
  let options, dispatched = 0;
  class FakeOpenAI {
    constructor(settings) {
      assert.equal(settings.maxRetries, 0);
      this.chat = { completions: { create: async (body, opts) => {
        options = opts; dispatched++;
        return { choices: [{ message: { content: '{"decision":"blocked","reason":"no_supported_route"}' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 90, completion_tokens: 10, total_tokens: 100 } };
      } } };
    }
  }
  const session = await createTaskEngineModelSession({ protocol: 'v1', maxModelCalls: 1, modelBilling: 'local', deadlineAt: Date.now() + 1000,
    record: (type, fields) => records.push({ type, ...fields }),
    loadDependencies: async () => ({ config: { baseUrl: 'http://127.0.0.1:8080/v1', model: 'test-local' }, OpenAI: FakeOpenAI, completeWithMetrics }) });
  await session.requestReplan({ routes: [{ id: 'frontier_1' }] });
  assert.ok(options.timeout > 0 && options.timeout <= 1000);
  const metrics = records.find(record => record.type === 'task_engine_model_metrics').metrics;
  assert.equal(metrics.totalTokens, 100);
  assert.equal(metrics.callCostUsd, 0);
  assert.equal(metrics.sessionCostUsd, 0);
  assert.ok(records.some(record => record.type === 'model_request' && record.body.messages.length === 2));
  assert.ok(records.some(record => record.type === 'model_response' && record.response.usage.total_tokens === 100));
  await assert.rejects(session.requestReplan({}), { code: 'model_call_limit' });
  assert.equal(dispatched, 1);
});

test('provider billing retains the existing guard; model failure consumes its only request and hard deadlines abort hung providers', async () => {
  let passedGuard;
  const make = (completeWithMetrics, extra = {}) => createTaskEngineModelSession({ protocol: 'v1', maxModelCalls: 1, deadlineAt: Date.now() + 1000,
    loadDependencies: async () => ({ config: { apiKey: 'fake', baseUrl: 'https://provider.example/v1', model: 'test' },
      OpenAI: class { constructor() { this.chat = { completions: { create() {} } }; } }, completeWithMetrics }), ...extra });
  const failed = await make(async (_, options) => { passedGuard = options.costGuard; throw new Error('offline'); });
  await assert.rejects(failed.requestReplan({}), { code: 'model_error' });
  assert.equal(passedGuard, undefined);
  assert.equal(failed.modelCalls, 1);
  await assert.rejects(failed.requestReplan({}), { code: 'model_call_limit' });
  let dispatchedSignal;
  const hung = await make(async (_, options) => { dispatchedSignal = options.signal; return new Promise(() => {}); });
  await assert.rejects(hung.requestReplan({}, { timeoutMs: 20 }), { code: 'model_error' });
  assert.equal(dispatchedSignal.aborted, true);
});
