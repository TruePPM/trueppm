---
title: "Tasks and dependencies API"
description: "Tasks, attachments, dependencies, cross-project slip conflicts, Monte Carlo, task relations, acceptance criteria and recurrence rules."
documentedFor: "0.5"
---

## Tasks

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/tasks/` | List (filter: `?project=`, the [shared filter keys](#filters), `?is_critical=true`, `?is_phase=true/false`, `?is_cpm_rollup=true/false`) |
| GET | `/api/v1/schedule-tasks/` | Slim Schedule bootstrap (required: `?project=<uuid>`; ships in 0.5): every live task of the project in one response, 50 fields per row, no pagination. Refuses with `400` `schedule_too_large` above 20,000 tasks. See [the API reference overview](/api/reference/) |
| GET | `/api/v1/tasks/search/` | Board card search (`?project=`, required, and `?search=`); returns slim `{id, name, status, short_id}` matches |
| GET | `/api/v1/projects/{id}/notes/search/` | Full-text search of every task's notes in one project (`?search=`; ships in 0.5) — see [Searching notes across a project](/features/task-collaboration/#searching-notes-across-a-project) |
| POST | `/api/v1/tasks/` | Create |
| GET | `/api/v1/tasks/{id}/` | Retrieve |
| PUT / PATCH | `/api/v1/tasks/{id}/` | Update |
| DELETE | `/api/v1/tasks/{id}/` | Soft-delete the task, its subtasks and its links. From 0.5 returns `200` with a [delete receipt](#delete-receipt-and-undo) (`204` with no body up to 0.4) |
| POST | `/api/v1/tasks/restore/` | Undo one delete, however many tasks it took — see [Delete receipt and undo](#delete-receipt-and-undo) (ships in 0.5) |
| GET | `/api/v1/projects/{project_pk}/tasks/{task_pk}/classification/` | How the task is classified, what it rolls up from, and who last changed it. Add `delivery_mode` or `governance_class` to preview a change without saving it (ships in 0.5) |
| POST | `/api/v1/projects/{id}/tasks/bulk/` | Apply many task writes, and optionally dependency edges, in one request — returns `207`, see [Batch task writes](/api/reference/templates/#batch-task-writes) |
| PATCH | `/api/v1/projects/{id}/tasks/classification/` | Classify a subtree on the governance and delivery axes — see [Subtree classification](/api/reference/templates/#subtree-classification) |
| POST | `/api/v1/projects/{id}/tasks/group/` | Wrap a selection of rows in a new phase, in one transaction — see [Grouping and ungrouping](/api/reference/templates/#grouping-and-ungrouping) |
| POST | `/api/v1/projects/{id}/tasks/ungroup/` | Dissolve a phase and lift its rows one level — see [Grouping and ungrouping](/api/reference/templates/#grouping-and-ungrouping) |
| POST | `/api/v1/tasks/delete-untouched-seeded/` | Bulk soft-delete every untouched-seeded row in a project — see [Seed provenance](#seed-provenance) |

CPM fields (`early_start`, `early_finish`, `late_start`, `late_finish`, `total_float`, `is_critical`) are read-only — set by the auto-scheduler. `early_start`/`early_finish` name the **remaining-work window** for an in-progress task, not its span — a 4-day task at 83% carries a one-day `early_start`..`early_finish` (ADR-0132). `scheduled_start` (paired with `early_finish` as `scheduled_finish` for symmetry — not a separate stored field, always identical to `early_finish`) and `remaining_duration` (also read-only) instead name the task's **span** and the working days of work left on it, so a consumer never has to branch on task state to know which quantity a date field means (ADR-0752). Any client that assumes `finish − start ≈ duration` should read `scheduled_start`/`scheduled_finish`, not `early_start`/`early_finish`.

`effective_start_floor` (read-only, ships in 0.5) will be the date the scheduler does not start the task before: the task's own `planned_start`, else the start of the sprint it is in, else null. A milestone takes no sprint floor, and neither does a task in a canceled or deleted sprint. A client that previews a move will read this field instead of deriving the floor from the sprint.

`recurrence_template_id` (read-only, ships in 0.5) will name the [recurring task](/features/recurring-tasks/) that generated an occurrence, and be null on every other row, the recurring task included. Occurrences of one series share it, so a client can group them without comparing names. Any project member can read it.

Those eight fields (the six above plus `free_float` and `scheduled_start`) are **null if and only if the task is outside the schedulable set** — `status=BACKLOG`, `type=EPIC`, a recurring template or occurrence, or soft-deleted — or has never been scheduled (ADR-1152). The scheduler clears them when a task leaves that set, so a value in any of them means the engine computed it *for that task*, and a null means "not in the plan" rather than "not calculated yet". Do not treat a missing date on a backlog card as a scheduling gap to fill; treat `is_critical: null` as "no answer", distinct from `false` ("computed, and not on the critical path"). `duration` is **not** one of these fields — it is a user-owned estimate and is never cleared.

Assigning a **phase** (a task that rolls up one or more real child tasks) to a sprint is rejected unconditionally with `400` and a standard field error on `sprint` carrying the stable code `phase_in_sprint_forbidden`. This is a hard invariant — it is *not* affected by the project's guardrail policy and cannot be escalated or relaxed by an Owner (assigning a phase to a sprint double-counts velocity). Assign the child tasks inside the phase instead. Other sprint-composition guardrails (`summary_in_sprint`, `task_outside_sprint_window`, `recurring_in_sprint`) remain Warn-by-default and are configurable via the guardrail policy. From 0.5 they will also be evaluated when a task is **created** with a `sprint` (over `POST /tasks/` or a sync-upload create), not only when an existing task is assigned to one, so an Owner-escalated block cannot be skipped by creating the task straight into the sprint. A new task has no children and no computed finish yet, so on create only `recurring_in_sprint` and the part of `task_outside_sprint_window` that `planned_start` decides (a start after the sprint's finish) can trip. A task status of `ON_HOLD` is a legacy value; from 0.5 a write that sets it will be refused with `400` and code `legacy_status`.

Every task row carries a read-only `auto_container` boolean: `true` when the row became a container by gaining a child (an indent or a drag-into) rather than by declaration, which is also what lets it revert to a plain task when it loses its last child. Clients cannot set it.

From 0.5, every task row will also carry a read-only `duration_is_placeholder` boolean: `true` while `duration` is the 1-day default that `POST /projects/{id}/tasks/bulk/` stored because the row sent neither `duration` nor `planned_finish`. A stored `1` cannot say on its own whether somebody estimated one day or nobody estimated at all, so read this field before treating a duration as an estimate. The next write that sends `duration` or `planned_finish` clears it, even when the value does not change: sending `1` confirms the day. It reads `false` on a phase and on a milestone, whose durations are a rollup and a fixed zero, and it reads `true` again if the row goes back to being a plain task that nobody has estimated. `false` is not proof that a person chose the duration: rows created any other way (a single `POST /tasks/`, an import, a template) are never marked, and neither are rows that existed before the upgrade. The offline sync pull will carry the field too.

`?is_phase=false` excludes phase rows from the list — the rollup fields a phase carries (`status`, `is_critical`, `total_float`, and the rest) are derived from its children, not facts about the phase row itself, so a client counting or listing critical-path or at-risk work should filter it out to avoid double-counting a child's contribution. `?is_phase=true` returns only phase rows. A leaf whose only children are drawer subtasks (`is_subtask=true`) is **not** a phase — a drawer subtask is not structural work. The schedule recalculation does roll a drawer subtask's `is_critical` and `total_float` into that leaf, so a client counting critical-path or at-risk work once per chain should also pass `?is_subtask=false`, as the status summary, the health summary and the program totals do. Those server-side counts also treat a task as a leaf when its only children are epics or recurring tasks, which the recalculation never schedules; `?is_phase` still calls such a task a phase. To count that same leaf set, pass `?is_cpm_rollup=false&is_subtask=false` instead: `is_cpm_rollup` is true only for a task with at least one committed structural child (not a drawer subtask, epic, recurring or backlog row), which is the set whose critical and float values the recalculation rolls up from its children. The MCP `get_schedule_summary` critical count uses it.

### Filters

:::note[Ships in 0.5]
The shared filter keys and `ids_only` ship in 0.5. Of these keys, 0.4 has only a single
`status` value and `sprint`; it ignores the others and returns unfiltered rows.
:::

One set of keys will filter a project's tasks in the API, the MCP `list_tasks` tool, the
Grid, the Board and the Schedule, with one meaning everywhere. Values inside a key widen
the match (any of them), and keys combined narrow it (all of them).

| Key | Accepts | Returns tasks that |
|---|---|---|
| `q` | Text, up to 200 characters | have every word in the name (case-insensitive; quote a phrase to keep it together). A word that is a task reference, `T-10` or `PLAT-T-10`, also matches that one task |
| `owner` | `me`, a resource UUID, or a user id; several, comma-separated | are assigned to any of them. Another person's user id needs a workspace Admin (`403` otherwise); use the `resource_id` from the task's `assignments` instead |
| `status` | One or more of `BACKLOG`, `NOT_STARTED`, `IN_PROGRESS`, `REVIEW`, `ON_HOLD`, `COMPLETE`, comma-separated | are in any of those statuses |
| `label` | Label UUIDs, comma-separated | carry any of them. `labels` is the older spelling |
| `governance_class` | One or more of `flow`, `gated`, `hybrid`, comma-separated | hold any of those governance labels. `hybrid` is deprecated as a value to set; filter by it to find the tasks that still hold it |
| `due` | `overdue` | have a computed finish before today on the project's own clock and are not `COMPLETE` |
| `sprint` | A sprint UUID, or `none` | are in that sprint, or in no sprint |
| `epic` | An epic's task UUID | have it as their `parent_epic` |
| `critical` | `1` or `true` | have `is_critical: true` |
| `blocked` | `1` or `true` | wait on an unfinished predecessor (`is_blocked: true`) or have been flagged blocked by a person |

A blank value is no filter. A value a key does not take is a `400` that names the
parameter: `{"due": "Unknown value. Valid values: overdue.", "code":
"invalid_filter_value"}`. An id that does not exist, or that you cannot see, matches
nothing and is not an error. A filter only ever narrows what your role already shows you.

`due=overdue` judges every row, including phases and drawer subtasks. Add
`is_cpm_rollup=false&is_subtask=false` for the set the project overview counts as late.

An agent whose capability scope leaves out Resources gets a `403` for any `owner` but
`me`, and one without Dependencies gets a `403` for `blocked`, because its task rows do
not carry those facts either.

**`ids_only=1`** answers which tasks match without sending their rows. It requires
`project` and ignores paging and ordering:

```json
{ "count": 2, "ids": ["5b1c…", "9f02…"] }
```

`GET /schedule-tasks/` takes no filter keys and always returns the whole project.

### Page size and rank writes

`GET /tasks/` is page-number paginated; `page_size` defaults to 50 and is clamped to a
maximum of **500** (a larger value returns 500 rows, not an error). The Schedule view
asks for 200 on its first page and 500 on its keyset walk; 500 was kept after
measurement on a 5,000-task project, where a 500-row page costs about 2.2 times a
200-row page for 2.5 times the rows. The project and program directory lists
(`/projects/`, `/programs/`) default to 200 with the same 500 maximum.

:::note[Ships in 0.5]
A `PUT` or `PATCH` to `/tasks/{id}/` that changes `priority_rank` is refused with `400`
and `{"code": "reorder_deprecated", "endpoint": "tasks/{id}/reorder"}`. Use
`POST /api/v1/tasks/{id}/reorder`, which computes the rank on the server under a row
lock. A body that repeats the current rank is accepted, and creating a task still accepts
an initial rank. The refusal applies to every update path that goes through the task
serializer, including the bulk edit endpoint (that row is rejected) and the mobile sync
upload (the batch is refused with the same body). This is a breaking change from 0.4.
Only `Task` is guarded; program backlog item rank and the `position` fields are tracked
in #5413.
:::

### Nested response fields

Four read-only task fields carry a small fixed object (or `null`); the OpenAPI schema
declares each one, so a generated client gets typed members rather than an opaque map.

| Field | Shape |
|---|---|
| `blocked_by` | `{id, username}` of the person who flagged the task blocked, or `null` |
| `blocking_task_detail` | `{id, short_id, qualified_id, title}` of the task this one is waiting on (a soft link, never a dependency edge), or `null`. `qualified_id` (such as `PLAT-T-10`) will arrive in 0.5 |
| `milestone_rollup` | `{percent_complete, rollup_basis (points/tasks/none), variance_days, sprint_scope_changed, scope_change_sprint_id, binding_drifted, sprint_count}` on a milestone with targeting sprints, else `null` |
| `custom_fields` | A map keyed by custom-field id. The keys are data, so it is declared as an object whose values are a string, number, boolean, list of option keys, or a `{id, name, initials}` person; unset fields are omitted |

### Who may create a task

`POST /api/v1/tasks/` requires **Team Member or above, minus the Resource Manager
band (ordinals 200–299)** — the same rule the batch endpoint enforces. Read
`can_author` on the project resource rather than comparing role ordinals yourself:
Resource Manager sits *above* Team Member in the role order and is nonetheless
refused task content, so `role >= Member` gets exactly that role wrong.

A task created with no parent is a root-level row, which is also what the Board and
Schedule treat as a [phase](/administration/project-settings/#workflow--fields). The
two ways of creating one have different floors, on purpose. `POST /api/v1/tasks/` and
`POST /api/v1/projects/{id}/tasks/bulk/` accept the authoring floor above, so a Team
Member can create a root-level row and a Resource Manager cannot. `POST /api/v1/projects/{id}/phases/`, the endpoint
behind the Workflow settings page, requires **Project Manager** or above. Do not treat
the phases endpoint's floor as a limit on who can add root-level rows.

### Placement on create

A task's position in the WBS is **server-derived**. `wbs_path` is read-only on every
path (ADR-0743) — the create body names a *parent*, and the server allocates the
child number under the same lock as the insert, so two concurrent creates cannot race
to the same path.

| Field | Type | Meaning |
|---|---|---|
| `parent_id` | `uuid` | Place the new task as the last child of this task. Omit to append at root level |
| `is_subtask` | `boolean` | Create a drawer subtask rather than a structural WBS node. Requires `parent_id` |

Both are **create-only, write-only**. They are accepted on `POST /api/v1/tasks/` and
ignored on `PUT`/`PATCH`, which report them back under
[`dropped_fields`](#write-warnings) rather than discarding them. To move an existing
task, use `POST /api/v1/projects/{project_pk}/tasks/{id}/reparent/`.

`is_subtask` accepts `true`/`false`, `1`/`0`, `yes`/`no` and `on`/`off` in any case,
plus a JSON boolean. **Anything else is a `400`** — the flag decides whether the row
becomes a checklist item or a WBS node, which are different objects with different
rollup and delete semantics, so a value the server cannot interpret is refused rather
than defaulted.

Four placement guards reject a structurally impossible parent with a `400` on
`parent_id`: a milestone cannot have children (it is a zero-duration gate, not a
container); nothing may be created under a subtask (subtasks are leaves, ADR-0060);
a phase that already has a structural child will not accept drawer subtasks,
which would conflate the two decomposition models; and — shipping in 0.5 — a task
with no children yet that drives a Start-to-Start or Start-to-Finish link cannot
take its first child, task or subtask, because that would make it a summary and a
summary may not drive such a link
([ADR-0370](/features/scheduler-conventions/), #4830).

From 0.5, that create refusal will be field-keyed, with the message naming the
links and `code: "summary_start_link"` beside it:
`{"parent_id": ["…"], "code": "summary_start_link"}`. The structural endpoints that
will refuse the same condition (indent, outdent, reparent, reorder, and task restore)
will answer `400` with `code: "summary_start_link"` and a `blocking_dependencies` list
instead, and structural undo will answer `409` with the same two keys.

**Dependencies are not part of this body.** There is no `predecessors` field on the
task serializer — create each edge with `POST /api/v1/dependencies/` after the task
exists. A `predecessors` key in a task body is reported under `dropped_fields`.

### Write warnings

A successful task write may carry a `warnings` array. Warnings never change the
status code — the write succeeded; they are non-blocking notices for the client.

```json
{
  "id": "…", "name": "Pour foundation",
  "warnings": [
    {
      "rule": "dropped_fields",
      "detail": "Ignored key(s) not written by this request: predecessors. Dependencies are not part of the task body — create each edge with POST /api/v1/dependencies/."
    }
  ]
}
```

| Rule | Raised when |
|---|---|
| `dropped_fields` | The body carried keys this write did not apply — a key the serializer does not recognize at all, or `parent_id` / `is_subtask` on an update, where placement is create-only |
| *guardrail rule id* | A Warn-level sprint-composition guardrail tripped (ADR-0101) — e.g. `summary_in_sprint`, `task_outside_sprint_window`, `recurring_in_sprint` |

The array is **absent** on a clean write rather than present-and-empty, so test for
the key before iterating.

`dropped_fields` deliberately does **not** fire for keys that are declared in the
schema and marked `readOnly`. A client round-tripping a whole task object sends
dozens of those, and warning on them would bury the keys that carry no signal
anywhere — which is the case the notice exists for: an integrator migrating
dependency-bearing tasks out of Jira or MS Project used to get a `201` for every task
and no way to learn that not one edge had landed.

### Seed provenance

Every task records where it came from and whether a person has touched it since.
All six fields are **read-only** — a client cannot assert its own provenance, and
cannot clear the edited stamp on a row it edited.

| Field | Meaning |
|---|---|
| `source_kind` | What wrote the row: `hand`, `template`, `seed_import`, `csv_import`, `msproject_import`, `jira_import`, `paste`. Defaults to `hand`, which is also what every row created before 0.4 reports |
| `source_id` | Id of the template or import job that wrote it; `null` for hand-authored rows |
| `source_version` | Template version the row was seeded from; empty string for every other source |
| `seeded_at` | When a machine wrote the row; `null` on hand-authored rows |
| `edited_at` | Last human-caused write; `null` means nobody has ever touched the row |
| `is_untouched_seed` | The server's verdict: `seeded_at` is set **and** `edited_at` is not |
| `is_deletable_untouched_seed` | Whether `POST /tasks/delete-untouched-seeded/` would delete this row right now: untouched, seeded inside the last seven days, and not kept because it sits above a row that survives |

### Agent-task fields

:::note[Ships in 0.5]
These fields ship in 0.5. The 0.4 API does not return them.
:::

Tasks carry four fields that say whether a person or an agent performs the work. Every existing task reads `executor_kind: "human"` with the other fields empty.

| Field | Meaning |
|---|---|
| `executor_kind` | `human` (default) or `agent`. Only a project Admin or above may change it; switching back to `human` clears the three fields below |
| `agent_state` | The agent's own lifecycle: `queued`, `running`, `done`, `needs_review`, `refused`. Empty string unless `executor_kind` is `agent` |
| `agent_refusal_reason` | Why the agent refused, up to 500 characters. Valid only while `agent_state` is `refused`; leaving `refused` clears it. The database enforces this too |
| `on_behalf_of` | User id of the person the agent acts for, or `null`. Must be an active project member. Below Admin, the only allowed changes are `null` to yourself and yourself to `null`, so a Member can neither attribute agent work to someone else nor take over or clear another person's attribution. Resending the current value unchanged is always accepted |

A write that breaks these rules returns `400` (incoherent combination) or `403` (not permitted). The fields also ride the offline sync pull and the MCP `get_task` and `list_tasks` tools. `agent_refusal_reason` is wrapped as untrusted content in MCP results because an agent wrote it. No agent token can write `agent_state` yet: `mcp:read` tokens are read-only. A refused write to `/api/v1/tasks/` is recorded in `AgentAction`; the bulk-edit and sync-upload endpoints reject the token at authentication (`401`) without an audit row. From 0.5, a successful write made with an API token will be recorded there too, one row per request; in 0.4 it is not.

Read `is_untouched_seed` rather than re-deriving it from the two timestamps. It is
the predicate behind the seeded-project landing's "Delete untouched rows (N)"
offer, so a client copy that drifts by one clause would disagree with the server
about what a sweep is going to delete. It carries **no time window** — the
seven-day offer applies the window itself.

To count what a click would delete, sum `is_deletable_untouched_seed`, not
`is_untouched_seed`: an untouched summary above an edited row stays untouched but
the sweep keeps it, and a row seeded more than seven days ago is also kept.

A recalculation never counts as an edit: the scheduling engine persists CPM output
through a path that does not touch `edited_at`, so a freshly seeded project still
reports its rows as untouched after the first schedule pass.

**`POST /api/v1/tasks/delete-untouched-seeded/`** carries out the "Delete untouched
rows (N)" offer. The body is `{"project": "<uuid>"}` and nothing else — there is no
way to pass an explicit id list. The server recomputes the untouched set itself
(the same `is_untouched_seed` predicate, unwindowed) rather than trusting a
client-supplied one, because the affordance's entire safety story is "these rows
were never touched," and only the server can assert that. Returns
`200 {"deleted": N}`. Requires **Project Manager (Admin)** or above on the project —
checked explicitly rather than through the usual project-scoped permission class,
since this route is not nested under `/projects/{id}/` and carries no URL-level
project id to gate on.

Task custom-field values are written per field with `PUT` and `DELETE` on `/api/v1/projects/{project_pk}/tasks/{task_pk}/field-values/{field_id}/`; the request and response shapes are in the [interactive schema](/api/reference/#interactive-schema).

## Delete receipt and undo

:::note[Ships in 0.5]
The receipt, `undo_token` and `POST /tasks/restore/` ship in 0.5.
:::

`DELETE /tasks/{id}/` will answer with what the delete removed. `POST /projects/{id}/tasks/bulk/` will carry the same object as `delete_receipt`, one for all its `delete` operations, or `null` when it deleted nothing.

| Field | Meaning |
|---|---|
| `deleted` | Every task removed: `id`, `name`, `type`, `wbs_path`, and `cascaded` (`true` when it went because a task above it was deleted) |
| `links_removed` | The task links that went with them: `id`, `predecessor`, `successor`, `dep_type` |
| `epic_children` | Ids of live tasks still linked to a deleted epic. They keep the link |
| `sprint_impact` | What left an active sprint, with the sprint's points before and after |
| `forecast_change` | Always `null`. The schedule is recalculated after the delete, and the recalculation event announces the result |
| `actor` | Who made the delete: `id` and `name` |
| `retention_days` | How long Trash keeps the tasks, or `null` for no limit |
| `undo_token`, `expires_at` | Send the token back before `expires_at` (60 seconds) and the restore is an undo |

Send `{"undo_token": "…"}` to `POST /tasks/restore/` to bring back everything that delete took. It is all or nothing: if one task cannot return, the answer is `409` with a `detail` and a `code`, and none is restored. `POST /tasks/{id}/restore/` takes the same token for a single task, and with no token restores one task from Trash.

The difference matters inside a running sprint. An undo puts the task back as committed work. A restore from Trash, or a token used after `expires_at`, counts as a new addition and waits for acceptance. A token works only for the user who made the delete, and only while they may still delete those tasks.

## Task attachments

Each attachment is **either** an uploaded file **or** an external URL — never both.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/projects/{id}/tasks/{task_id}/attachments/` | List (Viewer+) |
| POST | `/api/v1/projects/{id}/tasks/{task_id}/attachments/` | Add (Team Member+); multipart `file` **xor** `external_url` |
| GET | `/api/v1/projects/{id}/tasks/{task_id}/attachments/{att_id}/` | Retrieve (Viewer+) |
| DELETE | `/api/v1/projects/{id}/tasks/{task_id}/attachments/{att_id}/` | Soft-delete (uploader or Project Manager+) |
| GET | `/api/v1/projects/{id}/tasks/{task_id}/attachments/{att_id}/signed-url/` | Issue a short-lived download URL (file attachments only) |

