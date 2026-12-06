# ADR-0784: Schedule Reconciliation Markers — Preview, Divergence, Rejection

## Status
Accepted (2026-08-04)

## Context

The server owns every scheduled date. The web client writes an optimistic value
so the Gantt and the outline move at pointer speed, and the authoritative value
arrives later — after Celery finishes the CPM run.

Today that arrival is **silent**. Two paths deliver it:

1. `task_dates_updated` (ADR-0091) splices per-task CPM deltas straight into the
   `['tasks', projectId]` React Query cache via `applyTaskDatesDelta`
   (`packages/web/src/hooks/useScheduleTasks.ts`). This is the live path and
   fires within a second or two of the commit.
2. A full refetch — `useScheduleTasks`' 30 s `refetchInterval`, which runs
   **only while the WebSocket is not `live`**, plus any explicit invalidation.

Both replace the optimistic dates in place. The bar slides, the Start/Finish
columns change, and nothing marks what moved. The planner is left to spot the
difference against a plan they were looking at two seconds ago.

The divergence is not rare and it is not a bug to be fixed upstream: the client
approximates the working calendar (it has the weekly `working_days` mask) while
the engine applies the real one (holiday exception rows the client never
receives). A five-day span dropped next to a shutdown week *will* land somewhere
the client did not predict. The client being wrong is the design; hiding it is
the defect. *(Amended 2026-11, #4170: the drag preview now receives the
composed calendar, holidays included — see "Amendment — the preview receives the
composed calendar" below. Reconciliation markers are still needed: the preview
remains an estimate, and other causes of divergence remain.)*

Rejections have the same shape. `useRescheduleTask.onError` restores the whole
cache snapshot and the row silently returns to where it was. Only the drag/resize
commit popover surfaces a reason — and only while it is still open. Every other
write path (build-mode `EditableCell`, the milestone date popover, paste) reverts
with no explanation at all.

**P3M layer**: Programs and Projects — single-project schedule authoring.
**Repo**: OSS. Nothing here aggregates across programs.

## Decision

A client-side reconciliation state machine with a single pure reducer, one
zustand store, and three surfaces.

### D1 — State machine

One entry per `(taskId, field)`, `field ∈ {start, finish}`:

| State | Meaning | Rendering |
|---|---|---|
| `preview` | Local optimistic value written, server has not answered | date renders *italic* |
| `diverged` | Server answered with a **different** value | `~~old~~ → new` marker, persists |
| `rejected` | Server refused the write | row listed in the pending strip with reason + Retry |

`acked` and `acknowledged` are **not stored states** — they are eviction. An
entry that reconciles equal is deleted; an acknowledged divergence is deleted.
Storing terminal states would grow the map without bound across a long session
for no read that ever consults them.

Transitions:

```
              registerPreview
                    │
                    ▼
                 preview ──── reconcile(equal) ────────────▶ (evicted: acked)
                    │
                    ├──────── reconcile(different) ───────▶ diverged
                    │                                          │
                    ├──────── reject(reason) ─────────────▶ rejected
                    │                                          │
                    └──────── TTL expiry ─────────────────▶ (evicted)
                                                               │
   diverged ── reconcile(different again) ──▶ diverged (`to` updated, `from` kept)
   diverged ── acknowledge ─────────────────▶ (evicted)
   rejected ── retry ───────────────────────▶ preview
   rejected ── dismiss ─────────────────────▶ (evicted)
   any      ── registerPreview (same key) ──▶ preview (supersedes)
   any      ── task absent from snapshot ───▶ (evicted)
   any      ── project switch ──────────────▶ (cleared)
```

Two transitions carry the intent of the issue and are easy to get wrong:

- **A new preview supersedes a diverged entry.** The user has just re-authored
  that value; they are no longer being asked to spot a difference they have
  themselves overwritten. Keeping the old marker would be noise about a date
  that no longer exists.
- **A second divergence keeps `from`.** `from` is the value the *planner*
  believed, not the value of the previous CPM pass. Two cascading runs must read
  as one move away from what they typed, not a chain of intermediate machine
  states they never saw.

**TTL.** A `preview` entry older than `PREVIEW_TTL_MS` (90 s) is evicted with no
marker. It does not become `diverged`: an un-reconciled preview means we never
received an answer, and claiming a divergence we cannot evidence is worse than
dropping the italic. 90 s is three fallback poll intervals — if the socket is
down and the poll is running, reconciliation has had three chances.

