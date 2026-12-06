export function createTinyJevSession(endpoint, { record = () => {}, deadlineAt = Infinity, request = fetch, defaultTimeoutMs = 5000 } = {}) {
  const url = new URL(endpoint);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password
    || url.pathname !== '/api/alpha/decisions' || url.search || url.hash) throw new Error('invalid_tinyjev_endpoint');
  const tokensUrl = new URL('/api/alpha/tokens', url.origin);
  const healthUrl = new URL('/health', url.origin);

  async function performRequest(targetUrl, { method = 'POST', body, headers = {}, signal, timeoutMs, onSettled } = {}) {
    const timeout = Math.ceil(Math.min(timeoutMs, deadlineAt - Date.now()));
    if (timeout <= 0 || signal?.aborted) return null;
    const timer = AbortSignal.timeout(timeout);
    const started = Date.now();
    let response, result, failure;
    try {
      const requestHeaders = { ...headers };
      if (method === 'POST') requestHeaders['X-Request-Timeout-Ms'] = String(timeout);
      if (body !== undefined) requestHeaders['Content-Type'] = 'application/json';
      response = await request(targetUrl, {
        method,
        redirect: 'error',
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        headers: requestHeaders,
        signal: signal ? AbortSignal.any([signal, timer]) : timer,
      });
      result = await response.json().catch(() => null);
      if (!response.ok) throw new Error(failure = `tinyjev_http_${response.status}`);
      if (!result) throw new Error(failure = 'tinyjev_invalid_response');
      return { result, elapsedMs: Date.now() - started, timeout };
    } catch (error) {
      failure ??= signal?.aborted ? 'tinyjev_cancelled' : timer.aborted ? 'tinyjev_timeout' : 'tinyjev_transport_failed';
      throw error;
    } finally {
      onSettled?.({ response, result, failure, timeout, elapsedMs: Date.now() - started });
    }
  }

  async function decide(body, { signal, timeoutMs = defaultTimeoutMs, lane = 'task', role = 'task' } = {}) {
    const settled = await performRequest(url, {
      method: 'POST',
      body,
      headers: { 'X-Jev-Lane': lane, 'X-Jev-Role': role },
      signal,
      timeoutMs,
      onSettled({ response, result, failure, timeout, elapsedMs }) {
        const plannerPhase = result?.planner_phase ?? null;
        const plannerConcurrent = result?.planner_concurrent
          ?? (plannerPhase === null ? null : ['prefill', 'decode'].includes(plannerPhase));
        record('tinyjev_response', {
          lane,
          role,
          httpStatus: response?.status ?? null,
          status: result?.status,
          failure,
          answer: result?.answers?.action?.choice ?? result?.choice,
          model: result?.model ?? null,
          encoder: result?.encoder ?? null,
          requestId: result?.request_id ?? null,
          timeoutMs: timeout,
          elapsedMs,
          plannerPhase,
          plannerConcurrent,
          metrics: result?.metrics,
        });
      },
    });
    if (!settled) return null;
    const { result, elapsedMs } = settled;
    const plannerPhase = result.planner_phase ?? null;
    const plannerConcurrent = result.planner_concurrent
      ?? (plannerPhase === null ? null : ['prefill', 'decode'].includes(plannerPhase));
    return {
      choice: result.answers?.action?.choice ?? result.choice,
      probabilities: result.answers?.action?.probabilities ?? result.probabilities ?? null,
      answers: result.answers ?? null,
      model: result.model ?? null,
      encoder: result.encoder ?? null,
      metrics: result.metrics ?? null,
      requestId: result.request_id ?? null,
      status: result.status ?? null,
      plannerPhase,
      plannerConcurrent,
      elapsedMs,
    };
  }

  return {
    decide,
    async choose(body, options = {}) {
      const decision = await decide(body, options);
      return decision ? decision.choice : null;
    },
    async countTokens(payload, { signal, timeoutMs = 2000, role = 'task' } = {}) {
      const settled = await performRequest(tokensUrl, {
        method: 'POST',
        body: payload,
        headers: { 'X-Jev-Role': role },
        signal,
        timeoutMs,
      });
      if (!settled) throw new Error(signal?.aborted ? 'tinyjev_cancelled' : 'tinyjev_timeout');
      return settled.result;
    },
    async health({ signal, timeoutMs = 2000 } = {}) {
      const settled = await performRequest(healthUrl, {
        method: 'GET',
        signal,
        timeoutMs,
      });
      if (!settled) throw new Error(signal?.aborted ? 'tinyjev_cancelled' : 'tinyjev_timeout');
      return settled.result;
    },
  };
}
