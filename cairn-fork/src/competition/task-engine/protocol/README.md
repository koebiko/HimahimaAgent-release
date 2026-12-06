# Task engine M0 protocol — 1.0.0

Owner: M0 integration lead. Baseline: `a719cd12ea402a99d6d6c19d71ccc3921392deaa`.
This delivery adds contracts, a metadata registry and synthetic fixtures only. The
existing `contracts.js`, resolver, executor, benchmark controller and queue remain
unchanged. M6/M9 own backend migration; **these contracts are not a new runner**.

## Public API

```js
import { PROTOCOL_SCHEMAS, validateProtocol, createProtocolRegistry,
  validateDecisionForContext } from './index.js';
import { HANDOFF_EXAMPLES } from './examples.js';

const registry = createProtocolRegistry();
const records = HANDOFF_EXAMPLES[0].records;
for (const capability of records.CapabilitySpec) registry.register('CapabilitySpec', capability);
for (const method of records.MethodSpec) registry.register('MethodSpec', method);
const support = registry.checkSupport(records.MethodSpec[0]);
const snapshot = validateProtocol('RunSnapshot', records.RunSnapshot[0]);
const decision = validateDecisionForContext(records.Decision[0], records.DecisionContext[0]);
```

- `PROTOCOL_SCHEMAS[name]`: frozen JSON Schema draft 2020-12 objects, serializable
  for downstream tooling (17 top-level record schemas). No external validator dependency. The local validator
  implements only the keywords used by this schema set, not arbitrary JSON Schema.
- `validateProtocol(name, input)`: strict JSON-only structural and semantic
  validation; returns a detached deeply frozen copy or throws `ProtocolError`.
  Unknown fields (including actions/code/fixture hints) are rejected, not stripped.
  `ExecutionReceipt` is the canonical name for Receipt; Fact and Decision use their
  literal names. Dates are nonnegative epoch milliseconds; quantities are safe
  integer units. Null means unknown/not applicable, never implicitly zero.
- `registry.register(type, input)`: only AchievementSpec, StageSpec, MethodSpec,
  CapabilitySpec; atomically validates and stores metadata. Duplicate IDs reject.
  `get(type, id)` returns immutable data or null. No skills are executed.
- `registry.checkSupport(spec)`: validates a method/stage/achievement, returns
  `{status, code, missingCapabilities}`. Only implemented/verified content and
  registered implemented/verified capability IDs pass. Unknown or declared-only
  capabilities fail closed. IDs encode incompatible capability versions (e.g.
  `travel:nether-v2`); descriptive `version` does not negotiate compatibility.
  This is a **direct capability gate**, not a transitive route feasibility proof.
  M6/M8 must check every selected stage/method, references and live preconditions.
- `validateDecisionForContext(decision, request)`: matches the exact immutable
  request identity, versions, fingerprint and allowed candidate/action. It does
  not check the latest world state or authorize execution. M5 must additionally
  revalidate safety, remaining deadline, relevant facts and candidate feasibility.
  A later unrelated observation does not invalidate the original request; compare
  relevant semantic facts before applying, not global counters blindly.

Candidate proposals are **prevalidated finite alternatives**, not free-form AI
edits: each carries completion/exit conditions, source constraints, resource-retain
suggestions and a bounded budget. `select` adopts that candidate's proposal;
`observe` selects only an observation candidate. M4/M5 must offer only proposals
consistent with the immutable achievement criterion; AI cannot invent new criteria
or increase budgets. Goal candidates additionally carry eligibility evidence,
score (null if unknown), local/server/competition states and cost uncertainty.
Only eligible, not-yet-scored goal candidates may be offered. `resources` carries
available-after-reservations, in-process and reserved quantities with knowledge
state, fact and evidence references; unknown quantities must remain null.

## Ownership and invariants

