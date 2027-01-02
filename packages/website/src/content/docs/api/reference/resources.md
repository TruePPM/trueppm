---
title: "Resources and time API"
description: "Resources, task-resource assignments, the project roster, teams, skills, and time tracking."
documentedFor: "0.5"
---

## Resources

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/resources/` | List (per-user throttle: 60 req/min) |
| POST | `/api/v1/resources/` | Create |
| POST | `/api/v1/resources/preview/` | Work out `review` for a resource that is not saved. Writes nothing — **workspace Admin**. See [Preview before saving](#preview-before-saving) |
| GET | `/api/v1/resources/{id}/` | Retrieve |
| PUT / PATCH | `/api/v1/resources/{id}/` | Update |
| DELETE | `/api/v1/resources/{id}/` | Soft-delete (deactivate) — also removes the resource from every project roster; **workspace Admin only from 0.4** |
| POST | `/api/v1/resources/{id}/restore/` | Reactivate a deactivated resource, restoring the roster rows the deactivation removed — **no body**; `400` if it is not deactivated; **workspace Admin only from 0.4** |
| GET | `/api/v1/resources/{id}/assignments/` | Cross-project task assignments for one resource — **workspace Admin only from 0.4** |
| POST | `/api/v1/resources/{id}/assignments/units/` | Set one allocation on several of the resource's assignments: **Resource Manager or above on every project touched** (ships in 0.5). See [Change several assignments at once](#change-several-assignments-at-once) |
| POST | `/api/v1/resources/{id}/rate/` | Preview (`dry_run: true`, the default) or save (`dry_run: false`) the resource's hourly `cost_rate`; both return the same re-cost, with the resource's `total_hours`, `total_delta` and `missing_rate_count_after`. The per-project `projects` rows are returned to a workspace Admin only — **workspace Admin or a [Rate editor](/features/cost-model/#rate-editors), signed-in session only** (an API token gets `403`). See [Cost model](/features/cost-model/#changing-a-rate) |
| POST | `/api/v1/resources/{id}/link-user/` | Link the resource to a user account, with a body of `{"user": <user id>}`; returns the resource. `400` if the user does not exist, is inactive, or is a deactivated workspace member; `409` (`code: "user_already_linked"`) if that user already has a linked resource, live or deactivated, naming it. An unchanged link is a no-op. **Workspace Admin, signed-in session only** (an API token gets `403`: the link makes that account the assignee of every task on the resource); audited as `resource_user_linked` (ships in 0.5) |
| DELETE | `/api/v1/resources/{id}/link-user/` | Unlink the resource from its user account — **no body**; returns the resource; a no-op on an unlinked resource. Reaches a deactivated resource too, so its link can be cleared. **Workspace Admin** (a full-scope API token may unlink); audited as `resource_user_unlinked` (ships in 0.5) |
| GET | `/api/v1/resources/rate-coverage/` | Workspace-wide logged, priced and unpriced project hours, and how many active resources have no rate: **workspace Admin or a Rate editor** (ships in 0.5) |
| GET | `/api/v1/grants/rate-editor/` | List Rate editor grants — **workspace Admin** (ships in 0.5; see [Rate editors](/features/cost-model/#rate-editors)) |
| POST | `/api/v1/grants/rate-editor/` | Make a user a Rate editor, with a body of `{"user": <user id>}` — **workspace Admin, signed-in session only**; audited |
| GET | `/api/v1/grants/rate-editor/{id}/` | Retrieve one grant — **workspace Admin** |
| DELETE | `/api/v1/grants/rate-editor/{id}/` | Take a grant away — **workspace Admin, signed-in session only**; audited |

:::note[Ships in 0.5]
The `link-user/` action and the `user` field ship in 0.5. `user` is the integer id of the linked account (or `null`), read-only, and returned only to a workspace Admin; `is_me`, the Board **My tasks** filter and `?mine=true` follow it. The current release has no API or UI that sets the link.
:::

:::note[Ships in 0.5]
The `rate/` action and the `cost_rate` field ship in 0.5. When they land, `cost_rate` is read-only on this resource and is returned only to a workspace Admin or a Rate editor in a signed-in session; for everyone else the key is omitted. Sending it on `PUT`/`PATCH` returns `400`. In the current release resources carry no rate.
:::

### Resource kinds

:::note[Ships in 0.5]
`resource_kind`, the fields below and the `?resource_kind=` filter ship in 0.5. In the current
release a resource has no kind.
:::

`resource_kind` is `person` (the default), `ai_agent`, `machine` or `crew`. The other kinds
carry a profile:

```json
{
  "id": "6f1f7c1e-3a0b-4a41-8d11-2f1f0c0f9a22",
  "server_version": 1,
  "name": "Planner bot",
  "job_role": "",
  "calendar": null,
  "max_units": "3.00",
  "resource_kind": "ai_agent",
  "throughput": "12.00",
  "concurrency": 3,
  "review_hours_per_day": "2.00",
  "review_minutes_per_unit": "15.00",
  "usage_ceiling": 2000000,
  "usage_ceiling_unit": "tokens",
  "review": {
    "status": "review_bound",
    "reason": null,
    "throughput": "12.00",
    "review_hours_per_day": "2.00",
    "review_minutes_per_unit": "15.00",
    "review_rate": "8.00",
    "effective_rate": "8.00"
  },
  "task_kinds": [],
  "skills": [],
  "is_me": false,
  "is_deleted": false
}
```

| Field | Kinds | Meaning |
|---|---|---|
| `throughput` | all but person | Units finished per working day at 100%, for the whole resource |
| `concurrency` | all but person | Tasks held at once, 1 to 99. The same value as `max_units`: send either |
| `review_hours_per_day` | all but person | Human hours a day available to review the output, 0 to 24 |
| `review_minutes_per_unit` | all but person | Review time one unit needs. `0` means it needs none |
| `reviewer`, `reviewer_name` | all but person | The person who reviews. Only `reviewer` is writable |
| `usage_ceiling`, `usage_ceiling_unit` | `ai_agent`, `machine` | A stated limit in `tokens`, `iterations` or `calls`, never a currency. TruePPM does not count usage against it |
| `agent`, `agent_name` | `ai_agent` | The agent on the Agents page this resource stands for. Only `agent` is writable. It grants nothing |
| `review` | all but person | Read-only. Whether review limits the resource, and its effective rate |
| `task_kinds` | all but person | Kinds of task with a pace of their own. See [Kinds of task](#kinds-of-task) |

On a person every one of these is `null`, and `task_kinds` is `[]`.

`review.status` is `review_bound` when `review_rate` (`review_hours_per_day` x 60 /
`review_minutes_per_unit`) is below `throughput`, otherwise `not_review_bound`.
`effective_rate` is the lower of the two. With an input missing the status is `not_computable`
and `reason` names it: `no_throughput`, `no_review_minutes` or `no_review_hours`.

- **Reading.** Any signed-in user reads the kind, the numbers and `review`. `reviewer` and
  `reviewer_name` are returned to a workspace Admin and to the reviewer. `agent` and
  `agent_name` are returned to a workspace Admin in a signed-in session, not to an API token.
  Otherwise the keys are omitted.
- **Writing** needs workspace Admin.
- **Calendar.** Send `calendar` with an id, or `calendar_preset: "always_on"` for a shared
  calendar with seven working days a week and no exceptions. It is created on first use. The
  response carries its id in `calendar`. Sending both is refused with `calendar_conflict`.
- A non-human resource takes no user account and no hourly rate.
- A roster `units_override` for one is a whole number of tasks at once on that project, `0`
  or more.
- `GET /api/v1/resources/?resource_kind=person` returns one kind.

#### Kinds of task

`throughput` is one figure for the whole resource. Where a kind of task has a pace of its own,
list it in `task_kinds`, up to 20. This agent drafts 20 documents a day, and its reviews of
pull requests are slower to make and to check:

```json
{
  "throughput": "20.00",
  "review_hours_per_day": "2.00",
  "review_minutes_per_unit": "5.00",
  "task_kinds": [
    {
      "name": "Review pull requests",
      "throughput": "5.00",
      "review_minutes_per_unit": "30.00",
      "review": {
        "status": "review_bound",
        "reason": null,
        "throughput": "5.00",
        "review_hours_per_day": "2.00",
        "review_minutes_per_unit": "30.00",
        "review_rate": "4.00",
        "effective_rate": "4.00"
      }
    }
  ]
}
```

- **What applies.** A row's own `throughput` and `review_minutes_per_unit`. Where one is `null`,
  the resource's own figure applies, and it covers every kind you do not list. A row needs at
  least one of the two.
- **`review` on a row** is read-only and is worked out as the resource's is. Its inputs are the
  figures that applied. It is the rate for a day spent only on that kind: the review hours are
  the resource's whole day, so do not add the rows together. The resource's own `review` does
  not read the rows.
- **Writing.** Send the whole list: it replaces the stored one. `[]` clears it, and leaving the
  key out changes nothing. Names are at most 80 characters and unique, ignoring case and
  repeated spaces. Rows come back in name order.
- **A refused row** is keyed by its place in the list you sent, counted from 0:
  `{"task_kinds": {"1": {"name": ["..."]}}, "code": "task_kind_duplicate"}`.

A task has no field for its kind, so TruePPM does not choose a row for a task, and no row
moves a date.

#### Preview before saving

`POST /api/v1/resources/preview/` takes the body of a create, with `name` optional, and
returns the verdict the create would. It refuses the same values with the same errors, needs
the same role, and saves nothing. The limit is 60 requests a minute for each user, counted
apart from the Directory's.

```json
{
  "resource_kind": "ai_agent",
  "review": {
    "status": "review_bound",
    "reason": null,
    "throughput": "12.00",
    "review_hours_per_day": "2.00",
    "review_minutes_per_unit": "15.00",
    "review_rate": "8.00",
    "effective_rate": "8.00"
  },
  "task_kinds": []
}
```

`task_kinds` has the `name` and `review` of each kind of task sent, in the order sent.
`review` is `null` for a person. An API token with full scope may call it; a read-only MCP
token may not, as it may not create the resource.

#### Changing the kind

`PATCH /api/v1/resources/{id}/` with a new `resource_kind`, workspace Admin only. No screen
offers it. The change returns `400`, with the reason on the field and a code from
[Errors](/api/errors/), in these cases:

- It would leave a field on a kind it does not apply to. Send `null` for each field to give up,
  and `[]` for `task_kinds`.
- A person has a user account or a rate, or reviews another resource.

Between a person and any other kind, capacity numbers change meaning: 60% of a person's week
would become 0.6 of one task at once. So that change is also refused when:

- `max_units` is not `1.00` and the request does not send it, or `concurrency`, again.
- A roster holds a `units_override` other than `0` or `1`. Removed roster rows lose such an
  override instead. Rows that deactivating the resource took off a roster do not count as
  removed, because restoring it brings them back.
- The resource has **current work**: a booking that has not ended, or an assignment on a task
  that is not complete (`resource_has_current_work`). Remove them first. The message gives
  counts and names no project or task, because you may not be able to see them all.
  Work in an archived project counts too, and you must unarchive the project to remove it.
  Deactivating the resource does not clear its bookings: restore it, then remove them.

```json
{
  "resource_kind": [
    "This resource has 1 current booking and 2 assignments on unfinished tasks, which would change meaning. Remove them first."
  ],
  "code": "resource_has_current_work"
}
```

Ended bookings, completed tasks, and anything in a deleted project do not block the change.
They are kept as entered and read in the new unit afterwards. A change between two non-human
kinds is not refused for current work.

`resource_kind` is also on each row of the roster load, resource allocation, utilization, heat
map, people load and program contention reads, on `GET /me/people-load/{resource_id}/`, on
each of a task's `assignments`, on every `/task-resources/` row, and on each of the
`members` of `GET /sprints/{id}/capacity/`. Roster load carries `review` as well.
`headcount` in the resources summary counts people only; `over_allocated_count` and
`under_utilized_count` count every kind. The capacity what-if models people only.

### Who may read and write

Creating and updating Directory records, and every write on `/api/v1/skills/` and
`/api/v1/resource-skills/`, require the stored **workspace Admin** role; a project role
does not confer them, because any account can hold Owner on a project of its own. This
covers the Directory endpoints only. The seed import (`POST /programs/import_seed/`) and
the MS Project import can still create Directory records without workspace Admin; that
exception is deliberate: an import has to land its people, and the per-import caps
(`IMPORT_MAX_RESOURCES_CREATED`, `TRUEPPM_IMPORT_MAX_SKILLS_CREATED`) bound it. From 0.4, deactivating and restoring a row, listing the
deactivated pool with `?include_deleted=true`, and reading `assignments/` also require
the **workspace Admin** role.

:::note[Ships in 0.5]
The workspace Admin requirement for Directory writes ships in 0.5. In the current
release, Directory records need Project Manager or Project Admin on at least one active
project, and skill writes need Resource Manager (Scheduler) on one.
:::

Those surfaces reach every project in the installation, and a project role cannot
bound them: project creation is deliberately open, so any account can hold Owner
on a project of its own.

The [Directory](/features/resources/#the-directory) (`/api/v1/resources/`) is readable by any authenticated user, so the `email` field
is **gated** to prevent org-wide address harvesting. From 0.4 only a workspace
Admin receives `email` on Directory records (previously any org admin), and a caller
always sees their own email (`is_me: true`). For all other callers the `email`
field is **omitted** from the payload entirely — absent means *withheld*, not
"this person has no address". `?search=` matches `email` only for a workspace Admin;
everyone else searches by name alone. A per-user throttle of **60 req/min**
applies to the list endpoint to bound bulk scraping; exceeding it returns
`429 Too Many Requests`.

:::caution[Directory endpoints only]
This gating covers the **Directory**. The project and program
`resource-allocation` endpoints and `GET /api/v1/projects/{id}/export/` build their
responses separately and still include `email` for resources attached to a project
you administer.
:::

The list endpoint's two project-scoped filters are gated the same way, for the
same reason. `?exclude_project=<project id>` drops the resources already on that
project's roster, and `?task=<task id>` annotates each row with its fit against
that task's skill requirements — both reach through an open Directory read into one
project's data, so both are honored **only for members of the project they name**.
For a non-member the parameter is ignored and the response is identical to
omitting it, so neither filter can be used to confirm that a project or task id
exists. `?include_deleted=true` is likewise honored only for a workspace Admin.

`assignments/` returns every task the resource is assigned to, across **all**
projects, ordered by project then task name (soft-deleted tasks excluded;
completed tasks included; a deactivated resource still returns its assignments).
Because it carries task and project **names** — project-scoped confidential data
that the base Directory read deliberately withholds — from 0.4 it requires the
**workspace Admin** role; every other caller, project
admins included, receives `403 Forbidden`. For the membership-scoped view of one
person's assignments, use `GET /api/v1/task-resources/?resource=<id>`, which needs
no elevated role. It carries no utilization score, no
overallocation flag, and no cross-program rollup. Each row carries:

| Field | Type | Description |
|-------|------|-------------|
| `id` | UUID | Assignment (allocation) id |
| `task` | UUID | Task id |
| `task_name` | string | Task name |
| `project` | UUID | Project id (client group key) |
| `project_name` | string | Project name |
| `status` | string | Task status |
| `percent_complete` | number | Task completion percentage |
| `units` | decimal | Allocated fraction of the resource's capacity (`0.5` = 50%) |
| `can_edit_units` | boolean | Ships in 0.5. Whether you may change this assignment: Resource Manager or above on its project, and the project is not archived |

## Task-resource assignments

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/task-resources/` | List |
| POST | `/api/v1/task-resources/` | Assign |
| GET | `/api/v1/task-resources/{id}/` | Retrieve |
| PUT / PATCH | `/api/v1/task-resources/{id}/` | Update |
| DELETE | `/api/v1/task-resources/{id}/` | Remove |

