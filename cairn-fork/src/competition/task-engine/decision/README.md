# Decision coordinator (M5)

`createDecisionCoordinator(options).evaluate({cycleId, signals, signal})` is the
production boundary for `stage_plan`, `exception_replan`, and `goal_reselect`.
It consumes validated M0 v1 contexts from M4 and submits validated decisions to
the caller; it never executes skills or changes the ledger directly.

The exported `shouldPlanStage`, `shouldReplanException`, and `shouldReselectGoal`
functions evaluate the explicit trigger facts documented in the acceptance
interface. The caller must derive those facts from runtime observations and
capability checks, not model statements. `deterministicProgress: true` suppresses
local planning/replanning; a qualifying macro event takes priority.

## Required dependencies

- `readState()` returns safety/idle/stop/reconciliation flags, plan/fact/event
  revisions, the remaining durable budget and a stable relevant `semanticKey`.
- `prepareDecision(kind)` supplies M4's `{context, modelRequest, audit}`. The
  internal context remains a bounded M0 record. The already measured, immutable
  `modelRequest.messages` is sent unchanged; `bindings` stays internal. Token
  accounting covers the actual system prompt, output example and readable user
  message, with output capacity and template margin reserved by M4.
- `consumeModelCall({id,problemFingerprint,contextId,kind,cycleId})` must atomically
  persist the request fingerprint and consume a model allowance before transport.
  Bridge this to M2 `consumeModelRequest`, adding the active `nodeId`. Persisted
  duplicate fingerprints must reject after restart, not just consume another call.
- `model.complete({messages,context,bindings,signal,timeoutMs})` makes exactly one transport
  attempt. Disable hidden SDK retries; any actual retry needs its own durable
  budget consumption. A failed or cancelled attempt is still charged.
- `applyDecision(decision,context)` commits only an allowed choice, observation,
  blocked outcome or end outcome. Make the actual plan commit conditional on
  current relevant state, since asynchronous callbacks cannot provide an atomic
  transaction across an external runtime by themselves.
  Retain current durable consumed counters when accepting a candidate proposal;
  its budget was captured before this model call and must never replenish usage.
- `now`, `requestTimeoutMs` optionally configure the clock and transport ceiling.

## Safety and validation

Admission checks safety, idle, stop, pending reconciliation and original run/node
deadlines. A coordinator allows one in-flight request, with once-per-cycle and
semantic-problem deduplication. Candidate/constraint changes change the fingerprint;
pure observation counters and model-call counters do not. Durable cross-restart
and cross-coordinator exclusion belongs to `consumeModelCall`.

Contexts and candidate budgets must pass M0 before budget consumption or transport.
Responses are `{decision,target,reasonCode}`. `target` contains `type` and the
readable option name, plus `resource` for resource exploration; it is null for
blocked/end. The parser rejects duplicate keys at every nesting level, extra
fields, invented options, changed resource/type combinations and disallowed
actions. `end` is macro-only; `observe` must select an offered observation.
The program supplies all internal identity/version fields, then validates the
reconstructed M0 Decision against its original context. No prose reason is parsed.
The three prompts include output examples and use `task-engine-decisions/2`.

Transport is bounded even if the model ignores cancellation. Before applying a
reply, the coordinator checks safety, deadlines, plan revision and semantic state
again. Unrelated observation revisions trigger context reconstruction and semantic
comparison instead of automatically invalidating a still-valid decision. The
original response/context pair is retained for audit. Readable evidence also
participates in semantic comparison; remaining seconds alone does not change the
problem fingerprint. No automatic repair prompt,
model retry, or follow-up observation is sent.

The formal controller uses this prepared-request interface for stage, exception
and macro decisions. Offline controller tests cover real M4/M5/execution wiring;
remote message replays are recorded separately from live game execution.
