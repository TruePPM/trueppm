---
title: "Project templates and import API"
description: "Project templates, import templates, and import provenance."
documentedFor: "0.5"
---

## Project templates

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/project-templates/` | Gallery (filters: `?program=`, `?source_project=`, `?all_versions=`) |
| GET | `/api/v1/project-templates/{id}/` | One template, plus `outline` — the row names it writes |
| POST | `/api/v1/project-templates/{id}/preview/` | Schedule and forecast it without creating anything (ships in 0.5) |
| POST | `/api/v1/project-templates/publish/` | Freeze a project's shape as a template |
| POST | `/api/v1/project-templates/{id}/apply/` | Apply to a project — returns `202` |
| POST | `/api/v1/project-templates/{id}/retire/` | Withdraw it from the gallery (ships in 0.5) |
| GET | `/api/v1/template-applications/` | Adoption records (filter: `?project=`) |
| POST | `/api/v1/template-applications/{id}/undo/` | Reverse one application |

:::note[Ships in 0.5]
The current release has no `?source_project=` filter and the detail read has no
`outline`. Both ship in 0.5, as described here.

Both gallery filters only narrow what you can already see: `?program=` keeps that
program's templates plus the workspace-wide ones, and `?source_project=` keeps the
templates published from one project. A malformed id in either is a `400`. Neither can
surface a program-scoped template from a program you are not a member of.

The detail read adds `outline`, a list of `{name, kind, depth, wbs_path}` in WBS order, where
`kind` is `phase`, `gate`, `milestone` or `task` and `depth` is 0 for a top-level
row. It is read off the same frozen document `apply` writes from. The list endpoint
leaves it out, so the gallery stays small however large its templates are, and
neither endpoint returns the document itself.
:::

### Versions and retiring

:::note[Ships in 0.5]
In the current release the gallery lists every version, `?all_versions=`, `versions`,
`retired_at` and `can_retire` do not exist, and a template cannot be retired. All of this
ships in 0.5.

- **The gallery lists one version of each template**: the newest one that is not retired.
  `?all_versions=true` adds superseded and retired rows. With `?source_project=` that is one
  project's publishing history.
- **The detail read reaches every version.** `versions` lists the chain, newest first, as
  `{id, version, published_at, retired_at}`. `is_superseded` is `true` when a later version
  replaced this one. A superseded version can still be applied by id.
- **`POST /project-templates/{id}/retire/`** takes no body and returns the template with
  `retired_at` set. It also retires every earlier version, and never a later one. Retiring
  twice changes nothing. It returns `403` unless you published the template or are a
  workspace admin; `can_retire` on each row says which, for you.
- **Nothing is deleted.** Applications of a retired template can still be read and undone,
  and one that was already queued still runs. A new `apply` or `preview` returns `409` with
  `code: template_retired`.
- **The name stays taken.** `publish` with `new_version: true` continues the chain, which
  puts the template back in the gallery.
:::

### Publish and apply

Both writes take a JSON body. `publish` requires `project` and `name`; `apply`
requires `project`:

```json
// POST /api/v1/project-templates/publish/
{
  "project": "<uuid>",           // required — the project to freeze
  "name": "House shape",         // required — trimmed, truncated at 200 chars
  "description": "…",            // optional — truncated at 2000 chars
  "source_kind": "workspace",    // optional — provenance chip, defaults to workspace
  "new_version": true            // optional — publish v(n+1) instead of getting a 409
}