Writes on this route require **Resource Manager (Scheduler)** or above — it is the
allocation-management surface. To assign an owner *while composing a task*, use the
task write's `owners` field below, which takes the authority of the task write itself.

### Assigning owners inline on a task write

`POST /api/v1/tasks/` and `PATCH /api/v1/tasks/{id}/` accept a **write-only** `owners`
array that creates `TaskResource` rows in the same request:

```json
{
  "name": "Draft the migration plan",
  "owners": [{ "resource": "8e2b…", "units": "0.5" }]
}
```

| Field | Type | Notes |
|-------|------|-------|
| `resource` | uuid | Must be on the **destination project's** roster (`/project-resources/`). An id outside it is a `400` on the `owners` field — never a silent drop, and never a match-or-create against the workspace-wide Directory. |
| `units` | decimal | Fraction of full capacity, `0.01`–`2.0` (`0.5` = 50%). Defaults to `1.0`. |

The array is capped at **100 entries** per task write. The cap counts *entries*, not
distinct resources: repeating a resource id is legal and meaningful (see the audit note
below), and each repeat spends one of the 100. A longer list is refused with `400` before
any roster lookup runs, under `owners` → `non_field_errors`:

```json
{
  "owners": {
    "non_field_errors": [
      "A task write may name at most 100 owners. Remove duplicate resource ids (naming the same resource twice only records an extra units change), or split the assignment across several task writes — owners are upserted, so a later write never removes an owner named by an earlier one."
    ]
  }
}
```