| Record | Writer → readers | Boundary |
| --- | --- | --- |
| AchievementSpec, StageSpec | M1 → M8/M2/M5 | Stable goal/route/template IDs; AND/OR, current items, cumulative historical events, locations; qualification unknown by default |
| CapabilitySpec, MethodSpec | M6 → M2/M5/M8 | Metadata/content status separate from executable implementation; input units vs output units vs execution count explicit |
| PlanExpansion | M6 → M2 | Partial graph is allowed; root/frontier/node/reservation IDs refer to records in the same proposed event transaction |
| TaskNode, RunSnapshot | M2 → M3/M4/M5/M8/M9 | Stable instanceKey includes contract, scope, source binding; IDs survive revisions; pending etc. are graph views |
| Fact, Reservation, FactSnapshot, LedgerQuery | M3 → M2/M4/M8 | Query one factRevision; subtract others' active reservations; no duplicate physical stock |
| OperationIntent, ExecutionReceipt | M7 → M2/M3 | Persist intent before side effect; operationId correlates, does **not** promise API exactly-once |
| Evidence | M3/M7/M8 → consumers | Public API/receipt/server/judge origins only; reference is a log locator, not proof of authenticity |
| AchievementConfirmation | M8 → M4/M9 | Local completion, server grant, competition score and eligibility recorded independently |
| DecisionContext | M4 → M5 | Separate stage/exception/macro projections, constraints, version and token diagnostics |
| Decision | M5 → M2/M8 | Only select/observe an offered candidate, blocked, or macro end; no arbitrary mutation or code |

Schema validates individual records, not an entire live graph. M2 checks foreign
keys, dependency cycles, revision transitions and exact snapshot membership; M3
checks stock conservation, duplicate evidence, freshness and reservation ownership;
M5 checks triggers and actual token accounting. Evidence IDs must resolve to
trusted observations, not merely pass this shape validator. Runtime observation
adapters, not model responses or benchmark setup, may create Fact/Evidence records.

`sourceConstraints` uses a logical `bindingId`, never a hidden benchmark coordinate.
M3 binds that ID to a publicly observed facility's dimension and position. For the
workshop, all four `smelt_output_taken` units must belong to that same high-furnace
binding in this run. Do not weaken it to any furnace or current ingot inventory.
Craft/production events persist after consumption; current inventory conditions
must be checked again. Goal predicate success is not a competition score.
Event facts require `eventType`; other fact kinds forbid it. Match historical
conditions by eventType + subject + scope + optional facility binding, deduplicating
event IDs. `LedgerQuery.eventTypes` filters event facts only; an empty list means
all event types, and does not filter inventory/facility facts.

Budget `maxAttempts`/`maxModelCalls` are ceilings within the enclosing scope;
`attemptsUsed`/`modelCallsUsed` are persisted consumed allowances, not remaining
counts. Remaining = ceiling - used. RunSnapshot stores global totals; node and
proposal budgets are suballocations, not independent replenishment. M2 enforces
the invariant that child consumed totals cannot exceed their parent's consumed
totals; candidate proposals validate this along with remaining-allocation limits.
M2 commits attempt intent before dispatch and M5 commits request consumption before calling;
replay must restore those totals, including failed/unknown operations. M2/M5 check
both global and local remaining allowances. Absolute run deadline never changes.

## Minimal integration sequence (M1–M9)

1. M9 translates benchmark input to AchievementSpec/StageSpec, budget and source
   constraints. Task IDs, scenario seed, initial inventory, hidden positions,
   evaluator implementation and expected verdict stay in benchmark code. Never
   inject benchmark initial state as runtime facts. Public observations are separate.
2. M1/M6 register metadata. M8 checks qualification, selected route capabilities
   and allocates a stage budget no later than the original run deadline.
3. M3 returns a read-only FactSnapshot for LedgerQuery. M6 proposes PlanExpansion
   and TaskNodes without mutations. M2 validates dependencies and instance identity.