// POST /api/v1/project-templates/{id}/apply/
{"project": "<uuid>"}            // required — the project to seed
```

:::note[Ships in 0.5]
`apply` will also take an optional `exclude_phases`: a list of the `wbs_path` of each
top-level row to leave out, as the template's `outline` reports it.

```json
{"project": "<uuid>", "exclude_phases": ["2", "5"]}
```

Those rows, everything under them and every link touching them will not be written. Links
will not be bridged across the gap. The remaining rows keep the paths the template gave
them. Leave the field out, or send `[]`, to apply the whole template.

- An unknown path, a nested path, a value that is not a list of strings, or a list that
  leaves nothing to write will be a **`400`** on `exclude_phases`. Nothing is queued.
- The application will report `excluded_phases`, a list of `{wbs_path, name}`. When it is
  not empty, `result_summary` will also carry `tasks_excluded` and `dependencies_excluded`.
- A second `apply` of the same template while the first is still running returns the first
  application, but only when both leave out the same rows. Otherwise it will be a **`409`**
  with `code: apply_in_progress`.
- While a project has no rows, applying a second, different template before the first
  application finishes will be a **`409`** with the same code. A project that has rows
  will still queue it.
- [Template divergence](/features/project-templates/#template-divergence) will return the
  same `excluded_phases`. They are never part of `removed`.
:::

`name` and `description` are **truncated**, not rejected, when they exceed their
limits. `new_version` is read permissively: `true`, `"true"` and `"1"` all enable
it, anything else is false. Publishing under a name that already exists in the
pool you can see returns **`409`** with `code: name_taken` and a `next_version` —
resend with `new_version: true` to extend that template's chain.

:::note[Ships in 0.5]
The current release accepts `new_version` and any `source_kind` from anyone with
the role on the source project, and every `name_taken` body carries
`next_version`. The rules below ship in 0.5.
:::

Starting with 0.5, `new_version: true` will return **`403`** unless you published
the row being replaced (or are a workspace admin) **and** the new row would land in
the same pool: the same program, or both workspace-wide. A project inside a program
will never supersede a workspace-wide template. In those cases the `409` will omit
`next_version`, and the way forward is a different name. `source_kind: "community"`
will also need a workspace admin (`403` otherwise); `workspace` and `personal` stay
open to any publisher.

Starting with 0.5, `publish` and `publish-preview` will look for the name only in
the source project's program and the workspace-wide pool. If the matching template
belongs to a program you are not a member of (and you did not publish it), the `409`
will omit `template` and `version`, and the preview will return
`existing_template: null`. The preview's `next_version` will be `null` whenever the
name is taken by a template you may not publish a new version of.

`apply` returns **`202 {"queued": true, "application": "<uuid>"}`** — not a task id.
Dispatch is best-effort behind a transactional outbox, so there may be no Celery id
yet (or ever, for a delivery the drain re-dispatches). The **application id** is the
durable handle: it exists the moment the request commits, and `GET
/api/v1/template-applications/{id}/` reports `pending` → `running` → `success` /
`failed`.

On `success`, `result_summary` carries `tasks_created`, `milestones_created` and
`dependencies_created`. Starting with 0.5 it will also carry `warnings`, a list of sentences
naming every link the document held but the apply did not write. Today the only
such link is a Start-to-Start or Start-to-Finish link out of a summary task, which
the scheduler cannot honor ([ADR-0370](/features/scheduler-conventions/)). The key
is absent when nothing was skipped.

The gallery does **not** publish the `structure` document. A gallery reader is a
wider audience than the source project's members, so a whole project's shape
(task names included) must not ride a list endpoint. `task_count` is the server's
count off the frozen document, so it cannot disagree with what apply will write.

`provenance` is the display chip. `source_kind` is stored, so every reader agrees
on `workspace` and `community`; **Yours** is resolved per reader, because it is the
only tier that depends on who is asking.

Publishing and applying both require **Project Manager (Admin)** or above on the
project in question (ADR-0773). Reading the gallery requires only authentication.

**Apply and undo are refused on an archived project** with a `403`, at every role
including Owner — archiving makes a plan read-only, and that is a property of the
plan rather than of the caller. Reads are unaffected: you can still list
applications and poll one on an archived project. **Publishing from an archived
project still works**, because extracting a template reads the source plan and
writes nothing into it. Unarchive the target project first, then re-apply.

**A `failed` application never leaves partial rows.** The claim and the
materialization share one transaction, so any failure rolls the whole seed back —
there is no half-applied state for a client to detect or clean up, `undo` has
nothing to reverse, and `created_task_ids` stays empty. Poll for `error_detail`
and surface it; that is the whole recovery surface.

From 0.5 the application will also report `template_retired`. When it is `true`, a new
apply of the same template returns `409`, so do not offer a retry.

Because apply is asynchronous, a project archived *after* a `202` is refused at
seeding time rather than at request time: the application lands on
`status: "failed"` with `error_detail` naming the archived project, and no rows
are written. Poll `GET /api/v1/template-applications/{id}/` for it — there is no
second `403` to catch, because the request that would have carried one already
returned.

Apply is rate-limited on the shared `seed_import` throttle scope — the same bound
the seed and spreadsheet import paths carry.

### Preview a template's schedule

:::note[Ships in 0.5]
`POST /api/v1/project-templates/{id}/preview/`, the `origin` field, and
`counts.three_point_count` ship in 0.5. So does carrying three-point estimates in a
template; in the current release a template carries single durations only.

The preview answers "when would this finish?" before a project exists. It takes a start
date and, optionally, a calendar, and it writes nothing: no project, no tasks, no stored
forecast.

```json
// POST /api/v1/project-templates/{id}/preview/
{
  "start": "2027-01-04",         // required
  "calendar": "<uuid>"           // optional; null or absent inherits one
}
```

```json
// 200
{
  "template": "<uuid>",
  "template_version": 1,
  "start": "2027-01-04",
  "status_date": "2026-12-24",
  "calendar": {"id": "<uuid>", "name": "Site calendar", "source": "project"},
  "cpm_finish": "2027-02-19",
  "cpm_finish_at_day_start": false,
  "p50": "2027-02-25", "p80": "2027-03-04", "p95": "2027-03-12",
  "p50_at_day_start": false, "p80_at_day_start": false, "p95_at_day_start": false,
  "delta_vs_cpm": {"p50": 6, "p80": 13, "p95": 21},
  "n_simulations": 1000,
  "forecast_diagnostic": {"deterministic": false, "reason": null, "…": "…"},
  "tasks": [
    {
      "id": "<uuid>", "name": "Design", "kind": "task", "wbs_path": "1.1", "depth": 1,
      "duration": 5,
      "optimistic_duration": 4, "most_likely_duration": 6, "pessimistic_duration": 12,
      "early_start": "2027-01-04", "early_finish": "2027-01-08",
      "milestone_at_day_end": false, "total_float": 0, "is_critical": true
    }
  ],
  "warnings": []
}
```

- **The dates are the ones `apply` gives for a project created outside any program.**
  Such a project, created the same day with this start and calendar, gets the same dates,
  float and critical path. Work is never scheduled before today, so a start in the past
  gives later dates; `status_date` is the day used.
- **Percentiles can differ slightly after a real apply.** The same request returns the
  same percentiles all day, but a real project draws its own random sample.
- **`p50`, `p80` and `p95` are `null` when there is no range to forecast.**
  `forecast_diagnostic.reason` says why, with the same codes a Monte Carlo run uses, such
  as `no_estimates`. `cpm_finish` is still there.
- **`calendar.source`** is `project` for the calendar you sent. Otherwise it names where
  the calendar was inherited from: `workspace` or `system_default`. A program's calendar
  is not used, even when the template belongs to a program.
- **`tasks[].id`** is stable for the template's row. It is not the id of a task that
  `apply` will create.

Any signed-in user who can see the template can preview it. Errors:

| Status | When |
|--------|------|
| `400` | `start` is missing or malformed, or `calendar` is unknown (keyed by field); the stored template is unusable (`template`); the schedule cannot be computed (`detail`); the template is over the server's task limit (`code: simulation_cap_exceeded`) |
| `403` | `calendar` was sent while the workspace locks every project to its own calendar |
| `404` | No such template, or you cannot see it |
| `429` | Over the `template_preview` rate limit, 20 a minute by default |
| `503` | The server is busy (`schedule_busy` or `simulation_busy`, with `Retry-After`), or the simulation ran out of time (`simulation_time_exceeded`) |

A gallery row says where a template comes from in `origin`: `trueppm` (ships with the
product), `workspace`, or `program`. `counts.three_point_count` is the number of tasks
that carry an optimistic, most likely and pessimistic duration. At `0`, a preview has no
P50 or P80.

Publishing keeps a task's three-point estimate when all three values are set. In a
project where estimates need approval, only approved ones are kept.
:::

### Phase rollup locks

A **phase** is a non-subtask task with at least one *structural* (non-subtask)
child. A phase's status, percent-complete, and logged time roll up from its
children. Its three-point estimate (optimistic / most likely / pessimistic) and assignee have no rollup: they belong to the tasks inside
it. None of them can be set directly on a phase. The
task serializer exposes a read-only computed boolean, `is_phase`, alongside the
existing `is_summary`:

- `is_summary` — the task has **any** direct WBS child (including drawer subtasks).
- `is_phase` — the task has at least one direct child that is **not** a subtask.

The distinction matters: a leaf broken into drawer subtasks is `is_summary: true`
but `is_phase: false`, and stays fully writable. Only a task with real structural
children is a phase.

Writing one of these attributes onto a phase returns `400` with a stable
error code. Each lock fires **only when the request actually changes the locked
attribute** — a `PATCH` that omits the field, or re-sends its current value, still
succeeds. Nothing rolls up a phase's three-point estimate or assignee, so from 0.5 writing
`null` to either will also succeed, to remove a value left from before the task
had children.

From 0.5, three other write paths will honor the same rule when a task has become a
phase: accepting a velocity suggestion will return `400`
`phase_estimate_rollup_locked`, accepting a suggested assignment will resolve the
suggestion without assigning (`200` with `assigned: false` and a `detail`), and an
inbound task sync will leave the assignee unset and add a warning. Closing a sprint
will also create no velocity suggestion for a phase.

| Write to a phase | Error code |
|---|---|
| `percent_complete` | `summary_rollup_locked` |
| `status` | `phase_status_rollup_locked` |
| `optimistic_duration` / `most_likely_duration` / `pessimistic_duration` | `phase_estimate_rollup_locked` |
| `assignee` | `assignee_on_phase` |
| logging time against a phase (see [Time tracking](/api/reference/resources/#time-tracking)) | `time_log_on_phase` |

Phase → phase dependencies, baselines, and Monte Carlo are **not** restricted —
those are derived/aggregate, not direct writes of leaf-owned values.

### Grouping and ungrouping

Indent requires the phase to already exist, so a flat list can only become structured
from the top down. These two endpoints are the missing primitive: they let a planner
type the work, look at it, select it, and *then* wrap it.

`POST /api/v1/projects/{id}/tasks/group/` takes `{ "task_ids": [...], "name": "..." }`
and creates a phase at the position of the first selected row, moving the selection —
and everything beneath it — inside. `name` is optional; omit it and the phase gets a
placeholder, because the design names the phase last.

**The server may wrap fewer rows than you sent, and says so.** Two rules apply, in
order: any row whose own *ancestor* is also in the selection is skipped (you cannot
wrap a phase together with the work inside it), and the phase is then created on the
parent shared by *most* of what remains. Every skipped row comes back in `left_alone`
with a `reason` of `ancestor_selected` (plus the `ancestor_id` that covered it) or
`different_parent`. Clients are expected to surface this — a group that silently
wrapped four of your six rows reads as a defect.

`POST /api/v1/projects/{id}/tasks/ungroup/` takes `{ "task_id": "..." }` and does the
reverse: the phase's rows move up one level into its position, and the wrapper is
soft-deleted. **Only the wrapper goes** — the lifted rows keep their ids, dependency
edges, resource assignments and estimates, because nothing about them changes except
their WBS path. Dependency edges attached to the *wrapper itself* go with it, as they
do for any deleted task, and are listed in `removed_dependency_ids` rather than
disappearing silently. A phase carrying drawer subtasks is refused with
`container_has_subtasks` instead, since dissolving it would delete them.

**Each endpoint is one transaction, and that is the reason it exists.** Composing
either from repeated `tasks/{id}/reparent/` calls is N+1 un-transacted requests whose
partial failure strands a half-made phase with some rows moved and some not. Here a
rejection at any point — including the dependency-graph check that runs over the
resulting tree — leaves the plan exactly as it was. That also makes the pair mutually
reversible: ungrouping a phase you just created restores the previous layout in one
request. The reverse is not lossless, because ungroup deletes the wrapper row.

Both require plan-authoring authority on the project, and per-row edit authority on
every row that moves — so a Team Member may wrap their own assigned rows but not a
colleague's, and one row they cannot touch refuses the whole operation rather than
applying part of it.

### Batch task writes

`POST /api/v1/projects/{id}/tasks/bulk/` applies many task writes in one request.
It is the endpoint behind paste-many, import, and agent-authored drafting.

**Rows apply independently, and the response is `207`** — not `200`. One
unparseable row out of 38 does not discard the other 37. Every operation is
reported in exactly one of three buckets:

```json
{
  "applied":  [{ "index": 0, "id": "…", "op": "create", "outcome": "created", "task": { } }],
  "rejected": [{ "index": 7, "id": null, "code": "malformed_id", "message": "…" }],
  "skipped":  [{ "index": 9, "id": "…", "code": "tombstoned", "message": "…" }],
  "dependencies": { "applied": [], "rejected": [] },
  "capabilities_denied": [],
  "operation_id": "7c2e…9f",
  "can_undo": true
}
```

`index` — the zero-based position of the operation in the request's `operations`
array — is the correlation handle, **not** `id`. A row rejected because its id
could not be parsed has no usable id to echo back, and a `create` may legitimately
omit one.

From 0.5, `dependencies` will also take `deleted`, a list of link ids between tasks of this
project, and a request may carry only links and no `operations`. Send `created` or `deleted`, not
both. The response will list what was removed under `dependencies.deleted`. This is how one act that
linked many tasks is undone in one request.

`skipped` is a documented no-op, never a failure: a `create` whose id matches a
deleted row, or a classification that crossed a milestone gate.

#### Moving tasks to another parent

:::note[Ships in 0.5]
On the current release `op` is `create`, `update` or `delete`. Move one task per request
with `POST /api/v1/projects/{id}/tasks/{task_id}/reparent/`.
:::

```json
{ "op": "reparent", "id": "…", "data": { "parent_id": "…" } }
```

From 0.5, a `reparent` operation will move a task and its subtasks to the end of another
parent's level. `parent_id: null` will move it to the top level. The checks will be the ones
the single-task endpoint makes, reported per row: `not_found` when the parent is not a task
in this project, and `invalid` with the reason when the task cannot go there, for example
under a milestone or under its own subtask. A task already under that parent will be
`applied` with `outcome: "unchanged"`.

A request that moves tasks will also accept `update` operations, including for the tasks it
moves, but not `create` or `delete`. To create a phase around existing tasks, use
`tasks/group/`.

All the moves in one request will be one change with one Undo. The response will carry its
id in `structural_operation_id` (`null` when nothing moved), and
`POST /api/v1/structural-operations/{structural_operation_id}/undo/` will reverse all of
them. The person who made the moves will be able to undo them whatever `can_undo` says:
that field is about `operation_id`.

#### Shifting a start date

:::note[Ships in 0.5]
On the current release `planned_start` takes a date or `null`.
:::

```json
{ "op": "update", "id": "…", "data": { "planned_start": { "shift_days": 7 } } }
```

From 0.5, an `update` will be able to move a start by a number of calendar days, forward or
back, from the date stored on the server. A change someone else made since you loaded the
plan will be shifted, not overwritten. The duration will stay as it is, so the finish will
move too.

- **Days will be calendar days, as in a dependency lag.** The date will be stored as
  computed. If it is not a working day, the schedule will start the task on the next one.
- **A task with no `planned_start` will be `skipped`** with `nothing_to_shift`. It follows
  its predecessors, so it will move when they do.
- Only `planned_start` will take a shift, and only on an `update`. `shift_days` will be a
  whole number from -36525 to 36525, not 0.
- The result will be treated like a date you sent. A start on or before today will mark a
  task that has not started as in progress.

**Send an `Idempotency-Key` with a shift, and with a `create` without an `id`.** Resending
a move or an ordinary update gives the same result. Resending a shift will move the task
again, and resending a `create` without an `id` will not give the same result.

#### Reading the result

A `create` without a `duration` is legal and stores 1 day. From 0.5, such a row will
be marked with [`duration_is_placeholder`](/api/reference/tasks/) until a later write
supplies a duration.

**The schema publishes `code`, and the set is open.** It is emitted as the
`TaskBulkRefusalCodeEnum` component, so a generated client types it as a union
rather than as `string` and you can branch on it without reading our source. The
"Retry" column is the distinction the enum exists to let you make. The component
is marked `"x-trueppm-enum": "open"` (see
[Open and exhaustive enums](/api/stability/#open-and-exhaustive-enums)), so a later
release may add a code. Treat a code you do not recognize as a refusal that is not
retryable: report the row as failed and do not resend it unchanged.

| `code` | Meaning | Retry? |
|---|---|---|
| `malformed_id` | `id` was not a UUID. Reported before any database query runs | Never — the row is wrong |
| `id_unavailable` | The id cannot be used. Deliberately non-asserting — it does **not** reveal whether the id exists in a project you cannot see | Never |
| `not_found` | No such task in this project | Never |
| `forbidden` | Your role does not permit this row's operation | Only after a role change |
| `invalid` | The row body failed validation | Never — fix the row |
| `conflict` | A database constraint rejected the row | Yes — it may be a lost race |
| `cyclic_dependency` / `self_reference` | The edge would make the schedule infeasible | Never |
| `unresolved_endpoint` | An edge endpoint is not a live task in scope | Yes — the endpoint may exist later |
| `tombstoned` | A `create` whose id matches a deleted row here. A `skipped` no-op, not a failure | No — same request, same non-answer |
| `milestone_gate` | A cascade crossed a milestone, which is a gate rather than a failure. Also a `skipped` no-op | No |
| `nothing_to_shift` | Ships in 0.5. A `shift_days` on a task that has no `planned_start`. Also a `skipped` no-op | No |

The structural-undo surface publishes its own separate set as
`StructuralUndoBlockedReasonEnum` (`undo_blocked_reason` on a
`StructuralOperation`, and `code` in the `409` from `POST .../undo/`). Its values
are `already_undone`, `too_large`, `not_top_of_stack`, `shape_changed`,
`project_archived` (read-side only; the undo `POST` on an archived project is a
`403`), `forbidden` — plus the **empty string**, which means the operation *is* undoable
and is the value you will see most often.

#### Reading undoability off a ledger row

:::note[Ships in 0.5]
On the current release only `StructuralOperation` rows carry this pair, and the
`project` filter is accepted but not declared in the schema.
:::

Every undo ledger reports undoability with the same two fields:
`GET /api/v1/structural-operations/`, `/paste-many-operations/`,
`/bulk-edit-operations/` (from 0.5), `/cascade-classification-operations/`,
`/template-applications/`, and the CSV import status at `GET /api/v1/projects/{id}/import/csv/{import_id}/`.

| Field | Meaning |
|---|---|
| `is_undoable` | May **this caller** undo the row right now? `true` exactly when `undo_blocked_reason` is the empty string |
| `undo_blocked_reason` | Why not, from a closed set. The empty string means it can |

The paste-many, bulk-edit, cascade-classification, template-application and CSV
import rows use `BatchUndoBlockedReasonEnum`: `already_undone`, `not_completed` (a template
application or import that never finished), `project_archived` and `forbidden`
(below Project Manager). A sixth value, `rows_changed`, will appear only in the
[project batch list](#listing-a-projects-batches). Structural rows use `StructuralUndoBlockedReasonEnum` above.
A `true` is not a promise: the undo can still refuse with `unschedulable_change`.

`StructuralOperation.undoable` is a different thing: a capture-time flag that is
`false` only when the region was too large to record. Read `is_undoable`, not
`undoable`. The CSV import's `can_undo` stays as the authority half alone; it equals
`undo_blocked_reason != "forbidden"`.

Every ledger list takes `?project=<uuid>` to return one project's rows.

#### Undoing a batch

Two fields govern the undo, and they answer different questions — read **both**
before offering an Undo control. This is the same pair the classification cascade
publishes, and it works the same way.

| Field | Answers | `null` / `false` means |
|---|---|---|
| `operation_id` | Is there a ledger row to reverse? | The batch created no rows, so nothing was recorded |
| `can_undo` | May **this caller** reverse it? | Your role is below Project Manager on this project |

`POST /api/v1/paste-many-operations/{operation_id}/undo/` reverses the batch's
creates, and it requires **Project Manager or above** — a strictly higher floor than
this endpoint admits. So a Team Member can receive a `207` here, with a real
`operation_id`, and still be refused the undo. `can_undo` is that answer, computed
from the same rule the undo endpoint enforces; read it rather than comparing role
ordinals yourself.

`can_undo` is an **authority** answer only. It does not report the archived-project
refusal (see [Undoing a cascade](#undoing-a-cascade) below), and it does not promise
the ledger row still exists: batch operations are purged after the deployment's
`TRUEPPM_BATCH_OPERATION_RETENTION_DAYS` window, after which the undo is a `404`.

A batch that changed existing tasks will also return `bulk_edit_operation_id` (from
0.5), a separate ledger row for those edits, or `null` when no task's values changed.
`POST /api/v1/bulk-edit-operations/{bulk_edit_operation_id}/undo/` will put back the
values and owners each task had before the batch, on every task nobody has changed
since. The role floor, the archived-project refusal and the retention window will be
the same, and `can_undo` will answer for both ids. A batch that both creates and edits
returns both ids, each with its own undo. `GET /api/v1/bulk-edit-operations/` will list
the ledger rows and `GET /api/v1/bulk-edit-operations/{id}/` will return one, with the
names of the fields it changed but not their recorded values. Accepting the engine's
start dates (`POST /api/v1/projects/{id}/unscheduled/accept/`) will record the same kind
of row. A recalculation in between does not count as a change, even when it moved a
phase's status, unless the batch had set that status itself. Three things will not be
reversed:

- a project start date that the edit pulled earlier;
- a person added to the project roster because the edit made them an owner;
- a dependency-based placement that also created links. It records no bulk-edit row at
  all, because undoing the dates alone would leave the links driving the schedule.

A task whose earlier values a rule now refuses (its sprint has closed, the date would
slip committed work, or it was a plain task and now has tasks under it) will be left as it is and counted in `refused`. If that is
every task, the undo answers `400`, changes nothing and stays available.

A batch that both edits and moves a task will return `structural_operation_id` as well.
Undo the edit first, then the move. Undoing the move changes the task, so the edit's undo
would then keep it as it is, and answer `400` if that leaves nothing to reverse.

#### Listing a project's batches

:::note[Ships in 0.5]
Until 0.5, read each ledger's own collection with `?project=`.
:::

`GET /api/v1/projects/{project_pk}/batch-operations/` will list every batch write on a
project, newest first: pastes, bulk edits, classification cascades, applied templates
and spreadsheet imports. Any project member can read it, on an archived project too.
It will return 25 rows and a `next_cursor`; pass that as `?cursor=` until it is `null`. Rows older than the undo retention window are left out.

| Field | Meaning |
|---|---|
| `kind` | `paste`, `bulk_edit`, `classification`, `template` or `csv_import`. It tells you which `undo` endpoint takes the row's `id` |
| `task_count` | Tasks the batch created or changed |
| `label` | The template or file name. An import's file name is empty for readers below Resource Manager, who cannot read the import either |
| `would_keep_count` | How many of them an undo would leave as they are: changed or deleted since or, for the kinds whose undo deletes tasks (`paste`, `template`, `csv_import`), above a task that stays. It equals the `kept` the undo would report. `null` once undone |
| `changed_fields` | For `bulk_edit`, the task fields it changed |
| `is_undoable`, `undo_blocked_reason` | The caller's verdict, as on each ledger. `rows_changed` means an undo would keep every task, so its endpoint would answer `400` |
| `applied_by` | Who ran it. Readers below Project Manager see only their own name, as in the project changelog. [Template divergence](/features/project-templates/#template-divergence) is different on purpose: it names who applied the template to every member |
| `undo_result` | After an undo, how many tasks were `reversed` and how many `kept` |

Structural operations are not in this list. They undo in order, newest first, and stay
at `GET /api/v1/structural-operations/`.

#### What an undo reports back

Every `undo` action returns its ledger row **plus an `undo` object** carrying what
the reversal actually did. Read it: an undo deliberately leaves behind rows that have
changed since the batch wrote them, and any row above one it leaves, so a non-zero
"kept" count means part of what you asked to reverse is still there.

From 0.5, an undo that would reverse nothing answers `400`, writes nothing and stays
available, where before it answered `200` with a zero count and could not be used again.
The ledger rows' `applied_by` will be `null` for a reader below Project Manager, except
on their own batches.

| Endpoint | `undo` keys |
|---|---|
| `POST /api/v1/paste-many-operations/{id}/undo/` | `deleted`, `kept` |
| `POST /api/v1/bulk-edit-operations/{id}/undo/` (0.5) | `reverted`, `kept`, `refused` |
| `POST /api/v1/cascade-classification-operations/{id}/undo/` | `reverted`, `kept` |
| `POST /api/v1/template-applications/{id}/undo/` | `deleted`, `kept` |
| `POST /api/v1/structural-operations/{id}/undo/` | `restored`, `created_removed`, `deleted_restored`, `dependencies_restored`, `dependencies_skipped` |

The structural undo is all-or-nothing, so its counts always describe a completed
reversal — a refusal is a `409` with no summary at all, including one whose
result would make a task that has since gained a Start-to-Start or Start-to-Finish
link a summary again (`code: "summary_start_link"`, with `blocking_dependencies`;
ships in 0.5). A non-zero `dependencies_skipped` there means an edge was not
re-created, so the restored graph is **incomplete** and the user has links to
redraw: either its other end no longer exists, or (ships in 0.5) it is a
Start-to-Start or Start-to-Finish link out of a task the undo makes a summary again
([ADR-0370](/features/scheduler-conventions/)).

#### Client-minted ids

A `create` may carry its own `id`, and the server takes that UUID as the primary
key verbatim — it is never remapped. This matches the offline sync push, so a row
authored in the planner, pulled to a phone, edited offline, and pushed back travels
under one id the whole way. Omit `id` and the server mints one.

A `create` whose `id` already exists in this project is **not** a duplicate and not
an error: it applies as an in-place edit (`"outcome": "updated"`) under the stricter
edit permission, and never creates a second row.

#### Declaring where rows came from

An optional top-level `origin` names how the rows this batch **creates** were
produced, which the server records on each created row's `source_kind` (the same
provenance column `GET`/history responses expose elsewhere). Omit it and rows
record as hand-authored (`source_kind: "hand"`) — the endpoint's own default,
unchanged. The only value accepted today is `"paste"`, for a client submitting a
pasted block of rows:

```json
{
  "operations": [{ "op": "create", "data": { "name": "Survey", "duration": 3 } }],
  "origin": "paste"
}
```

An unrecognized `origin` is a `400` — it is validated against the listed values,
not free text. A later release may accept more values (the enum is open).
`origin` has no effect on `update`/`delete` ops or on a `create` whose
`id` resolves to an existing row (that applies as an edit, and an edit never
rewrites the row's original provenance).

#### Dependencies

An optional `dependencies.created` bucket writes edges after every task row exists,
so an edge may name a task whose `create` appears **later** in `operations`:

```json
{
  "operations": [
    { "op": "create", "id": "3f1c…a1", "data": { "name": "Survey", "duration": 3 } },
    { "op": "create", "id": "9b40…c7", "data": { "name": "Design", "duration": 5 } }
  ],
  "dependencies": {
    "created": [{ "predecessor": "3f1c…a1", "successor": "9b40…c7", "dep_type": "FS", "lag": 0 }]
  }
}
```

Edges name plain task UUIDs — there is no positional or by-name reference syntax.
Every edge is checked against the dependency-graph guard before any of them is
written; a detected cycle refuses the edges on the cycle path and leaves the task
rows applied.

##### Two permission floors in one request

**Writing edges needs a higher role than writing rows**, and this is the one part
of the endpoint that is easy to get wrong when provisioning a service account. The
check is per edge, so a Team Member's task rows still apply while only their edge
rows are refused — a partial success, not an error.

| Role | Task rows | Dependency edges |
|---|---|---|
| Team Member | ✅ | ❌ `forbidden` per edge |
| **Resource Manager** | ❌ **`403` on the whole request** | ❌ |
| Admin | ✅ | ✅ |
| Owner | ✅ | ✅ |

Read that middle row carefully. The edge check names the Resource Manager band, but
[who may create a task](/api/reference/tasks/#who-may-create-a-task) *excludes* that band from this
endpoint entirely — so a Resource Manager token is refused outright and never
reaches the edge gate its own role appears in. **A service account that writes
dependencies *through this endpoint* must be Project Manager or above.**

**That is a property of this endpoint, not of the role.** A Resource Manager *may*
author dependency edges — see [`POST /api/v1/dependencies/`](#dependencies), which
gates on `IsProjectScheduler` and admits the band. The two rules do not nest: task
content admits Team Member, Admin and Owner and excludes Resource Manager, while
dependency edges admit Resource Manager, Admin and Owner and exclude Team Member
(ADR-0773 §7). Each admits exactly the band the other refuses. This endpoint writes
both in one request and so applies the stricter of the two at the door, which is why
the band that may draw an edge cannot draw one *here*.

When a caller's role cannot author edges at all, the response says so once, at the
top level, rather than leaving you to infer it from N rejected edges:

```json
{ "capabilities_denied": ["dependencies"] }
```

It is `[]` whenever every capability the request used was available — including a
batch that carried no edges, which is not the same claim as "this caller could have
written them". The per-edge `dependencies.rejected` entries are unchanged and still
present; `capabilities_denied` explains them, it does not replace them.

#### Limits and replay

- At most **500 operations** and **500 dependency edges** per request.
- Send an `Idempotency-Key` header. A byte-identical replay returns the stored
  `207` with `Idempotent-Replay: true` and performs no writes at all — see
  [Idempotency](/api/idempotency/).
- Whenever any row commits, the schedule is recalculated and a
  `tasks_bulk_mutated` event is broadcast carrying only the ids that actually
  changed.

Authoring the plan requires Team Member or above. The **Resource Manager** role is
excluded: it sits above Team Member in the role order but cannot edit task content,
so it could otherwise create rows it was then unable to change. Read
`can_author` on the project resource rather than comparing role ordinals yourself.

### Subtree classification

`PATCH /api/v1/projects/{id}/tasks/classification/` declares how a subtree is
governed and how it is delivered, in one call.

**These are two orthogonal fields, not one choice.**

| Field | Values | Means | Inherit bit |
|---|---|---|---|
| `governance_class` | `gated` · `flow` · `hybrid` | a label for which way of working the subtree follows; blocks nothing | **yes** (`parent_governance_inherited`) |
| `delivery_mode` | `waterfall` · `scrum` · `kanban` · `milestone` | how work is executed, estimated, rolled up | no |

The two are not read to the same depth, and it matters if you are integrating.
`delivery_mode` changes what the server computes — rollup, Monte Carlo sampling,
schedule presentation. `governance_class` is stored, inherited, cascaded and
returned faithfully, but only one thing branches on its value today: the `gates`
count in a project template's structure. Set it to describe your plan; do not
expect a different rollup or forecast because a subtree is `gated`.

`scrum` and `kanban` are not interchangeable: a `scrum` node rolls up from
story-point burndown and samples the team velocity distribution in Monte Carlo, a
`kanban` node rolls up from item throughput. Send whichever the team actually runs.

```json
{
  "subtree": "3f1c…a1",
  "cascade": true,
  "governance_class": "gated",
  "delivery_mode": "scrum",
  "preserve_governance_overrides": true,
  "skip_milestones": true
}
```

`subtree` is **required** — the generated OpenAPI schema marks every `PATCH` body
field optional, which under-declares it. Supply `governance_class`,
`delivery_mode`, or both — a request naming neither is a `400`. `cascade: false` classifies the named task alone; otherwise the server
resolves the subtree from the WBS and the caller sends no row list. A cascade
cannot set `delivery_mode` to `milestone` — converting a task into a gate also has
to zero its duration, so that stays a single `PATCH` on the task.

The response is `200`, and it reports each axis separately:

```json
{
  "subtree": "3f1c…a1",
  "matched": 24,
  "rows_written": 21,
  "governance":    { "requested": "gated", "applied": 21, "unchanged": 0,
                     "overrides_kept": 1,    "has_inherit_bit": true },
  "delivery_mode": { "requested": "scrum", "applied": 21, "unchanged": 0,
                     "overrides_kept": null, "has_inherit_bit": false },
  "skipped": [
    { "id": "9b40…c7", "code": "milestone_gate",
      "axes": ["governance_class", "delivery_mode"], "message": "…" }
  ],
  "operation_id": "7c2e…9f",
  "can_undo": true
}
```

`overrides_kept` is `null` on `delivery_mode` — **not `0`**. Only
`governance_class` carries an inherit bit, so only it can have an override; zero
would claim the data had none, where the truth is that the axis cannot have one.
An axis you did not send is absent from the response entirely.

**Three counts, three different questions — do not derive one from another.**
`matched` is how many rows the subtree resolved; `rows_written` is how many of
them were saved; each axis's `applied` is how many rows that *axis* changed.
Summing the two `applied` values does not give you `rows_written`: a row changed
on both axes is counted twice, and a milestone withheld on one axis but written on
the other appears in only one of the two totals. `applied` also says nothing about
columns — a governance write sets `governance_class` and
`parent_governance_inherited` together. If you want "how many tasks did this
change", read `rows_written`.

#### What survives a cascade

- **Explicit governance overrides.** A descendant that declared its own governance
  (`parent_governance_inherited: false`) keeps it, and is counted in
  `overrides_kept`. Send `preserve_governance_overrides: false` to overwrite it.
  The override is governance-only: that row still receives the cascaded
  `delivery_mode`.
- **Milestones.** A milestone's `delivery_mode` is **never** rewritten, under any
  request. `is_milestone`, `delivery_mode: "milestone"` and `duration: 0` are three
  encodings of one fact, and a cascade that broke them would dissolve every gate in
  the phase. `skip_milestones` applies to the *governance* axis on those rows only:
  leave it `true` and a milestone is untouched; send `false` and it takes the
  governance label but still keeps its delivery mode. Either way it appears in
  `skipped` with the axes that were withheld.

The subtree root itself is written with `parent_governance_inherited: false` —
declaring a subtree's governance is what breaking inheritance means — and its
cascaded descendants with `true`.

#### Limits and errors

- At most **2000** resolved tasks. A larger subtree is a `400` with code
  `subtree_too_large` and the matched count; it is never truncated.
- **Permission is all-or-nothing.** If you cannot edit every row in the subtree the
  whole request is `403` and nothing is written. Unlike batch task writes, a
  partially applied cascade would leave the plan asserting a split that is not
  true.
- A project whose dependency graph is already cyclic is a `400` (`cyclic_dependency`)
  — the cascade triggers a recalculation, and an infeasible graph is refused before
  the schedule engine sees it. `detail` names the tasks in the loop by WBS code and
  name; `offending` carries their ids. See
  [Errors and status codes](/api/errors/#400--refused-writes).
- Re-sending an identical request writes nothing: rows already at the requested
  values report under `unchanged`, and no recalculation or broadcast is triggered.
- When something does change, the schedule is recalculated and a
  `tasks_bulk_mutated` event carries the ids that changed.

Authoring requires Team Member or above, with the same Resource Manager exclusion
as batch task writes.

#### Undoing a cascade

Two fields on the response govern the undo, and they answer different questions —
read **both** before offering an undo affordance.

| Field | Answers | `null` / `false` means |
|---|---|---|
| `operation_id` | Is there a ledger row to reverse? | The cascade changed nothing, so nothing was recorded |
| `can_undo` | May **this caller** reverse one? | Your role is below Admin on this project |

`POST /api/v1/cascade-classification-operations/{operation_id}/undo/` reverses the
cascade, and it requires **Project Manager or above** — a strictly higher floor than the Team
Member the apply above admits. So a Member can receive a `200` here, with a real
`operation_id`, and still be refused the undo. `can_undo` is that answer, computed
from the same rule the undo endpoint enforces; read it rather than comparing role
ordinals yourself, exactly as with `can_author` on the project resource.

`can_undo` answers the **role** question only. Both batch undos —
`POST /api/v1/cascade-classification-operations/{operation_id}/undo/` and
`POST /api/v1/paste-many-operations/{operation_id}/undo/` — are separately refused
with a `403` once the project is **archived**, at every role including Owner.
Archiving makes a plan read-only; that is a property of the plan, not of the
caller, so no role clears it, and `can_undo` does not report it. Reading a ledger
row on an archived project still works — unarchive the project to undo.

#### Knowing before you apply

`can_undo` rides the apply response, so it arrives *after* the irreversible act. To
tell a caller **before** they commit a cascade that they will not be able to reverse
it, read `can_undo_batch_operations` on the **project** resource
(`GET /api/v1/projects/{id}/`, and on project list rows). It is the same predicate as
`can_undo`, on a payload you already hold.

| Read | When | To |
|---|---|---|
| `Project.can_undo_batch_operations` | Before the write | Disclose that the act will not be reversible by this caller |
| `can_undo` on the apply response | After the write | Decide whether to offer an Undo control |

Same caveats as `can_undo`: it is a **role** answer only, so it does not report the
archived-project refusal, and it does not tell you whether any *particular* operation
is still reversible — that is `operation_id`. Its scope is the batch-operation ledgers
(cascade classification, paste-many and, from 0.5, bulk edit). It does **not** answer for structural
operations, whose undo rule is *actor-or-Admin* rather than a role floor: the person
who applied one may reverse their own even below Admin.

## Import templates

`GET /api/v1/import-templates/csv/` serves the same downloadable CSV template
used by the in-app import wizard, for scripted use — see
[CSV import](/features/csv-import-export/#download-the-template).

## Import provenance

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/v1/projects/{project_pk}/imports/` | Member+ | Recent imports for the project, newest first — who imported what, when, the outcome, and what the import did not carry over. |

Page-number paginated (`{count, next, previous, results}`; `page`, `page_size`,
default 50, max 200). Each row carries `id`, `filename`, `status`
(`pending` / `dispatched` / `done` / `dead`), `creates_project`, `requested_at`,
`initiated_by` (integer user id; removed in 0.5, see below), `initiated_by_username`
(null once that user is deleted), `task_count` (null until the import worker writes its summary), and
`warnings`.

:::note[Ships in 0.5]
The current release still returns `initiated_by`. In 0.5 the field will be removed
without a deprecation window, because any project member could read user ids from this
list. Render the initiator from `initiated_by_username`, which is unchanged. See
[API stability](/api/stability/).
:::

Readable while the project is archived — it is a read-only provenance surface, so
unlike most project routes it is not gated on `IsProjectNotArchived`.

Rows are purged after `TRUEPPM_IMPORT_RETENTION_DAYS` (**default 7**), so this is a
recent-activity view rather than durable audit history. Full field semantics and the
warning-marker contract are on
[MS Project import & export](/features/msproject-import-export/#list-recent-imports-project-history).