Splitting is always safe because the field upserts: no later write removes an owner named
by an earlier one. The cap is a bound on one *write*, not on a task — a task can still
accumulate more than 100 owners across several writes.

Every surface that validates a task through this serializer inherits the cap:

| Surface | How the refusal reaches you |
|---------|-----------------------------|
| `POST /api/v1/tasks/`, `PATCH /api/v1/tasks/{id}/` | the `400` above |
| `POST /api/v1/projects/{id}/tasks/bulk/` | `207` with the row in `rejected[]`, `code: "invalid"` and the same sentence in `message`. Bounded at 100 owners **per operation** on top of the endpoint's own 500-operation cap |
| Offline-sync push (`POST /api/v1/projects/{id}/sync/`) | a pushed task row carrying more than 100 `owners` is refused like any other row the task serializer rejects |

**The per-operation/per-row cap is not the only bound on these two batch surfaces.**
`POST /api/v1/projects/{id}/tasks/bulk/` builds one task serializer per operation — up to
500 of them — so the 100-per-row cap alone still let one request compose
500 × 100 = 50,000 owner entries. Both batch surfaces also enforce a **batch-wide**
budget, summed across every operation/row in the request, independent of the per-row
cap:

| Surface | Batch-wide cap | Refusal shape |
|---------|-----------------|----------------|
| `POST /api/v1/projects/{id}/tasks/bulk/` | 500 owner entries total across `operations` | Whole-request `400` before any operation applies — never a partial `207`, because the budget is spent across the batch and there is no single operation to blame |
| Offline-sync push (`POST /api/v1/projects/{id}/sync/`) | 500 owner entries total across the `created`/`updated` buckets | Whole-request `400` before the write transaction opens, alongside the existing row-count cap |

A batch under both the per-row and the batch-wide cap on either endpoint also fires only
**one** `tasks_bulk_mutated` WebSocket event for the whole request — an inline `owners`
write no longer fires its own `assignment_*` event on `POST /api/v1/projects/{id}/tasks/bulk/`
or the offline-sync push, because each endpoint's own `tasks_bulk_mutated` already covers
every task id its batch touched. Only the single-task REST write
(`POST /api/v1/tasks/`, `PATCH /api/v1/tasks/{id}/`) still fires `assignment_*` per changed
assignment — it has no coarser event of its own to fall back on.

Semantics worth pinning down:

- **Write-only.** The read projection is the nested `assignments` array on the task.
- **Upsert, not replace-set.** Naming a resource already assigned updates its `units`;
  naming a new one adds it. Owners *not* listed are left alone, so a one-owner write can
  never delete a co-assignee. `[]` is a no-op, not "remove everyone" — removal goes
  through `DELETE /api/v1/task-resources/{id}/`.
- **Authority is the task write's.** `owners` adds no permission class: it is gated by
  whatever gates the surrounding create or update.
- **Never sets `assignee`.** `Task.assignee` is the legacy quick-assign field and carries
  no units. `owners` is the field that makes assigned work count at the units you set.
  From 0.5 an open task whose assignee holds no `TaskResource` row on it counts as a
  full-time estimate on the resource linked to that person (see below); sprint capacity
  still reads `TaskResource` only.
- Assigned resources are auto-added to the project roster, so an owner is never assigned
  yet invisible in Team → Roster.
- A summary task rejects an inline owner (`400`) — summary rows roll up from children.

See ADR-0774.

