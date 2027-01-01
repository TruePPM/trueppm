# ADR-1485: Schedule redesign — server surfaces (what-if verdict, variance, commitment-slip gate, headline forecast kind)

## Status
Accepted (2026-11-24)

> **Amendment (2026-11-24, #2563):** D1's accept authority is the existing ADR-0102 gate, `assert_scope_gate_for_project`: project role Admin or above **or** the Scrum Master / Product Owner facet on the project's default team (#1140). "Admin+" elsewhere in this ADR means that gate. Tokens hold no authority under either arm.

> **Amendment (2026-12-02, #5128):** D2's `recompute` runs CPM on the whole committed network rather than the downstream subgraph of the moves, and its ceiling ships at 800 tasks rather than 1,000. See the dated note under D2 for why and for the measured p95 figures.

> **Amendment (2027-01-01, #2562, #1442):** under D1, an Admin can no longer apply their own slip directly while the team has a Scrum Master or Product Owner. Leveling never moves a running sprint's committed work by itself (#1442). Under D9, a drop that moves the project finish always needs Confirm. See the dated notes under D1 and D9. Not built yet.

> **Implementation status (2026-11-24, #5125):** design only. **No endpoint, model, field, or webhook event described here exists yet**: verified 2026-11-24 against `packages/api/src/trueppm_api/apps/scheduling/views.py` (only the Monte Carlo what-if exists), `apps/projects/models.py` (`SprintScopeChange` covers injection only, and `Sprint` has no owner field), and `apps/projects/people_load_views.py`. One D1 decision **reverses current behavior**: today an `api:full` token *can* accept and reject scope changes. `scope-changes/<pk>/accept|reject/` and `sprints/<pk>/scope-changes/accept|reject/` are on the pinned token write surface (`packages/api/tests/apps/access/token_write_surface.txt` lines 276–277, 294–295), and `SprintScopeChangeViewSet` has no token refusal.

## Context

Issue #5125 redesigns the Schedule (canvas Gantt) for PMs migrating from MS Project, Planview and Smartsheet. The design lives on a canvas, the redesign is summarized in the issue, and a STRIDE threat model ran before this ADR. This ADR settles the **server** side: what the redesigned Schedule reads and writes, and where each rule is enforced. It amends no shipped behavior on its own. Web child issues implement the canvas against it.

**P3M layer: Programs and Projects.** Every surface here is scoped to one project or program: the schedule, its baseline, its sprints, its people's load as visible to the viewer. Nothing aggregates across programs, so everything here is **OSS**. The portfolio roll-up the design deliberately left out (a cross-program steering page) would be Enterprise and is out of scope.

Facts this ADR builds on (all verified in code, 2026-11-24):

- **ADR-0102 already has a sprint accept gate, but only for *injection*.** A task linked into an ACTIVE sprint after activation writes a `SprintScopeChange` (PENDING) and sets `Task.sprint_pending`, so it contributes nothing to commitment math until a human accepts. The only writers of ACCEPTED/REJECTED are the human-invoked `accept_scope_change` / `reject_scope_change` services behind a project-role ≥ Admin gate. There is no auto-accept path by design, and `sprint_scope_changed` is notify-only.
- **Nothing gates a date change that pushes committed work past the sprint end.** That is the event the redesign calls a "commitment slip". `task_bulk.py` and the task PATCH path write dates with no sprint check.
- **`Sprint` has no owner field.** The design's "sprint owner" would be a new authorization principal.
- **Per-person load is already privacy-gated.** `/me/people-load/` computes over the viewer's schedulable projects, filtered by `can_read_signal_for_projects(…, "capacity")` (ADR-0104), using `compute_people_load` (ADR-1314). A fully suppressed view returns `all_withheld`.
- **The velocity audience is enforced server-side** (`can_read_signal(…, "velocity")`). Below it, the sprint release forecast (`/projects/{id}/sprint-forecast/`, `ProjectSprintForecastView`, wrapped by the MCP tool `get_release_forecast`) returns `velocity_suppressed: true` with its values nulled.
- **Webhooks** already Fernet-encrypt their signing secrets, allocate a per-subscription sequence number, run retry chains with a circuit breaker, and only `webhooks:manage` may create or update one (#4461).
- **API tokens** are scoped to one project or program. `mcp:read` is safe-methods-only on the MCP read viewsets. A token caller is judged by its minting user's role.
- **Client-side preview is legitimate** (ADR-0599): the WASM engine previews a drag locally, and the server has the last word on commit.

Inputs from the design stage:
- **Threat model.** Its top three risks: a guard enforced only in the UI, the what-if as a people-load oracle and CPU sink, and self-promotion to a new owner principal.
- **A simulated VoC panel** (no real-user signal; persona falsification lines carried in #5125): scope must not change without consent, acknowledgment must not become a bottleneck, the headline forecast kind must never switch silently, and experimental endpoints need a written contract.

## Decision

### D1. No new "sprint owner" principal. Commitment slips extend the ADR-0102 accept gate.

The design's "sprint owner" maps to **the existing ADR-0102 accept authority: project role ≥ Admin**. There is no `Sprint.owner` field and no deputy delegation. Any member holding the authority can decide, which covers time off without a delegation mechanism and removes the self-promotion path the threat model ranked third.

A **commitment slip** is a write that moves the finish of a task that is *committed* in an ACTIVE sprint (a member of `committed_sprint_tasks()`, so `sprint_pending=False`) past that sprint's end date. The finish moves through `planned_start` and `duration`, including the task serializer's write-only `planned_finish` input, which derives `duration`. `Task` has no stored `planned_finish` field. It becomes a new kind of `SprintScopeChange`:

- `SprintScopeChange.kind`: `injection` (existing rows, default) | `slip` (new). A slip row stores the **proposed** start and finish and the requester.
- **The caller holds the accept authority:** the write applies, and a `slip` row is recorded as ACCEPTED immediately with a required reason. Same transaction.
- **The caller lacks it:** the write is **not applied**. The service records a PENDING `slip` row with the proposed dates and returns `409 {"code": "commitment_slip_requires_acceptance", "scope_change_id": …}`. Accepting applies the stored dates through the same write service. Rejecting discards them and returns the reason to the requester.
- **Batching:** all slips produced by one request (a multi-select drag, a bulk placement) share one `batch_id`. Accept or reject can act on a batch or on single rows.
- **Acceptance becomes human-only. This is a new requirement that amends ADR-0102.** ADR-0102 forbids an *auto*-accept path but says nothing about tokens, and today an `api:full` token can accept and reject (see the status blockquote). This ADR changes that: the accept and reject endpoints, for both kinds, refuse `ApiToken` authentication of any scope (session/JWT only). Tokens and agents may *cause* PENDING rows and may read them, never decide them. This is a breaking change for any integration that auto-accepts scope through a token. It removes four routes from `token_write_surface.txt`, needs a role-route-matrix oracle update, and needs an upgrade note in that release.

**Where it is enforced: the task date-write service, not the UI.** Every path that writes `planned_start` or `duration` on a task (directly, or through the serializer's `planned_finish` input) goes through one guard function, `projects/services.py::guard_commitment_slip(...)`. That covers the task PATCH, the Build-mode bulk edit (`task_bulk.py`), "Schedule selected…" placement (D5), the offline sync push (which returns a conflict carrying the same code so the client keeps the row pending), and agent writes. A role-route-matrix test asserts every date-writing route returns the 409 for a non-authority caller.

**Known limit, stated:** the guard is synchronous and covers **direct** writes to committed tasks. A slip caused *downstream* by CPM recalculation (an upstream task moves, and the recalculation pushes a committed task past the end) cannot block, because recalculation is asynchronous (`enqueue_recalculate`). Downstream slips are detected after recalculation and surface as *at risk* in `commitment-status` (D3) plus a `sprint.commitment_at_risk` notice, never silently. The drag verdict (D2) warns about them *before* release, which is where the design puts the decision. The same holds for a structural de-promotion (outdent, ungroup, or undoing a grouping): when a container stops being one, `resync_container_declarations` restores its parked own `duration` (`STRUCTURE_SHADOW_RESTORE_FIELDS`) as a system write with no request, outside the serializer, so the guard never sees it. If that restored duration moves a committed task past the sprint end, it is a downstream slip in this sense: it is not blocked, and it surfaces only through the at-risk path.

*Note (2026-11-24, #2563 implementation):* the guard also does not cover writes that move a committed task's finish without changing its `planned_start` or `duration`. Three are known: changing the task's calendar, changing its constraint date alone, and deleting the last child of an auto-container, which restores `duration` from `own_estimate` in the model layer rather than through a date write. The definition of a slip above stays narrow on purpose: these surface through recalculation like any downstream slip, not through the guard.

*Amended 2027-01-01 (#2562, #1442), decided by Kelly after a simulated persona panel, not a user report. Three changes:*

- **An Admin's own slip waits for someone else.** "The caller holds the accept authority: the write applies" now covers a Scrum Master or Product Owner, and an Admin only when the project's default team has neither. Any other Admin gets the same `409` and PENDING row as a caller without the authority, and cannot accept that row. The Scrum Master, the Product Owner, or another Admin can (ADR-0102, "no accepting your own request", which also states the known limit). Falling back to the Admin when neither role is filled is what keeps single-admin projects working, the reason a "different person must approve" rule was rejected under Consequences.
- **Leveling is stricter (#1442).** It never moves committed work in an ACTIVE sprint by itself, even when the new dates stay inside the sprint. The preview lists that work and the overload it leaves. The person leveling can ask for it to move, and applying the rest of the preview does not wait for the answer. That request uses this gate and this table. Which `kind` it records is open for #1442, because a move that stays inside the sprint is not a slip as defined above. The requester can never accept it, whatever role or facet they hold. When the team has no Scrum Master or Product Owner, or the requester is the only one, another Admin decides, and if there is none the work stays where it is. Work in a sprint that has not started is not protected, because nothing is committed yet. One press of leveling can touch several teams' sprints, which a single date change cannot.
- **Compatibility.** None of this is built. Once it is, an Admin's date write that saves today will return the `409`. That needs an API changelog entry and one release of notice, in which the write still applies and returns a deprecation warning.

### D2. `POST /api/v1/projects/{id}/schedule/whatif/`: read-only, two modes

The verdict a drag shows has two parts with very different costs. They are split rather than paying full server CPM every 400 ms.

- **`mode: "evaluate"`** (default, what the canvas calls on pointer idle): the client sends the **proposed dates of the tasks its WASM preview moved** (≤ 500 tasks per call, a new cap set here; the local preview that produces them is the ADR-0599 carve-out). The server runs **no CPM**. It returns only the server-authoritative facts the client can't compute:
  - `people_load` for the resources assigned to the moved tasks, per affected week, via `compute_people_load` over the caller's schedulable projects gated by the `capacity` signal (the same scoping as `/me/people-load/`). It is limited to the moved tasks' resources, so the endpoint can't be used as a general load oracle.
  - `sprint_commitment`: which committed tasks would finish after their sprint's end, and whether the caller holds the accept authority (so the chip can say "Release to apply" or "Release to review"). *(2027-01-01: for a slip, an Admin whose team has a Scrum Master or Product Owner counts as not holding it. See the dated note under D1.)*
  - `constraints_added`: the Start-no-earlier-than each moved task would receive.
- **`mode: "recompute"`** (for API/MCP clients without a local engine): the server runs CPM through `trueppm_scheduler` (never reimplemented, per principle 5) on the downstream subgraph of the moves. It returns `tasks_moved`, `finish.delta_working_days`, `critical_path.joins/leaves`, plus everything in `evaluate`. It is throttled separately and refused above a live-preview ceiling.

Common rules:
- **One schema for every caller.** `people_load` is always `{visibility: "full" | "count_only", over_allocated_count, items: [...]}`, with `items: []` when count-only. Each item carries `{resource, week, load_pct}`, the same computation as Resources utilization, summing `TaskResource.units`, never `Task.assignee`. A test pins the what-if figure equal to `/utilization/` for the same person-week.
- **Never persists.** A test asserts no write and no outbox row from either mode.
- **Throttles:** `ScopedRateThrottle` scopes `schedule_whatif_evaluate` (per user, burst-friendly, initial 120/min) and `schedule_whatif_recompute` (per user, initial 10/min), following `MonteCarloRunThrottle`. A 429 carries `Retry-After`.
- **Ceiling:** `recompute` returns `200 {verdict: null, reason: "project_above_live_preview_ceiling"}` above a configurable task count (`TRUEPPM_WHATIF_RECOMPUTE_MAX_TASKS`, initial 1,000, to be measured against a p95 budget of 300 ms before shipping). `evaluate` has no CPM cost, so no ceiling.
- **Cache:** results are cached in Valkey for 60 s under (project schedule version, caller visibility class, sorted moves hash).
- **Scopes:** allowed for `mcp:read` (it is a safe read despite the POST verb) and `api:full`. An MCP tool `get_schedule_whatif` wraps it. Published as `x-experimental` (D7).
- **Provenance:** every response carries the `_provenance` envelope (engine version, inputs, `as_of`).

*Amended 2026-12-02 (#5128 implementation):* three departures from the text above, recorded rather than rewritten.

- **Recompute runs CPM on the whole committed network, not the downstream subgraph of the moves.** Which tasks join or leave the critical path depends on the project finish, and any branch of the network can set it, so a pass over the moves' downstream subgraph cannot answer `critical_path.joins/leaves`. Both passes (current and moved) run over every committed task; the ceiling bounds the cost instead.
- **The ceiling ships at 800 tasks, not 1,000.** Measured against the 300 ms p95 budget (50 moves, 20 runs, a dependency chain): recompute p95 was 333 ms at 1,000 tasks and 266 ms at 800; evaluate p95 was 173 ms at 800. The default for `TRUEPPM_WHATIF_RECOMPUTE_MAX_TASKS` is 800.
- **The cache is keyed per caller and per resolved access, not per visibility class.** The people-load scope is the caller's own project set and the accept authority is theirs, so two callers in one class can still differ. The key carries the caller, a digest of their people-load visibility and scope and their accept authority (role or Scrum Master / Product Owner facet), the mode, the sorted moves hash, and a project inputs version read in one query: the project row's scheduling fields and version, task, dependency and sprint high-water marks and counts, an in-SQL digest of the project's bookings, the program's and the workspace's calendar choice, the project's calendar layers, every calendar and calendar exception, an in-SQL digest of every resource's capacity (units, deletion, calendar), and a digest of the project's roster. Bookings on the caller's other projects are not in it; the 60 s lifetime bounds those.

### D3. New reads

- **`GET /api/v1/projects/{id}/baselines/{baseline_id}/variance/?min_days=1`:** signed working-day start and finish Δ per task against that baseline, plus `added` and `removed` counts. Paginated. Same permission as the existing baseline reads (any project member). MCP tool `get_baseline_variance`.
- **`GET /api/v1/sprints/{id}/commitment-status/`:** committed tasks at risk of finishing after the sprint end (from the last recalculation), and open scope changes of both kinds (`injection` | `slip`) with batch, requester, age and proposed dates. Project members read it; the accept/reject actions keep the ADR-0102 role gate. MCP tool `get_sprint_commitment_status`.
- Both are `mcp:read`-reachable and `x-experimental` at first.
- **Variance `summary` (amended 2026-11-25, #2704):** the variance response also carries a `summary` rollup over every row, identical on every page: `tasks_moved`, `tasks_finishing_later`/`_earlier`, `finish_slip_working_days_total`, `top_slip` (with `cause` and `derivation_ref`, per D10.2) and `project_finish` (latest finish in the snapshot and now, and the working-day shift, both read with `finish_reading.latest_finish` like the program KPI; `null` for a `has_cpm_dates=false` baseline, as #4242 excludes it there). Summary tasks are left out of the counts, so one slip is not counted twice. It is additive on the same read, so the project overview's drift panel and the client PDF (#2417) use one shape rather than a second endpoint. It adds no CPM pass, since the top slip joins the page's single `finish_causes` pass, and at most one query, only when a task finishing on the baseline's last day has since been deleted (its WBS path is needed to read the snapshot's finish).

### D4. `headline_forecast_kind`: server-chosen, per caller

`GET /api/v1/projects/{id}/forecast/` (the endpoint `get_schedule_summary` already reads), and through it the export, gains:

- `headline_forecast_kind`: `cpm_monte_carlo | team_velocity`, plus `headline_forecast_reason`.
- **Rule:** `team_velocity` when the project has sprints, enough velocity history for `ProjectSprintForecastView` to return non-null values, **and** fewer than half of its scheduled tasks touch a dependency edge. Otherwise `cpm_monte_carlo`. The thresholds live in one server function and are covered by unit tests.
- **Per caller:** a caller below the velocity audience gets `cpm_monte_carlo` with reason `velocity_withheld`, so the field never leaks velocity. "Every client headlines the same forecast" therefore holds per visibility class.
- **Never silent:** a change of kind for the project emits `schedule.finish_changed` with `headline_forecast_kind` and the reason (only when velocity is shared outward, D6). The UI always labels the kind ("Schedule:" / "Team forecast:").

### D5. "Schedule selected…" placement

A new action on the existing bulk endpoint (`task_bulk.py`): `place_by_dependencies {floor_date, unlinked: "leave" | "chain_in_list_order" | "start_on_floor"}`.

- Sets a start floor on the selected tasks, applies the `unlinked` choice, and triggers **one** recalculation through `enqueue_recalculate`.
- Every task goes through `guard_commitment_slip` (D1), so a placement can produce one batched PENDING slip request.
- **Idempotency** reuses the foundation-layer `idempotency` app. It uses the existing model unchanged: a key is unique per (user, key), the path and request hash are stored for conflict checks, and retention is `IDEMPOTENCY_RETENTION_HOURS` (24 h). A reused key with a different body hash returns 422; a reused key with the same body returns the stored response.
- Batch size is capped at the existing bulk limit.
- The response lists placed tasks, tasks left undated, and unplaceable tasks with a reason.
- The last `unlinked` choice per project is a **client-side** per-user, per-project preference: no server field. Per rule 431, it is read and written only when the login is one person's (not the read-only demo or a shared credential). Verified 2026-11-24: there is no server-side Schedule view-preference store to reuse.

### D6. Webhook events

New events on the existing webhook model and delivery path: `schedule.finish_changed`, `schedule.change_undone`, `sprint.scope_changed` (accept, reject, or direct-with-reason for both kinds), `sprint.scope_change_requested`, and `sprint.commitment_at_risk`.

- **Payloads are ids plus deltas only**: task, sprint and scope-change ids, finish Δ in working days, `headline_forecast_kind`, actor and `on_behalf_of`. **No `people_load`, no names beyond the actor, and no velocity figures.** Consumers fetch details with their own token, which applies their own visibility.
- `schedule.change_undone` references the `event_id` it reverses.
- **`schedule.finish_changed` and the velocity audience (amended 2026-11-25, #5130):** webhook registrants are Admin+, which is below the default `team` velocity audience, and the kind discloses what `/forecast/` withholds from such a caller (D4). The event is **not sent at all** unless the team shares velocity outward (`program_shared`). Sending it with null fields was rejected: it fires only on a switch between two kinds and a new project starts as `cpm_monte_carlo`, so a registrant could count the events and learn the kind. The recorded kind updates either way, so sharing later announces only later switches. When sent, the payload carries `velocity_suppressed: false`, as `sprint.closed` does (ADR-0147).
- **`item_name` on `sprint.scope_changed` (amended 2026-11-26, #5131):** D6 says payloads carry no names beyond the actor. `sprint.scope_changed` has shipped since 0.3 (ADR-0147) with the injected item's `item_name`, and existing subscribers and the Slack formatter render it, so it is **kept** on that event: removing it would break them for a rule written after they were built. The exception is scoped to that one event and field. The new `sprint.scope_change_requested` follows D6 and carries no `item_name`, and no other new D6 event adds a name. Related: `schedule.change_undone` is emitted from the structural-operations undo only; the batch, import-fix and template undo paths and the undo's finish delta are #5151, and `sprint.commitment_at_risk` is registered and emitted by #5127. The OSS webhook cap moves 20→26 with these events and #5121's four changeset events (ADR-1477).
- **Webhook cap (amended 2026-11-27, #5127):** the 20→26 count above leaves out D6's own `sprint.commitment_at_risk`; with it registered the OSS cap is **27** (`OSS_WEBHOOK_EVENT_CAP`).
- **Outbox rows written in the write transaction (amended 2026-12-03, #5251):** D6 asks for the five new events to ride the existing outbox inside the write transaction; the first merge dispatched four of them from `transaction.on_commit` callbacks, so a crash between commit and callback lost the event. `sprint.scope_changed` (every emitter, including the injection accept in `accept_scope_change`, which the first pass of this fix missed), `sprint.scope_change_requested`, `schedule.finish_changed` and `schedule.change_undone` now call `dispatch_webhooks(..., enqueue_on_commit=True)` inside the transaction: delivery rows commit atomically with the change and roll back with it, only the broker enqueue waits for commit, and the drain (`_do_drain_webhooks`, any PENDING row with `attempt_count == 0` older than `_DRAIN_ORPHAN_MINUTES`, whatever its event type) replays an orphaned row. `sprint.commitment_at_risk` already did. No payload or wire change. **Trade-off, judged acceptable:** `_next_delivery_sequence` is an `UPDATE ... RETURNING` on the `Webhook` row, so inside a transaction it holds that subscription's row lock from the dispatch to the commit, and any other dispatch to the same subscription waits. Every converted site dispatches at or near the end of its transaction: the scope accept, reject and slip decisions are a handful of row writes; a deferred slip is recorded after the request's savepoint unwinds, at the end of the request; `announce_change_undone` is the last step of every undo; `note_headline_forecast_kind` holds its own short `HeadlineForecastState` transaction, except in the program recalculation, where it runs inside the program write-back transaction, which already dispatched `schedule.recalculated` (and so already held these row locks) before #5251. The waits are bounded by those tails, not by a whole recalculation. **Lock order and failure mode (corrected 2027-01-01, #1779).** An earlier version of this note said a deadlock here always fails visibly. That was false: `_create_and_enqueue` skipped a webhook on any exception, a database error included. PostgreSQL had then already aborted the transaction, so its COMMIT became a ROLLBACK without an error, the on-commit callbacks ran, and the request answered as if the write had been saved. It was reproduced with two concurrent task deletes, one of them of a committed sprint task. Now:
  - A database error that aborted the caller's transaction is raised, not skipped. A deadlock answers 409 `conflict` and the client can retry; any other database error answers 500. Nothing is saved, broadcast or delivered. One webhook that cannot be rendered is still skipped alone. The signal receivers that log and carry on follow the same rule (`transaction_is_aborted`, `core/db.py`).
  - **Webhook rows are locked last:** task rows, then the project, then recalculation requests, then webhooks. A write that announces more than one event, or that locks more rows after announcing one, runs inside `collect_webhooks()`. It holds the events until the last write, then locks every webhook they go to in primary-key order and writes the deliveries. Task delete, bulk, restore and seeded clean-up, offline sync, ungroup, unscheduled-task placement, and every recorded undo except a cascade classification (which announces one event, last) use it. Taking the project lock before the sprint scope step was rejected: it would put the project before the task rows, against every task edit.
  - **Remaining risk:** writes outside such a block still lock webhooks as they announce each event: the scope-change decisions, a single task update that closes one slip and requests another (`_close_pending_slips`), and the program recalculation. The project lock orders two such writes in one project. Two writes in different projects of a program can still meet in opposite orders on program webhooks. PostgreSQL aborts one of them, and that one now fails as described above.
- **Every recorded undo announces itself (amended 2027-01-01, #5151):** `schedule.change_undone` was sent for structural operations only. It is now sent once for the undo of any recorded batch: paste, bulk edit, cascade classification, template and CSV import, through one helper (`projects/change_undone.py`) that writes the delivery rows in the undo's transaction. `event_id` is the ledger row's id and `operation_kind` its `BatchOperationKind`, or the gesture for a structural operation. **Finish delta:** the recalculation runs after the commit, so the undo cannot know the finish it leads to. The event carries `project_finish_before`; the other half is `project_finish` on the next `schedule.recalculated`. Holding the event until the engine has run was rejected: it would tie a fact about the undo to a run that can fail or cover other edits too.
- **Delivery:** at-least-once, using the existing sequence number per subscription. A stable `delivery_id` is exposed for consumer idempotency.
- **Dead-letter list and replay:** permanently failed deliveries remain listable. `POST /webhooks/{id}/deliveries/{delivery_id}/replay/` is allowed **only** for `webhooks:manage`, matching the reasoning in #4461. Retention is 14 days.

### D7. Stability contract for the new reads

**This is a new convention. Neither extension key exists anywhere in the tree today,** so the schema generator needs a small hook to emit them, and the API docs need a page that defines them. What-if, variance and commitment-status ship in `openapi.json` with `x-experimental: true` and a `x-stability-window` stating at least two minor releases' notice before a breaking change. Responses carry `Deprecation`/`Sunset` headers when one is scheduled, and every change gets a changelog fragment. The public parity table marks each drawn mark as exists / experimental / not built. The UI depends on none of these until the schema is published.

### D8. Notifications

`sprint.scope_change_requested` and `sprint.commitment_at_risk` notify every member holding the accept authority:
- **In-app notice: unmutable**, so a commitment change cannot pass silently. **This needs a new mechanism.** The nearest existing one, `DND_BYPASS_EVENTS`, only bypasses do-not-disturb, not a user's mute, so child 8 adds a non-mutable flag for these two in-app event types. First it confirms whether any per-event in-app mute exists at all: the comment on the `DND_BYPASS_EVENTS` model calls them "signals a muted bell must never swallow", but `notifications/services.py` uses the set only for DND. If no per-event mute exists, the flag reduces to adding these events to the bypass set.
- Email and other channels follow each member's preferences.
- Everyone else, including the requester when the decision lands, follows their preferences, with in-app as the default.
- One batch produces one notice.

> **Amendment (2027-01-01, #5672): a slip applied directly is announced too.** D8 covered only changes that await a decision. An accept-authority holder who applies a slip with a reason (D1) decides it alone, and the actor and reason reached no inbox.
>
> - **The other accept-authority holders get one notice per batch and project**, naming the actor, the task or tasks, the expected finish and the reason. The rows are written in the slip's own transaction and rewritten as the batch grows, like the pending notice.
> - **It is unmutable in-app**, as "Accepted cost of D1" below requires: one person may apply their own slip only because the others who hold the authority are certain to be told. It is sent as `sprint.commitment_at_risk`, one of the two unmutable events above, because it says what that event means: committed work is now expected to finish after the sprint ends. No event type is added. No webhook is sent here: `sprint.scope_changed` already announces the slip, and the `sprint.commitment_at_risk` webhook stays with the check after a recalculation. That check can still send its own notice for the task. Email follows preferences. A lead told this way is left out of the plain `sprint.task_rescheduled` fan-out to the sprint team.
> - **The reason goes only to people the Decisions log admits** (`decisions_services.decision_reader_ids`, the same rule as `can_read_decisions`). A Product Owner seated as a Viewer holds the authority but not the log, so their notice says that a reason exists and not what it is.
> - **The assignee is told, as `task.due_date_changed`**, unless the write path sends its own reschedule notice. Only the single-task `PATCH` does, when the start moves. So a duration-only slip is announced on every path, and a start move is announced here for a bulk edit, a placement and a sync push. The notice goes to whoever holds the task after the write, so a slip that also reassigns it tells the new assignee and not the old one, and the reason follows the new assignee's own access to the log. An assignee who was told as a lead does not get this notice; the `PATCH` still sends them its plain reschedule notice for a moved start. This one is mutable.
> - **An Admin's own slip (see the 2027-01-01 note under D1, not built yet):** once that rule ships, an Admin whose team has a Scrum Master or Product Owner no longer applies their own slip directly. It becomes a PENDING request, announced by `sprint.scope_change_requested` above, and this amendment covers only the slips that still apply directly.
> - **Not covered:** a PENDING slip that someone later accepts. Accepting one sends no inbox notice to the requester or the assignee.

### D9. Amends ADR-0067 (pull-to-commit)

ADR-0067 made Confirm the only commit path for a canvas reschedule or resize. This ADR amends it to a **hybrid** model, because the drag verdict (D2) can now say when a drop is consequence-free:
- **Clean drop:** no critical-path change, no over-allocation, no commitment slip, and the people-load check has returned. It commits on release, with Undo.
- **Every other drop** keeps ADR-0067's Confirm.
- An added Start-no-earlier-than constraint is shown on the chip but doesn't by itself force Confirm.

*Amended 2027-01-01 (#2562):* a drop that moves the **project finish**, earlier or later, is not a clean drop. It needs Confirm, which shows the finish before and after, and the what-if reports it as its own entry in `review_reasons`. It is an open enum, so clients must already accept new values there. Like every D9 rule this reads the dates and not the gesture, so moving a bar follows it as well as resizing one. Not built yet.

Confirm is a step for people. `commit_mode` stays advice to a client and blocks no write, so it does not stop a token. Whether tools may move the finish at all is #5674.

*Open for #2562:* how `evaluate` learns the new finish. It runs no CPM (D2), and its conservative critical-path check looks only at critical tasks and later starts, so lengthening a non-critical task past its float comes back as `apply` today. Options are a check of the added duration against stored float that errs toward review, the finish from the client's preview (never trusted alone, per ADR-0599), or `recompute` on release. Whatever is chosen must ask when it cannot tell.

ADR-0067's status gains an "Amended by ADR-1485 (hybrid commit)" note when this ADR is accepted. The web change ships in child 10.

### D10. AI-readiness additions (ai-review, 2026-11-24, after acceptance)

These come from the `ai-review` gate run on #5125 after acceptance. There is no new endpoint shape, so architect was not re-invoked. `enterprise-check` on the same day classified all 18 child issues as OSS: the 14 rows below, plus 4 pre-existing issues that each cover part of a row (#2991, #5065, #4314, #481). Both results are recorded on #5125.

1. **The commit classification is a server field.** The what-if response (D2) carries `commit_mode: "apply" | "review"` and `review_reasons: ["critical_path_change" | "over_allocation" | "commitment_slip" | "people_load_unchecked"]` (a project-finish reason joins these, per the 2027-01-01 note under D9). The canvas chip and D9's routing read it, with no client threshold logic, so an agent learns the same answer from the same call. Child: #5128.
2. **Provenance on rows.** Variance rows (D3) and commitment-status at-risk rows carry `cause` (the server's one-line derivation summary, the same text the steering export prints) and `derivation_ref: {task_id, quantity: "early_finish"}`, which are exactly the existing arguments of `get_schedule_derivation(project_id, quantity, task_id)`. The derivation explains the task's *current* finish. The baseline side of the Δ is already on the variance row itself, so the tool needs no baseline argument. Children: #5129, #5127.
3. **Agent writes are audited.** Token-originated activity lands in the hash-chained `AgentAction` audit (ADR-0112 §1.3):
   - a token-caused slip records `requires_approval`;
   - a token calling accept or reject records `refused` with reason `identity`;
   - a token placement (D5) records one entry per batch, with per-task outcomes.

   Children: #2563, #5132.
4. **Decision memory.** Slip accept and reject reasons, direct-with-reason slips, and PM re-estimate notes feed the project Decisions view (ADR-0167), and the structured store (#1059) when it lands. **Mechanism:** the ADR-0167 view is built from task notes flagged `decision=True`, so each decided slip, and each direct-with-reason slip, writes a task note with `decision=True` on the affected task. Its author is the decider (or the actor, for direct-with-reason), and its body states the outcome and the reason. A batch writes one note per task. Visibility follows the existing `can_read_decisions`. The exact note wording is settled in the child. Child: #2563.
5. **AI boundary.** Single-approver gate, ephemeral what-if and single-project webhooks are all OSS. The Enterprise counterpart is **multi-approver chains or delegated authority for commitment slips**. It is not built here, and nothing in OSS anticipates it beyond the existing notify-only `sprint_scope_changed` signal.

## Alternatives Considered

| Option | Pros | Cons |
|---|---|---|
| **A. New `Sprint.owner` + deputy delegation (the canvas's wording)** | Matches the design copy; one named person | A new principal with no grantor: the threat model's #3 self-promotion risk. Duplicates ADR-0102's authority with different semantics. A single owner is a bottleneck; delegation adds a time-bounded grant model to build and audit |
| **B. Extend ADR-0102's accept gate to slips (chosen)** | One authority, one audit table, one no-auto-accept invariant. Time off is covered by role, not delegation | Copy changes from "sprint owner" to "someone who can accept scope changes". Alex's "team consent" is met at Admin+, the same bar injection already uses (narrowed 2027-01-01, see D1) |
| **C. Guard in the Schedule UI only** | Cheapest | Bypassed by bulk edit, the API, sync replay and agents: the threat model's #1 risk |
| **D. Apply the slip immediately and mark it pending (like `sprint_pending`)** | The bar moves at once | CPM would schedule against unaccepted dates; downstream tasks move on a change nobody accepted |
| **E. Server CPM on every pointer idle (single-mode what-if)** | One code path | About 1 ms per task per call at a 400 ms cadence: a CPU sink at 1,000+ tasks. The client already has the dates from WASM |
| **F. Headline kind global per project, ignoring the velocity audience** | "Same headline everywhere" literally | Leaks velocity to callers below the audience |

## Consequences

- **Easier:** commitment protection is one mechanism for injection and slip. Integrators and agents get typed, throttled reads and ordered webhooks. The drag preview stays fast because CPM stays on the client.
- **Harder:** every date-writing path must call `guard_commitment_slip`, and a new path that forgets it reopens the hole. The role-route-matrix test is the mitigation. The offline sync client must handle the new conflict code.
- **Risks:**
  - Acceptance latency could stall PMs. Measure "time to decision" on `SprintScopeChange`. The panel's falsification line: refuted if requests are answered within a day.
  - Downstream slips are warned about but not blocked (the stated limit).
  - The evidence thresholds in D4 are guesses until real projects exist (house data is authored demo only).
- **Accepted cost of D1:** a caller who holds the accept authority can apply their own slip directly, with a required reason. That is transparency (a recorded event plus an unmutable notice to the other accept-authority members), not the team's consent. A "different person must approve" rule was rejected for now because it would block single-admin projects. *(Narrowed 2027-01-01: see the dated note under D1.)*
- **Revisit triggers for D1.** Add a per-sprint "decider" designation that *narrows* the authority (additive, not a reversal) if beta shows either:
  - a team member learning of a change to their committed sprint work only after it committed, or
  - the people who should decide sprint scope (PO, delivery lead) not holding Admin on their projects.
- **Canvas copy amended (2026-11-24):** "sprint owner" became "people who can accept scope changes (Admin+)", and deputy delegation was removed. The design otherwise stands.

## Child-issue split (filed 2026-11-24, all 0.5)

Filed issues by row:
- 1 → #2563 (rewritten)
- 2 → #5127
- 3 → #5128
- 4 → #5129
- 5 → #5130
- 6 → #5131
- 7 → #5132, plus #2991 for the phone path
- 8 → #5133
- 9 → #5134, plus #5065 for summary and milestone marks
- 10 → #5135, plus #4314 for the Confirm content and #481 for tap-to-pin
- 11 → #2417 (rewritten)
- 12 → #5136
- 13 → #5137
- 14 → #5138

The six pre-existing issues carry dated fidelity notes. The epic #5125 holds the same map.

| # | Child | Package | Depends on |
|---|---|---|---|
| 1 | Commitment-slip gate: `SprintScopeChange.kind`, `guard_commitment_slip` on every date-write path, 409 contract, batch accept/reject. Also token refusal on accept/reject (a behavior change: update `token_write_surface.txt`, the role-route-matrix oracle, and the release's upgrade note) | api | — |
| 2 | `commitment-status` read + MCP tool + at-risk detection after recalculation | api | 1 |
| 3 | Schedule what-if (`evaluate` + `recompute`), throttles, cache, ceiling, MCP tool | api, scheduler (call only) | — |
| 4 | Baseline variance read + MCP tool | api | — |
| 5 | `headline_forecast_kind` + reason; summary, export, MCP | api | — |
| 6 | Webhook events, `delivery_id`, dead-letter replay under `webhooks:manage` | api | 1, 5 |
| 7 | "Schedule selected…" `place_by_dependencies` with Idempotency-Key | api, web | 1 |
| 8 | Notifications for scope requests and at-risk: a new non-mutable in-app flag (`DND_BYPASS_EVENTS` covers DND only) | api, web | 1, 2 |
| 9 | Canvas layers, density, baseline halo-where-changed, whiskers, minimap, stubs | web | 4 |
| 10 | Hybrid commit + touch drag (amends ADR-0067; closes #481) | web | 1, 3 |
| 11 | Steering snapshot export preset with "why the dates moved" | web | 5 |
| 12 | Phone flows, Mine lens, dark mode | web | 9, 10 |
| 13 | Parallel DOM listbox → tree: needs its own ADR superseding the ADR-0776 listbox decision | web | — |
| 14 | Agent-task fields (executor kind, agent state, `on_behalf_of`): data model before the glyph; extends ADR-0112 | api | — |

## Implementation Notes
- P3M layer: Programs and Projects
- Affected packages: api, web, mcp (new read tools); scheduler is called, not changed
- Migration required: yes. `SprintScopeChange.kind` (default `injection`, a populated table: add with a default, no constraint), the proposed-date fields, and `batch_id`. Per migration rule 7, no unique constraint is added to the populated table.
- API changes: yes. Three new reads, one new bulk action, a 409 contract on date writes, new summary fields, five webhook events, and one replay endpoint.
- OSS or Enterprise: **OSS** (single project/program). `sprint_scope_changed` keeps firing through `dispatch_extension_signal()` for Enterprise audit receivers. No new extension point.

### Durable Execution
1. **Broker-down behaviour:** notices and webhook events are written as outbox rows in the same transaction as the scope-change or date write (CLAUDE.md principle 6), using the existing webhook and notification outbox helpers. Recalculation uses `enqueue_recalculate`. The what-if and the three reads are pure reads with no async side effects.
2. **Drain task:** reuses the existing webhook delivery drain and notification drain. Semantics match: one event per row. The new `sprint.commitment_at_risk` detection runs inside the existing post-recalculation hook, so no new drain is needed.
3. **Orphan window:** inherits the existing drains' thresholds (5 min webhooks, 10 min schedule requests).
4. **Service layer:** new functions `projects/services.py::guard_commitment_slip`, `record_commitment_slip`, `decide_scope_change_batch`; `scheduling/services.py::evaluate_whatif`, `recompute_whatif`. Placement goes through `task_bulk.py` and then `enqueue_recalculate`.
5. **API response on best-effort dispatch:** date writes and placement return synchronously (200, or the 409 for a slip). Recalculation follows the existing `{"queued": true}` convention where it already applies.
6. **Outbox cleanup:** the existing 7-day purge. Dead-lettered webhook deliveries are kept 14 days for replay, then purged.
7. **Idempotency:** placement by Idempotency-Key (D5). Scope decisions are guarded by `select_for_update` on the `SprintScopeChange` rows and a status check (PENDING only), so a double accept is a no-op 200. Webhook consumers dedupe on `delivery_id`.
8. **Dead-letter / failure handling:** the existing webhook retry chain and circuit breaker; permanent failures go to the dead-letter list, replayable by `webhooks:manage`. Notification failures follow the existing notification retry policy.

### On Acceptance
- [x] Open issues naming this ADR re-read against the settled decision:
      `python3 scripts/adr-accepted-issue-sweep.py --adr 1485` → **0** flagged (1104 open issues scanned, 2026-11-24).
- [x] Any issue carrying pre-ADR scope rewritten (title and body), led by a dated correction note: **1**. #5125 was re-read by hand because the sweep ranks by date and the issue was filed the same day. It had already been rewritten on 2026-11-24: the title went from "sprint-owner guard" to "commitment-slip gate", and the body got a dated correction note removing D1's rejected owner and deputy scope.
- [x] Amendment notes added under the Status of ADR-0067 (hybrid commit, D9) and ADR-0102 (token refusal on accept/reject, D1). #5125's body was already corrected on 2026-11-24 (dated note; D1's rejected "sprint owner + deputy" scope removed). Re-read it on acceptance anyway, together with any child issue filed before acceptance.
