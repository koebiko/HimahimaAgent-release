import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createTinyJevSession } from '../src/tinyjev-session.js';

async function withLoopbackServer(t, handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString('utf8');
    const body = text ? JSON.parse(text) : null;
    await handler(req, res, body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}/api/alpha/decisions`;
}

test('createTinyJevSession validates endpoint and preserves choose compatibility', async t => {
  assert.throws(() => createTinyJevSession('http://example.com/api/alpha/decisions'), /invalid_tinyjev_endpoint/);
  assert.throws(() => createTinyJevSession('http://127.0.0.1:8080/wrong'), /invalid_tinyjev_endpoint/);

  const seen = [];
  const recorded = [];
  const endpoint = await withLoopbackServer(t, (req, res, body) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers, body });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({
      ok: true,
      status: 'completed',
      request_id: 'req-choose-1',
      model: 'decider-4b',
      encoder: 'TinyJevFamily:decider-4b',
      planner_phase: 'decode',
      planner_concurrent: true,
      metrics: { input_tokens: 1024, model_infer_ms: 220 },
      answers: {
        action: {
          choice: 'a1',
          probabilities: { a0: 0.2, a1: 0.8 },
        },
      },
    }));
  });

  const session = createTinyJevSession(endpoint, {
    defaultTimeoutMs: 1500,
    record: (type, data) => recorded.push({ type, data }),
  });

  const choice = await session.choose(
    { state: '{"self":{}}', questions: { action: { type: 'choice' } } },
    { timeoutMs: 1200, lane: 'survival', role: 'nav' },
  );
  assert.equal(choice, 'a1');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, '/api/alpha/decisions');
  assert.equal(seen[0].headers['x-jev-lane'], 'survival');
  assert.equal(seen[0].headers['x-jev-role'], 'nav');
  assert.equal(seen[0].headers['x-request-timeout-ms'], '1200');

  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].type, 'tinyjev_response');
  assert.deepEqual(
    {
      lane: recorded[0].data.lane,
      role: recorded[0].data.role,
      httpStatus: recorded[0].data.httpStatus,
      status: recorded[0].data.status,
      answer: recorded[0].data.answer,
      model: recorded[0].data.model,
      encoder: recorded[0].data.encoder,
      requestId: recorded[0].data.requestId,
      timeoutMs: recorded[0].data.timeoutMs,
      plannerPhase: recorded[0].data.plannerPhase,
      plannerConcurrent: recorded[0].data.plannerConcurrent,
    },
    {
      lane: 'survival',
      role: 'nav',
      httpStatus: 200,
      status: 'completed',
      answer: 'a1',
      model: 'decider-4b',
      encoder: 'TinyJevFamily:decider-4b',
      requestId: 'req-choose-1',
      timeoutMs: 1200,
      plannerPhase: 'decode',
      plannerConcurrent: true,
    },
  );

  const preAborted = new AbortController();
  preAborted.abort('stop');
  assert.equal(await session.choose({ state: '{}', questions: {} }, { signal: preAborted.signal }), null);

  const expired = createTinyJevSession(endpoint, { deadlineAt: Date.now() - 10 });
  assert.equal(await expired.choose({ state: '{}', questions: {} }), null);
});

test('decide returns structured probabilities, model identity, and propagates failures', async t => {
  let mode = 'ok';
  const endpoint = await withLoopbackServer(t, async (_req, res) => {
    if (mode === 'ok') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        ok: true,
        status: 'completed',
        request_id: 'req-decide-1',
        model: 'decider-4b',
        encoder: 'TinyJevFamily:decider-4b',
        planner_phase: 'idle',
        metrics: { input_tokens: 2048, model_infer_ms: 419 },
        answers: {
          action: {
            choice: 'a0',
            probabilities: { a0: 0.75, a1: 0.25 },
          },
        },
      }));
    } else if (mode === 'http400') {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        ok: false,
        status: 'context_over_budget',
        model: 'decider-4b',
        encoder: 'TinyJevFamily:decider-4b',
        metrics: { input_tokens: 4500 },
      }));
    } else if (mode === 'badjson') {
      res.setHeader('Content-Type', 'application/json');
      res.end('{broken');
    } else if (mode === 'slow') {
      await new Promise(resolve => setTimeout(resolve, 150));
      if (!res.writableEnded) {
        res.setHeader('Content-Type', 'application/json');
        res.end('{}');
      }
    }
  });

  const events = [];
  const session = createTinyJevSession(endpoint, {
    record: (type, data) => events.push({ type, data }),
  });

  const decision = await session.decide({ state: 's', questions: { action: {} } });
  assert.equal(decision.choice, 'a0');
  assert.deepEqual(decision.probabilities, { a0: 0.75, a1: 0.25 });
  assert.equal(decision.model, 'decider-4b');
  assert.equal(decision.encoder, 'TinyJevFamily:decider-4b');
  assert.equal(decision.requestId, 'req-decide-1');
  assert.equal(decision.status, 'completed');
  assert.equal(decision.plannerPhase, 'idle');
  assert.equal(decision.plannerConcurrent, false);
  assert.deepEqual(decision.metrics, { input_tokens: 2048, model_infer_ms: 419 });
  assert.equal(typeof decision.elapsedMs, 'number');

  mode = 'http400';
  await assert.rejects(() => session.decide({ state: 's', questions: {} }), /tinyjev_http_400/);
  assert.equal(events.at(-1).data.failure, 'tinyjev_http_400');
  assert.equal(events.at(-1).data.status, 'context_over_budget');
  assert.equal(events.at(-1).data.model, 'decider-4b');

  mode = 'badjson';
  await assert.rejects(() => session.decide({ state: 's', questions: {} }), /tinyjev_invalid_response/);
  assert.equal(events.at(-1).data.failure, 'tinyjev_invalid_response');

  mode = 'slow';
  await assert.rejects(() => session.decide({ state: 's', questions: {} }, { timeoutMs: 25 }), Error);
  assert.equal(events.at(-1).data.failure, 'tinyjev_timeout');
});

test('countTokens and health call derived gateway endpoints and validate responses', async t => {
  const seen = [];
  let failHealth = false;
  const endpoint = await withLoopbackServer(t, (req, res, body) => {
    seen.push({ method: req.method, url: req.url, headers: req.headers, body });
    if (req.url === '/health') {
      if (failHealth) {
        res.statusCode = 503;
        res.end('{"ok":false}');
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({
        ok: true,
        planner: { enabled: false, model: null },
        jev: {
          models: { jev_task: 'decider-4b', jev_nav: 'decider-4b' },
          encoders: { jev_task: 'TinyJevFamily:decider-4b', jev_nav: 'TinyJevFamily:decider-4b' },
        },
      }));
      return;
    }
    if (req.url === '/api/alpha/tokens') {
      res.setHeader('Content-Type', 'application/json');
      if (Array.isArray(body?.requests)) {
        res.end(JSON.stringify({
          ok: true,
          model: 'decider-4b',
          encoder: 'TinyJevFamily:decider-4b',
          results: body.requests.map((_, index) => ({ input_tokens: 100 + index })),
        }));
      } else {
        res.end(JSON.stringify({
          ok: true,
          model: 'decider-4b',
          encoder: 'TinyJevFamily:decider-4b',
          input_tokens: 512,
          state_prefix_tokens: 480,
          question_branch_tokens: 32,
          token_count_cache_hit: false,
        }));
      }
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const session = createTinyJevSession(endpoint);

  const single = await session.countTokens(
    { state: 'world', questions: { action: { type: 'choice' } } },
    { role: 'nav', timeoutMs: 900 },
  );
  assert.equal(single.input_tokens, 512);
  assert.equal(single.model, 'decider-4b');
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].url, '/api/alpha/tokens');
  assert.equal(seen[0].headers['x-jev-role'], 'nav');
  assert.equal(seen[0].headers['x-request-timeout-ms'], '900');

  const batch = await session.countTokens({
    requests: [
      { state: 'a', questions: { action: {} } },
      { state: 'b', questions: { action: {} } },
    ],
  });
  assert.deepEqual(batch.results, [{ input_tokens: 100 }, { input_tokens: 101 }]);

  const health = await session.health();
  assert.equal(health.ok, true);
  assert.equal(health.planner.enabled, false);
  assert.equal(health.jev.models.jev_task, 'decider-4b');
  assert.equal(seen[2].method, 'GET');
  assert.equal(seen[2].url, '/health');

  failHealth = true;
  await assert.rejects(() => session.health(), /tinyjev_http_503/);

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(() => session.countTokens({ state: 'a', questions: {} }, { signal: aborted.signal }), /tinyjev_cancelled/);
});