## Project resource roster

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/project-resources/` | List the roster (filter: `?project=`) |
| POST | `/api/v1/project-resources/` | Add a resource to a project's roster (Resource Manager+) |
| GET | `/api/v1/project-resources/{id}/` | Retrieve |
| PUT / PATCH | `/api/v1/project-resources/{id}/` | Update (Resource Manager+) |
| DELETE | `/api/v1/project-resources/{id}/` | Remove from roster (Resource Manager+) |
| DELETE | `/api/v1/project-resources/{id}/?force=true` | Force-remove and cascade-delete the resource's task assignments |

A roster entry carries `units_override`, a per-project capacity override, and the
read-only `effective_max_units` it resolves to (`units_override` when set — `0`
included — else the resource's Directory-wide `max_units`). From 0.5 that figure will
also be capped, as of today, by the workspace member's availability baseline, for a caller
who may see it (Scheduler or above on the project, or that member).

From 0.5 a roster entry will also carry an **engagement window and availability profile**
(ADR-0190, phase 1), all writable by Resource Manager and above:

| Field | Type | Notes |
|---|---|---|
| `engaged_from` | date or `null` | First day the person is engaged on this project. `null` means no start bound. |
| `engaged_to` | date or `null` | Last day of the engagement. `null` means open-ended. Must be on or after `engaged_from` (`400` on `engaged_to` otherwise; a PATCH of one bound is checked against the stored other bound). |
| `availability_percent` | integer 0–100 | Default `100`. This person's availability on this project. |
| `ramp_state` | `ramping` \| `full` \| `winding_down` | Default `full`. An advisory label only. |

In 0.5 these fields will be stored and echoed back only; they will not constrain the
schedule, and nothing will warn when an assignment falls outside the window.

Since 0.4 `effective_max_units` is the denominator behind
`GET /projects/{id}/utilization/` (`max_units`, `load_pct`, `load_band` and, from 0.5, `load_health`,
`overallocated`), `/resources/heatmap/`, `/resources/summary/`,
`/resource-allocation/` (`max_units`), the `overallocation` items on
`/projects/{id}/attention/`, `Task.assignee_is_overallocated`, the
`resource_overallocated` warning on `POST /task-resources/`, and
`GET /sprints/{id}/capacity/`. Cross-project reads keep `Resource.max_units` — see
the note under **Programs** above.

From 0.5 every read that returns a capacity will also say where it came from, in a field
named after the capacity: `max_units_source` beside `max_units`,
`effective_max_units_source` on a roster entry, and `assignee_max_units_source` on a task.

| Value | Meaning |
|---|---|
| `project_override` | The roster's `units_override` on this project, `0` included. The person may have time elsewhere. |
| `resource_default` | The resource's own `max_units`. A `0.50` here is someone who works half-time. |
| `assumed_full_time` | No resource or no stored capacity, so `1.0` is assumed. |
| `member_availability` | The person's workspace availability baseline (`availability_percent`), because it is lower than the value above. |

The capacity is the smaller of the first applicable value (`units_override`, else
`max_units`, else `1.0`) and the baseline, on the days the baseline covers. A baseline of
100 is the default and is ignored. A resource with no linked user has no baseline.

The baseline will apply only for a caller who holds **Scheduler or above** on the project, or
who is the person. For anyone else every figure, flag and source is computed without it, and
nothing in the response says so. This covers `/project-resources/`, tasks,
`/projects/{id}/attention/`, `/projects/{id}/overview/`, `/sprints/{id}/capacity/`, the
warnings on sprint activation, `/me/active-sprints/` and the
[schedule what-if](/api/reference/tasks/#schedule-what-if), whose over-allocation count,
`review_reasons` and `commit_mode` follow the same rule; two callers can therefore get
different verdicts about one person. The other capacity reads require Scheduler.

It is an [open enum](/api/stability/#open-and-exhaustive-enums): accept a value you do not
recognize. `resource-contention` spans several projects, so it never says
`project_override`.

A baseline can start or end inside the window you ask for. `max_units` is then the lowest
capacity on any day of it, and `effective_max_units` on the roster is today's.
`resource-allocation` and `resource-contention` leave the over-allocation check to the
client, so each resource there will also carry `capacity_periods`: a list of `start`,
`end` (inclusive, `null` when open), `max_units` and `max_units_source`, in order and
covering every date. Compare each day's load with the period that contains it.

A verdict about one person will also carry the figures it was computed from:

| Read | Verdict | Computed from |
|---|---|---|
| `GET /projects/{id}/utilization/` | `days[].load_pct` | `days[].hours` ÷ `days[].capacity_hours` × 100. `capacity_hours` is `hours_per_day` × the capacity in effect that day. |
| `GET /projects/{id}/resources/heatmap/` | `util[]` | `util_hours[]` ÷ `util_capacity_hours[]` × 100, one entry per week. `util_overallocated[]` is the verdict. |
| `GET /projects/{id}/attention/`, `overallocation` items | the item | `peak_units` on `peak_date`, over `max_units`, from assigned task units; bookings are not counted, and from 0.5 the `detail` will say so. All four keys are `null` on other item types. |
| `POST /task-resources/`, `resource_overallocated` warning | the warning | `peak_units` on `peak_date`, over `max_units` |
| `GET /sprints/{id}/capacity/` | `members[].is_over` | `committed_hours` over `available_hours`, which is `hours_per_day` × the capacity in effect on each working day, summed. From 0.5, both are counted on the resource's own calendar when it has one, and each member will carry its `working_days` and `hours_per_day` |
| Task `assignee_is_overallocated` | the flag | Over `assignee_max_units`, which is `null` when the flag is `false` |

`peak_date` is `null` when the load comes only from tasks with no schedule dates. A day or
week with a capacity of `0` still reads 0 percent, because there is nothing to divide by.
With any hours assigned it will be over-allocated all the same: read `overallocated` or
`util_overallocated` for the verdict, not the percentage. Totals over several people (`/resources/summary/`, the Overview's
`team_utilization_pct`) carry no source, because the people in them can differ.

From 0.5 the over-allocation reads that key on a person will measure the load of the
resources linked to that person through `Resource.user`, and will count an open task whose
only assignment signal is `Task.assignee` (no `TaskResource` row) as a full-time estimate,
as the `assignment_not_unit_tracked` warning already does. `Task.assignee_is_overallocated`
will be accompanied by `assignee_load_includes_estimate`, which is `true` when that figure
includes such an estimate; the `overallocation` items on `/projects/{id}/attention/` will
say so in their `detail`.

From 0.5 `Task.assignee_is_overallocated` will describe the task's owner as the web app
shows it: the person linked through `Resource.user` to the first entry of the task's
`assignments`: the assignee's own assignment when there is one, else the first by resource
name, then by assignment id. It will read `Task.assignee` only for a task with no
assignment at all, and it will be `false` when the first assignment's resource links to no
user.

The same estimate will reach the utilization engine in 0.5, so every per-person load read
counts it: `GET /projects/{id}/utilization/`, `/resources/heatmap/`, `/resources/summary/`,
the Overview's `team_utilization_pct` and `over_allocated_count`, `GET /me/people-load/`,
`GET /me/capacity-what-if/` and the schedule what-if. The estimate lands on the first live resource linked to the
assignee by name. Estimated figures are marked: `includes_estimate` on a utilization day
and resource row, `util_includes_estimate` (one per week) on a heat-map row, and
`includes_estimate` on a people-load cell and person. `GET /projects/{id}/utilization/`
also returns `estimated_task_count` (open in-window tasks loaded this way) and
`unlinked_assignee_task_count` (open in-window tasks whose assignee has no linked
resource, which add no load anywhere). `unassigned_task_count` keeps its meaning: tasks
with no `TaskResource` row at all.

A plain `DELETE` returns `409 Conflict` with code `roster_has_assignments` if the
resource has live task assignments on the project; the response body lists the
`affected_tasks`, a sample of `task_names`, and the `assignment_count`. Passing
`?force=true` cascades the deletion to the resource's `TaskResource` rows on the
project and triggers a CPM recalculation for the affected tasks, returning `200`
with `cascaded_assignment_count`. All write and delete operations require the
Resource Manager role or higher on the project.

Deactivating a resource (`DELETE /api/v1/resources/{id}/`) removes it from every
roster: the list no longer returns its row, and `POST` refuses the resource with
`400`. `POST /api/v1/resources/{id}/restore/` puts back exactly the rows the
deactivation removed — a membership already removed by hand stays removed. Task
assignment rows are retained throughout, so assignment history survives an
off-boarding; it is the roster and every capacity read that drop the person.

From **0.4**, every write on `/api/v1/project-resources/`, `/api/v1/task-resources/`
and `/api/v1/task-skill-requirements/` — create, update, delete, and the
`?force=true` cascade — is refused with a `403` when the project is archived, at
every role including Owner. Reads are unaffected. Before 0.4, those writes still
succeeded on an archived project.

## Allocation check

:::note[Ships in 0.5]
`POST /api/v1/allocations/`, `GET /api/v1/projects/{id}/allocation-check/`,
`GET /api/v1/projects/{id}/assignment-check/`, `GET /api/v1/projects/{id}/roster-load/`, the
`accept_overage` and `reason` fields on `/api/v1/task-resources/` and the roster entry's
booking fields ship in 0.5.
:::

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/v1/allocations/?dry_run=1` | Verdict on a proposed booking; writes nothing |
| POST | `/api/v1/allocations/` | Check and save the booking |
| GET | `/api/v1/projects/{id}/allocation-check/` | The same verdict, read-only; open to agent tokens |
| GET | `/api/v1/projects/{id}/assignment-check/` | Verdict on assigning a person to a task; writes nothing |
| GET | `/api/v1/projects/{id}/roster-load/` | Every rostered person's booking and load |

Body: `project`, `resource`, `share_pct` (0 to 400; `0` removes the booking),
`start`, `end` (inclusive, at most 104 weeks, years 2000 to 2200), and optionally
`accept_overage` with `reason` (up to 500 characters). `accept_overage` without a
reason is a `400`. A booking replaces the project's previous one for that person.

