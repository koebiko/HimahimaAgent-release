# M8 goal scheduler

`createGoalScheduler` is a deterministic, fixed-order goal scheduler. It filters
the configured sequence against runtime qualification, implementation,
capability, completion, block, investment, and run-deadline state. It does not
grant qualification or infer completion.

## Inputs

```js
import { createGoalScheduler } from './index.js';

const scheduler = createGoalScheduler({
  catalog,
  goalIds: ['minecraft:story/root', 'minecraft:story/iron_tools'],
  executionViews,
  capabilities: ['crafting'],
  runDeadlineAt: Date.now() + 15 * 60_000,
  maxInvestmentMs: 8 * 60_000,
});
```

The scheduler calls `catalog.getAchievement(id)` and accepts the M0
`AchievementSpec` returned by the current catalog. It also accepts the earlier
`{ spec, ruleMetadata }` wrapper. If `getRuleMetadata(id)` exists, that result
is retained as metadata. A goal must have a known positive score in addition
to passing the runtime qualification and implementation gates.

The `goals` option accepts an ordered array of M0 specs or wrappers in place of
`catalog` and `goalIds`. The scheduler validates each M0 spec. Runtime
`executionViews` may be a map, object keyed by achievement ID, or an array with
`id` fields. A view can provide `contentStatus`, `eligibility`,
`eligibilityEvidenceIds`, `requiredCapabilities`, scheduling metadata in
`ruleMetadata`, and the resource fields `resourceConflicts` and
`resourceConflictsVerified`. Callers synthesize this view from real executable
methods, qualification evidence, and shared reservation state. Missing conflict
data is unknown, not an empty conflict list, and keeps the goal unselectable.

An eligible view must carry at least one qualification evidence ID. The
scheduler fails closed if an M0 eligible spec has no evidence or if a runtime
view marks a goal eligible without evidence. `unknown` qualification never
becomes eligible because of a high score. A goal is selectable only when its
score is positive, content status is `implemented` or `verified`, all required
capabilities are available, its resource state is explicitly verified with an
empty `resourceConflicts` list, and it is not completed or semantically
blocked. An initial view that declares no conflicts must include both
`resourceConflicts: []` and `resourceConflictsVerified: true`.

After restore, each goal's resource state becomes unverified, and the current
goal and pending macro request are cleared. The cursor, completion history,
run deadline, and investment counters remain intact. Before selecting again,
the controller must refresh shared reservation state and send a
`resources_changed` event for every configured goal. `select()` remains blocked
with `resources_unverified` until the complete goal set has been confirmed, so
partial refresh cannot advance the sequence past an unconfirmed goal. For
example:

```js
scheduler.handleEvent({ type: 'resources_changed', goalId,
  resourceConflicts: currentConflictIds, resourceConflictsVerified: true });
```

The event must carry an actual conflict list and the explicit `true` flag to
verify the view. Missing fields or `resourceConflictsVerified: false` leave the
goal unselectable. These events do not reset the run budget.

Optional `ruleMetadata.investmentLimitMs` sets a per-goal cap. Optional
`ruleMetadata.macroGroup` marks a set of equally ranked, legally selectable
goals where a macro choice may be needed. A group includes only the contiguous
eligible sequence from its first candidate; a later same-group goal cannot be
offered across an intervening selectable goal. Goals outside such an explicit
group always follow the configured sequence.

## Scheduling API

- `select()` picks the first selectable goal, keeps the current goal when it is
  still valid, or returns `blocked` / `needs_macro`. A selected result includes
  `remainingInvestmentMs` (the minimum of global and per-goal remaining budget)
  and absolute `runDeadlineAt` for dispatch prechecks.
- `handleEvent(event)` re-evaluates on `goal_completed`, `goal_blocked`,
  `goal_evidence`, `eligibility_changed`, `execution_view_changed`,
  `capabilities_changed`, `investment`, `risk_changed`, `resources_changed`,
  `opportunity`, and `observation_updated`.
- Out-of-order `goal_completed` events are recorded in completion history, but
  the cursor advances only over the contiguous completed prefix. Completing a
  later goal cannot skip an unfinished earlier goal.
- `recordInvestment({ goalId, amountMs })` charges a bounded wall-clock time
  slice to the current goal before dispatch. It rejects a slice larger than the
  remaining goal or run budget and returns the charged goal plus any next
  selection. `amountMs` is milliseconds, never a step count. The scheduler does
  not measure execution time; the caller must enforce the granted slice. A
  charged slice remains consumed after interruption or goal switch.
- `recordElapsedInvestment({ goalId, startedAt, endedAt })` settles actual
  elapsed wall-clock time in `finally`. Timestamps must be safe integer epoch
  milliseconds with `startedAt <= endedAt <= now`; the interval must fit the
  remaining global and per-goal investment limits. It only settles the current
  goal and never authorizes an operation. An operation started before the run
  deadline may be settled after it; the result is still `status: 'charged'`
  and includes `selection`, which reports the resulting selected or blocked
  state. A start at or after the deadline is rejected.
- `macroCandidates()` returns candidates only while `select()` reports
  `needs_macro`. The scheduler never calls a model. The caller may ask its
  macro decision layer, then submit `applyMacroSelection({ goalId, fingerprint
  })`; the candidate and fingerprint are checked against the current state.
- `snapshot()` returns JSON-serializable goal, cursor, qualification,
  completion, block, capability, investment, deadline, and macro-request state.

`runDeadlineAt` is an epoch timestamp in milliseconds. `maxInvestmentMs`,
`investmentLimitMs`, and `amountMs` are all milliseconds. Charge a slice before
dispatching bounded work. The cap and deadline
are preserved by snapshot restore; a restore that tries to replace either
value is rejected. Restore also rejects negative, over-cap, inconsistent, or
otherwise malformed investment counters instead of resetting them. The
scheduler returns snapshots but does not choose a storage backend. M2 owns
durable persistence and snapshot integrity. Scheduler restore checks snapshot
shape and investment-counter consistency, but does not sign or authenticate
snapshots; its JSON snapshot is not an integrity boundary. Restore preserves
the same run deadline and charged investment while requiring resource
re-confirmation.

```js
const saved = JSON.parse(JSON.stringify(scheduler.snapshot()));
const resumed = createGoalScheduler({ snapshot: saved, now: Date.now });
```

For elapsed-time accounting, the controller should inspect the selected goal's
`remainingInvestmentMs` and `runDeadlineAt` before every operation. Set the
operation deadline to `Math.min(startedAt + remainingInvestmentMs,
runDeadlineAt)`, capture `startedAt` immediately before dispatch, and call
`recordElapsedInvestment` from `finally` with the actual end timestamp. If an
operation exceeds the remaining investment allowance, settlement rejects and
the controller must stop further work; do not substitute the RPC timeout as
the charged duration. Persist the resulting `scheduler.snapshot()` through M2
before authorizing the next operation. The pre-allocation `recordInvestment`
API remains available for callers that need reservation-style accounting.

`goal_blocked` fingerprints include the goal, reason, and semantic evidence,
while omitting event IDs and timestamps. Repeating the same blocker does not
reopen the goal. A `goal_evidence` event with materially changed semantic
evidence may clear the block if the sequence cursor has not advanced past that
goal. The cursor only moves forward, preventing goal oscillation.
