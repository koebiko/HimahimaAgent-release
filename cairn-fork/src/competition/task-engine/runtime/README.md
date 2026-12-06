# M2 / M3 runtime and ledger

Owner: current implementation task. Baseline: `a719cd12ea402a99d6d6c19d71ccc3921392deaa`.
Wire protocol: M0 `1.0.0`; runtime persistence format: `2`. Format `1` is explicitly
migrated on open; unknown formats are rejected. No external code was ported.

## Boundaries

`openTaskRuntime()` is the single synchronous event coordinator. It consumes M6's
`PlanExpansion` and `TaskNode` records, not the old resolver's private leaf format.
M0 `RunSnapshot.nodeIds` always describes only the active stage. Previous stage graphs
are retained in the versioned runtime archive; they are not added to the M0 wire record.
M6 owns that adapter; M7 owns actual skill calls, timeout handling, cancellation and
trusted public observation adapters. M9 owns attaching this runtime to the existing
controller. This package does not change the old runner, public entrypoints, queues,
protocol files or any benchmark/live service.

`ledger/` contains the shared query/predicate and reservation semantics, not a second
writer. `persistence/` stores transactions containing the complete post-event state,
plus event type, sequence and SHA-256 checksum. Both snapshots move at one sequence.
These are full-state event records rather than compact deltas: replay is simple and
auditable, at the cost of disk space. No journal compaction is performed in this version.

## Minimal call sequence

```js
import { openTaskRuntime } from './index.js';

const runtime = openTaskRuntime({
  directory: './outputs/run-state',
  scope: { worldId: 'world-1', sessionId: 'session-1', runId: 'run-1' },
  versions: { code: 'commit-id', catalog: 'v1', config: 'v1', prompt: 'v1', model: null },
  achievementId: 'goal:iron-pickaxe', stageId: 'stage:iron-pickaxe',
  budget: { runDeadlineAt: 180000, deadlineAt: 120000, maxAttempts: 10,
    maxModelCalls: 1, attemptsUsed: 0, modelCallsUsed: 0 },
  now: () => 1000,
});
runtime.expand({ expansion, nodes, reservations: [] });
runtime.observe({ evidence, facts });
const ready = runtime.progress().readyNodeIds;
runtime.begin(operationIntent, intentModuleUpdates);
runtime.receive(executionReceipt, { evidence: receiptEvidence, facts: effectFacts,
  reservations: reservationConversions }, receiptModuleUpdates);
runtime.checkpoint();
runtime.close();
```

After a process restart, use the public restore entry point. It reads the current
achievement, stage and complete budget from the runtime state, so the controller does
not inspect the journal or guess which stage was active:

```js
import { restoreTaskRuntime } from './index.js';

const runtime = restoreTaskRuntime({ directory: './outputs/run-state', scope, versions, now });
// runtime.snapshot().run contains the persisted achievementId, stageId and budget.
```

The variables after construction are validated M0 records supplied by the adapters.
Executable fixed-data examples live in `test/offline/task_engine_runtime.test.js`
and `test/offline/task_engine_ledger.test.js`; they build linked records without a
server or model. Times above are synthetic, not a production deadline.

## API and invariants

- `snapshot()` returns detached deeply frozen run, active nodes, archived stage graphs,
  transition history, versioned `moduleStates`, ledger, intents, receipts, model request fingerprints,
  reconciliation audit, pause and stop/recovery flags.
- `progress()` derives pending/waiting/blocked/completed/cancelled views and
  dependency-ready nodes using current freshness; `begin()` rechecks gates.
- `expand({expansion,nodes,reservations})` incrementally upserts a partial graph at
  exactly the next plan revision and current fact revision. Existing node identity,
  completion contract, consumed budget, attempts and evidence survive. Templates
  with different source/contract/scope bindings must have different `instanceKey`s.
  Cycles, dangling references and instance-key aliases reject atomically. Unmentioned
  nodes remain; explicitly cancel obsolete branches with `setNodeState()`.
- `observe({evidence,facts,reservations})` atomically merges fresh observations and
  optional stock transfers. IDs identify stable physical stock (inventory is an
  aggregate per subject/location), not each observation. Missing items must be
  explicitly observed as known zero; omission does not mean zero. Unknown facts use
  null. Events are immutable and not deleted when their products are consumed.
- `query(LedgerQuery)` requires exact scope and fact revision. It returns individual
  facts with `availableQuantity`; stale/unknown stock yields null. Other owners'
  active/converted reservations are deducted, never added as inventory. WIP belongs
  to its owner and is never counted as inventory. Absent facts are absent, not zero.
