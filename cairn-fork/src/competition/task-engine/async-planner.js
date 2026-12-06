const system = `You plan Minecraft tasks. Return only JSON with op, final_goal, active_goal, method, hint.
Operations: keep (change only hint), switch_method, push_subgoal, abandon_subgoal, replace_goal (competition only).
abandon_subgoal drops the current 4b subgoal: active_goal and method must repeat the current stack-top goal and method.
Use item:quantity, kit:id, dimension:id, or a full advancement ID for goals.
Choose a listed goal and method. Follow inventory and route constraints. Hint in English, at most 48 tokens.
Do not give coordinates, movement controls or tool calls.`;

export async function plannerMessages(sections, countMessages) {
  const retained = sections.filter(Boolean);
  while (retained.length) {
    const messages = [{ role: 'system', content: system },
      { role: 'user', content: retained.join('\n') }];
    const count = countMessages ? await countMessages(messages) :
      Buffer.byteLength(system + messages[1].content, 'utf8');
    if (count <= 1024) return messages;
    retained.pop();
  }
  throw new Error('planner_context_over_budget');
}

export function createAsyncPlanner({ complete, build, validate, isCurrent, apply, report = () => {},
  fallback = null, maxRejections = 3, now = Date.now }) {
  const pending = new Set();
  const requestedAt = new Map();
  let job = null;
  let feedback = null;
  let retryAt = 0;
  let retryCount = 0;
  let rejectStreak = 0;
  let fallbackStreak = 0;
  const rejectSources = new Set();
  const nextAllowedAt = new Map();
  let closed = false;

  function resetBackoff() {
    fallbackStreak = 0;
    rejectSources.clear();
    nextAllowedAt.clear();
  }

  function tick({ actionInFlight = false } = {}) {
    if (closed || typeof complete !== 'function') return;
    if (job?.result) {
      const { basis, decision, error, reasons, controller } = job.result;
      if (controller.signal.aborted) {
        job = null;
      } else if (basis !== undefined && !isCurrent(basis, decision)) {
        job = null;
        pending.add('world_changed');
      } else if (error) {
        job = null;
        feedback = error.message;
        report('planner_rejected', { reason: feedback, triggers: reasons });
        for (const source of reasons) if (source !== 'retry_after_rejection') rejectSources.add(source);
        rejectStreak++;
        const fallbackDecision = rejectStreak >= maxRejections && typeof fallback === 'function' ? fallback() : null;
        if (fallbackDecision) {
          fallbackStreak++;
          const backoffMs = Math.min(120000, 30000 * 2 ** (fallbackStreak - 1));
          // Suppress every source that fed the rejection chain, not just the last trigger:
          // low_food -> retry_after_rejection -> periodic_review must not restart the storm.
          for (const source of rejectSources) {
            nextAllowedAt.set(source, Math.max(nextAllowedAt.get(source) ?? 0, now() + backoffMs));
            pending.delete(source);
          }
          rejectSources.clear();
          apply(fallbackDecision);
          rejectStreak = 0;
          retryCount = 0;
          feedback = null;
          report('planner_committed', { decision: fallbackDecision, triggers: reasons, fallback: true });
        } else if (retryCount++ === 0) {
          retryAt = now() + 3000;
          pending.add('retry_after_rejection');
        }
      } else if (!actionInFlight || decision.op === 'keep') {
        job = null;
        apply(decision);
        retryCount = 0;
        rejectStreak = 0;
        feedback = null;
        resetBackoff();
        report('planner_committed', { decision, triggers: reasons });
      }
    }
    if (job || !pending.size || now() < retryAt) return;
    const reasons = [...pending].filter(reason => now() >= (nextAllowedAt.get(reason) ?? 0));
    if (!reasons.length) return;
    for (const reason of reasons) pending.delete(reason);
    const controller = new AbortController();
    const current = { controller, result: null };
    job = current;
    Promise.resolve().then(async () => {
      let basis;
      try {
        const input = await build(reasons, feedback);
        basis = input.basis;
        controller.signal.throwIfAborted();
        const answer = await complete({ messages: input.messages, signal: controller.signal, maxTokens: 128 });
        const decision = await validate(answer, input);
        current.result = { basis, decision, reasons, controller };
      } catch (error) {
        current.result = { basis, error, reasons, controller };
      }
    });
  }

  return {
    tick,
    get busy() { return job !== null; },
    cancel() {
      job?.controller.abort();
      job = null;
      pending.clear();
      retryAt = 0;
      retryCount = 0;
      rejectStreak = 0;
      feedback = null;
      resetBackoff();
    },
    invalidate(reason) {
      job?.controller.abort(reason);
      pending.add(reason);
      retryAt = 0;
      retryCount = 0;
      rejectStreak = 0;
      resetBackoff();
    },
    trigger(reason, { cooldownMs = 0, invalidate = false } = {}) {
      if (closed) return;
      if (!invalidate && now() < (nextAllowedAt.get(reason) ?? 0)) return;
      if (!invalidate && now() - (requestedAt.get(reason) ?? -Infinity) < cooldownMs) return;
      requestedAt.set(reason, now());
      if (invalidate) this.invalidate(reason);
      pending.add(reason);
      if (!job) tick();
    },
    close() {
      closed = true;
      job?.controller.abort();
      pending.clear();
    },
  };
}
