# Method registry and execution boundary

`createMethodRegistry()` in `index.js` owns immutable M0 capability, stage and
method registrations and actual skill functions. Registration does not imply
support: both implemented/verified capabilities and a bound executable skill
are required. Stage support includes selected method and skill dependencies.

`resolve` is a pure inventory projection. It subtracts other owners' reservations,
distinguishes total from incremental targets, blocks on unavailable nonconsuming
tools and verified facility bindings, tries alternative methods with isolated
working inventory, and detects active dependency cycles. Existing parent inputs
are held before expanding missing siblings. Owned processing causes a waiting
result, not a duplicate production plan. Even insufficient in-process quantity
waits conservatively until observation establishes the remaining deficit.
Nonconsuming tools are held across sibling expansion, and parent preconditions
are checked again after dependencies. Event/location preconditions require a
separate observation provider and currently fail closed. Resource quantities and
all computed products must be safe integers. Steps describe total per-step inputs
and outputs; nonconsuming requirements are not multiplied by execution count.

`dispatch` validates and correlates M0 receipts. `executions` means backend execution
count; `output_delta` multiplies by `outputPerExecution`; `inventory_target` adds
the current primary-output inventory. Methods using an inventory target must
declare one output and receive current inventory. Dispatch is a backend adapter,
not an independent safety gate: production callers must execute it through the
execution boundary, with fresh trusted ledger facts rather than model claims.

## Existing backend

`createLegacyMethodRegistry` in `legacy-backend.js` explicitly adapts the current
`RECIPES`, `ACQUISITION_SOURCES`, `SMELTING_RULES`, and `executeLeaf`. It takes
`{client, readFacts, onResult?, facilities?, now?}`. `readFacts` must return the
existing public-observation facts shape; `onResult` may persist the returned facts
and legacy progress evidence. Recipes remain minecraft-data-derived with package
version and digest provenance; collection retains nonconsuming tools; smelting
registers finite fuel batches and existing input alternatives, not new recipes.

Verified facilities supplied at construction need `type`, `bindingId`,
`sourceEventId`, `pos`, and `dimension`. Only these bound facilities are registered
for workbench recipes and smelting; rebuild the registry when bindings change.
Pass the same bindings in resolve requests. Execution rechecks public facility
observations through `executeLeaf`. Legacy failures conservatively produce unknown
effects unless capability rejection is explicit. The adapter does not silently
replace the old controller and does not claim M9 wiring or live validation.

## Shared execution safety

`createExecutionBoundary` is exported from `../executor.js`, implemented in
`../execution-boundary.js`. The caller supplies a stable `laneKey` for the actual
world/API endpoint, durable `persistIntent`, current `readState`, real `perform`,
independent public `verifyEffect`, and `stop` callbacks. All wrappers for one lane
share activity, unknown operations, and completion deduplication in this process.
Other processes require the existing external resource lock; this is not a
cross-process mutex or an exactly-once API guarantee.

The boundary persists intent before dispatch, takes the minimum request/node/run
deadline, aborts timed-out or interrupted actions, and bounds stop plus idle
confirmation with an independent cleanup budget. Unknown effects quarantine the
lane until fresh reconciliation. Recreate with M2 `restoreUnresolved` after a
restart; the caller must persist returned receipts before discarding intents.
Public no-effect evidence permits a **new** operation identity; completed IDs are
deduplicated. Read-only reconciliation uses its caller's observation deadline
capped by the API timeout, so expired production budgets can still be reconciled;
it does not extend the original intent's action budget.
Returned effect/residual references are submitted by M2/M3, never
directly written to the resource ledger here. Stopping the run remains a durable
caller state (`readState().stopped`); `interrupt` cancels only current activity.

## Porting record template

For separately imported content record source URL/path, immutable source commit,
license and notices, adapted API differences, capability/skill IDs, quantity
semantics, source binding rules, evidence schema, and verified scenario references.
The local adapter imports no external implementation; its source license is left
unknown rather than inventing a license grant. Offline contract validation does
not establish world safety, current facility validity, or support for 99 goals.