### D2 — Where the state lives

A dedicated zustand store, `stores/reconcileStore.ts`, keyed by `projectId` plus
the entry map.

- **Not React Query meta** — the very refetch that carries the authoritative
  dates replaces the entry it would have to survive.
- **Not component state** — `ScheduleView` unmounts on a tab switch, and the
  issue requires the marker to persist *until acknowledged*, not until the
  planner navigates.

The store holds no dates of its own beyond `from`/`to`; the task cache stays the
single source of what the schedule currently is.

### D3 — Where reconciliation is called

One pure reducer, `reconcile(entries, observations, nowMs)`, called from exactly
two sites — matching the two delivery paths above:

1. The `task_dates_updated` handler in `useProjectWebSocket`, **after** the
   splice. Deliberately *not* inside `applyTaskDatesDelta`: that function is pure
   and shared with `mapTask`'s geometry rules, and giving it a store write would
   make every unit test of bar geometry a store test.
2. `useScheduleReconciliation(tasks)` — an effect in `ScheduleView` that diffs
   the arriving tasks array. This covers the full-refetch path, the fallback
   poll, and first load.

Both call the same reducer, so the two paths cannot drift.

### D4 — Who registers a preview

`useRescheduleTask.onMutate`, where the optimistic patch is already applied, and
`useUpdateTask` when the patch carries `planned_start` / `planned_finish`. This
is one choke point per hook rather than one per call site, so drag, resize,
snap-to-project-start, the milestone date popover and build-mode date edits are
all covered without touching their call sites.

`onError` moves the entry to `rejected` with the extracted DRF reason.

### D5 — 🔴 The "cause" text is not derivable client-side, and we do not invent one

The issue's example toast reads *"Finish moved Oct 13 → Oct 16: the pasted 5-day
spec freeze lands on the July shutdown week."*

**The client cannot produce that sentence.** *(Written before #4170; the
exception dates now reach the browser on `ProjectDetail.scheduling_calendar`,
but the reasoning below still holds — the client knows the holiday exists, not
that it is what moved this task.)* `EffectiveCalendar`
(`packages/web/src/api/types.ts`) carries `working_days` (a weekly bitmask) and
`holiday_count` (**a count**, not the dates). The exception rows that actually
caused the move are never sent to the browser. Neither is the `task_dates_updated`
delta annotated with a reason — it is pure CPM output.

We therefore ship **the fact, not a guess**:

> Finish moved Oct 13 → Oct 16.

…plus a qualifier only where the client can *prove* it from the weekly mask
alone — "Oct 13 is not a working day" — which is exactly the class of cause the
mask can evidence. Where the mask says the old date *was* a working day, the move
came from something the client cannot see (a holiday row, a dependency cascade, a
constraint) and we say nothing further rather than assert a cause.

Inventing a plausible cause is the worst available option: a planner who is told
"the July shutdown week" and finds no shutdown configured will stop trusting
every other marker on the screen.

A server-side `reason` on the CPM delta is the real fix and is **out of scope
here** — filed as a follow-up.

### D6 — Only a task with an open preview can diverge

Divergence is defined **against a local preview**, never against the previous
cached value. A task whose dates change with no open preview is a collaborator's
edit or a CPM cascade onto work the local user did not touch — marking those
would paint the outline on every teammate keystroke.

This is decidable today without new server fields: the presence of an entry *is*
the evidence that this client wrote that value. It also means the strip's count
is honestly scoped — "3 dates changed" means three of *your* dates, which is what
the acknowledgement gesture is for.

Marking cascade moves onto untouched tasks needs the server to say which run
caused them; that is the same follow-up as D5.