A `200` returns `dry_run`, `saved`, `allocation_id` (the roster entry, or `null`)
and `verdict`: `fits`, `ceiling_pct` (the lowest of the window), `peak_pct`, `weeks[]`
(each with its own `ceiling_pct`, `load_pct`, `over` and `breaks`, and `current_load_pct`, the
week without the change), `first_breaking_week` (with
`contributions[]` of kind `this_change`, `other_project`, `other_work` or
`time_off`), `resolutions` (`shorten`, `move`, `accept`; `null` when it fits),
`as_of` and `definitions`. Only the days of each week inside the window are
judged. A week `breaks` when it is over the ceiling and higher than without the
change; only a breaking week makes `fits` false.

The person must be on the roster of a live, non-draft project where you hold
Resource Manager or above, or the request is a `400` identical to an unknown
`resource`. Load on a project whose per-person load you cannot read (below
Resource Manager there, or its team does not share the ADR-0104 `capacity`
signal with your role) counts toward `fits`, `over` and `breaks` but is not
returned as a number: its `other_work` line has `pct: null`, and any `load_pct` or `peak_pct`
that includes it is `null` with `reason` / `peak_reason` set to `withheld`.
Because the verdict says whether a booking fits, that load can be inferred from
repeated checks.
Draft projects are not counted; archived projects are. Bookings also count in
the two reads below, in people load and in the hire model; project utilization and sprint
capacity read task units only. A save judges the same
way as a dry run, so on unchanged data the two verdicts differ only in `as_of`.

| Status | Meaning |
|---|---|
| `409` `allocation_over_ceiling` | Over the ceiling and not accepted; body carries `verdict`; nothing saved |
| `503` `allocation_check_unavailable` | The check could not complete; nothing saved |
| `400` | Invalid body, `accept_overage` without a reason, or the person is not on a roster you schedule |
| `403` | Below Resource Manager on the project, or the project is archived |

Saves for one person are serialized, so two concurrent bookings cannot jointly
pass the ceiling. The request honors the `Idempotency-Key` header, so a retried
save is replayed and does not notify the person twice. A full-scope personal access token acts as its owner; a
read-only agent token is refused, including for a dry run, and uses the read below.
`share_pct`,
`share_start`, `share_end` and the `overage_*` fields are read-only on
`/api/v1/project-resources/`. The `overage_*` values are returned only to the
Resource Manager role or above and to the booked person; others read them empty.

### Change several assignments at once

`POST /api/v1/resources/{id}/assignments/units/` ships in 0.5. It will set one allocation on
up to 50 of a person's assignments, in any number of projects, and save all of them or none.
With `?dry_run=1` it returns the same answer and writes nothing.

```json
{
  "assignments": ["<assignment id>", "<assignment id>"],
  "units": "0.50",
  "accept_overages": [{ "project": "<project id>", "reason": "Launch week" }]
}
```

It needs **Resource Manager or above on every project** in the selection, as changing each
assignment alone does. The workspace Admin role that reads the list is not enough. A read-only
agent token is refused, and the request honors `Idempotency-Key`.