- `reserve(records)` checks stock and owner. Reservation IDs/owners/quantities are
  immutable; release and create a new reservation to resize. Active → converted
  requires an intent, same-item inventory decrease and observed WIP increase in one
  transaction. Converted → released accompanies output observation; adapters provide
  the recipe-specific transformation and evidence. Generic M3 does not infer recipes
  or claim that every inventory delta is production. Lost/unknown backing blocks
  dispatch and remains visible rather than being silently released.
- `begin(OperationIntent, moduleStateUpdates?)` durably consumes run + ancestor + node attempt budgets
  before returning permission to dispatch. Deadline, readiness, stop, active action,
  restoration and reconciliation gates must all pass. The supplied intent budget is
  the node's pre-consumption budget. `requestedAt` is the caller's sampled timestamp
  and must not be in the future; the deadline is checked again against the actual clock.
  Optional module updates use the pre-commit sequence as their `expectedEventSequence`
  and share the intent's single durable append.
- `receive(receipt, changes, moduleStateUpdates?)` correlates the intent/node, deduplicates
  receipt IDs, and commits evidence/effects/progress/module updates together. Success alone never marks a node
  complete; its predicate must hold. Unknown/reconcile-required blocks any new action.
  Optional module updates use the pre-commit sequence as their `expectedEventSequence`;
  any rejected update rolls back the intent/receipt transaction without advancing state.
  The M7 adapter must mark cancellation with uncertain effects `reconcile_required`.
- `reconcile({operationId,outcome,evidenceIds,changes?,moduleStateUpdates?,lostReason?})` accepts
  `completed`, `no_effect` or `blocked` only after newer, relevant public observations.
  `lost` is the terminal close for an exhausted reconciliation budget (effect stays unknown):
  it requires a non-empty `lostReason` and audit evidence IDs that exist in the ledger, but no
  freshness/subject-relevance proof, writes no effect fact, and returns the node to `pending`
  for replan. See docs/project/kill-collect-mine-design-2026-11-19.md §3.
  Supplied evidence/facts, reconciliation metadata and module snapshots share one event
  sequence and durable append; any validation failure rolls back the entire transaction.
  `completed` requires a newly committed event fact bound to the same `operationId`,
  with the node completion's `eventType` and `subject` and enough quantity to satisfy
  its predicate. A previously satisfied ledger or an inventory difference is not
  sufficient.
- Because a no-effect batch cannot be observed as a completion event, `no_effect` instead
  requires a new event fact with `eventType: "operation_no_effect"`,
  `subject: node.completion.subject` and the same `operationId`. Its evidence IDs must
  be fresh public observations and are included in the reconciliation audit. The caller
  verifier must explicitly provide the public evidence for both pre/post material state
  and the relevant facility state; inventory deltas alone cannot prove smelt completion.
  Nonempty or unknown WIP, or a batch completion fact for the same operation, rejects
  `no_effect`. The trusted M7 adapter is responsible for inspecting all potentially
  affected API surfaces before saying `no_effect`; this API is not an exactly-once
  guarantee or an AI tool.
- `setNodeState({nodeId,status,waitingFor,excludedCandidateIds})` records a wait,
  deterministic failure/block, cancellation, or explicit retry. Running/uncertain
  operations cannot be reset by this API. Exclusions are retained across revisions.
- `consumeModelRequest({id,nodeId,problemFingerprint})` durably consumes the shared
  model allowance and deduplicates requests/problems before M5 invokes a model.
- `transition({achievementId,stageId,expectedPlanRevision,reason,budget,reservationDispositions})`
  atomically archives the current graph and starts an empty active graph for the next
  stage. `reason` is `completed`, `blocked`, `cancelled` or `superseded`; completed
  requires every active node to be complete, blocked requires a blocked node, and
  cancelled marks remaining non-complete nodes cancelled before archiving. The expected
  revision prevents a stale controller from switching a changed plan. Transition advances
  `run.planRevision` once; the next PlanExpansion uses the following revision. Active operations,
  unknown outcomes and restart reconciliation gates reject the transition.
- Transition `budget` is a full M0 Budget. `runDeadlineAt` must equal the original
  controller cutoff. The stage `deadlineAt` may be reallocated, including later than the
  previous stage deadline, but cannot pass `runDeadlineAt`; global attempt/model limits
  cannot increase. The runtime carries the actual `attemptsUsed` and `modelCallsUsed`
  forward even if the supplied budget contains lower counters.