4. One M2 event coordinator commits graph + M3 reservation changes at one sequence;
   both snapshots share scope and eventSequence. Restore checkpoint, replay later
   events, reject a different world/session or incompatible version before reuse.
5. M7 receives a validated TaskNode plus `{signal, deadlineAt}` from the coordinator.
   Persist OperationIntent before launch. Propagate the same AbortSignal; take the
   minimum of run, stage, node deadlines. On stop/danger/deadline launch nothing new.
   Serialize actions. Timeout/disconnect may have applied: receipt status unknown,
   recovery reconcile_required; observe first, never blind retry. Cancellation
   after dispatch with uncertain effects also requires reconciliation.
6. M7 returns Receipt, not a direct mutation. Coordinator atomically commits receipt,
   evidence, M3 facts/reservation conversion, and M2 progress at the same sequence.
   Receipt success still requires completion predicate verification. M2 owns journal
   persistence and checkpoint atomic replacement; M3 owns fact/stock semantics.
7. Only when deterministic recovery is exhausted and safe, M4 proposes the relevant
   bounded context. M5 arbitrates/deduplicates, validates decision, then rechecks
   relevant facts/candidates and safety. M2/M8 commits approved revision, never AI.

These are frozen adapter responsibilities, not implemented runtime callbacks.
AbortSignal is an in-process argument, not serializable wire data. Recovery retains
original deadline, run/world identity, plan revision and unfinished operation IDs.

## Version and error policy

All records require `schemaVersion: '1.0.0'`. Readers accept exactly their supported
version; missing version is invalid_schema, a different version incompatible_schema.
No silent defaults, coercion, field dropping or migrations. Changes to required
fields/semantics need a major protocol release; optional extensions need a minor
release with explicit reader support/migration; implementation-only fixes keep wire
version. M0 coordinates changes and their impact on M1–M9. Code/experiment identities
also follow `docs/project/versioning.md`; a protocol version does not identify code.

`ProtocolError` has `code`, `category`, `path`. `PROTOCOL_ERRORS` is the shared core
error taxonomy. Adapter-specific errors retain a typed category: contract,
capability, observation, game, code, infrastructure, safety, budget, cancelled.
Lack of capability/observation, game blockage and infrastructure/code failure are
not interchangeable; infrastructure/code/unsupported must not trigger strategy AI.

## Fixed handoff and checks

`HANDOFF_EXAMPLES` contains iron-pickaxe, workshop and unimplemented Nether travel.
They use the same generic schema, no benchmark IDs. Fixtures cover graph/snapshot,
inventory, converted in-process reservation, unknown receipt/reconciliation, and
three distinct AI request/reply pairs. AI fixtures are hypothetical schema examples,
**not enabled triggers** for the shown runtime state (especially infrastructure
timeout). No prompt client, tokenizer, model call, journal or game API is invoked.
The partial pickaxe graph intentionally leaves resource acquisition to M6. Content
status on fixture methods means synthetic adapter coverage, not real backend support.

From `cairn-fork` (PowerShell, serial resource lock, no game/model):

```powershell
$env:UV_THREADPOOL_SIZE='1'
node --v8-pool-size=1 --import ./scripts/resource-lock-bootstrap.js --test-reporter=tap test/offline/task_engine_protocol.test.js
```

Remaining: M1 catalog, M2 persistence, M3 ledger enforcement, M4 real context builders,
M5 trigger/application arbitration, M6/M7 backend adapters, M8 scheduler, M9 benchmark
mapping and live acceptance. No remote queue changes, deployment or live validation
are part of M0. No external code was ported.

Validation on 2026-11-15: the nine M0 offline tests pass, including rejection cases
added from Luna xhigh review; the adjacent `task_engine.test.js` passes all 18 tests.
Both runs used the resource-lock bootstrap with one V8 worker and one UV thread.
No real model/game calls were made (the adjacent suite uses a fake model client).
Luna's review findings on event typing, candidate/resource data, facility constraints
and consumed-budget inheritance were addressed with regression coverage.