A `200` returns `dry_run`, `saved`, `changed` and `projects[]`. Each project has `changing` (how
many of its rows differ from `units`), `fits`, `not_judged_reasons` and `verdict`. The load is
judged with the whole selection applied. `fits` is `false` when a raised assignment there breaks
a week, and `verdict` then describes the week that breaks first, with `this_change` standing for
all of that project's part and `resolutions` null. `fits` is `null` when some could not be
judged, for the reasons listed [below](#assignment-check); those are saved all the same.

| Status | Meaning |
|---|---|
| `409` `allocation_over_ceiling` | A project's part breaks the ceiling and has no entry in `accept_overages`; body carries `projects`; nothing saved |
| `503` `allocation_check_unavailable` | The check could not complete; nothing saved |
| `400` | Invalid body, or an id that is not this person's assignment on a project you are on |
| `403` | Below Resource Manager on one of the projects, or one is archived. Also, before the body is read, a caller who may change none of the person's assignments (none on an unarchived project where they are Resource Manager or above) |

### Assignment check

`GET /api/v1/projects/{id}/assignment-check/` takes `task`, `resource` and `units` (0.01 to
2.00, default 1.00) as query parameters and needs Resource Manager or above on the project.
It saves nothing. The days judged are the task's scheduled days from today on, and `units`
replaces what the person already has on the task.

```json
{
  "judged": true,
  "not_judged_reason": null,
  "proposed_pct": 60.0,
  "verdict": { "fits": false, "...": "as above" }
}
```

In this verdict `this_change` is the assignment alone, and the rest of the project's draw on
the person is a `this_project` line. `resolutions.shorten` and `resolutions.move` are dates
that fit by load; an assignment has no dates of its own, so taking one means changing the task.

When `judged` is `false`, `verdict` is `null` and `not_judged_reason` is one of
`not_on_your_roster` (also the answer for an unknown `resource`), `no_upcoming_dates`,
`not_counted` (a backlog, epic, recurring or complete task) or `window_too_long` (more than
104 weeks). It does not mean the assignment fits.

`POST`, `PUT` and `PATCH` on `/api/v1/task-resources/` accept two optional fields:

| `accept_overage` | Effect when the assignment breaks a week |
|---|---|
| left out | Saved, with any `warnings`, as before |
| `false` | `409` `allocation_over_ceiling` with the `verdict`; nothing saved |
| `true` with `reason` | Saved. The task's activity entry carries `overage` (`week`, `reason`) |

When `accept_overage` is sent, a `201` or `200` response also carries
`ceiling_check: {"judged": true, "not_judged_reason": null}`. `judged: false` means the save
went through without being checked, for the same reasons and with the same disclosure as the
assignment check: a person on no roster you schedule reads `not_on_your_roster`, the same as
an unknown one. A write that does not send `accept_overage` has no `ceiling_check` key.

`true` without a `reason` is a `400`. An assignment that cannot be judged is saved.

### Roster load

`GET /api/v1/projects/{id}/roster-load/` returns the whole roster in one response, ordered by
name. `start` (any day; read from its Monday, default this week) and `weeks` (1 to 26, default
8) set the window. Any project member may call it.

```json
{
  "start": "2027-01-04",
  "end": "2027-02-28",
  "weeks": 8,
  "people": [
    {
      "id": "0b7c1f0e-5d0e-4c1c-9a53-0a4b5a2f6f11",
      "resource": "6f1f7c1e-3a0b-4a41-8d11-2f1f0c0f9a22",
      "resource_name": "Aisha Khan",
      "role_title": "Developer",
      "resource_kind": "person",
      "review": null,
      "booking": { "share_pct": 60, "start": "2027-01-04", "end": "2027-03-26" },
      "ceiling_pct": 80.0,
      "peak_pct": 120.0,
      "peak_week": "2027-01-11",
      "over": true,
      "reason": null,
      "shares": [
        { "kind": "this_project", "project_id": "…", "project_name": "Harbor", "pct": 60.0 },
        { "kind": "other_project", "project_id": "…", "project_name": "Quay", "pct": 60.0 }
      ]
    }
  ],
  "as_of": "2027-01-05T09:00:00Z",
  "definitions": { "allocation.load_pct": "…" }
}
```

`ceiling_pct`, `peak_pct` and `shares` all describe `peak_week`, the week furthest over its
ceiling or closest to it. `over` covers every week in the window, withheld load included.

- When the load includes a project you cannot read, `peak_pct` is `null`, `reason` is
  `withheld`, and that work is one unnamed `other_work` line with a `null` `pct`.
- Below Resource Manager, and for a person on no live, non-draft roster you schedule, every
  figure but `booking` is `null`, `shares` is empty and `reason` is `withheld`.

### Read-only check

`GET /api/v1/projects/{id}/allocation-check/` takes `resource`, `share_pct`, `start` and
`end` as query parameters, all required, with the limits above. A `200` is the `verdict`
object itself, equal to the one the dry run returns to the same person. The route saves
nothing and takes no `accept_overage`. It answers `400`, `403` and `503` for the same
reasons as the dry run.

An `mcp:read` token may call it and is judged on its owner's role and signals. Three more
rules apply to an agent token only:

- It needs read on the **Resources** capability area, or the request is a `403`.
- If the project in the path is closed to agents, the request is a `403`. Load on any
  other project closed to agents counts toward the verdict and is `withheld`, and a person
  who is only on the rosters of such projects gets the unknown-`resource` `400`.
- Calls count against the compute-heavy per-token rate limit
  ([limits](/administration/configuration/limits/)).

## Load across your projects

`GET /api/v1/me/people-load/` will return, from 0.5, each person's weekly load
summed across the projects where you hold the Scheduler role or above and can read
the project's `capacity` signal. It is the owner of that figure
([metric vocabulary](/features/metric-vocabulary/)). Parameters: `week_start` (any
date; snapped to its Monday, default this week), `weeks` (1 to 26, default 8) and
`program` (count only your projects in that program). A bad value is a `400` naming
the parameter.

The response carries `as_of`, `window`, `weeks` (the Mondays), `scope`
(`project_count`, `withheld_project_count` for projects dropped by either gate, `capacity_withheld_project_count` for those dropped only because the team has not shared its capacity signal, `program_id`), `people` (most loaded
first; each with `cells[]` of `week_start`, `load_pct`, `overallocated`, `includes_estimate`,
`includes_booking`, `booking_only`, `busiest_day_over` and `reason`), `over_allocated_count`, a payload `reason` (`no_projects`,
`no_people` or `all_withheld` when `people` is empty) and `definitions`. A week with no capacity
(all of it time off, or 0% availability) has `load_pct: null` and `reason: "no_capacity"`, and is `overallocated` when there is any
load in it. Each project counts the larger of the person's assigned units and their booking
there on each day. Capacity is the person's
Directory-wide `max_units`, or their availability baseline on the days it is lower, not a
roster override.

- `includes_booking` is true when a booking adds load beyond the person's task units that week,
  and `booking_only` when no task adds to the week at all.
- `busiest_day_over` is the [allocation check](#allocation-check)'s verdict on the week, over the
  projects counted here. The check judges the busiest day and `load_pct` averages the week, so
  it can be true at 100% or less. It is `null` only in the `after` grid of the hire model, for a
  week the hire takes work from.

### One person's week

`GET /api/v1/me/people-load/{resource_id}/` will return, from 0.5, the projects and tasks
behind one cell of that view. Parameters: `week_start` (any date in the week; default this
week) and `program`, as above. Send the same `program` you read the grid with, or the two
figures count different projects.

The response carries `as_of`, `window`, `resource_id`, `name`, `initials`, `resource_kind`,
`cell` (the same object as in `people[].cells[]`), `booked_days`, `capacity_days`,
`task_count`, `projects`, `scope` and `definitions`. Each project has `id`, `name`, `code`, `booked_days`, `booking`, `task_count`
and `tasks[]`. `booking` is `share_pct`, `start`, `end` and `added_days`, or `null` when no
booking covers a working day of the week. Each task has `id`, `name`, `status`, `start`, `finish`, `units`,
`working_days`, `booked_days` and `is_estimate`.

- `booked_days` on a task is `units` times `working_days`. The tasks plus the booking's
  `added_days`, which is what it adds beyond them, give the project's `booked_days`. The projects
  add up to the week's, and `cell.load_pct` is `booked_days` divided by
  `capacity_days`. The unit is a full-time day, not hours, because projects can have
  different hours per day.
- `is_estimate` marks an open task counted as full time because the person is its assignee
  and has no resource assignment on it.
- At most 200 tasks are listed, the largest first. `booked_days` and `task_count` cover them
  all.
- `scope` is that of `/me/people-load/`. A project whose load you may not read adds to the
  counts there and to nothing else.
- A person who is not on those projects is a `404`, the same answer as an unknown id. A week
  with no load is a `200` with no `projects`.
- Agent (`mcp:read`) tokens are refused, as on `/me/people-load/`.

### What if we hire one more

`GET /api/v1/me/capacity-what-if/` will return, from 0.5, 13 weeks of load from this Monday
for the people with one job role, before and after one modeled hire. It counts the same
projects and people as `/me/people-load/` and has no write method: the inputs are the query
parameters and nothing is stored. How the model works is in
[Resources](/features/resources/#what-if-we-hire-one-more).

| Parameter | Default | Meaning |
|-----------|---------|---------|
| `role` | the role with the most person-weeks over 100% | Job role hired for, up to 120 characters; case and spacing are ignored |
| `start` | the Monday four weeks from this one | Start date; work moves from the first whole week on or after it |
| `ramp_weeks` | 4 | Weeks until full productivity, 0 to 13 |
| `ramp_from` | 25 | Productivity in the first week, percent, 0 to 100 |
| `capacity` | 100 | Weekly capacity, percent of a full-time week, 10 to 100 |
| `projects` | every project counted | Comma-separated ids the hire can take work from; empty for none |

A bad value is a `400` naming the parameter. An id in `projects` that you can't read load on
is skipped and counted in `ignored_project_count`, whether or not the project exists.

The response carries `as_of`, `window`, `weeks`, `scope`, `inputs` (with every default filled
in, and `start_week`), `roles` and `projects` (what you can choose from), `before` and
`after` (the same people in the same order, shaped like `people` on `/me/people-load/`),
`seat` (the hire's own weeks), `over_person_weeks` and `peak_after_start_pct` (each `before`
and `after`), `remaining`, `reason` and `definitions`. `remaining` gives the cause of each
person-week still over 100%: `before_start`, `seat_full` or `other_projects`, which add up to
`over_person_weeks.after`. `other_roles` counts people without the role and is not part of
that figure. When the grids are empty, `reason` is one of the `/me/people-load/` codes,
`no_roles` or `no_people_in_role`.

## Teams

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/projects/{project_id}/teams/` | List a project's teams |
| GET | `/api/v1/teams/{team_id}/members/` | List a team's roster |
| PATCH | `/api/v1/teams/{team_id}/members/{id}/` | Change a member's role/facets |

This release ships the read + role/facet-patch slice only; team create/delete
and the team activity feed are tracked for a later release (#599). See
[Multi-team lens](/features/multi-team-lens/) for the UI this powers.

## Skills and resource-skills

`/api/v1/skills/`, `/api/v1/resource-skills/`, and
`/api/v1/task-skill-requirements/` are documented alongside the rest of the
resource API in [Resources](/features/resources/) — see that page for
the full CRUD surface and the skill-match warning codes.

Every resource row carries a read-only `is_deleted` boolean. It is `false` on the default
list, and `true` only on a deactivated resource returned by `?include_deleted=true`
(workspace Admin); deactivate with `DELETE`, reactivate with `restore/`.

`/api/v1/resource-skills/` lists tags for **active** resources only. A
deactivated resource's Directory record is already admin-only, and its skill tags
follow it: they leave the list for every caller, and `POST` refuses the resource
with `400`. An org admin still sees them expanded on the resource itself via
`GET /api/v1/resources/?include_deleted=true`.

## Time tracking

Logging time requires **Team Member** role or above on the task's project
(`can_log_time`); a Viewer who reads a task sees `can_log_time: false`. Every entry
is owned by the logged-in user — the owner is server-set and cannot be supplied in
the request body. Each contributor sees only their own hours; there is no
cross-contributor rollup in the community edition.

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/v1/tasks/{task_pk}/time-entries/` | Log time against a task (`minutes` 1–1440, optional `entry_date`, `note`); Member+. From 0.5 it also takes an optional [`id`](#sending-a-time-entry-once) |
| GET | `/api/v1/tasks/{task_pk}/time-entries/` | The caller's own entries on the task plus `total_logged_minutes`; Viewer+ (theirs may be empty) |
| PATCH | `/api/v1/me/time-entries/{id}/` | Edit `minutes` / `entry_date` / `note` — author only (others get `404`). From 0.5 an optional `X-Base-Version` header refuses the edit with `409 entry_changed` if the entry changed since that `server_version` |
| DELETE | `/api/v1/me/time-entries/{id}/` | Soft-delete an entry — author only |
| GET | `/api/v1/me/time-entries/?start=&end=` | Weekly cross-project rollup (`results` + `totals.by_day` / `by_cell` / `today_minutes` / `week_minutes`); defaults to the current week. From 0.5 the range parameters are `start` and `end`; `from` and `to` will keep working with `Deprecation` and `Sunset` headers (no `Link`, there is no other route) until the sunset date. From 0.5 an `mcp:read` token will also be able to read it; see [Reading your time as an agent](#reading-your-time-as-an-agent) |
| POST | `/api/v1/me/time-entries/` | From 0.5: record the caller's own non-project time with no task. `category` is required and must be `pto`, `admin` or `training` (otherwise `400` with a field error on `category`); `minutes`, optional `entry_date`, `note` and [`id`](#sending-a-time-entry-once). Any authenticated user. The entry has `task: null`, belongs to no project, and is in no project's cost, export or sync; on the weekly read its task and project labels are `null` and its `by_cell` key is `"|<date>"` |
| GET | `/api/v1/me/time-entries/recent-tasks/?limit=` | From 0.5: the tasks the caller logged to in the last 60 days and can still log to, latest first, with the minutes and date of the last entry on each. `limit` is 1 to 50, default 5. Agent tokens (`mcp:read`) are refused with `401` |
| GET | `/api/v1/me/time-entry-changes/?start=&end=` or `?entry=` | From 0.5: the history of the caller's own entries; see [Edit history](#edit-history) |
| GET | `/api/v1/me/timer/` | The caller's running timer with server-computed `elapsed_seconds` / `stale`, or `{active: false}` |
| POST | `/api/v1/me/timer/start/` | Start a timer (`{task, note?}`); Member+ on the task's project, `403` if it's archived. A second start atomically stops and logs the running timer first, returning it as `finalized_entry` — unless *that* timer's own project is archived or your access there has lapsed, in which case it's discarded (`finalized_entry: null`) rather than logged |
| POST | `/api/v1/me/timer/stop/` | Stop the running timer and log it as a `TimeEntry` (`source: "timer"`); `409` if no timer is running, or if the timer's project is archived or your access there has lapsed — the timer is discarded, never finalized, and never answers `403` (there's no other way to clear a stuck timer) |

A manual `entry_date` cannot be in the future, nor older than the backdate window
(`TRUEPPM_TIMETRACKING_BACKDATE_DAYS`, default 60 days). A timer left running past the stale
ceiling (`TRUEPPM_TIMETRACKING_TIMER_MAX_MINUTES`, default 600) is flagged `stale: true`, and
on stop its logged minutes are capped at the ceiling rather than the raw elapsed time. Both settings ship under the `TRUEPPM_` prefix in 0.5; 0.4 reads them without the prefix (`TIMETRACKING_BACKDATE_DAYS`, `TIMETRACKING_TIMER_MAX_MINUTES`).

In 0.5 `GET /api/v1/me/time-entries/` will send that ceiling as `timer_max_minutes` (at most
1440). A `timer` entry this long or longer was cut, so its start cannot be worked out from
`created_at` and `minutes`.

### Sending a time entry once

:::note[Ships in 0.5]
The current release ignores an `id` in the body and returns none of the fields below.
:::

A client that logs time offline cannot tell a lost request from a lost answer. From 0.5 it can make
the entry's `id` (a UUID) itself and send the same request again, at any later time, without logging
the time twice:

| The `id` belongs to | Answer |
|---|---|
| No entry | `201` and the new entry |
| Your entry, first saved with the same body | `200` and the entry as it is now, including later edits |
| Your entry, first saved with another body, or someone else's entry | `422` `entry_id_conflict` |
| An entry you deleted | `410` `entry_deleted` |

"The same body" means the same task, `minutes`, `entry_date`, `note` and `category`. A body with no
`entry_date` matches whatever day was saved. The `id` is looked up before the date window, your role
and the approved week, so a late repeat of a saved entry is answered even if you could no longer log
it today. `Idempotency-Key` works as before, and forgets a request after 24 hours.

Each entry will also say who wrote it and whether it was edited:

| Field | Meaning |
|---|---|
| `edited_at` | When it was last edited, or `null` |
| `written_by` | `person`, `token` or `system`; `null` on entries from before 0.5. More values may be added |
| `written_by_token_name` | The API token's name when it created the entry, or `null` |
| `original` | The `minutes`, `entry_date` and `note` it was first saved with, or `null` if it was never edited |
| `read_only` | `true` on a row that cannot be edited here |

### Edit history

:::note[Ships in 0.5]
The current release keeps no history: an edit overwrites what the entry said, and the route below
does not exist.
:::

From 0.5 every edit and deletion of a time entry will be kept, and nothing will change or remove a
step afterwards. `GET /api/v1/me/time-entry-changes/` will return the caller's own, newest first. It
takes `start` and `end` (both or neither, at most 92 days, default the current week), which match a
change when the entry's date before or after it is in the range; or `entry`, for every change to one
entry, including a deleted one. Anything else is `400`.

| Field | Meaning |
|---|---|
| `entry`, `task`, `project` | Ids at the time of the change. The task or project may be gone since |
| `kind` | `edited` or `deleted`. More values may be added |
| `at` | When the change was made |
| `old`, `new` | `minutes`, `entry_date`, `note` and `category` before and after. `new` is `null` for a deletion |
| `written_by` | `person`, `token` or `system`. More values may be added |
| `token_name` | The API token's name when it made the change, or `null` |
| `after_first_submit` | `true` when the change came after a week it touches was first submitted |
| `note_withheld` | `true` when the notes were left out for an agent, as described below |

The body also carries `total_count` and `truncated`: at most 500 changes are returned.

Nobody can read another person's changes here, whatever their role: an `entry` that is not the
caller's gives an empty list, the same as one that never existed.

### Time read from Jira

:::note[Ships in 0.5]
The fields below ship in 0.5. The current release does not read time from Jira.
:::

If you turn on [reading the time you log in Jira](/features/connected-accounts/#read-the-time-you-log-in-jira),
`GET /api/v1/me/time-entries/` will list your worklogs beside your entries:

| Field | Meaning |
|---|---|
| `results[].source` | `jira` on such a row. This is an open list: expect values you do not know. |
| `results[].read_only` | `true`. `PATCH` and `DELETE` answer `403 entry_read_only`. |
| `results[].external` | The issue: `key`, `title`, `title_withheld` and `url`. `null` on a time entry. |
| `results[].task` | The matched task, or `null`. `category` is `task` either way. |
| `results[].minutes` | As Jira states it. One worklog can be longer than a day. |
| `totals` | Include these rows. The `by_cell` key of a row with no task is `jira:<key>\|<date>`. |
| `external` | `null` if you never turned it on. Otherwise `enabled`, how the last read ended (`status`, an open list), how fresh the copy is (`as_of`), `skipped_issues`, `range_minutes`, and `changed_since_submit`. |
| `double_counted` | Each task and day with time in both places: the `entries` here, `entry_minutes` and `external_minutes`. Both stay in the totals. `null` when `external` is. |

A submitted or approved week returns the hours that were submitted, one row per issue and day,
whatever Jira says later. `changed_since_submit` is `true` when Jira now differs.

### Reading your time as an agent

:::note[Ships in 0.5]
In the current release `GET /api/v1/me/time-entries/` answers an `mcp:read` token with `401`.
:::

An `mcp:read` token will read its owner's entries on `GET /api/v1/me/time-entries/`, if the
agent has **Read** on the Resources area. It will not be able to write: `POST` answers `403`,
and the single-entry, timer, submit and review routes stay closed to it. A session and a
full-access personal token get the same response as before. For an `mcp:read` token:

| Field | What differs |
|---|---|
| `results`, `totals` | Time on a project closed to agent reads is left out of both. Time with no project is included. |
| `results[].note` | Blank on an entry that is, or ever was, a `pto`, `admin` or `training` entry, with or without a task. `note_withheld: true` is present when there was a note. |
| `results[].external.title` | Blank on a row [read from Jira](#time-read-from-jira), with `title_withheld: true`. |
| `results[].original` | `note` is blank, with `note_withheld: true`, when the entry is or was a `pto`, `admin` or `training` entry and had a note. |
| `results[].written_by_token_name` | Always `null`. |
| `submission.return_reason` | Always blank. `return_reason_withheld: true` is present when there was a reason. |
| `truncated`, `total_count` | At most 500 entries are returned, oldest first. `truncated` says whether the range holds more and `total_count` how many it holds. When cut, `by_cell` covers the returned entries only; `by_day`, `today_minutes` and `week_minutes` cover the whole range. |

The same token will read `GET /api/v1/me/time-entry-changes/`, with these differences:

| Field | What differs |
|---|---|
| `results` | Changes on a project closed to agent reads are left out, and so are changes on a project the owner can no longer open or that was deleted. |
| `old.note`, `new.note` | Both `null`, with `note_withheld: true`, on every change to an entry that is, or ever was, a `pto`, `admin` or `training` entry, whether or not there was a note. |
| `token_name` | Always `null`. |

### Timesheet review

:::note[Ships in 0.5]
The routes below ship in 0.5. In the current release a submitted week has no reviewer and no
lock, entries have no `category`, and none of these routes exist.
:::

From 0.5 each entry will carry a `category` (`task` by default, `pto`, `admin`, `training`);
only `task` time counts toward project actual cost. A workspace admin will set each person's
one direct manager, who reviews that person's submitted weeks. A week in the `approved` state
will refuse every write into it with `409 time_week_locked`. See
[Timesheet](/features/timesheet/#submitting-your-week) for the state machine.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/reporting-lines/` | Every reporting line; workspace Admin+, tokens refused |
| GET | `/api/v1/reporting-lines/{user_id}/` | One person's manager; workspace Admin+ |
| PUT | `/api/v1/reporting-lines/{user_id}/` | Set a manager (`{manager: <user id>}`); self and cycles are `400`; every change is audited |
| DELETE | `/api/v1/reporting-lines/{user_id}/` | Clear a person's manager |
| GET | `/api/v1/me/reports/` | The caller's direct reports, each with the week's `status` and `week_minutes` (`?week=`, default this week); a draft week reads `status: draft`, no `projects`, and `null` for everything else. A week you can see also has [planned and logged time](#planned-beside-logged) |
| GET | `/api/v1/me/reports/export/` | The same rows as CSV for the whole weeks that hold `?start=` and `?end=`, 13 at most (`400 range_too_long`); one row per person, week and project, and a draft is one row with no figures; not open to agent tokens |
| GET | `/api/v1/me/reports/{user_id}/timesheets/{week_start}/` | One direct report's submitted, approved or returned week; entry detail outside the caller's projects is `restricted`; a non-project entry (no task) returns `task`, `task_name`, `project` and `project_name` as `null`, `restricted: false`, its `category` and `minutes`, and a blank `note`; the `note` of any entry that is, or ever was, a `pto`, `admin` or `training` entry is blank for a reviewer whether or not the entry has a task, because PTO notes can carry health detail, and only an entry that has always been `task` shows its note, under the membership rule; `404` for a draft week and for anyone who is not a direct report (the same body). `changes_after_submit` lists [what was changed after submitting](#changes-a-reviewer-can-see) |
| GET | `/api/v1/me/reports/{user_id}/timesheets/{week_start}/export/` | That week as CSV: its entries, its Jira time (`record` is `jira`), then those changes; `404` as above; not open to agent tokens |
| POST | `/api/v1/me/reports/{user_id}/timesheets/{week_start}/approve/` | Approve a submitted week; `409` if not submitted or its entries changed since submit; API tokens `403` |
| POST | `/api/v1/me/reports/{user_id}/timesheets/{week_start}/return/` | Return a submitted week with a required `{reason}` (blank is `400`); the reason goes to the submitter's Inbox; API tokens `403` |

#### Planned beside logged

Each submitted, approved or returned week in `GET /api/v1/me/reports/` will carry:

| Field | Meaning |
|---|---|
| `week_minutes`, `logged_minutes` | All time in the week, and the time logged in TruePPM |
| `external_minutes` | The time logged in Jira, as it was when the person submitted the week. Not part of `logged_minutes` |
| `may_double_count` | `true` when a task has time both here and in Jira on the same day. Both are counted |
| `planned_minutes` | Time booked for the person in the schedule as it stands now, not as it stood when they submitted. `null` when the person has no linked resource, `0` when they have one and nothing is booked |
| `planned_includes_estimate` | `true` when part of it is a full-time estimate for an open task they are only the assignee of |
| `changed_after_submit` | `true` when the week's detail has changes to show |
| `projects` | The same figures by project. `kind` is `project`, `other_projects`, `non_project` or `external_unmatched` (Jira time on issues that match no task); accept values you do not know |

Every project the caller cannot open is added into one `other_projects` line, with no name and no
count. Paid time off, admin and training are `non_project`, even on an entry that names a task.
Bookings on draft and deleted projects are not counted as planned.

The week's detail will carry `week_minutes`, `logged_minutes` and `external_minutes` too, and the Jira
time itself in `external_time`, apart from `entries`: one row per day and task with its `minutes`
and `may_double_count`. Time on projects the caller cannot open is one `restricted` row a day. A row
that is not restricted and has no `project` is time on issues that match no task. The issue's key and
title are never given.

#### Changes a reviewer can see

`changes_after_submit` will list edits and deletions made at or after the moment the week was
**first** submitted, newest first. Resubmitting does not reset it. Earlier edits are never shown, and
neither is anything while the week is a draft.

| Field | Meaning |
|---|---|
| `kind`, `at`, `written_by` | `edited` or `deleted`, when, and who wrote it (`person`, `token` or `system`) |
| `old`, `new` | `minutes`, `entry_date`, `note` and `category` before and after. `new` is `null` for a deletion |
| `moved` | `in` or `out` when the change moved the entry into or out of this week. Only this week's side is given; the other is `null` |
| `restricted` | `true` on a project the caller cannot open: the task, project and notes are `null` |
| `note_withheld` | `true` when the notes were left out, because of `restricted` or because the entry is, or ever was, a `pto`, `admin` or `training` entry |

The approve, return and reporting-line writes honor the `Idempotency-Key` header,
so a retried request is replayed instead of run again.

Time cannot be logged against a **phase** (a task with structural children — see
[Phase rollup locks](/api/reference/templates/#phase-rollup-locks)): a phase rolls up the logged time of its
child tasks, so a direct entry would double-count. Logging time or starting a timer
on a phase returns `400` with code `time_log_on_phase`.