- `commitModuleState({moduleId,version,expectedEventSequence,value})` stores a controller
  snapshot as JSON-only data in the same durable event journal. The expected sequence
  must equal the current `run.eventSequence`; stale writes reject without advancing it.
  Each module keeps one immutable version label, its last commit sequence, and its value.
  Values are limited to 1 MiB each and 4 MiB total. A version change requires the
  caller to provide `expectedVersion` equal to the stored version and supply the
  migrated JSON value. `transition()`, `begin()` and `receive()` accept optional
  `moduleStateUpdates: [{moduleId,version,expectedEventSequence,value}]`; those updates
  share that operation's single event sequence and durable append. Pure module-state
  writes advance eventSequence but do not increment factRevision. This is only a
  storage/CAS envelope: M2 assigns no scheduler or confirmation meaning to module data.
- `reservationDispositions` must contain exactly one decision for every active or
  converted reservation: `{reservationId, disposition:'retain'|'release'}`, or
  `{reservationId, disposition:'transfer', replacement}`. A transfer replacement is a
  complete M0 Reservation with a new ID, the same fact, no greater quantity, `active`
  status, and an ownerNodeId reserved for a TaskNode in the destination stage. The new
  stage expansion must instantiate that node ID. M3 reservation identity is immutable,
  so transfer releases the old record and creates the replacement in the same event.
  Converted reservations cannot transfer; WIP owners and facts remain with the archived
  stage, and a converted reservation can be released only after its associated WIP is
  known to be zero.
- `pause()`/`resume()` persistently pause or resume the current stage. Pause does not call
  `stop()` or cancel nodes. `restoreTaskRuntime()` restores that same stage, including
  attempts and exclusions. Reopening a previously archived stage is not supported:
  `transition()` rejects an achievement/stage identity already in the archive. The
  initial integration supports a fixed one-way sequence, not arbitrary cross-stage
  reactivation or a general scheduler.
- `stop()` is persistent and prevents further launches, marking dispatched work for
  reconciliation. The caller must also abort its in-flight API call. It is not an
  implicit restart/resume command. `close()` releases only the writer lease.

## Recovery and failure semantics

Open obtains a per-directory single-writer lease, verifies checkpoint and journal
checksums/sequences, restores the original goal/deadlines, rejects scope or exact
code/catalog/config/prompt/model version mismatch, and journals a recovery event.
An unresolved running operation becomes `blocked/reconcile_required` without another
attempt. Fresh relevant public facts are required before dispatch; immutable historical
events need not be fabricated again. A current item dependency can become pending
while an independently satisfied downstream product or historical event stays complete.

Intent/receipt/fact/evidence IDs and event sequence locate every transition in
`events.jsonl`; errors reject without advancing in-memory state. An append I/O error
poisons the writer: close/reopen to determine whether the event reached disk, never
dispatch on the failed return. A truncated final non-newline record is discarded on
open; any complete malformed/checksum-invalid record rejects. Checkpoints use fsync
and same-directory rename. This is local filesystem process-crash recovery, not a
promise against storage hardware failure or all filesystem power-loss behaviors.
Dead writer PIDs may be reclaimed; unreadable locks or live/reused PIDs fail closed.

Trusted public adapters are the only authorized Fact/Evidence producers. Schema and
reference validation cannot authenticate a forged API log. Benchmark setup and model
output must never be passed to `observe`. The ledger is run-scoped: session/world
conditions can use events observed in this run. Cross-run history import is unsupported;
the only persistence migration here is the explicit runtime format `1` to `2` upgrade
described above.

## Validation

Run from `cairn-fork` (low-impact scheduling and resource lock remain enabled):

```powershell
node --env-file=./config/low-impact-node.env --v8-pool-size=1 --test --test-isolation=none --import ./scripts/resource-lock-bootstrap.js --test-reporter=tap test/offline/task_engine_runtime.test.js test/offline/task_engine_ledger.test.js test/offline/task_engine_transition.test.js test/offline/task_engine_protocol.test.js test/offline/task_engine.test.js
```

Only fixed-data local tests are in scope. No public API, live model, competition score,
remote deployment or independent live-judge pass is claimed.

Luna independently reviewed the first implementation without modifying files or
running workloads. No confirmed high-priority finding was reported; the suggested
live/reused-PID lease and unbacked-owner/independent-node isolation tests were added.
The subsequent primary-agent audit reproduced and fixed aggregate conversion
double-spending of the same inventory delta, and an overly strict timestamp equality
at intent dispatch. Both have regression tests.

Final local verification on 2026-11-15: the command above reports 47 passed, zero
failed (including nested adjacent tests and the test-runner file entry). All runs
used the resource-lock bootstrap, one V8 worker and the configured low-impact UV
thread count. The adjacent suite uses a fake model client, not an external model.
