# Task engine confirmation ledger (T6)

This module keeps local completion, server advancement progress, qualification,
and official competition scoring in separate fields. It is an in-memory ledger
with a versioned JSON snapshot; persistence is owned by the caller.

## Create and restore

```js
import { createConfirmationLedger } from './index.js';

const confirmations = createConfirmationLedger({
  scope: { worldId, sessionId, runId },
  runStartedAt,
  runDeadlineAt,
  lookupAchievement: id => achievementCatalog.getAchievement(id),
  lookupRuleMetadata: id => achievementCatalog.getRuleMetadata(id),
  resolveEligibility: input => runtimeEligibilityView(input),
  trustedCompetitionSources: new Map([
    ['competition-judge', signedJudgeAdapter.verifyConfirmation],
  ]),
  snapshot: savedSnapshot, // optional; must match this exact scope and time window
});
```

`lookupAchievement(id)` returns the catalog's M0 `AchievementSpec`. The ledger
does not import or assume a catalog implementation. `lookupRuleMetadata(id)` is
optional and may provide `qualificationWindow: { startAt, endAt }`, in Unix
milliseconds. `resolveEligibility` combines the spec, rule metadata, the
server-reported completion time, the run window, and runtime qualification
evidence. It returns `{ status: 'eligible' | 'ineligible' | 'unknown',
evidenceIds: [...] }`. A known result without evidence IDs remains `unknown`.
Without the runtime resolver, eligibility remains `unknown`, regardless of the
catalog's eligibility field. A declared catalog entry never becomes eligible
by default. Estimated score is populated only for eligible records with a
known catalog score; this is separate from `officialScore`.

Pass `snapshot()` output back as `snapshot` when recreating the ledger, or call
`restore(snapshot)` once on an empty ledger. Restore rejects a different world,
session, run, or run time window. Snapshot event history is retained when local
items are consumed or lost after death.

## Inputs

### Public `/advancements` response

`ingestAdvancements(response, { scope, evidenceId })` consumes the actual
`mc-agent-api/src/session.js` response shape:

```js
{
  ready: true,
  updated_at: 1730000000000,
  packets_received: 3,
  summary: { /* counts and recipe flags */ },
  advancements: [{
    id, parent, title, description, frame, hidden,
    status: 'completed' | 'in_progress' | 'not_started',
    completed_at,
    progress: { requirements_done, requirements_total, criteria_done, criteria_total },
    requirements,
    criteria, // omitted when include_criteria=false
  }],
}
```

The endpoint response does not contain `scope`; the API adapter must bind it to
the session/run that made the request. `scope` can be supplied as an option and
is checked exactly. Request the default `status: 'all'` view for reconciliation.
The current API throws `ApiError` with `code: 'not_ready'` before returning a
payload when its cache is not ready; the adapter may pass `{ error: { code:
'not_ready' } }` or `{ ready: false }` to this ledger. If readiness is not true,
`advancements` is absent, or ordering fields are invalid, the result is
`unknown` and no achievement state or history is cleared. An advancement
omitted from a response is not treated as revoked. Missing `hidden` means
visibility `unknown`; the module does not infer visibility from progress.

`completed_at` is the API's server-side criteria-time reduction and is retained
verbatim as source data. It is the only timestamp used to check whether a grant
falls inside `[runStartedAt, runDeadlineAt]` and an optional qualification
window, and it must not be later than the response's `updated_at`. A future or
conflicting completion timestamp is kept in the audit trail but cannot
establish eligibility on its own. `updated_at` orders observations, with
`packets_received` breaking ties; both reject late responses but neither
establishes when the achievement happened. A grant event
is keyed by advancement ID and grant generation, not by `completed_at`. Thus a
missing timestamp that arrives in a later poll refines the existing grant and
is recorded as `server_completion_time_observed`; a changed timestamp without
an explicit reset is audited as a conflict and leaves qualification unknown
unless a trusted official scored result already established it.
Only an explicit later `in_progress` or `not_started` row opens a new generation.
Raw criteria timestamps are kept in grant and timestamp-audit events and the
latest row projection. Multiple generations do not multiply the per-achievement
score projection. A reset keeps prior grant events and their original
timestamps; a new generation gets a separate grant event.

An explicit newer `in_progress` or `not_started` row after a grant changes the
current server state to `not_granted` and appends a `server_reset` event. The
earlier grant and its completion timestamp stay in history. A `ready:false`
response, missing row, or stale response cannot cause this transition.

### Local completion

```js
confirmations.markLocal({
  achievementId: 'minecraft:story/iron_tools',
  evidenceIds: ['local-evidence:42'],
  observedAt,
  scope,
});
```

This records a completion event and is sticky. Inventory changes, item use, or
death do not erase it. Scope and at least one evidence ID are required.

### Official competition confirmation

```js
confirmations.confirmCompetition({
  achievementId: 'minecraft:story/iron_tools',
  status: 'scored',
  officialScore: 10,
  evidenceId: 'judge-record:42',
  sourceId: 'competition-judge',
  observedAt,
  signature,
  scope,
});
```

The `sourceId` must map to a synchronous verifier injected in
`trustedCompetitionSources`, and the verifier must return `true` for the
provided confirmation and proof fields. No source is trusted by default. A
`scored` confirmation additionally requires known eligibility based on a
reliable `completed_at` and qualification evidence. A rejected or unverifiable
confirmation does not mutate state. `not_scored` is also recorded only when
verified by a configured source. Repeated trusted polls retain their evidence
IDs but do not create another identical score outcome; score totals must use
the per-achievement confirmation state, never count event rows. An older
`observedAt` from a trusted source returns `stale` and cannot overwrite a newer
official decision.

## Read models

- `snapshot()` returns versioned per-achievement state plus immutable events,
  source timestamps, criteria times, response cursor, and last observation.
- `toAchievementConfirmations()` projects only the strict M0
  `AchievementConfirmation` fields. It does not attach estimated or official
  score amounts; those remain distinct fields in the ledger snapshot.
- `ingestAdvancements` returns `ingested`, `duplicate`, `stale`, or `unknown`.
  A non-ready observation is never reported as a successful ingestion.

This module does not claim that the public advancement mirror is an official
competition score source, and the snapshot is not a substitute for the caller's
durable evidence log.