**File uploads** are governed by the project's resolved attachment policy
(`effective_attachments_enabled` / `effective_allowed_attachment_types` on the
project — see [Projects](/api/reference/projects/#projects)):

- If the resolved `attachments_enabled` is `false`, a **file** upload returns
  `403`. External-URL attachments are **not** affected by `attachments_enabled`.
- The uploaded file's MIME type must be in the project's *resolved* allow-list
  (not a fixed list). A disallowed type returns `415` with code
  `attachment_unsupported_mime`. The declared MIME is also content-sniffed
  against the real bytes, so a payload that masquerades as an allowed type is
  rejected with `415` and code `attachment_content_mismatch`.
- From 0.5, a JPEG, PNG, WebP or GIF will be stored
  [without location or camera metadata](/administration/attachment-policy/#image-metadata).
  `file_size` is the size of the stored file, so it can be smaller than the upload. An
  incomplete or damaged image returns `400` with code `attachment_image_unreadable`.
- External-URL attachments must use an `http(s)` scheme.

**Signed URLs** require an object-storage backend that actually signs its URLs
(S3/SeaweedFS/MinIO, GCS, or Azure Blob via `django-storages` — see
[Configuration](/administration/configuration/advanced/#optional--advanced-settings)).
On `FileSystemStorage` (the default) or an unrecognized backend, the
`signed-url` action returns `501` rather than a link claiming an `expires_at`
it can't honor.

## Dependencies

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/dependencies/` | List (filter: `?project=`, `?dep_type=FS`, `?task=`; `?pending_acceptance=true` or `false`, which ships in 0.5) |
| POST | `/api/v1/dependencies/` | Create. Answers `400` (`A dependency already links these two tasks.`) when an edge with the same predecessor, successor and type exists, including when another create or a restore commits it first |
| GET | `/api/v1/dependencies/{id}/` | Retrieve |
| PUT / PATCH | `/api/v1/dependencies/{id}/` | Update |
| DELETE | `/api/v1/dependencies/{id}/` | Soft-delete |
| POST | `/api/v1/dependencies/{id}/accept/` | Accept a pending cross-project edge (downstream Resource Manager+) — **no body** |
| POST | `/api/v1/dependencies/{id}/reject/` | Reject (soft-delete) a pending cross-project edge — **no body** |

Predecessor and successor may belong to the **same project** or to two projects in the **same [program](/features/programs/)**. Cross-**program** edges return `HTTP 400` (the [Enterprise boundary](/license/) is unchanged). A cross-project edge whose successor sits in a project the creator cannot schedule is created **pending**: it is inert until the downstream project's Resource Manager+ accepts it via `accept/`. Once accepted, the program's schedule recomputes across the boundary so floats and criticality are program-true on every member project's own schedule (not only the [program schedule view](/features/program-schedule/)).

:::note[Ships in 0.5]
When the program's [slip policy](/features/settings/program-risk-policy/) is **Block new links** (ships in 0.5), creating, re-pointing or accepting a cross-project dependency onto a predecessor that is behind its baseline by the program's threshold returns `HTTP 422` with `code: cross_project_slip_blocked`. An existing dependency is never affected: one that a `lag` or `dep_type` edit returned to pending can still be accepted, and one restored from the trash comes back as it was.

Editing a cross-project dependency re-checks downstream consent. Changing `lag` or `dep_type` without Resource Manager+ on the successor's project saves the change and returns the edge to **pending** (`accepted_by` and `accepted_at` are cleared), so it stops constraining that project until it is accepted again. With that role an accepted edge stays accepted. A `lag` or `dep_type` edit on a **pending** edge leaves it pending, whatever your role; accept it explicitly via `accept/`. Re-sending the stored values changes nothing. An update to a cross-project dependency whose successor project is archived is refused with `403`. Deleting is unchanged: Resource Manager+ on the predecessor's project may delete the edge without downstream consent, since that only removes a constraint.

In 0.4, a `lag` or `dep_type` edit leaves an accepted edge accepted, and the successor project's archived state is not checked.
:::

The read-only **`is_driving`** flag marks each link that binds its successor or has zero relationship free float. A link binds when the date it imposes, read in the successor's working time, is the successor's early date. It names the predecessor that actually controls (drives) its successor's early date. It is a CPM output set by the auto-scheduler (clients cannot write it), used by the schedule view to weight driving links above slack ones.

## Cross-project slip conflicts

When an accepted cross-project dependency pushes a committed task in an **active sprint** past its sprint boundary, the program recompute records a **slip conflict** for the downstream team. The dates stay honest — the firewall never moves a sprint, its membership, or its commitment math; it only surfaces the conflict for the team to acknowledge and resolve their own way. "Past its sprint boundary" is measured in working time: a milestone shown at the start of the Monday after a sprint that ends on Friday sits at the end of that Friday, so it is on time and raises no conflict ([Scheduler Conventions](/features/scheduler-conventions/)).

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/slip-conflicts/` | List (filter: `?program=`, `?project=`, `?sprint=`, `?open=true`) — scoped to your member projects |
| GET | `/api/v1/slip-conflicts/{id}/` | Retrieve |
| POST | `/api/v1/slip-conflicts/{id}/acknowledge/` | Acknowledge (downstream Scrum Master / Product Owner facet, or Project Manager+) |

Acknowledgment is an audit act — "seen, handling it" — not a schedule change; only a member of the threatened project with the Scrum Master / Product Owner facet (or Project Manager or above) may acknowledge. A conflict that stops slipping (the task moves out, the sprint is extended, the edge is rejected) auto-resolves on the next recompute.

## Monte Carlo

The complete Monte Carlo, forecast and what-if contract (roles, parameters, errors, every response field) is in the [Scheduling and forecast API](/api/reference/scheduling/#monte-carlo). The rows below are a summary.

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/v1/projects/{id}/monte-carlo/` | Queue a probabilistic schedule simulation on a worker. Answers `202` with `{task_run_id, status, n_simulations}`; poll `GET /api/v1/projects/{id}/task-runs/{task_run_id}/` until `status` is `success` or `failed` (`result_summary` holds the refusal body plus `status_code`). Read `monte-carlo/latest/` only when `result_summary.stored_as_latest` is `true`; otherwise the forecast is in `result_summary.result` (see [Queue a run](/api/reference/scheduling/#queue-a-run)). In 0.4 this ran synchronously and returned the forecast in a `200` |
| GET | `/api/v1/projects/{id}/monte-carlo/latest/` | Retrieve the most recently recorded simulation run for the project |
| GET | `/api/v1/projects/{id}/monte-carlo/history/` | List recorded simulation runs for the project |

:::note[Ships in 0.5]
The run and `latest/` responses gain `commitment_date`, `commitment_source`,
`p80_delta_vs_commitment_days`, `p80_delta_vs_commitment_reason` and
`definitions` (ADR-1314). `last_run_at` is the as-of time for every figure. When
the commitment is the parent program's target date, every project member who
can read the forecast sees that date, including members who are not in the
program. The single-task baseline comparison,
`GET /api/v1/projects/{id}/tasks/{task_id}/baseline/`, gains `as_of` and
`definitions` on every branch; its `finish_delta_days` is the same figure as a
task row's `baseline_finish_variance_days`. See
[Metric vocabulary](/features/metric-vocabulary/).
:::

The run endpoint accepts an optional `n_simulations` in the body; it must not
exceed the operator-set simulation cap (`MC_SIMULATION_CAP`, `TRUEPPM_MC_SIMULATION_CAP`)
or the request is refused. From 0.5 the refusal is HTTP `400` with
`code: "simulation_cap_exceeded"`; in 0.4 it is `402`. See
[Monte Carlo](/features/monte-carlo/) and the `MC_*` caps in
[Configuration](/administration/configuration/).

## Schedule what-if

The full request and response tables, and how this differs from the Monte Carlo what-if, are in the [Scheduling and forecast API](/api/reference/scheduling/#schedule-what-if-would-these-moves-be-safe-to-apply).

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/v1/projects/{id}/schedule/whatif/` | Ask what a set of proposed task moves would do, without writing anything. Body `{mode, moves: [{task_id, start, finish}]}`, `mode` being `evaluate` (the default; no scheduling pass, cheap enough for a held drag) or `recompute` (two scheduling passes; refused above the operator's task ceiling). Answers a verdict with its provenance |
| GET | `/api/v1/projects/{id}/unscheduled/` | Tasks with no planned start, split by what each one is waiting for. Ships in 0.5 |
| POST | `/api/v1/projects/{id}/unscheduled/accept/` | Commit the engine's start on the tasks you name, as one change. `409` `stale_schedule` when the dates moved since you read them. Ships in 0.5 |
| POST | `/api/v1/projects/{id}/dependencies/dry-run/` | What linking tasks after one predecessor would do, without writing anything. Ships in 0.5 |

The three unscheduled-work endpoints are described in the [Scheduling and forecast API](/api/reference/scheduling/#unscheduled-work-what-each-undated-task-is-waiting-for).

:::note[Ships in 0.5]
The what-if verdict ships in 0.5. Its two modes are throttled separately; see the
`schedule_whatif_evaluate` and `schedule_whatif_recompute` scopes in
[Rate limiting](/api/reference/#rate-limiting) and the task ceiling in
[Limits](/administration/configuration/limits/).

People load is read over at most 26 weeks, starting at the Monday of the earliest
date the moves touch. A move that reaches past that horizon is checked only in part,
so the verdict lists `people_load_unchecked` among its `review_reasons` and asks for
review rather than applying on release.

A colleague's [availability baseline](/api/reference/resources/) will count toward the
verdict only for a caller who holds Scheduler or above on the project, so a Member and a
Scheduler can get a different `over_allocated_count` for the same moves.
:::

## Task relations

| Method | Path | Description |
|--------|------|-------------|
| GET / POST | `/api/v1/task-relations/` | List (requires `?task=` or `?project=`; 400 otherwise; an unknown `?relation_type=` value also returns `400` naming the valid values, and an empty value is ignored) / create an informational task-to-task relation |
| GET / PUT / PATCH / DELETE | `/api/v1/task-relations/{id}/` | Retrieve, update, or remove one relation |

A relation (`relates_to` / `blocks` / `duplicates`, ADR-0455) is a
cross-reference, **not** a scheduling [dependency](#dependencies) — it is
inert: no CPM effect, no lag, no cycle check, and no schedule recompute on
write. Endpoints may sit in the same project or in two projects of the same
program; a cross-*program* relation is rejected. Returns a bare array (not
the paginated envelope) since a task's relations are inherently few. See the
[WebSocket event taxonomy](/api/websockets/#board-channel--server--client) for
the corresponding `task_relation_*` events — and note that `task_link_*` is a
**different, unrelated** family (external Jira/GitHub/GitLab links via the
[integrations](/api/reference/collaboration/#integrations) surface below), not a naming variant of this one.

## Acceptance criteria

| Method | Path | Description |
|--------|------|-------------|
| GET / POST | `/api/v1/acceptance-criteria/?task=` | List a task's acceptance criteria / add one (Team Member+) |
| GET / PATCH / DELETE | `/api/v1/acceptance-criteria/{id}/` | Read, tick met/unmet, or remove one criterion |

Stamps `met_by`/`met_at` when `met` flips (ADR-0105 §2); surfaced on
drill-down only, never aggregated to a PMO rollup. See
[Product backlog](/features/product-backlog/#definition-of-ready) for the
Definition-of-Ready meter this powers, and the [PAT section](/api/reference/authentication/#personal-access-tokens-apiv1meapi-tokens-adr-0214)
above for the separate CI-facing `POST /api/v1/projects/{id}/acceptance-results/`
ingest endpoint that flips these same flags from a test run.

## Recurrence rules

CRUD via `/api/v1/recurrence-rules/` (Resource Manager+ to write; any member
may read). Attaching a rule pulls its template task out of the CPM graph and
triggers a recompute; detaching puts it back. See
[Recurring tasks](/features/recurring-tasks/) for the UI and field reference.

A task has at most one live rule. A `POST` for a task whose rule was deleted
revives that rule under the same `id` (a new series: every field the body omits goes
back to its default or `null`, and the generation cursor resets), so a sync client
sees the row come back rather than a tombstone plus a new row. The previous series'
occurrences are detached and stay as ordinary tasks: they no longer count toward the
new rule's `occurrence_count` or an `AFTER_N` limit, and they come down the sync pull
again with the link cleared. A `POST` for a task
that already has a live rule answers `400` with `This task already has a recurrence
rule.`, including when two requests race.

## Estimate authority

Who may write an estimate is set by the project's estimation
mode, and it is enforced on the server, not just in the browser. In **Open**
(the default) any Team Member or above may write three-point estimates directly.
In **Suggest & Approve** they may write, but the value lands `pending` and is
withheld from the forecast until approved, and reported as `estimate_status`. In **PM Only**
only the **Project Manager** role and above may write them — a Team Member who
can otherwise edit the task receives `403` on any request carrying
`optimistic_duration`, `most_likely_duration` or `pessimistic_duration`, on
create and update alike. The task API reports the caller's own authority as
`can_edit_estimates`, which is what the estimate inputs gate on.

`estimate_status` is empty in both Open and PM Only, so the task API also reports
`estimate_authority` to say who was permitted to author the estimate:
`pm_authored` (written under PM Only, so by the Project Manager role or above),
`open` (written under Open, so by any Team Member or above), or `null`. `null`
means one of two things: the project is in Suggest & Approve, or the estimate
predates the field. When `estimate_status` is non-null the row is a Suggest &
Approve estimate, so a client reads `estimate_status` to tell the two apart. The
field is read-only. It is stamped when a task is created with an estimate and
when an edit actually changes an estimate value; an edit that clears every
estimate value resets it to `null`. The MS Project and seed importers write
already-accepted estimates directly and leave `estimate_authority` `null` by
design.

:::caution[Estimates written before this rule was enforced]
Server-side enforcement of **PM Only** shipped in 0.4. Before it, the restriction
existed only as a disabled input in the web UI, so a contributor could write an
estimate through the API in a PM Only project. Those existing values are **not**
retroactively invalidated or backfilled — they remain in the schedule, continue
to feed the forecast, and read `estimate_authority: null` (unknown) rather than
`pm_authored`. If your project has run in PM Only mode, review its
three-point estimates once after upgrading. Task history records every estimate
change and who made it.
:::

An estimate reaches `accepted` over the API only through
`POST /api/v1/tasks/{id}/approve-estimates/`, which requires the Resource Manager
role or above; `estimate_status` is read-only on the task API.