> **Amended 2026-08-28 (#3041). The last sentence above was wrong, and the reason
> it was wrong is the part worth keeping.**
>
> It states that marking cascades needs a server change. It does not — the server
> already broadcasts exactly that. `scheduling/tasks.py` builds
> `_member_cpm_delta(moved_tasks)` over *"the subset of `tasks_to_update` whose
> broadcast-relevant fields actually moved"* — the whole project's moved set, with
> no relationship to who wrote — and ships it as `task_dates_updated` (ADR-0091).
> The `useProjectWebSocket` handler splices each delta into the cache, holding the
> old row and the new one in the same closure, and pushes an observation for
> every one. `reconcile()` then dropped them all, three lines later.
>
> So the deferral was real but its stated cause was not, and **that is what makes
> a wrong reason more expensive than a wrong decision**: #2965 later shipped
> `ReforecastPanel` — a section titled "What moved and why", sourced from
> `status === 'diverged'` — and closed. A panel named for this question could show
> every row *except* the rows a planner actually has to defend, and nothing in the
> tracker said the question was open.
>
> The residual concern in the paragraph above is still correct and still enforced:
> marking every *observation* would repaint the outline constantly, because the
> full-snapshot path observes every task on every load and poll. #3041 resolves
> this by making movement an explicit property of the observation
> (`ReconcileObservation.previous`), which only the delta path can supply. A row
> is marked when a committed CPM run moved it — not when it was merely seen.
>
> **Still deferred, and now for the honest reason:** a server-supplied *cause*.
> `caused_by` remains absent rather than guessed. `orderByCausalChain` derives a
> driver from links the client already holds, and `deriveCause` still refuses to
> invent a reason it cannot prove (D5). And one real gap remains server-side:
> when a run moves too many rows to ship as a delta, the broadcast sets
> `truncated` and the client full-refetches — carrying no `previous`, so the
> largest cascades produce no panel rows at all.
>
> **Amended by #3158:** the panel is no longer silent for that run. The
> truncated frame still carries only a `count`, so the client records it as an
> `UnitemizedRun` beside the entry map and the panel states it — "A recalculation
> changed the schedule of N tasks (dates or float), too many to list one by one"
> — with no per-task rows and no driver, because the frame names neither (D5).
> The copy never says "N tasks moved": `count` is the server's moved set, which
> includes rows whose late dates or float alone changed, and on a critical-path
> edit that is every row while a handful of bars move (#2598). The polite
> announcement states the run once, on arrival. A run arriving after the panel
> was dismissed re-opens it; itemized rows after a dismissal do not yet (#4947; but see the 2026-12-06 status note below). Itemizing the run is still server work: #2598's
> option 1 (split the delta so the bar-moving fields always ship) would let
> `previous` survive and make this statement unnecessary for the common case.

> **Status, 2026-12-06:** superseded for #4947. A row that moves again after the
> panel was dismissed (cascade → cascade or diverged → diverged) restamps its
> `since` and re-opens the panel. Two paths record the run statement with the
> "Some changes are not listed." line when a re-read moves dates nothing
> itemized: a `resync_required` (or seq-gap) refetch, and any task poll that
> lands while the socket is not `live` (`snapshotIsTheOnlyNews` in
> `useScheduleReconciliation.ts`). The second includes the socket-`refused`
> Viewer, who never gets frames and only polls (every 5 minutes,
> `REFUSED_POLL_INTERVAL_MS`), so for that role it is the normal path, not a
> fallback.

### D7 — The review strip is a sibling of the forecast bar, not part of it

The issue names "the Forecast strip". Implemented literally that is wrong twice:

- `ScheduleForecastBar` renders `ForecastEmptyState` — or returns `null` — when
  no Monte Carlo run exists. A project that has never run a simulation would get
  **no reconciliation announcement at all**.
- It is `hidden md:flex`. The announcement would not exist on mobile.

So `ScheduleReconcileStrip` is its own docked strip immediately above the
forecast bar, rendered at every breakpoint and **always mounted** — a live region
that mounts at the same moment its text appears is not reliably announced, so the
element is present and empty when there is nothing to say.

`role="status"` + `aria-live="polite"` for the count and the recomputed
announcement. Hard failures (rejections) route to the **existing**
`ariaAssertiveRef` region already threaded into `useScheduleCommit` rather than a
second assertive region — two assertive regions on one view is how announcements
get lost.

### D8 — "Show N changes" filters, it does not open a dialog

A `reviewFilterActive` flag on the store. `ScheduleView`'s visible-task
derivation narrows to tasks carrying a `diverged` or `rejected` entry while it is
on. Acknowledging the last entry turns the filter off, because an empty filtered
outline reads as "your project is gone".

## Alternatives Considered

| Option | Pros | Cons |
|---|---|---|
| **Chosen**: zustand store + pure reducer, two call sites | Survives refetch and unmount; one reducer to unit-test; both delivery paths provably identical | New store; preview registration must be remembered in future mutation hooks |
| Diff two consecutive task snapshots, no preview registration | No mutation-hook changes at all | Cannot tell my edit from a collaborator's — every teammate keystroke marks the outline. Fails D6 |
| Hold reconciliation state in React Query `meta` | No new store | The refetch that carries the authoritative dates is the thing that would have to preserve it. Structurally unsound |
| Component state in `ScheduleView` | Simplest | Marker dies on tab switch; the issue requires persistence until acknowledged |
| Server-computed divergence + `reason` field | Real causes; covers cascades onto untouched tasks | API change, new serializer field, CPM must record provenance. Correct eventual answer, far past this issue's scope. **Amended #3041:** the *cascade coverage* half of this row was already available with no API change — `task_dates_updated` carries the whole moved set (see D6). Only the narrative `reason` still needs server work |

## Consequences

**Easier**

- Every write path gets divergence and rejection surfacing for free by routing
  through the two mutation hooks — no per-call-site work.
- The state machine is a pure reducer over plain data, so the acceptance test
  (`preview → acked → diverged → acknowledged`) is a unit test with no React.
- The two delivery paths share one reducer, so the WS and poll paths cannot
  disagree — the failure mode ADR-0091 had to fix by hand for bar geometry.

**Harder**

- A future mutation hook that writes dates optimistically and forgets to register
  a preview will silently opt out of the whole feature. There is no gate for
  this; the two existing hooks are commented to say so.
- `useRescheduleTask.onError` restores the **entire** `['tasks', projectId]`
  snapshot, so one failed write rolls back unrelated concurrent optimistic
  writes. Pre-existing, made more visible by this change (the rejected row now
  announces itself while its neighbours quietly revert). **Out of scope** —
  follow-up issue.

**Risks**

- The TTL can evict a legitimately slow reconciliation on a very large project,
  dropping the italic without a marker. Chosen deliberately over asserting an
  unevidenced divergence (D1).
- The strip is a second always-present docked element above the forecast bar,
  costing ~28 px of canvas height on short viewports. It collapses to zero height
  when empty.

## Amendment — the preview receives the composed calendar (2026-11, #4170)

The calendar half of the divergence this ADR describes was a data gap, not a
design property. `ProjectDetailSerializer` now carries `scheduling_calendar`:
the `working_days` mask and the exception ranges of
`compose_project_calendar(project)` — the exact value every CPM call site
schedules with, base plus layers with inheritance resolved, not the raw
`Calendar` rows. The Schedule passes it to the drag/resize/keyboard preview
worker at gesture start, and `packages/web/src/workers/workingCalendar.ts`
builds the same predicate as `Calendar.is_working_day` (mask test, then a binary
search over merged intervals). `cpmEngine.conformance.test.ts` now asserts the
holiday and non-Mon–Fri-mask fixtures date-for-date against the Python engine.

**Per-task calendars — decided: one calendar per preview.** The preview applies
the project's composed calendar to every task it recomputes, and is not sent a
`calendar_id` → calendar map. This is exact, not an approximation, for the only
caller there is: the project Schedule previews a subgraph of that project's own
tasks, and both the single-project pass and the program-scoped pass (ADR-0120
D3) schedule each task on its own project's calendar, with lag counted on the
successor's — the same calendar again. A future surface that previews a
subgraph spanning several projects (a program-level drag) would need the map;
it does not exist today, and the server still reconciles on commit if one is
ever built without it.

**Malformed rows.** A `CalendarException` whose end precedes its start is skipped,
with a warning, when the payload is built, so one bad row cannot fail every
project-detail read on that calendar. The CPM path does not skip it.

**Every client-side working-day count uses the same calendar.** The Schedule
resolves one value (`scheduling_calendar`, or the base mask from an older
server) and feeds it to the drag/keyboard cascade, the resize pixel→duration
count, the resize commit's label and no-op guard, and the keyboard nudge step
(`resolveWorkingDayPredicate`). The server's `planned_finish` → `duration`
derivation moved to the same composed calendar
(`project_working_day_duration`); before, it counted on `project.calendar`'s
mask alone while CPM laid the result on the composed calendar, so a resize
across a holiday stored a day too many and landed past the handle. A handle
dropped *on* a non-working day snaps **back** — that day adds nothing to the
count, so the finish is the working day before it — on the preview, the
popover, and the server alike. Whether it should instead consume the next
working day is still #2562's question. A *start* dropped on a non-working day
snaps **forward**, as the server snaps a `planned_start`, and the bar, popover
and optimistic finish step the duration over working days from there (drag,
keyboard and snap-to-floor alike).

For an **in-progress** task a written `planned_finish` moves the stored
duration by the working days the finish moved: `D_new = D_old + wd(early_start
.. handle) − wd(early_start .. early_finish)`, counted on the same calendar from
the remaining-work start (`early_start`, ADR-0752; #4896, decided 2026-12-06).
`duration` is the whole estimate and CPM lays only `duration − elapsed` from
`early_start`, so the earlier rule — store `wd(early_start .. handle)` as the
duration — subtracted the elapsed days a second time and landed the finish short
(the popover read "10d → 8d" for an extension). The worker's preview
(`applyResize`) and the popover (`resizedDurationDays`) apply the same delta, so
the three agree on the number. The committed finish lands **on** the handle only
while CPM's `elapsed` at the task's percent is the same for the new duration as
for the old (10 → 12 days at 40%: 4 and 4). When it is not, the finish lands
`elapsed(D_new) − elapsed(D_old)` working days off the handle — about the task's
percent of the change, short on an extension and long on a shortening — and the
preview, which holds the elapsed days fixed, shows the handle.

**Freshness, and the residual.** The calendar rides on the project detail
(60 s `staleTime`). The writes this client makes that can change it refetch it:
the project's applied calendars, a program's calendar, and the workspace
calendar or its override policy. Writes made elsewhere reach an open Schedule
through `project_calendar_changed`, which now refetches the detail (surfacing its
actor is #3245's remainder). It is emitted by the shared-calendar fan-out
(`_enqueue_calendar_recalc`: a calendar or holiday edit, a program or workspace
reassignment) and, since #4170, by `PUT /projects/{id}/calendars/` (one project's
applied calendars), both deferred to `transaction.on_commit`. What stays stale until the
next refetch is any change that reaches the calendar rows through neither of
those two emitters (an import, a script, the Django admin), and any change made
while this client's socket is down. In both cases the preview is wrong in
the direction this ADR already handles: the commit lands where the server
says, and the reconciliation marker shows it.

What this does not change: the preview is still an estimate (ADR-0599), the
markers in D1–D4 still mark every authored date until the server confirms it,
and D5's refusal to invent a cause stands.

## Implementation Notes

- P3M layer: **Programs and Projects**
- Affected packages: **web** only
- Migration required: **no**
- API changes: **no** — this reads `task_dates_updated` and the tasks list as
  they already exist
- OSS or Enterprise: **OSS** (`trueppm-suite`)

### Durable Execution

1. **Broker-down behaviour**: N/A — no async side effects are dispatched by this
   feature. It is a pure client-side read of results that other paths produce.
   When the broker is down the CPM delta never arrives, no reconciliation
   observation is made, and the preview entry expires by TTL (D1) leaving the
   date unmarked rather than falsely acked.
2. **Drain task**: N/A — no outbox rows are written.
3. **Orphan window**: N/A — no drain.
4. **Service layer**: N/A on the API side. The client-side equivalent is the
   single `reconcile()` reducer in
   `packages/web/src/features/schedule/reconcile/reconcileState.ts`; both call
   sites go through it and neither mutates entries directly.
5. **API response on best-effort dispatch**: N/A — no new endpoint.
6. **Outbox cleanup**: N/A. The client-side analogue is entry eviction:
   acknowledge, supersede, task-absent, project switch, and the 90 s preview TTL
   (D1) — the store cannot grow without bound across a session.
7. **Idempotency**: `reconcile()` is idempotent by construction — it compares the
   observed server value against the stored `expected` and derives the next state
   from that comparison alone. Replaying the same `task_dates_updated` delta (the
   ADR-0236 replay window, or the WS and fallback poll both delivering the same
   run) yields the same entry map. This is why reconciliation is a comparison
   against `expected` rather than a counter or an event log.
8. **Dead-letter / failure handling**: A `rejected` entry is the client-side dead
   letter. It is human-actionable by construction — it carries the server's
   reason and a Retry that re-issues the original mutation — and it persists in
   the pending strip until the user retries or dismisses it. There is no retry
   limit and no backoff: retry is a deliberate human gesture, not an automatic
   one, precisely because the common rejection causes (permission, lock,
   validation) do not resolve on their own.
