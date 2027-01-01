---
title: Errors and status codes
description: The two error response shapes, the stable machine-readable code values you can branch on, and what the API stability contract guarantees about them.
documentedFor: "0.5"
---

TruePPM returns errors in **two different shapes**, and the difference decides
whether you get a machine-readable `code` to branch on. Knowing which is which is
the whole point of this page — it is the thing you would otherwise have to
reverse-engineer.

For what a version bump may and may not change, see
[API stability](/api/stability/). For webhook delivery failures — a separate
surface with its own retry semantics — see
[Webhooks](/features/webhooks/#delivery-retries).

## Unrecognized query parameters are ignored

A query parameter the endpoint does not recognize is **silently ignored**: the
request succeeds with `200` and the parameter has no effect. It is not rejected
with a `400`. A mistyped filter such as `?is_phse=true` therefore returns the
unfiltered list, which looks the same as a filter that matched everything.

Because the response gives no signal, a client that depends on a filter should
guard against a typo itself:

- Validate parameter names against the operation's `parameters` in the published
  [OpenAPI schema](/api/reference/#interactive-schema), ideally in a test or at
  client-generation time.
- Check a known-filter response. Send the filter against data whose answer you
  know, and fail if the result is not narrowed.

No strict mode that rejects unknown parameters ships today. If one is added it
will be linked here and announced in the changelog.

## Shape 1 — field validation errors

Serializer validation failures return a map of **field name → list of messages**,
with the HTTP status `400`:

```json
{
  "planned_start": ["This field is required."],
  "duration_days": ["Ensure this value is greater than or equal to 0."]
}
```

Ordinary validation errors carry **no refusal `code`**, and the individual messages are not
stable. Django REST Framework keeps a code for each internally but renders only the message.
The exceptions are the named
[refusals that keep their field-keyed body](#refusals-that-keep-their-field-keyed-body).

A `code` key can still appear here — but as a *field name*, not as the envelope's
machine code. See [When a field is named `code`](#when-a-field-is-named-code).

**Branch on the field key. Never match on the message text.** The strings come
from DRF and Django validators and can change with a framework upgrade.

### A field's value is not always a flat list

A field key holds a list of messages only when the field is a scalar. When it is
a **list field** or a **nested object**, the errors nest to match the payload, so
that you can point at the element that was rejected rather than at the field as a
whole:

```json
{
  "hidden_views": {"0": ["Not a valid string."], "3": ["Not a valid string."]},
  "calendar": {"overlays": ["Unknown role."]},
  "tasks": [{}, {"name": ["This field is required."]}]
}
```

- **List field** — an object keyed by the **item index** as a string. Only the
  failing indices appear; `"0"` above means the first element of the array you
  sent.
- **Nested object** — an object keyed by **subfield name**, recursing the same
  way.
- **List of objects** — an array with one entry per item you submitted, in order,
  and `{}` in the slots that validated.

One exception to the index keying: a constraint on the **list as a whole** — a
length bound, or the fact that what you sent was not a list at all — has no failing
item to point at, so it reports as a nested object under `non_field_errors` instead:

```json
{"hidden_views": {"non_field_errors": ["Expected a list of items but got type \"str\"."]}}
```

A client that assumes every list field's errors are index-keyed will look for
`"0"` and find nothing. Check for `non_field_errors` at each level as you descend.

Nesting is as deep as the payload is, and the **leaves are always lists of
message strings**. A client that assumes `string[]` at the first level will fail
to parse the majority of settings-shaped payloads — walk the value instead, and
treat any non-list as another level to descend.

Non-field validation errors arrive under the `non_field_errors` key, and
authentication or permission failures arrive as a bare `detail`:

```json
{"detail": "You do not have permission to perform this action."}
```

### A few refusals are a bare array, not an object

`non_field_errors` is where a **serializer's** object-level validation lands. A
handful of endpoints refuse from the view itself, before or without a serializer,
by raising a validation error on a single message. DRF wraps that message in a
list and puts it on the wire as a **top-level JSON array** — there is no
enclosing object, and therefore no key to look under:

```json
["This dependency is not pending acceptance."]
```

Three operations answer in this shape, and the OpenAPI schema declares it for
each of them:

- `POST /api/v1/dependencies/{id}/accept/`
- `POST /api/v1/dependencies/{id}/reject/`
- `POST /api/v1/slip-conflicts/{id}/acknowledge/`

A client that assumes every `400` body is an object will throw on these before it
can read the message. Check whether the parsed body is an array first; if it is,
the messages are the elements. As with Shape 1, the strings are prose and are not
a contract — branch on the status and the endpoint, not on the text.

## Shape 2 — structured errors (with a stable `code`)

Failures that a client is expected to *handle differently* — not merely report —
return a flat object carrying a stable `code`:

```json
{
  "detail": "Cannot set progress on a task with no start date.",
  "code": "progress_requires_anchor"
}
```

`detail` is for humans and may be reworded at any time. `code` is the contract.
Some codes carry extra keys; those are noted in the tables below.

The codes on this page are the complete set of values that appear in this shape.
If an endpoint returns a bare `detail` with no `code`, treat it as a generic
failure of its HTTP status class.

### When a field is named `code`

The two shapes share a body, so a Shape 1 field key can collide with a Shape 2
envelope key. Two fields in the API are named `code` — a program's and a
project's short identifier — and one is named `detail`. When one of those fails
validation, DRF keys its errors by field name like any other field, and the
result reads like Shape 2 until you look at the type:

```json
{"code": ["Ensure this field has no more than 12 characters."]}
```

**Discriminate on the type, not on the key's presence.** A refusal `code` is
always a **string** drawn from the vocabulary below. A list or object under
`code` — or under `detail` — is Shape 1 field validation of the field of that
name:

```js
const refusal = typeof body.code === "string" ? body.code : null;
```

`if (body.code)` is the form that breaks: on the twenty-one operations that
accept a `code` field — `POST`, `PUT` and `PATCH` on programs and projects, plus
the actions that reuse those request bodies — it hands you an array of human
sentences where a stable identifier was expected. This affects only the two names
the envelope uses; every other field key is unambiguous.

## Structured error codes

### 400 — refused writes

| Code | Meaning | Extra keys |
|------|---------|-----------|
| `idempotency_key_too_long` | The `Idempotency-Key` header is longer than 255 characters. Raised by the idempotency layer before the endpoint runs, on any `POST`, `PUT`, `PATCH` or `DELETE`. See [Idempotency](/api/idempotency/) | — |
| `nul_byte` | Ships in 0.5. The query string, or a text value in the request, carries a NUL (`0x00`) byte, which cannot be stored or compared. A query-string refusal happens before the endpoint runs, on any method, including `GET`. Remove the byte and resend. A field a serializer validates reports it as a Shape 1 field error instead, with no `code` | — |
| `same_baseline` | Ships in 0.5. `GET /projects/{id}/baselines/{from}/compare/{to}/` was given the same baseline as both `from` and `to`. Choose two different baselines | — |
| `invalid_uuid` | A query filter (for example `?task=`), a header or another non-path parameter carried a value that is not a UUID. The body is `{"detail", "code"}`. A malformed UUID in the URL path is a `404` instead | — |
| `unpaired_surrogate` | A text value carried a lone UTF-16 surrogate (`\ud800`), which cannot be stored as UTF-8. Remove it and resend | — |
| `parse_error` | The request body is not parseable JSON. Distinct from `invalid_body`, which parsed but is not an object | — |
| `non_project_category_required` | Ships in 0.5. `POST /me/time-entries/` (or a `PATCH` of a task-less entry) carried a `category` that is not `pto`, `admin` or `training`. Time with no task must be non-project time. Raised as a field error on `category` | — |
| `invalid_body` | The request body parsed as valid JSON but is not an **object** — a top-level array, string, or number. No field is at fault; the envelope is the wrong shape. See [Non-object request bodies](#non-object-request-bodies) | — |
| `confirm_required` | `PATCH /workspace/` tried to turn Agile off while a sprint is active, without `confirm_text` set to the workspace's exact name, or with the name set but `counts_as_of` missing or expired while the areas being turned off hold data. See [Workspace areas](/administration/workspace-areas/) (ships in 0.5) | `active_sprint_count`; `counts` and `counts_as_of` when the areas hold data |
| `counts_required` | `PATCH /workspace/` tried to turn off an area that holds data, with no active sprint at stake, and `counts_as_of` was missing or expired. Send back the `counts_as_of` from this response. See [Workspace areas](/administration/workspace-areas/) (ships in 0.5) | `counts`, `counts_as_of` |
| `invalid_project` | `GET /schedule-tasks/` was called without a valid `project` UUID (ships in 0.5) | — |
| `schedule_too_large` | `GET /schedule-tasks/` refused: the project has more tasks than a single Schedule read serves. Read them through the paginated task list instead (ships in 0.5) | `task_count`, `limit` |
| `progress_requires_anchor` | Progress was set on a task with no date to anchor it to. From 0.5, `suggested_action` is `assign_sprint` when the task's project is not pure Waterfall (its effective methodology is Agile or Hybrid) and `set_planned_start` when it is | `suggested_action` |
| `reorder_deprecated` | Ships in 0.5. A `PUT` or `PATCH` to `/tasks/{id}/` tried to change `priority_rank`. Rank is computed by the server; use `POST /tasks/{id}/reorder` instead ([ADR-0217](/features/scheduler-conventions/)). A body that repeats the task's current rank is not refused. The refusal also applies to bulk edit (that row is rejected) and to sync upload (the batch is refused with 400 and rolled back). This is a breaking change from 0.4, where the write was accepted. The body is `{"code", "detail", "endpoint"}` | `endpoint` |
| `milestone_rollup_locked` | The value is rolled up to the milestone and cannot be set directly | `suggested_action` |
| `child_of_milestone` | A milestone is a zero-duration gate and cannot be given children | — |
| `summary_start_link` | Ships in 0.5. Indent, outdent, reparent, or restoring a task from the trash would give a task its first child while it drives a Start-to-Start or Start-to-Finish link, and a summary may not drive one ([ADR-0370](/features/scheduler-conventions/)). Nothing was moved; retype or delete the listed links first. A task create that would do the same answers a field error under `parent_id` with this code beside it, and no `blocking_dependencies`. Group and ungroup report the same code (400) when their result would leave such a link; structural undo reports it as a `409` (see the undo endpoint) | `blocking_dependencies` (indent, outdent, reparent, restore, structural undo); `offending` (group, ungroup) |
| `summary_descendant_link` | Ships in 0.5. Indent, outdent or reparent would put a summary task over a task it is linked to, so a link would run between a summary and one of its own subtasks. The scheduler treats that as a cycle and could not recalculate the project ([#4705](https://gitlab.com/trueppm/trueppm/-/issues/4705)). Nothing was moved; delete or change the listed links first | `blocking_dependencies` |
| `unschedulable_change` | Ships in 0.5. A write would leave a dependency graph the schedule recalculation refuses for a reason the two codes above do not name — most often a summary link and a differently typed link on one of its subtasks resolving to the same pair of tasks ([#4828](https://gitlab.com/trueppm/trueppm/-/issues/4828)), or a Finish-to-Finish or Start-to-Finish link into a parent that the write turns into a summary by giving it its first scheduled subtask ([#5046](https://gitlab.com/trueppm/trueppm/-/issues/5046)). It also covers a loop or collision that exists only across the projects of a program, and a delete that empties a parent, or a move that empties a task which became a parent by gaining a subtask, when scheduling that parent by its own status again would stop the recalculation. Indent, outdent, reparent, deleting a task, restoring one from the trash, restoring a whole project from the trash (`POST /projects/{id}/restore/`, with no `offending`, so no link is left out in its place and nothing is restored), undoing a paste, a spreadsheet import or a template application (each `POST .../undo/`), `POST /tasks/delete-untouched-seeded/`, and attaching or detaching a recurrence rule (`POST`/`DELETE /recurrence-rules/`) answer `400` with this code. A refused undo or sweep removes nothing, and the same request succeeds once the link is changed. A task `PATCH` will report it as a field error under `status` or `type`, and a task create under `parent_id`, each with `code` beside the field. A refused `tasks/bulk` row, whether it creates, updates or deletes, carries the generic row code `invalid`, with the reason in its `message`; a delete refused on its own is reported as deleted when a later delete in the same batch removes its parent. The mobile sync upload reports the row, updated or deleted, in `conflicts` with this code and commits the rest of the batch. Inbound task sync does not refuse: the task lands unattached, or keeps its old status, and the response's `warnings` says why. Nothing was written; a project already failing to recalculate is not refused | — |
| `zero_duration_not_milestone` | A write set an existing, non-zero duration to `0` on a task that is not a milestone — removing the estimate without saying what the row became. Send `is_milestone: true` (or `delivery_mode: "milestone"`) to make it a gate, or a duration of at least `1` to keep it as work. Creating a task at `duration: 0`, or re-writing a `0` that is already `0`, is **not** refused — an unestimated row is legal | `suggested_action` |
| `guardrail_blocked` | A configured guardrail refused the write | `rule`, `suggested_action` |
| `sprint_committed_dates_locked` | Ships in 0.5. A write set `planned_start` or `planned_finish` on a `BACKLOG`-status task that has no `planned_start` and belongs to a planned or active sprint. Its timing comes from the sprint, so it is refused for every role. Sprint tasks in any other status (`NOT_STARTED`, `IN_PROGRESS`, `REVIEW`) are **not** refused, so Gantt drag and **Commit start** still work, and neither is rescheduling a sprint task that already has a date. The task's read-only `dates_locked_by_sprint` field reports the same verdict ahead of the write; remove the task from the sprint to date it directly (`suggested_action: "remove_from_sprint"`). On the bulk endpoint the rejected row carries the generic code `invalid` and this code appears only in its message, consistent with the closed bulk refusal code set. Creates are not refused | `suggested_action` |
| `base_url_not_allowed` | The supplied integration base URL is not permitted | — |
| `invalid_token` | The password-reset uid+token pair is bad, unknown, or expired | — |
| `weak_password` | The new password failed validation | `messages` |
| `last_plan_layout` | Ships in 0.5. A write to `/api/v1/projects/{id}/views/` (hiding a view, `apply-seed/` or `reset/`) would leave the Plan tab with no layout. Nothing was saved; show another Plan layout first | — |
| `pin_limit_reached` | Pinning this project/program would exceed the account's configured pin cap | — |
| `webhook_limit_reached` | You already have five [personal webhooks](/features/webhooks/#personal-webhooks), the most one person can have. Delete one first (ships in 0.5) | — |
| `invalid_graph_input` | The submitted dependency graph is malformed and cannot be interpreted | — |
| `self_reference` | A task in the graph depends on itself. Restoring a task from the trash (`POST /tasks/{id}/restore/`) also returns it, in 400 form, when the restored rows would link a summary to its own subtask; nothing is restored. A whole-project restore (`POST /projects/{id}/restore/`) does not refuse for that: it leaves that link deleted and lists it under `skipped_links`, and answers this code only when the cause is not a link the restore brings back (ships in 0.5) | `offending` |
| `cross_project_dependencies` | Ships in 0.5. `PATCH /projects/{id}/` changing `program`, or `POST /programs/{id}/split/`, would put the two ends of a dependency in different programs. Answered with `409`; nothing is changed | `count`, `dependencies` (at most 50) |
| `cyclic_dependency` | The dependencies form a cycle. Restoring a task from the trash (`POST /tasks/{id}/restore/`) also returns it when the restored rows would link a summary to its own subtask; nothing is restored. A whole-project restore (`POST /projects/{id}/restore/`) does not refuse: it leaves that link deleted and lists it under `skipped_links` (ships in 0.5) | `offending` |
| `cross_project_slip_blocked` | The program's slip policy is **Block new links** and the predecessor of a cross-project link is behind its baseline by at least the program's threshold (ships in 0.5). `422` from `POST`/`PATCH /dependencies/` and `POST /dependencies/{id}/accept/`, with `threshold_days`; a per-row rejection from `tasks/bulk/`. The body does not identify the predecessor. May succeed later. |
| `subtree_too_large` | The targeted subtree exceeds the per-request cascade cap | `matched`, `max` |
| `calendar_has_no_working_day` | The project's working calendar defines no usable working day, so sprint cadence/dates cannot be generated — fix the calendar in calendar settings first | — |
| `not_a_sample` | `POST .../programs/{id}/shift-sample-dates/` refused: the program is not sample data, so it has no anchor date to shift from | — |
| `no_anchor_recorded` | `POST .../programs/{id}/shift-sample-dates/` refused: the sample was loaded before #3481 and carries no recorded anchor date — reload the sample instead of shifting it | — |
| `write_not_grantable` | Ships in 0.5. `PATCH /agents/{id}/scope/` asked for `write` on an area. The committing write path ships in 0.6, so the server refuses it whatever the client sends; nothing was changed. The message is in `scope` | — |
| `above_principal` | Ships in 0.5. `PATCH /agents/{id}/scope/` asked for a level above what the person the agent acts for can do now. An agent never exceeds its person, including when a workspace Admin edits it; nothing was changed. The message is in `scope` | — |
| `user_not_found` | Ships in 0.5. `POST /resources/{id}/link-user/` named a user id that does not exist or whose account is inactive. Nothing was linked | — |
| `user_deactivated` | Ships in 0.5. `POST /resources/{id}/link-user/` named a user who is deactivated in this workspace and cannot sign in, so work linked to them would be nobody's. Nothing was linked | — |
| `invalid_scope` | Ships in 0.5. `PATCH /agents/{id}/scope/` named an unknown area or level; nothing was changed. The message is in `scope` | — |
| `commitment_not_available` | Ships in 0.5. `POST /projects/{id}/baseline-decisions/` set `commitment_moved`, but the plan has no computed finish to move the commitment date to. Nothing was written | — |
| `decision_not_in_program` | Ships in 0.5. `POST /projects/{id}/baseline-decisions/` linked a program decision that does not exist, was deleted, belongs to a different program than the project, or belongs to a program you are not a member of. The four cases share one code so that the answer does not confirm a decision you cannot read. Nothing was written | — |

### Schedule computation refusals

Ships in 0.5. `GET /api/v1/projects/{id}/schedule/derivation/`,
`GET /api/v1/projects/{id}/schedule/driving-chain/` and
`GET /api/v1/programs/{id}/schedule/` compute a critical path while you wait, and
each API process bounds how many it computes at once.

| Code | Status | Meaning | Extra keys |
|------|--------|---------|-----------|
| `schedule_busy` | 503 | Every CPM slot in the API process is taken (`CPM_ON_READ_MAX_CONCURRENT`). Retry after the `Retry-After` header. From 0.5 the commit endpoint, the recompute schedule what-if, the Monte Carlo what-if and the bug-report export will also answer it | — |

### Monte Carlo refusals

`POST /api/v1/projects/{id}/monte-carlo/` and `GET .../monte-carlo/whatif/` refuse
with the structured envelope below. These bodies predate the `code`/`detail`
envelope and still carry the older `error`/`message` keys with identical values;
branch on `code`. `error` and `message` are retained for 0.x clients and are
slated to fold into the single envelope with the rest of the 1.0 contract cleanup.

| Code | Status | Meaning | Extra keys |
|------|--------|---------|-----------|
| `simulation_cell_cap_exceeded` | 400 | The requested runs x tasks product exceeds the server's `MC_CELL_CAP`. `max_runs` is the largest count this project admits | `max_runs`, `task_count` |
| `simulation_busy` | 503 | The API process is already running its maximum number of concurrent simulations. Retry after the `Retry-After` header | — |
| `simulation_time_exceeded` | 503 | The simulation ran past the server's wall-clock budget (`MC_WALL_CLOCK_BUDGET_SECONDS`) and was stopped. No `Retry-After`: retry with a smaller `n_simulations` | — |
| `simulation_queue_unavailable` | 503 | The simulation could not be queued because the task broker refused it. Delivered on the failed task run's `result_summary` (with `status_code`), not as the `POST` response; run again shortly | `status_code` |
| `simulation_cap_exceeded` | 400 | The simulation count or task count is above the operator-set `MC_SIMULATION_CAP` / `MC_TASK_CAP` (`TRUEPPM_MC_SIMULATION_CAP`, `TRUEPPM_MC_TASK_CAP`). Before 0.5 this was `402` with `tier: "team"` | `max_runs`, `max_tasks` |

`simulation_cap_exceeded` ships in 0.5 answering `400` like the other Monte Carlo
size refusals; it used to answer `402 Payment Required` with `tier: "team"`.
Integrators should branch on `code`, not on the status alone.

The task-write refusals — `progress_requires_anchor`, `milestone_rollup_locked`,
`zero_duration_not_milestone`, `guardrail_blocked` and (from 0.5)
`sprint_committed_dates_locked` — come from the task
serializer itself, so they arrive with the **same body** from every endpoint that
writes a task through it: `POST /api/v1/tasks/`, `PATCH /api/v1/tasks/{id}/` and the offline
[sync upload](/features/offline-sync/#upload-endpoint), where one refused row
refuses the whole batch with this `400`. The retro [pull-to-sprint](/features/retrospective/) action (`POST /api/v1/sprints/{id}/retrospective/action-items/{item_id}/pull-to-sprint/`, from 0.5) does not go through the serializer: it runs only the sprint guardrail evaluator, so it can return just `guardrail_blocked` and `phase_in_sprint_forbidden`, with the same body as the task update path. The other exception is `sprint_committed_dates_locked`,
which applies to **updates** only (`PATCH`, bulk update and create-as-edit, sync update):
creating a task with a sprint, `BACKLOG` status and a date is not refused. On the bulk endpoint
(`POST .../tasks/bulk/`) a refused row is instead reported per row in `rejected[]`
with the code `invalid`. The specific code appears only in that row's message, because
the per-row code set is closed.

### Non-object request bodies

Every write endpoint that reads named fields from the body expects a JSON
**object**. A top-level array is legal JSON, so it reaches the endpoint and is
refused with `invalid_body`:

```bash
curl -X POST .../api/v1/sprint-task-outcomes/{id}/toggle-demo/ \
    -H 'Content-Type: application/json' -d '[{"demo_ready": true}]'
```

```text
400
{"code": "invalid_body", "detail": "Request body must be a JSON object."}
```

This is a **client-construction** error, not a validation failure: no field is
named because the request has no fields to name. The usual cause is a client that
serializes a one-element list where the endpoint takes a single object, or a shell
pipeline that wrapped a payload in `[…]`. Send the object itself.

Two consequences worth knowing:

- **An empty object `{}` is a valid envelope** and is *not* refused here — it
  proceeds to per-field validation, which may then report a required field. `{}`
  and `[]` are different errors and say so.
- Endpoints that take multipart uploads (CSV and MS Project import) reject a JSON
  body earlier, with **415 Unsupported Media Type**, and never reach this code.

`invalid_graph_input` is refused as a **whole batch**: a malformed graph has no
identified cycle path, so there is no principled subset of edges to reject.

`self_reference` and `cyclic_dependency` carry `offending` — the node ids
implicated. For `self_reference` that is the single offending id; for
`cyclic_dependency` it is the ordered cycle path with the first id repeated at
the end:

```json
{
  "code": "cyclic_dependency",
  "detail": "Circular dependency: 1.1 — Design → 1.3 — Build → 1.1 — Design. Remove one of those links to schedule this plan.",
  "offending": [
    "3f2a…",
    "9b1c…",
    "3f2a…"
  ]
}
```

**`detail` is prose and `offending` is data — do not parse one for the other.**
`detail` names each task by its WBS code and name, which is the reference the plan
itself shows, so a person reading the refusal can find the tasks. It is bounded:
past four members the chain elides its middle to `… (N more)`, so a long cycle
never produces a proportionally long sentence. `offending` stays the raw, complete
ordered id list — branch and highlight rows on that.

A cross-project edge is cycle-checked over the whole program, so a batch edge can
close a cycle that runs through tasks in a project you cannot read. That edge is
still rejected row by row as `cyclic_dependency`, but each unreadable node in
`offending` is an empty string (`""`): the path keeps its length and discloses no
task id.

From 0.5, a batch with many links refused as circular will give the full path for the
first ones only. A later refusal will list the refused edge itself, as predecessor,
successor, predecessor, or the loop already stored when there is one.

**The direct `POST/PATCH /dependencies/` cycle refusal carries two deprecated
legacy keys alongside the pair above (#3800).** That endpoint's `CycleDetectedError`
predates the `code`/`offending` contract and is a different exception from the one
above (`InfeasibleGraphError`, raised by the bulk graph guard), so its `detail` is
the bare machine string `"cyclic_dependency"` — not the prose shown above — and it
carries an additional `cycle` key: the same ordered path as `offending`, resolved to
rich `{id, name, hex_id}` objects instead of bare ids:

```json
{
  "code": "cyclic_dependency",
  "detail": "cyclic_dependency",
  "offending": ["3f2a…", "9b1c…", "3f2a…"],
  "cycle": [
    {"id": "3f2a…", "name": "Design", "hex_id": "AAA1"},
    {"id": "9b1c…", "name": "Build", "hex_id": "BBB2"},
    {"id": "3f2a…", "name": "Design", "hex_id": "AAA1"}
  ]
}
```

**A cycle node in a project you cannot read arrives blank.** A cross-project edge
is cycle-checked over every project in the program, so the path can run through a
project you hold no role on. That node keeps its place in `cycle` and `offending`,
but every field is withheld — `{"id": "", "name": "", "hex_id": ""}` in `cycle`,
`""` in `offending` — so the refusal never discloses another team's task. The two
tasks you linked are always named. Every other node — including other tasks in
the linked tasks' own projects — is named only if you are a direct member of its
project: a program-level role alone is not enough, even though it lets you link to
a task in that project, and even where the program schedule or a dependency's
counterpart card would show you that task. A node is
also blank when its task was deleted while the check ran. Render a blank node as
a generic label rather than treating it as malformed.

`detail` and `cycle` are kept on the wire, unchanged from before #3800, for one
minor so an already-shipped client survives without a server-version check. They
are scheduled for removal in a future minor — branch on `code` and `offending`,
the pair every other 400 in this table uses.

**Coming in 0.5: a dependency whose summary expansion cannot be scheduled will be
refused on `dep_type`.** Until then such a write is accepted and every later
schedule recalculation fails. `POST /dependencies/` and
`PATCH /dependencies/{id}/` will expand a summary task's links down to its leaf
tasks, as the schedule engine does. When a new or edited link would land on the
same pair of leaf tasks as an existing link of a **different** type — for example
Finish-to-Finish from a task, beside an existing Finish-to-Start from the summary
that contains it — the write will be refused with a plain field error rather than
a `code`:

```json
{
  "dep_type": [
    "Dependencies 'Phase' → 'Ship' (FS, lag 0d) and 'Design' → 'Ship' (FF, lag 0d) both resolve to leaf link 'Design' → 'Ship' with different types (FS vs FF); a task pair can hold only one dependency type. Remove one link or change its type to match."
  ]
}
```

Two links of the **same** type on one leaf pair will still be accepted; the larger
lag applies. Tasks you cannot read will be named `another task`. A project that
already holds a conflicting pair will not block unrelated edges, so the pair can
be repaired by re-typing or deleting one of the links.

`subtree_too_large` carries `matched` (how many descendants the request would
have touched) and `max` (the cap), so a client can say how far over the limit it
is without parsing the sentence in `detail`. Both are **strings**, not numbers —
DRF renders a validation detail through `ErrorDetail`, a `str` subclass.

### Refusals that keep their field-keyed body

:::note[Ships in 0.5]
The codes in this section reach the response body from 0.5. In 0.4 these refusals carry only their message, with no `code` key (`child_of_milestone` is carried by the restructure operations only).
:::

These refusals keep the body they would otherwise have (`detail`, `non_field_errors`, or the
refused field's name) and gain a `code` key beside it:

```json
{"status": "Phase status is rolled up from its children and cannot be set directly.", "code": "phase_status_rollup_locked"}
```

Only `code` is new, so **do not treat every key of a `400` body as a field name**: a string
under `code` is the refusal code (see [When a field is named `code`](#when-a-field-is-named-code)).
When one request trips several of these, `code` names the first.

| Code | Status | Meaning |
|------|--------|---------|
| `attachment_too_large` | `400` | The file is over the size limit |
| `attachment_unsupported_mime` | `415` | The file type is not on the allow-list |
| `attachment_content_mismatch` | `415` | The file's bytes contradict its declared type |
| `attachment_image_unreadable` | `400` | The image is incomplete or damaged, so its metadata cannot be removed |
| `attachment_unsupported_scheme` | `400` | An external link is not `http` or `https` |
| `attachment_file_xor_url` | `400` | Send a file or an `external_url`, not both and not neither |
| `attachment_count_cap` | `400` | The task has the maximum number of attachments |
| `comment_body_too_long` | `400` | The comment is over the length limit |
| `comment_reply_depth` | `400` | Replies cannot be replied to |
| `comment_edit_window_closed` | `400` | The window for editing the comment has closed |
| `comment_count_cap` | `400` | The task has the maximum number of comments |
| `mention_resolution_failed` | `400` | An @mention could not be resolved (`skipped_users`, `skipped_groups`) |
| `reaction_unsupported_emoji` | `400` | The reaction emoji is not supported |
| `note_body_too_long` | `400` | The note is over the length limit |
| `note_edit_window_closed` | `400` | The window for editing the note has closed |
| `note_count_cap` | `400` | The task has the maximum number of notes |
| `signed_url_external` | `400` | The attachment is an external link and needs no signed URL |
| `signed_url_invalid_ttl` | `400` | `ttl` is not an integer |
| `signed_url_ttl_out_of_range` | `400` | `ttl` is outside the permitted range |
| `signed_url_backend_unsupported` | `501` | The storage backend cannot sign URLs |
| `sync_id_collision` | `409` | A client-generated task id already exists in another project; regenerate it and re-upload |
| `milestone_signal_conflict` | `400` | `is_milestone` and `delivery_mode` disagree |
| `milestone_targeted_by_sprint` | `400` | The milestone flag cannot be removed while a sprint targets it |
| `subtask_on_phase` | `400` | A phase cannot take subtasks |
| `summary_start_link` | `400` | On a task create: the parent drives a Start-to-Start or Start-to-Finish link, so it cannot take its first child |
| `unschedulable_change` | `400` | On a task create or `PATCH`: the write would leave a schedule that cannot be recalculated |
| `summary_rollup_locked` | `400` | A summary task's percent complete is computed |
| `phase_status_rollup_locked` | `400` | A phase's status is computed |
| `legacy_status` | `400` | On a task create or `PATCH`: `ON_HOLD` is a legacy status and cannot be set (re-sending it on a row that already holds it is allowed) |
| `phase_estimate_rollup_locked` | `400` | A phase has no three-point estimate of its own (clearing a leftover one is allowed from 0.5) |
| `assignee_on_phase` | `400` | A phase cannot be assigned (clearing a leftover assignee is allowed from 0.5) |
| `phase_in_sprint_forbidden` | `400` | A phase cannot be placed in a sprint |
| `range_too_long` | `400` | Ships in 0.5. `GET /me/reports/export/`: the days asked for touch more than 13 weeks |
| `time_log_on_phase` | `400` | Time cannot be logged against a phase. From 0.5, starting a timer answers this as an object (`detail` and `code`) where 0.4 answered a bare array |
| `invalid_filter_value` | `400` | On `GET /tasks/`, from 0.5: a shared filter key carries a value it does not take. The body is keyed by the parameter ([Task filters](/api/reference/tasks/#filters)) |
| `invalid_three_point_estimate` | `400` | The three-point estimates are out of order |
| `actual_dates_out_of_order` | `400` | The actual finish is before the actual start |
| `actual_date_in_future` | `400` | An actual date is in the future |
| `actual_date_outside_span` | `400` | An actual date is outside the permitted project span |
| `actual_finish_requires_signoff` | `400` | An actual finish needs a status that has been signed off |
| `field_not_for_kind` | `400` | Ships in 0.5. On a resource: the field does not apply to its `resource_kind`; send `null` to clear it ([Resource kinds](/api/reference/resources/#resource-kinds)) |
| `concurrency_required` | `400` | Ships in 0.5. `concurrency` was `null` on a non-human resource |
| `concurrency_conflict` | `400` | Ships in 0.5. `concurrency` and `max_units` were both sent and disagree |
| `calendar_conflict` | `400` | Ships in 0.5. `calendar` and `calendar_preset` were both sent |
| `concurrency_not_whole` | `400` | Ships in 0.5. `max_units` on a non-human resource is not a whole number of 1 or more, or a roster `units_override` for one is not a whole number |
| `capacity_not_restated` | `400` | Ships in 0.5. A kind change would give the stored `max_units` a new meaning (send `concurrency` or `max_units` with it), or would do so to a roster `units_override` (change that override first) |
| `usage_ceiling_incomplete` | `400` | Ships in 0.5. `usage_ceiling` and `usage_ceiling_unit` go together |
| `task_kind_duplicate` | `400` | Ships in 0.5. Two rows of a resource's `task_kinds` have the same name, ignoring case ([Kinds of task](/api/reference/resources/#kinds-of-task)) |
| `task_kind_empty` | `400` | Ships in 0.5. A row of `task_kinds` has neither a `throughput` nor a `review_minutes_per_unit` |
| `reviewer_not_a_person` | `400` | Ships in 0.5. The named `reviewer` is not a person, or is the resource itself |
| `resource_is_reviewer` | `400` | Ships in 0.5. A person who reviews another resource cannot change kind |
| `resource_has_current_work` | `400` | Ships in 0.5. The resource has a booking that has not ended or an assignment on an unfinished task, which a change between a person and another kind would reinterpret; remove them first ([Changing the kind](/api/reference/resources/#changing-the-kind)) |
| `resource_linked_to_user` | `400` | Ships in 0.5. A person linked to a user account cannot change kind; unlink it first |
| `resource_has_rate` | `400` | Ships in 0.5. A person with an hourly rate cannot change kind; clear the rate first |
| `agent_requires_session` | `400` | Ships in 0.5. An API token cannot set a resource's `agent` |
| `commitment_slip_reason_required` | `400` | A `slip_reason` is required to move committed work |

A bulk endpoint that reports refusals per row keeps its own closed set of row codes.

### 403 — refused by policy

The ownership refusals below carry `code`. A caller whose **role** is refused before
the ownership check runs (a Viewer deleting a comment, for example) gets a bare
`{"detail": "..."}` with no `code`, so treat `code` as optional on these operations.

| Code | Meaning |
|------|---------|
| `scope_accept_forbidden` | The caller may not accept this scope-injection request |
| `attachment_delete_forbidden` | The caller is neither the attachment's uploader nor a Project Manager or above |
| `comment_edit_not_author` | Only the comment's author may edit it (the edit *window* closing is a separate `400`) |
| `comment_delete_forbidden` | The caller is neither the comment's author nor a Project Manager or above |
| `reaction_delete_forbidden` | The reaction belongs to another user |
| `note_edit_not_author` | Only the note's author may edit it (the edit *window* closing is a separate `400`) |
| `note_delete_forbidden` | The caller is neither the note's author nor a Project Manager or above |
| `demo_read_only` | The deployment is a read-only demo; every write is refused (see [below](#the-demo-read-only-403)) |

The six task-collaboration codes answered `400` before 0.4 and carried no `code`
key at all — see [API stability](/api/stability/#deprecation-window--notice) for
the change record. Two membership refusals moved from `400` to `403` at the same
time without gaining a code: removing a project or program member whose role is
at or above your own now answers a bare `{"detail": "..."}` `403`, the same shape
as the not-an-Owner refusal beside it.

#### The commitment `403` for API tokens

From 0.5 an API token will get a `403` with a `detail` ending in "requires a person, not an
API token." when a call would move the date a project's health is measured against, or
delete, archive or take out of its program a project that has one. The body will carry no
`code`. A different token or a higher
role does not help: make the change from a signed-in session.
[Health report and commitment date](/administration/rbac/#health-report-and-commitment-date)
lists every call this covers.

#### The archived-project `403`

An **archived** project is read-only, and every write against one answers `403`
with a bare `detail` and no `code`:

```json
{ "detail": "This project is archived and cannot be modified. Unarchive it first." }
```

Three things worth knowing before you branch on it:

- **It is not a role problem, so retrying with more permission never helps.** An
  Owner gets the same refusal as a Viewer; the state belongs to the plan, not to
  you. The only fix is `POST /api/v1/projects/{id}/unarchive/`.
- **It shares its status with the role refusals above.** The two are
  indistinguishable by status code, and this refusal carries no `code` key — match
  on `detail` if you need to tell them apart.
- **Reads are unaffected, and so is taking access away.** `GET` on any endpoint
  keeps working on an archived project, and so do the routes that *remove* a grant
  rather than add one: revoking a share link or an API token, removing yourself
  from the project, and cancelling an in-flight task run. An archived project keeps
  serving what those revoke, so closing them would strand you.

Where an endpoint cannot answer `403` without leaking something, it refuses
differently and says so: the inbound Git webhook receiver answers its usual bare
`404` — identical to every other pre-verification refusal, because it is
unauthenticated — and records the reason as `project_archived` on the project's
Git automation config, which only an Admin can read.

`POST`/`DELETE /projects/{id}/tasks/{id}/labels/` and
`PUT`/`DELETE /projects/{id}/tasks/{id}/field-values/{id}/` follow the same rule:
the task lookup is membership-scoped, so a caller with no live membership on the
project gets `404` whether the task id is real or made up — the two are
deliberately indistinguishable. A project member who lacks write authority on the
task (a Viewer, or a Member acting on someone else's task) still gets `403`,
because that refusal is a fact about their role, not about the task's existence.
`POST /tasks/{id}/time-entries/` resolves its task the same membership-scoped way.

Time tracking's two `/me/` write surfaces that act on a row you already
own — `PATCH`/`DELETE /me/time-entries/{id}/` and `POST /me/timer/start/` (against
the task you're starting a *new* timer on) — re-check this live, not just at
creation: editing or deleting your own entry, or starting a timer, answers `403`
if the project has since been archived, or if you have since been removed from
the project or demoted below Team Member. Because these routes only ever act on
your *own* row, there is no existence oracle to protect here, so the refusal is
always `403`, never `404`.

**`POST /me/timer/stop/` is the one write path here that never answers this `403`,
deliberately.** A running timer belongs to exactly one project, and once that
project is archived or your access has lapsed, you have no other way to resolve
it — you can't PATCH or DELETE a timer the way you can an entry, and you can't
unarchive the project yourself. A `403` here would be a dead end: the
timer would still be running server-side, every retry would answer the same
refusal, and the official API client restores the running-timer UI on any
non-`409` error, so it would reappear and loop forever. So the server discards
the timer — deletes it, logs nothing — and answers the same `409` it already
uses for "no timer is running" (e.g. you already stopped it from another
device). The timer is simply gone the next time you check
`GET /me/timer/`; nothing is logged, and nothing can be recovered for it.

Starting a *second* timer has the same wrinkle, because doing so always stops
and logs whichever one was already running (see
[Timesheet](/features/timesheet/)). If *that prior* timer's own project has
since been archived, or your membership there has ended, it is discarded
instead of logged — never a `403` on the new start, because a stale timer on an
unrelated project must not block a legitimate one elsewhere. The new timer
still starts normally and the response's `finalized_entry` is `null`.

#### The demo read-only `403`

A deployment run as a **read-only demo** (the operator sets
`TRUEPPM_DEMO_READ_ONLY=true`) refuses every write under `/api/` before the request
is routed, and answers `403` with a stable `code`:

```json
{
  "detail": "This is a read-only demo. Your change was not saved. Nothing in this deployment can be modified.",
  "code": "demo_read_only"
}
```

The body is exactly those two keys, and `code` is the contract; `detail` may be
reworded. From 0.5, `GET /api/v1/health/diagnostics/` will answer with the same `code` on a
read-only demo. The response schema is published as `DemoReadOnlyError` in
`docs/api/openapi.json`. It is not attached to individual operations, because the
refusal is a property of the deployment, not of any one route.

- **It is not a role problem.** An Owner, a Viewer and an anonymous caller are
  refused identically, so retrying with more permission never helps. Unlike the
  archived-project refusal there is nothing to unarchive: the deployment itself
  is read-only.
- **It covers every unsafe method** — `POST`, `PUT`, `PATCH` and `DELETE` — on
  every route, including routes that do not exist yet and routes that would
  otherwise answer `401` or `404`. It keys on the real HTTP method; an
  `X-HTTP-Method-Override` header or a `_method` field changes nothing.
- **Three writes are allowed**, because a visitor could not use the demo without
  them: `POST /api/v1/auth/token/` (sign in), `POST /api/v1/auth/token/refresh/`
  and `POST /api/v1/auth/logout/`. Everything else, including
  `POST /api/v1/auth/password/reset/`, is refused.
- **Reads are unaffected.** `GET`, `HEAD` and `OPTIONS` behave as on any other
  deployment, and a normal installation never returns this code.

### Sign-in refusals (`POST /api/v1/auth/token/`)

The login endpoint answers `401` (invalid credentials) and `403` (password sign-in disabled by policy, for example enforced single sign-on) with a bare `{"detail": "..."}` body and no `code` key.

### 404 / 409 — conflicts and protected references

Refused deletes carry a count of the rows still pointing at the target, and —
only where the endpoint's permission gate authorizes the caller to see them — a
capped sample naming them:

```json
{
  "detail": "This calendar is still referenced and cannot be deleted.",
  "code": "calendar_in_use",
  "reference_count": 3,
  "references": [{"type": "project", "name": "Harbor Fit-out"}]
}
```

| Code | Status | Meaning | Extra keys |
|------|--------|---------|-----------|
| `allocation_over_ceiling` | 409 | Ships in 0.5. A booking, or a task assignment sent with `accept_overage: false`, takes the person over their capacity ceiling and the overage was not accepted with a reason. Nothing was saved. See [Allocation check](/api/reference/resources/#allocation-check) | `verdict`; `projects` from `POST /resources/{id}/assignments/units/` |
| `allocation_check_unavailable` | 503 | Ships in 0.5. The allocation check could not complete, so the booking or assignment is held and nothing was saved. Retry | — |
| `user_already_linked` | `409` | Ships in 0.5. `POST /resources/{id}/link-user/` named a user who already has a linked resource, live or deactivated; `detail` names it. Unlink that resource first. See [Resources](/api/reference/resources/) | — |
| `resource_not_a_person` | `409` | Ships in 0.5. `POST /resources/{id}/link-user/` on a resource that is not a person | — |
| `resource_not_costed` | `409` | Ships in 0.5. `POST /resources/{id}/rate/` on a resource that is not a person, preview included | — |
| `protected_reference` | `409` | Generic refused delete — other rows still reference this one | `reference_count`, `references`? |
| `calendar_in_use` | `409` | The working calendar is still referenced | `reference_count`, `references`? |
| `skill_in_use` | `409` | The skill is still referenced | `reference_count`, `references`? |
| `roster_has_assignments` | `409` | `DELETE /project-resources/{id}/` refused: the resource still has live task assignments on this project and `force=true` was not passed. Distinct from the `has_assignments` 2xx warning below — that is an advisory on a task restructure that succeeded; this is a hard refusal of the roster removal itself | `affected_tasks`, `task_names`, `assignment_count` |
| `already_committed` | `409` | `POST /projects/{id}/commit/` refused: the plan has already been committed to a baseline — commit is a one-way `draft → active` transition and cannot be repeated | — |
| `wbs_path_occupied` | `409` | `POST /tasks/{id}/restore/` (or `POST /tasks/restore/`) refused: another task now occupies the WBS position this task would return to. Move the occupant, then restore this one. `POST /projects/{id}/restore/` answers the same code when two of the project's tasks hold one position; nothing is restored (ships in 0.5) | `wbs_path`, `occupied_by` (`task` on a project restore) |
| `invalid_undo_token` | `400` | `POST /tasks/{id}/restore/` or `POST /tasks/restore/` got an `undo_token` that this server did not issue, or issued to someone else. An expired token is not an error: the call is then a restore from Trash (ships in 0.5) | |
| `restore_unavailable` | `409` | `POST /tasks/restore/` refused: at least one task of the delete is no longer in Trash, so none was restored (ships in 0.5) | |
| `conflict` | `409` | Ships in 0.5. The request lost a database deadlock to a concurrent change and was rolled back with nothing saved. Retry it. Raised when an API request loses a PostgreSQL deadlock, in one of its statements (for example the single-link dependency save, `POST`/`PATCH`/`PUT /dependencies/`, or indent, outdent and reparent) or at its final `COMMIT`. A retry may reuse the same `Idempotency-Key`. A deadlock in work that runs after the write is saved, or outside an API request (a background task or a WebSocket consumer), is not mapped, because there the write may already be stored | — |
| `structure_role_contradicted` | `409` | A write declared `structure_role: "work"` on a task that already has structural (non-subtask) children — the tree makes it a container regardless of what was declared. Move or delete the children first, or declare it a container | `structure_role` |
| `sprint_already_bound` | `409` | The milestone is already bound to a sprint | — |
| `sync_conflict` | `409` | A stale write overlapped a concurrent writer | see below |
| `proposal_closed` | `409` | The ceiling proposal is no longer open | — |
| `proposal_already_open` | `409` | A ceiling-raise proposal is already open for this signal — vote on it instead of raising again | — |
| `not_open` | `409` | The planning-poker round is not open for votes | — |
| `not_live` | `409` | The planning-poker session is not live | — |
| `not_revealed` | `409` | The planning-poker round has not been revealed yet | — |
| `sprint_not_planned` | `409` | The sprint is not in the PLANNED state | — |
| `name_taken` | `409` | A template with this name already exists in the pool you can see. If `next_version` is present, resend `publish` with `new_version: true` to extend that template's chain; otherwise choose a different name. Starting with 0.5 it will be omitted when you may not publish a new version of that template, and `template` and `version` will be omitted when that template belongs to a program you cannot see | `template`, `version`, `next_version` |
| `apply_in_progress` | `409` | Ships in 0.5. `POST /project-templates/{id}/apply/` refused: this template is still being applied to the project with a different `exclude_phases`, or another template is still being applied and the project has no rows yet. Wait for that application to finish | — |
| `template_retired` | `409` | Ships in 0.5. `POST /project-templates/{id}/apply/` or `/preview/` refused: the template was retired from the gallery. Trying again cannot succeed; pick a template the gallery still lists | — |
| `stale_schedule` | `409` | Ships in 0.5. `POST /projects/{id}/unscheduled/accept/` was sent a `plan_version` or `computed_at` that no longer matches, or a recalculation is outstanding, or the last one failed. Nothing was saved. Read `GET /projects/{id}/unscheduled/` again and send its `_provenance` values | — |
| `not_placeable` | `200`, in `rejected[]` | Ships in 0.5. `POST /projects/{id}/unscheduled/accept/` named a task the engine has no start to accept for: nothing it schedules leads to that task, or the task is already dated. The other tasks in the request are still accepted | — |
| `seed_replace_required` | `409` | A live program you own already uses this seed's slug as its code, and the import did not confirm the replacement | `conflict` |
| `seed_replace_mismatch` | `409` | `expected_program_id` does not name the program that would actually be replaced | `conflict` |
| `seed_replace_ambiguous` | `409` | Two live programs you own already share this seed's slug as their `code` — a reload can't tell which one to replace | — |
| `seed_slug_taken` | `409` | The seed document's `program.slug` is already in use as another program's `code`. Change `program.slug` in the document and import it again | — |
| `too_large` | `409` | The structural act affected too many rows to be reversed automatically | — |
| `project_not_committed` | `409` | Ships in 0.5. `POST /projects/{id}/baseline-decisions/` refused: the project is still a draft. Commit the plan first | — |
| `changeset_changed` | `409` | Ships in 0.5. `POST /projects/{id}/baseline-decisions/` refused: the number of open changeset entries is not the `expected_open_count` the client sent, so the plan changed after the sheet loaded. Reload the changeset and decide again | `open_count` (the current number of open entries) |
| `changeset_unreasoned` | `409` | Ships in 0.5. `POST /projects/{id}/baseline-decisions/` refused for a `taken` decision: one or more open changeset entries have no reason. Answer each, then retry. A `kept` decision is never refused for this | `entries` (ids of the entries with no reason) |
| `delivery_not_replayable` | `409` | Ships in 0.5. `POST .../webhooks/{id}/deliveries/{delivery_id}/replay/` refused: the delivery is not `failed`, or its webhook is inactive. Only a dead-lettered delivery on an active webhook can be replayed | none |
| `reason_already_set` | `409` | Ships in 0.5. `PATCH /projects/{id}/changeset/entries/{entry_id}/` refused: the entry already has a reason. A reason is set once and cannot be edited | — |
| `use_baseline_decision` | `409` | Ships in 0.5. `POST /projects/{id}/baselines/{id}/activate/` refused: the project is committed, so its active baseline moves only through `POST /projects/{id}/baseline-decisions/`, which records the reasons. Activating a baseline on a draft project is unchanged. `DELETE /projects/{id}/baselines/{id}/` returns the same code for the active baseline of a committed project; inactive comparison baselines, and any baseline of a draft, can still be deleted | — |
| `not_top_of_stack` | `409` | A more recent structural act sits above this one — undo that first | `blocking_operation_id` |
| `shape_changed` | `409` | The outline has changed in the affected region since the act ran — it can no longer be undone | `changed` |
| `not_found` | `404` | The targeted poker round or ceiling proposal does not exist | — |

A `sync_conflict` carries the field-level divergence so the client can render a
merge rather than guess:

```json
{
  "code": "sync_conflict",
  "conflict_fields": ["name"],
  "server_value": {"name": "..."},
  "client_value": {"name": "..."},
  "server_version": 41
}
```

Both `seed_replace_*` codes carry a `conflict` object describing the program the
import would replace, so a client can render a confirmation naming a number and
not just a name:

```json
{
  "detail": "A program you own already uses the code \"atlas\". Re-importing moves its projects to Trash. Confirm to continue.",
  "code": "seed_replace_required",
  "conflict": {
    "program_id": "9c2d…",
    "name": "Atlas Platform Launch",
    "code": "atlas",
    "project_count": 3,
    "task_count": 214
  }
}
```

Re-send with `replace=true` to confirm, optionally pinned to
`expected_program_id`. The replaced program's projects move to project Trash,
where each can be restored individually as a standalone project — the program
shell itself is **not** recoverable, and a restored project does not return to
it. See [Programs](/api/reference/programs/#programs).

#### Digest recipient refusals

`POST` and `DELETE` on `/api/v1/programs/{id}/digest-recipients/` ship in 0.5. Nothing is
changed when they answer with one of these. A `POST` whose `user` is missing or is not a
valid user id answers `400` with the error under that field and no `code`.

| Code | Status | Meaning |
|---|---|---|
| `not_a_member` | `400` | Not a current member of this program, or no such user |
| `recipient_unreachable` | `400` | The account is deactivated or has no email address |
| `recipient_opted_out` | `409` | The person opted out. A manager can neither add nor remove them |
| `unsubscribe_link_unavailable` | `409` | `TRUEPPM_FRONTEND_BASE_URL` is not set, so the email cannot carry a link to stop it |

#### Set-password link refusals

`POST /api/v1/workspace/members/{user_id}/send-set-password-link/` ships in 0.5. It
answers with a `code` when it does not apply to the member, and with `503` when the
email could not be sent. A `503` still writes the audit row, and retrying is safe.

| Code | Status | Meaning |
|---|---|---|
| `member_has_password` | `409` | The member already has a password and can use the self-service reset |
| `member_inactive` | `409` | The member is deactivated |
| `member_has_no_email` | `409` | The account has no email address to send the link to |
| `set_password_link_unavailable` | `409` | `TRUEPPM_FRONTEND_BASE_URL` is not set, so the email cannot carry a link |
| `email_delivery_failed` | `503` | The mail transport refused the message; the body also carries `"sent": false` |
| `commitment_slip_requires_acceptance` | `409` | Ships in 0.5. A date write would move committed active-sprint work past the sprint end and the caller cannot accept scope changes; not applied, recorded as a pending scope change (see [Commitment slips](#commitment-slips-commitment_slip_requires_acceptance)) | `structure_role`, `scope_change_id`, `batch_id`, `sprint_id`, `sprint_name`, `proposed_start`, `proposed_finish`, `sprint_finish_date`, `current_start`, `current_finish` |
| `commitment_slip_stale` | `409` | Ships in 0.5. Accepting a pending commitment slip was refused because it no longer applies: the task's start or duration changed after it was proposed, the task was deleted or left the sprint, or the sprint is no longer active. The dates were left alone and the slip is closed as rejected with the reason in `decision_reason`. On the batch accept, refused slips come back in `stale` instead. Accepting one slip will close the task's other pending slips; a batch accept applies the newest and lists the ones it closed in `stale` too | `scope_change_id` |

#### Commitment slips (`commitment_slip_requires_acceptance`)

Ships in 0.5. A date write (`planned_start`, `duration` or `planned_finish`) that would move a task committed in an active sprint past that sprint's end will return `409` when the caller cannot accept scope changes, and **the write will not be applied**. API tokens of every scope get this answer too. The server records a pending scope change holding the proposed dates:

```json
{
  "code": "commitment_slip_requires_acceptance",
  "detail": "This change moves committed work past the end of the active sprint. It is waiting for a decision from someone who can accept scope changes.",
  "structure_role": "work",
  "scope_change_id": "…",
  "batch_id": "…",
  "sprint_id": "…",
  "sprint_name": "Sprint 4",
  "proposed_start": "2026-01-05",
  "proposed_finish": "2026-01-23",
  "sprint_finish_date": "2026-01-16",
  "current_start": "2026-01-05",
  "current_finish": "2026-01-07"
}
```

`sprint_finish_date` is the end date the move would pass. `current_start` and `current_finish` are the task's dates, which the refused write will leave unchanged. The bulk row will not carry these three.

While a slip is pending, the task read will report it in `pending_commitment_slip` (`scope_change_id`, `sprint_id`, `proposed_start`, `proposed_finish`, `batch_id`, `reason`; `null` otherwise). When more than one requester has one pending, the task read reports the newest, and `GET /api/v1/sprints/{id}/scope-changes/` lists them all with `summary.pending_slip_count`.

The bulk task endpoint will report the same code on the rejected row, and the sync push will report it as an entry in `conflicts.tasks`; keep the local edit pending. `structure_role` (`work` or `container`) is on the `409` and the sync entry, not the bulk row. A caller who *can* accept scope changes and sends no `slip_reason` will get a field error keyed `slip_reason`, with `code: "commitment_slip_reason_required"` beside it.

### 409 — time entries and timesheet review

:::note[Ships in 0.5]
These codes ship in 0.5; the current release never emits them.
:::

Each arrives in the body as `{"detail": "...", "code": "..."}`.

| Code | Status | Meaning |
|------|--------|---------|
| `time_week_locked` | 409 | A time-entry write (create, edit, delete, or moving an entry out) lands in a week whose timesheet is approved. Approved weeks are read-only. The 0.5 alphas called this code `timesheet_week_approved`. |
| `entry_changed` | 409 | `PATCH /me/time-entries/{id}/` sent an `X-Base-Version` that is not the entry's current `server_version`. Nothing was written. `current` in the body is the entry as it is now; show both values, then send the edit again with its `server_version`. |
| `timesheet_state_conflict` | 409 | The week is not in a state that allows the transition: resubmitting or withdrawing an approved week, or approving or returning a week that is not submitted. |
| `timesheet_changed_since_submit` | 409 | Approve was refused because the week's entries changed after it was submitted. The submitter resubmits. |

### 403 — time read from Jira

:::note[Ships in 0.5]
This code ships in 0.5; the current release never emits it.
:::

| Code | Status | Meaning |
|------|--------|---------|
| `entry_read_only` | 403 | `PATCH` or `DELETE /me/time-entries/{id}/` named a row that was read from your Jira worklogs (`read_only: true`, `source: "jira"`). Change it in Jira. Anyone else gets `404`. |

### 410 and 422 — a time entry id that cannot be used

:::note[Ships in 0.5]
The current release ignores an `id` in a create body and never emits these codes.
:::

Both create routes, `POST /tasks/{task_id}/time-entries/` and `POST /me/time-entries/`, will take an
optional `id` (see [Time tracking](/api/reference/resources/#sending-a-time-entry-once)). Each refusal
arrives as `{"detail": "...", "code": "..."}`, and repeating the request gives the same answer.

| Code | Status | Meaning |
|------|--------|---------|
| `entry_deleted` | 410 | The `id` belongs to an entry you deleted. It stays refused for good. Drop the request, or send it with a new `id` to log the time again. |
| `entry_id_conflict` | 422 | The `id` is in use: it was first saved with another task, time, date, note or category, or it is not yours. The answer does not say which. |

### 413 — request body too large

| Code | Meaning | Extra fields |
|---|---|---|
| `request_body_too_large` | The declared `Content-Length` exceeds the ceiling for this route (2 MB on most routes; 10 MB for sync push, task bulk, inbound task push, seed import and the workspace logo; 110 MB of file upload for attachments and file imports) | — |

The refusal happens before authentication, so it can answer an unauthenticated
request. A proxy in front of the API may refuse the same body first with its own
bare `413`, which carries no `code`. The per-route ceilings ship in 0.5; see
[Request body ceilings](/administration/configuration/limits/#request-body-ceilings).

### 422 — well-formed but unprocessable

| Code | Meaning | Extra keys |
|------|---------|-----------|
| `program_schedule_invalid_input` | A task in the program has data the schedule engine cannot compute. The commit endpoint (`POST /projects/{id}/commit/`) will answer the same code from 0.5 when the program's schedule cannot be computed for the baseline, and then the body carries only `detail`, with none of the extra keys, because the fault may lie in a project the caller cannot see | `reason`?, `project`?, `task`? (none on commit) |
| `program_schedule_too_large` | The program exceeds the schedule-computation size limit. The body will carry `code` from 0.5; in 0.4 it is `detail` only | — |
| `credential_required` | The connection needs a credential that was not supplied | — |
| `provider_verification_failed` | The external provider rejected the supplied credential | — |
| `source_verification_failed` | The configured external source could not be verified | — |
| `idempotency_key_conflict` | The `Idempotency-Key` was already used with a different request body or path. Raised by the idempotency layer before the endpoint runs. See [Idempotency](/api/idempotency/) | — |

### 429 — throttled

| Code | Meaning | Extra keys |
|------|---------|-----------|
| `sync_cooldown` | The connection was refreshed too recently to sync again | `retry_after` (seconds) |
| `seed_import_concurrency_limit` | The caller already has the maximum number of concurrent seed imports queued or running (`TRUEPPM_SEED_IMPORT_MAX_CONCURRENT_JOBS` from 0.5, unprefixed on 0.4, default 3) — wait for one to finish, then re-send | — |

The **general** rate limiter is different: it returns a bare `detail` with **no
`code`**, plus a `Retry-After` header. See
[rate limiting](/api/reference/#rate-limiting).

## SSO error codes

SSO failures are a third shape again. The login and callback endpoints are
**browser redirects**, so the code arrives as an `?error=` query parameter on the
SPA completion URL — not in a response body:

```text
https://ppm.example.com/auth/complete?error=invalid_state
```

| Code | Equivalent status | Meaning |
|------|-------------------|---------|
| `oidc_error` | `400` | Generic SSO failure (the base code) |
| `sso_not_configured` | `400` | No enabled provider matched the request |
| `invalid_state` | `400` | The state parameter was missing, unknown, or did not match the cookie |
| `token_exchange_failed` | `400` | The provider rejected the authorization-code exchange |
| `invalid_id_token` | `400` | The ID token failed signature or claim validation |
| `email_unverified` | `403` | The provider reports the account's email as unverified |
| `sso_no_member` | `403` | The authenticated identity maps to no workspace member |
| `sso_account_disabled` | `403` | The identity maps to a member whose account has been deactivated. Distinct from `sso_no_member`: the account exists and is a member, so the remedy is reactivation, not an invite |
| `provider_unreachable` | `502` | The provider's discovery or JWKS endpoint could not be reached |

These codes never carry token material or PII.

The admin provider-configuration endpoints under `/api/v1/workspace/sso/providers/`
are ordinary JSON APIs, not redirects, and add a refusal and two conflicts:

| Code / status | Meaning |
|---------------|---------|
| `403` with `refusal.constraint: capability_scope` | The caller authenticated with an API token. Provider configuration is session/JWT-only on **every** method, reads included — see [Token management is session-only](/api/reference/authentication/). A token that is revoked, expired, or carries the wrong scope is rejected earlier by the authenticator and gets `401` with `refusal.reason: identity` instead |
| `409` on `POST …/providers/` | A provider of that type is already configured. The provider type is its identity, so each type can be configured only once |
| `409` with `code: sso_removal_locks_out_members` on `DELETE …/providers/{slug}/` | Removing the provider would leave members with no way to sign in at all — no password and no other configured provider. The body carries `locked_out_account_count`. Re-send with `?confirm_lockout=true` to proceed anyway |

A `403` here can also come from the workspace-Admin gate when a signed-in
non-admin calls it. That one carries `detail` alone, with no `refusal` envelope —
which is how the two are told apart.

`POST`/`PUT …/providers/` (or `…/providers/{slug}/`) also answers a bare `403` — no
`code`, no `refusal` envelope — when `default_role` in the body is at or above the
caller's own workspace role: `{"detail": "You cannot set default_role to a role
equal to or higher than your own."}`. This is the same shape as the not-an-Admin
refusal above, so a client cannot tell the two apart from the status code alone —
only an Owner can set `default_role` to Admin, matching the ceiling on changing an
existing member's role and on sending an invite.

## Warning codes are not errors

A few `code` values appear on **successful** `2xx` responses, inside a `warnings`
array or a `warning` field. The write succeeded — these are advisories. Do not
treat them as failures:

| Code | Appears on | Meaning |
|------|-----------|---------|
| `resource_overallocated` | assignment writes | The resource's load on at least one working day now exceeds their capacity. The `detail` names that day. Bookings made on the Team tab are not counted, and from 0.5 the `detail` will say so. From 0.5 the warning will also carry `peak_units`, `peak_date`, `max_units` and `max_units_source` |
| `skill_mismatch` | assignment writes | The resource lacks a skill the task requires |
| `assignment_not_unit_tracked` | assignment writes | The resource is folded into the overallocation peak via a bare `Task.assignee` link (no `TaskResource.units` row), assumed full-time for its span — the peak above includes an estimate, not a tracked figure |
| `has_assignments` | task restructure | A task became a summary task while still carrying assignments. Not to be confused with the `roster_has_assignments` `409` refusal above — that is a failed roster removal, not an advisory on a successful write |
| `scope_pending_on_close` | sprint close | Scope-injection requests were still pending at close |

## What the stability contract covers

The [API stability contract](/api/stability/) applies as follows.

**Within a minor release, TruePPM will not:**

- change the spelling of any `code` on this page;
- change the HTTP status a listed `code` accompanies;
- remove a listed `code`, or move one between the error and warning categories;
- remove a documented extra key (`retry_after`, `conflict_fields`, `rule`, …)
  from a body that carries it.

**Within a minor release, TruePPM may:**

- **add** new `code` values, including on endpoints that previously returned a
  bare `detail`;
- promote an endpoint from Shape 1 to Shape 2 by introducing a `code`;
- reword any `detail` string — `detail` is never part of the contract;
- add new keys alongside `code`.

**Not covered at all:** the message strings in Shape 1 field errors, and the
`detail` text everywhere. Match on the field key or on `code`, never on prose.

Because new codes may appear in a minor release, treat an unrecognized `code` as
a generic failure of its HTTP status class rather than raising on it. That single
rule is what keeps a client forward-compatible.
