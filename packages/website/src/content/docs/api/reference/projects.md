---
title: "Projects, members and workspace API"
description: "Calendars, projects, project members, and workspace members, invites and groups."
documentedFor: "0.5"
---

## Calendars

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/calendars/` | List |
| POST | `/api/v1/calendars/` | Create |
| GET | `/api/v1/calendars/{id}/` | Retrieve |
| PUT / PATCH | `/api/v1/calendars/{id}/` | Update |
| DELETE | `/api/v1/calendars/{id}/` | Soft-delete |

Calendar exceptions (`/api/v1/calendars/{calendar_pk}/exceptions/` and `.../exceptions/{id}/`, standard CRUD) are described in [Managing exceptions](/features/calendars/#managing-exceptions).

## Labels

Project labels (`/api/v1/projects/{project_pk}/labels/`), task label assignment (`/api/v1/projects/{project_pk}/tasks/{task_pk}/labels/`) and the program-wide catalog (`/api/v1/programs/{program_pk}/label-catalog/`, `.../label-tasks/`) are described in [Labels](/features/labels/#for-integrations-and-agents).

In 0.5, `POST /api/v1/projects/{project_pk}/labels/copy/` with `{"source_project_id": "<uuid>"}` will copy another project's labels into this one (team member or above here, any role on the source). It returns `created`, `skipped_existing` and `skipped_over_limit`. A source you are not a member of answers 404, the same as one that does not exist.

## Projects

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/projects/` | List (scoped to your memberships) |
| POST | `/api/v1/projects/` | Create (caller becomes Owner) |
| GET | `/api/v1/projects/{id}/` | Retrieve — see [Project detail](#project-detail) |
| PUT / PATCH | `/api/v1/projects/{id}/` | Update |
| GET | `/api/v1/projects/{id}/methodology-provenance/` | When the saved methodology was last set, and who set it: `{created_at, set_at, set_by}`. Any project member; MCP (`mcp:read`) tokens too. `set_at` is `null` when nobody has set it and missing when the server does not know. `set_by` is a name for a signed-in Scheduler or above, and `null` for everyone else and for every API token. Ships in 0.5. |
| GET | `/api/v1/projects/{id}/settings/` | The project's resolved configuration in one read. Any project member; MCP (`mcp:read`) tokens too. See [Resolved configuration](#resolved-configuration). Ships in 0.5. |
| DELETE | `/api/v1/projects/{id}/` | Soft-delete (Owner only). `?force=true` deletes an archived project for good. From 0.5 a token gets a 403 on both when the project [holds a commitment](/administration/rbac/#health-report-and-commitment-date) |
| GET | `/api/v1/projects/{id}/status-summary/` | Health and recency summary for the shell — see [Status summary](#status-summary) |
| GET | `/api/v1/projects/{id}/cost/` | Budget, actual cost (hours × rate), earned value, cost variance, budget utilization (spend against budget, not a CPI), and CPI, EAC, ETC, VAC and TCPI with a reason when unavailable, a `provenance` block, per-person lines, labor cost `by_role`, `p80_cost_vs_budget` and definitions, with `cost_computable`, `missing_rate_count` and `cost_people_count` — **Project Manager or Owner** (ships in 0.5; see [Cost model](/features/cost-model/#the-project-cost-breakdown)) |
| GET | `/api/v1/projects/{project_pk}/expenses/` | List the project's non-labor expenses. Any project member; `amount` and `note` are returned only to a **Project Manager or Owner** (ships in 0.5; see [Expenses](/features/cost-model/#expenses)) |
| POST | `/api/v1/projects/{project_pk}/expenses/` | Record a one-time or recurring expense — **Project Manager or Owner, signed-in session only** (an API token gets `403`) |
| GET | `/api/v1/projects/{project_pk}/expenses/{id}/` | Retrieve one expense (same field rule as the list) |
| PATCH | `/api/v1/projects/{project_pk}/expenses/{id}/` | Update an expense — **Project Manager or Owner, signed-in session only** |
| DELETE | `/api/v1/projects/{project_pk}/expenses/{id}/` | Soft-delete an expense, so it stops counting in cost — **Project Manager or Owner, signed-in session only** |
| GET | `/api/v1/projects/{id}/product-backlog/export/` | The whole product backlog as `text/csv` in priority order: `Rank`, `ID`, `Story`, `Score`, `Points`, `Definition of ready`. Any project member (same gate as the grooming view). Ships in 0.5. See [Export to CSV](/features/product-backlog/#export-to-csv) |
| GET | `/api/v1/projects/health-summary/` | One health row per project the caller is a member of: `id`, `name`, `health_band`, `health_band_source`, `at_risk_count`, `critical_count`. Same `health_band` and `health_band_source` rules as the status summary below. From 0.5, `?include_sprint_state=true` will add the [running sprint](#ask-for-the-running-sprint) |

### Project detail

`GET /api/v1/projects/{id}/` returns the project's fields plus detail-only fields
the list (`GET /api/v1/projects/`) leaves out to stay fast; the full shape is in the
OpenAPI schema. The two that say how current the stored schedule is:

| Field | Type | Meaning |
|---|---|---|
| `recalculated_at` | `date-time \| null` | When the last CPM pass completed; `null` before the first one |
| `schedule_failed_at` | `date-time \| null` | When the latest CPM pass failed (the engine refused the stored data, a pass timed out, or a recompute failed in a way no retry will repair: a retriable error after its retries run out, or any other unexpected error); `null` once a pass succeeds. While it is set, task dates are the last ones that computed, not current. A refused or timed-out program pass sets it on every member project that the pass did not recompute. After exhausted retries and on a failed program pass the pending recalculation request is kept, so the periodic sweep retries it. A per-project pass that times out retires its request instead: the next edit, or a manual recalculation, schedules the next attempt. Readable by every role; the reason is not included (it stays in the Admin-only failed-task record) |

:::note[Ships in 0.5]
`schedule_failed_at` ships in 0.5. In 0.4 nothing on the project records a failed
pass, so a reader cannot tell the stored dates are stale.
:::

#### Planning detail

:::note[Ships in 0.5]
`shows_planning_detail` ships in 0.5.
:::

`shows_planning_detail` will say whether planning detail (classification, dependency
links, baselines, critical-path consequences) starts open for you. It will be `false` for
Team Members and Viewers. It is a display default and grants or refuses nothing: when it
is `false`, fold the detail and keep it reachable. Read it rather than comparing role
ordinals.

### Resolved configuration

:::note[Ships in 0.5]
The `_source` fields and `GET /api/v1/projects/{id}/settings/` ship in 0.5. In 0.4 only
`calendar_source` says where a value came from.
:::

Many settings are inherited from the workspace or the program. From 0.5, each
`effective_<setting>` field on a project or program will have a matching `<setting>_source`:

| Source | Meaning |
|---|---|
| `project`, `program` | That scope holds the value |
| `workspace` | The value stored on the workspace. It may never have been changed from its initial value |
| `default` | No scope stores one, so the built-in default applies |

`methodology_source` will be `project` unless a workspace policy locks the methodology, because
every project stores its own. `mcp_enabled_source` will name the widest scope that refused agent
reads. `surface_visibility_source` will be a map with one source per surface.
`calendar_source` keeps the value `system_default` where the others say `default`.

`GET /api/v1/projects/{id}/settings/` will return the whole configuration:

| Field | Meaning |
|---|---|
| `settings` | One entry per inherited setting: `value`, `inherited_value`, `source`, `overridable`, `locked_by` and `has_consumer` |
| `sections` | Settings with endpoints of their own: `labels`, `custom_fields`, `calendars`, `board_config`, `guardrail_policy`, `decisions_policy`, `signal_privacy`, `mention_groups`, `notification_preferences` (your own), `webhooks` and `members` |
| `not_composed` | Settings left out because they are or hold credentials: API tokens, share links and git automation, each with its URL |

- `overridable` is about the setting, not your role. When it is `false`, `locked_by` will say
  why: `inherit_policy` or `enforce_policy` (a workspace policy), `parent_denial` (a wider scope
  blocked agent reads) or `instance` (the operator's switch).
- `has_consumer: false` means nothing acts on the value. This applies to
  `surface_visibility.time_tracking` and `allow_guests`.
- `instance.mcp_enabled` and `instance.public_sharing_enabled` will report the operator's
  switches, with the source `instance`.
- Each section is what its own endpoint returns to you. If that endpoint refuses you, the
  section's `status` is `withheld` and its `data` is `null`.
- `truncated: true` means `data` is not the whole list, and `count` is the full number. A
  paginated section's `url` has the further pages. `members` and `mention_groups` stop at
  2,000 rows, and their own endpoints stop at the same place.
- Each section runs its endpoint's rate limit check, so one full read will count as up to 12
  requests against your limit (the read itself plus 11 sections). `?sections=` will lower that.
- `?sections=labels,webhooks` limits the read to those sections, and `?sections=none` returns
  the inherited settings alone. An unknown name is a `400`.

### Status summary

`GET /api/v1/projects/{id}/status-summary/` returns task counts, health signals, and
recency metadata in one request, so a client rendering a project header does not have
to fan out.

| Field | Type | Meaning |
|---|---|---|
| `task_count` | `integer` | Live (non-deleted) tasks in the project |
| `health_band` | `on_track \| at_risk \| critical \| not_computable` | The project's health band — see [Read `health_band`, do not re-derive it](#read-health_band-do-not-re-derive-it) |
| `health_band_source` | `reported \| derived` | Which of the two branches below decided `health_band` — see [Which of the two produced the band](#which-of-the-two-produced-the-band) |
| `band_basis` | `p80_vs_commitment \| float_counts` | The rule behind the engine's band. `float_counts` only when you ask for it |
| `engine_band` | same values as `health_band` | What the engine computes, whether or not a report outranks it |
| `health_reason` | `no_commitment \| no_forecast \| null` | Why `engine_band` is `not_computable` |
| `health_reported_at` | `date-time \| null` | When the manual report was filed or last confirmed |
| `health_report_note` | `string` | The project manager's reason for the report, up to 500 characters |
| `derivation` | `object` | What the engine band was computed from: `basis`, `p80`, `commitment_date`, `commitment_source`, `delta` (days), `mc_run_id`, `as_of` |
| `at_risk_count` | `integer` | Incomplete tasks with `total_float` ≤ 5 working days. From 0.5 that includes negative float, the working days a task is behind a deadline. Leaf rows only — phase rows excluded, since a phase's `total_float` is a rollup of its children, not a fact about the phase row itself. Drawer subtasks are excluded, and a task whose only children are epics or recurring tasks counts as a leaf |
| `critical_count` | `integer` | Incomplete tasks on the critical path. Leaf rows only — phase rows excluded, since a phase's `is_critical` is a rollup of its children, not a fact about the phase row itself. Drawer subtasks are excluded, and a task whose only children are epics or recurring tasks counts as a leaf |
| `at_risk_tasks` | `array` | Up to 5 at-risk tasks as `{id, name, wbs}`, lowest float first |
| `critical_tasks` | `array` | Up to 5 critical tasks as `{id, name, wbs}`, in WBS order |
| `blocked_count` | `integer` | Live tasks flagged blocked, counted in full. The `count` on `GET /projects/{id}/blocked/` is that list's row count and stops at its cap |
| `monte_carlo_p80` | `date \| null` | An echo of `p80` on `GET /projects/{id}/monte-carlo/latest/`, which owns the figure. Reads the same latest result, so the two agree |
| `last_saved` | `date-time \| null` | Newest human-caused write to any live task |
| `recalculated_at` | `date-time \| null` | When the last CPM pass completed |
| `as_of` | `date-time` | When the server computed this payload |
| `definitions` | `object` | One sentence per figure (`health_band`, `at_risk_count`, `critical_count`, `blocked_count`). See [Metric vocabulary](/features/metric-vocabulary/) |

:::note[Ships in 0.5]
`blocked_count`, `as_of` and `definitions` ship in 0.5 (ADR-1314), and so do
`band_basis`, `engine_band`, `health_reason`, `health_reported_at`,
`health_report_note`, `derivation` and the value `not_computable` (ADR-1464). On 0.4
the band without a report comes from the task counts. In 0.4,
`monte_carlo_p80` reads only the persisted run, so it can lag the forecast
endpoint after a run that refreshed only the cache.
:::

#### View badges

:::note[Ships in 0.5]
`?view_badges=true`, the `view_badges` object and the `view_badges` profile preference
ship in 0.5.
:::

Add `?view_badges=true` and the response will also carry a `view_badges` object, the facts
behind the [live-state badges on view tabs](/features/interface/#live-state-badges-on-view-tabs).
Without the parameter the key is absent.

| Field | Type | Meaning |
|---|---|---|
| `sprint` | `object \| null` | The active sprint, `null` when none is active. With more than one, the one that finishes first |
| `sprint.day` | `integer` | Calendar day within the sprint, held between 1 and `total` |
| `sprint.total` | `integer` | Sprint length in calendar days, both ends included |
| `sprint.trend_points` | `integer \| null` | Points ahead (positive) or behind (negative) the ideal line. `null` when there is no burn snapshot or no committed points yet, or when the velocity signal privacy excludes you. The two cases look the same on purpose |
| `wip_over` | `boolean` | A board column or lane is over its WIP limit |
| `critical_overdue_count` | `integer` | Incomplete critical leaf tasks past their early finish date |

The badges are a per-user preference, off by default. `GET /api/v1/auth/me/` returns it as
`view_badges`, and `PATCH /api/v1/auth/me/profile/` with `{"view_badges": true}` turns it on.
The preference decides only what the web app shows: the query parameter works either way.

#### Read `health_band`, do not re-derive it

`health_band` is the project's health. From 0.5 the server will decide it in this order:

1. the **manual health report** a project manager set on the project (`health`, when
   it is not `AUTO`): an explicit judgment call beats the arithmetic;
2. otherwise the **P80 finish against the commitment**, in days
   (`derivation.delta`): 0 or fewer is `on_track`, 1 to 5 is `at_risk`, more than 5
   is `critical`;
3. when there is no commitment or no forecast, `not_computable`, with
   `health_reason` saying which is missing.

The commitment is the active baseline's finish, else the project's `commitment_date`,
else its program's target date. See [Commitment](/features/metric-vocabulary/#commitment).

**`health_band` is an open set.** Treat a value you don't know as `not_computable`, so a
later value never breaks your client.

Print this field and never compute a band yourself: the report in step 1 is invisible in
every other figure on the payload. The
`health_band` on `GET /api/v1/projects/health-summary/` is the same value from the
same rule, so the two endpoints never disagree about one project.

`AUTO` is the "no report filed" value of `health`; it is never returned as a band.

Do not confuse `health_band` with `schedule_health` on
`GET /api/v1/projects/{id}/overview/`. That is a different signal — a
schedule-performance-index proxy, with a fourth value `unknown` for a project that
has no planned work to measure against — and it does not read the manual report at
all.

#### Which of the two produced the band

`health_band_source` is `reported` when a project manager's manual report decided the
band and `derived` when the engine did. `AUTO` *is* the derived case.

A client can't work this out for itself: a report that agrees with the engine looks
exactly like no report. Show the source, and beside a report show `engine_band` and the
report's age, so a reader sees both opinions. TruePPM's own web app does that.

For **who** filed a reported band and **when**, read `GET
/api/v1/projects/{id}/history/` — `Project.health` is a tracked field. This field says
which branch ran, not who ran it.

#### Set a commitment or a report

`PATCH /api/v1/projects/{id}/` with `commitment_date` (a date, or `null` to clear it),
`health` or `health_report_note`. Only a project Admin or Owner may write them, and only
from a signed-in session: any API token is refused with 403 and the attempt is recorded
in the agent actions log. The server sets
`health_reported_at` itself. Every change is kept in the project's history.

`health_report_note` explains a report, so it needs one: a note sent while `health` is, or
is becoming, `AUTO` is refused with 400. Setting `health` back to `AUTO` clears the note.

A token is also refused with 403 on a `program` change that takes a project with a
commitment out of its program, or gives a project one from the new program's target date,
and on `POST /api/v1/projects/{id}/archive/` when the project has a commitment. See
[Health report and commitment date](/administration/rbac/#health-report-and-commitment-date).

#### Confirm several reports at once

`POST /api/v1/projects/reconfirm-health/` with `{"project_ids": ["…"]}` (1 to 200) says
the reports on those projects still stand and resets their `health_reported_at`. Each
project is judged on its own, so the response is 200 with one result per id:

```json
{"results": [{"project_id": "…", "status": "reconfirmed", "health_reported_at": "2026-06-20T09:00:00Z"}]}
```

`status` is `reconfirmed`, `no_report` (its health is `AUTO`), `forbidden` (you aren't an
Admin or Owner), `archived`, or `not_found` (no such project, or you aren't a member).
It is safe to repeat. API tokens are refused here too.

#### Ask for the running sprint

From 0.5, `GET /api/v1/projects/health-summary/?include_sprint_state=true` will add
`sprint_state` to every row. Without the parameter the key is absent.

```json
{
  "iteration_label": "Sprint",
  "active_sprints": [
    {
      "id": "…",
      "name": "Sprint 7",
      "goal": "Ship checkout",
      "finish_date": "2026-06-18",
      "days_left": 3,
      "ended_not_closed": false,
      "added_after_start": 2,
      "pending_additions": 1
    }
  ]
}
```

- `sprint_state` is `null` when the project runs no sprints (its effective methodology is
  `WATERFALL`). An empty `active_sprints` means it does and none is running.
- `days_left` counts calendar days on the **project's own time zone**, 0 on the last day.
  It is `null`, never negative, once `finish_date` has passed; `ended_not_closed` is then
  `true`.
- `added_after_start` counts additions **accepted** into the sprint. `pending_additions`
  are waiting for a decision. Rejected and reverted additions and date slips count in
  neither. `added_mid_sprint_count` on `GET /api/v1/sprints/{id}/scope-changes/` is the
  two added together.
- `active_sprints` normally holds one sprint. Activation refuses a second, but imported
  data can carry two, and then both are listed.

Rows cover only projects you are a member of, and any member, Viewer included, can already
read the goal and scope changes on the sprint itself. No velocity, points or completion
rate is returned, and rows are ordered by project name.

#### The old rule, until 0.6

`?health_basis=float_counts` on `status-summary/` and `health-summary/` returns the 0.4
rule: `critical` when `critical_count > 0`, else `at_risk` when `at_risk_count > 0`, else
`on_track`. The response carries `band_basis: "float_counts"` and `Deprecation` and
`Sunset` headers. 0.6 will remove the parameter. Any other value is a 400.

**Read the nulls as facts.** Each of `monte_carlo_p80`, `last_saved` and
`recalculated_at` is `null` for exactly one reason,
and that reason is the answer rather than "not available yet":

- `monte_carlo_p80` — no Monte Carlo run has been recorded for this project, or the
  run produced no distribution to anchor on (a project with no committed tasks).
- `last_saved` — nobody has edited a task yet. A freshly seeded or imported project
  reports `null` until a person touches a row; a CPM recalculation is deliberately
  not an edit, so a schedule pass does not clear it.
- `recalculated_at` — the first CPM pass has not completed.

Projects and programs carry the inheritable sharing settings. The override fields
`public_sharing` and `allow_guests` are nullable (`null` = inherit from the parent
scope) and writable by a Project Manager or Program Manager and above; the resolved fields `effective_public_sharing`,
`inherited_public_sharing`, `effective_allow_guests`, and `inherited_allow_guests` are
read-only. See [Sharing & Access Inheritance](/administration/sharing-and-access/).

Projects and programs also carry the inheritable **attachment policy** (the same
Workspace → Program → Project chain). The override fields are writable by a
Project Manager or Program Manager and above:

| Field | Type | Meaning |
|-------|------|---------|
| `attachments_enabled` | `boolean \| null` | Whether file uploads are permitted. `null` = inherit from the parent scope. |
| `allowed_attachment_types` | `string[] \| null` | MIME allow-list (tri-state): `null` = inherit, `[]` = explicitly allow nothing, `[...]` = an explicit set. |

The resolved fields `effective_attachments_enabled`,
`inherited_attachments_enabled`, `effective_allowed_attachment_types`, and
`inherited_allowed_attachment_types` are read-only. `effective_*` is the value in
force after inheritance; `inherited_*` is what the parent scope would supply
(what `effective_*` falls back to when the override is `null`).

Writing a MIME type that is permanently security-denied (`text/html`,
`image/svg+xml`, `application/xhtml+xml`) into `allowed_attachment_types` returns
`400` — these can never be allowed, at any scope. An empty list is accepted. See
[Task collaboration](/features/task-collaboration/) for how the resolved policy
governs uploads.

## Rename a baseline

`PATCH /api/v1/projects/{project_pk}/baselines/{id}/` will ship in 0.5. It takes `{"name": "..."}` and nothing else: `name` is required, trimmed, at most 255 characters and unique within the project (a duplicate is `400`). Any other field in the body is ignored, so `is_active` still changes only through `activate/` and the task snapshot is never editable. `PUT` is not supported (`405`). The caller needs the Project Manager role; Viewer, Member and Scheduler get `403`, and an id from another project is `404`. The response is the baseline list shape, and connected clients receive a `baseline_updated` event. See [Baselines](/features/baselines/#capturing-and-managing-baselines-in-the-app).

## Baseline Author acknowledgment

`GET /api/v1/projects/{project_pk}/baselines/{baseline_pk}/acknowledgment/` and `POST /api/v1/projects/{project_pk}/baselines/{baseline_pk}/acknowledgment/` will ship in 0.5. Both act on the caller's own acknowledgment only, and both return `{"acknowledged": true|false, "acknowledged_at": <timestamp or null>}`. `GET` will be open to any project member, including Viewers. `POST` takes no body and records that you confirmed editing against this baseline. It will require a signed-in session (an API token gets `403`) and a role that can enter Author mode (Member, Project Manager or Owner; Viewer and Scheduler get `403`). A repeat `POST` is idempotent: it returns the first record and its original time. `POST` on an archived project returns `403`. An unknown baseline, or one from another project, is `404`. See [Baselines](/features/baselines/).

## Baseline variance

`GET /api/v1/projects/{project_pk}/baselines/{baseline_pk}/variance/?min_days=1` will ship in 0.5, marked [experimental](/api/stability/#experimental-endpoints). Any project member will be able to read it: paginated working-day start and finish variance per task, with `added` and `removed` counts, each row's `cause` and `derivation_ref`, and a `summary` rollup over every row (tasks moved, total finish slip, the largest slip and the project-finish shift). See [Baselines](/features/baselines/#comparing-the-whole-project-against-a-baseline).

| Parameter | Default | Effect |
|---|---|---|
| `min_days` | `1` | Lists a task when its start or finish moved by at least this many working days. `0` lists every task on both sides. |
| `causes` | `true` | `false` leaves every `cause` and `derivation_ref` null. No critical-path pass runs, a page holds up to 1,000 rows instead of 50, and the request counts against the `baseline_variance_rows` rate limit instead of `cpm_on_read`. |
| `order` | `finish_slip` | `finish_slip` lists the latest finish slip first, so the largest early finishes come last. `move_size` lists the largest start or finish move first, in either direction. |
| `page` | `1` | |

Any other value of `causes` or `order`, and a `min_days` that is not a whole number of 0 or more, answers `400`.

### Baseline changeset and decisions

:::note[Ships in 0.5]
These routes ship in 0.5. In the current release a committed plan's baseline is switched with `POST /api/v1/projects/{id}/baselines/{baseline_id}/activate/`.
:::

On a committed (`lifecycle: active`) plan, structural edits join an open changeset and the active baseline moves only through a recorded decision ([Baselines](/features/baselines/#changing-a-committed-plan-the-changeset), ADR-1477).

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/v1/projects/{project_pk}/changeset/` | Project member | Open entries (unreasoned first), counts by reason state, finish against the active baseline, `last_kept_at`, `entries_since_kept` and `_provenance`. |
| PATCH | `/api/v1/projects/{project_pk}/changeset/entries/{entry_pk}/` | Scheduler+ | Set an entry's `reason` once. A second write is `409 reason_already_set`. |
| GET | `/api/v1/projects/{project_pk}/baseline-decisions/` | Project member | The decision trail, newest first. Append-only. Each row has the replaced baseline's name and finish; `decision_title` is `null` unless the reader is in the linked decision's program, and always for an API token. |
| GET | `/api/v1/projects/{project_pk}/baseline-decisions/preview/` | Admin+ | What taking a new baseline would do: finish from and to, `delta_days` (calendar days), milestones moved, tasks with new dates, the stated commitment date from and to, and `measured_against` (the commitment health reads before and after). `?commitment_moved=true` previews the move. |
| POST | `/api/v1/projects/{project_pk}/baseline-decisions/` | Admin+, signed-in session only | `kind: "taken"` (with `reason_code` and `reason`) or `kind: "kept"` (optional `note`), plus `expected_open_count`. With `taken`, `commitment_moved: true` also sets the project's `commitment_date` to the new finish, and `decision` links a program decision of the same program that the caller can read (otherwise `400 decision_not_in_program`). Refused with `409 changeset_changed` when the open set moved, and `taken` with `409 changeset_unreasoned` while any entry lacks a reason. An API token is refused with 403. |

### Schedule export for a bug report

:::note[Ships in 0.5]
This endpoint ships in 0.5.
:::

`GET /api/v1/projects/{id}/schedule/bug-report-export/` returns the project's engine
input, reduced to what reproduces the CPM pass, to attach to a scheduling bug report. Scheduler role and
up only. Archived projects can still be exported. It shares the `cpm_on_read`
throttle, and answers `503 schedule_busy` when no CPM slot is free. The response is
sent as a file download.

| Field | Type | Meaning |
|---|---|---|
| `format_version` | `integer` | Contract version of this payload (`1`) |
| `engine_version` | `string` | The `trueppm-scheduler` version installed on the server |
| `engine_input` | `object` | The `trueppm_scheduler.Project` JSON the CPM pass schedules, loadable with `Project.from_json`. The project is named `redacted`, tasks `task-1`, `task-2` and so on; ids are kept. The team's velocity inputs (`velocity_samples`, `sprint_length_days`) and each task's `story_points` and `delivery_mode` are `null`: the CPM pass does not read them. Calendar `hours_per_day` and `timezone` are always `8.0` and `"UTC"`, since the engine ignores them. A field the server has not classified as safe to export is left out |
| `external_links_omitted` | `boolean` | `true` when an accepted dependency from another project could not be scheduled. `engine_input` then leaves out every such dependency, so its dates can differ from the stored ones |
| `verdict` | `object` | The [scheduler self-check](/administration/observability/#scheduler-self-check) on this schedule: `engine_version`, `task_count`, `checks` (each `pass`, `fail`, `skipped` or `error`; the Monte Carlo check is also `skipped` when the network is over the server's Monte Carlo size cap), `violations`, and `skipped_reason: "above_envelope"` when the project is over the self-check task ceiling |

The file includes calendar non-working date ranges, real schedule dates (including
sprint start dates used as planned starts), task progress and three-point estimates.
The export does not include tasks from other projects. The date that an accepted dependency
on one imposes will be in the file, as a start constraint on the task or as a one-day task
linked to it, without the other project's name.

In the web app, Scheduler and above can download this file from **Settings >
Diagnostics** in a project (ships in 0.5). See [How to report a scheduling bug](/overview/known-issues/#how-to-report-a-scheduling-bug).

### Critical tasks downstream

:::note[Ships in 0.5]
Both routes ship in 0.5.
:::

`GET /api/v1/projects/{id}/critical-downstream/` will return, for each open critical task
with at least one open critical task after it, `{task_id, downstream_count}` under `tasks`.
`GET /api/v1/projects/{id}/critical-downstream/{task_id}/` will list those tasks for one
task: `downstream_count` (always the total), up to 50 `tasks` with `task_id`, `qualified_id`,
`name`, `finish` and `is_milestone`, earliest finish first, and `truncated`.

The count is reachability over dependency links through open critical tasks, from the last
recalculation. It is not a slip and runs no schedule calculation; use the schedule what-if
for days. Both routes need **Scheduler or above** and will answer `403` otherwise, the same
rule `shows_planning_detail` reports. The rows name tasks and dates, so an agent token needs
`read` on both the Schedule and the Dependencies areas.

### Driving chain

`GET /api/v1/projects/{id}/schedule/driving-chain/` (query: `task_id`, optional `depth`) returns the
chain of driving links through one task: upstream along the links that hold it to
the tasks nothing drives, downstream to the project finish. It is read from one
server-side CPM pass over the network the engine actually schedules, so a link on a
summary task arrives as the leaf edges it expands to — rebuilding the chain from
stored dependencies misses those. Any project member (Viewer and up) and an
`mcp:read` token may read it. It shares the `cpm_on_read` throttle with
`GET /projects/{id}/schedule/derivation/`.

| Field | Type | Meaning |
|---|---|---|
| `computable` | `boolean` | `false` for a task the CPM pass does not schedule; `nodes` and `edges` are then empty |
| `reason` | `string \| null` | Why it is not computable: `backlog`, `not_committed` (an epic or recurring task), `summary`, or `not_in_network` |
| `depth`, `node_cap` | `integer` | The limits applied: `depth` hops per direction (default 25, max 50) and at most 200 nodes |
| `schema_version` | `integer` | Contract version of this payload. Additive changes keep it |
| `truncated`, `truncated_reason` | `boolean`, `string \| null` | `true` when a limit cut the walk, with `depth` or `node_cap` |
| `total_links` | `integer` | Driving links in the whole chain, uncapped. Larger than `edges.length` exactly when the response is truncated |
| `omitted_non_driving_count` | `integer` | Non-driving links into the task or its upstream chain: predecessors that carry float and are not drawn |
| `near_critical_threshold` | `object` | `{value, unit: "working_days"}` — the effective [near-critical threshold](/administration/project-settings/#near-critical-threshold) the node bands were computed against |
| `calendar_id` | `string \| null` | Id of the base calendar the schedule is computed against: the project's own, else its program's, else the workspace's. `null` only when none resolves and the system default applies. Overlay layers (exceptions, resource calendars) are not named |
| `project_finish` | `date \| null` | The project finish date of the same pass |
| `nodes` | `array` | `{task_id, name, status, direction, hops, early_start, early_finish, total_float, band, is_critical, is_project_finish, sprint}`. `total_float` is `{value, unit: "working_days"}`. `band` is `complete` (finished: zero float but never critical), `critical`, `near_critical` or `ample`; the set is open, so a client must tolerate a value it does not know. `direction` is `self`, `upstream` or `downstream`; `sprint` is `{id, name, finish_date}` or `null`. No assignee, hours or velocity |
| `edges` | `array` | `{predecessor_id, successor_id, dep_type, lag, is_driving, via_summary}`. `lag` is `{value, unit: "calendar_days"}` — float counts working days and lag counts calendar days, so the unit always travels with the value. `via_summary` is a list of `{task_id, name}` for the summary task(s) the stored link was expanded from, or `null` for a direct link. In 0.5 each entry will also carry `qualified_id` |
| `external_predecessors` | `array` | Accepted dependencies from other projects into the tasks in `nodes`, driving ones first, at most 200: `{task_id, predecessor, predecessor_qualified_id, dep_type, lag, is_driving}`. `task_id` is the task in this project. `predecessor` is the linked task's cross-project card, or `null` for an agent token when that project is closed to agent reads. The chain stops at these links; it does not walk into the other project |
| `_provenance` | `object` | `{schema_version, engine_version, api_version, input_hash, computed_at}`. The same inputs give the same `input_hash`. From 0.5 it will not cover velocity inputs or story points, and `input_hash` will be left out for an agent token without Schedule read |

When the throttle is exceeded the endpoint answers `429` with the standard `Retry-After` header. There is no response cache: each call runs one schedule pass.

A task with an accepted dependency on another project will be held at the start or the
finish that project's scheduled dates allow, for all four link types, so once the program is
recalculated its early dates will match the stored schedule, and so will `project_finish`.
One case can differ by a few days: a lagged link out of a milestone that no other project
holds, in a project that starts later than the earliest one in its program. A link
from a task that has no computed dates yet will hold nothing. Float
and late dates are measured against this project's own finish. From 0.5,
`GET /projects/{id}/schedule/derivation/` will hold the task the same way, name the linked
task as the source of the binding contribution, and carry the same `external_predecessors`
list for the task asked about.

An unknown task id returns 404, and a `depth` outside 1–50 returns 400.

:::note[Ships in 0.5]
The driving-chain endpoint ships in 0.5 (ADR-1381). In 0.4, call
`GET /projects/{id}/schedule/derivation/` once per hop.
:::

### Schedule feasibility

`GET /api/v1/projects/{id}/schedule/feasibility/` answers one question: do the
project's own dependency links form a loop? Links to other projects are not part of the
check. It builds the scheduler input the same way the
background recalculation does and asks the engine's own cycle check, so a client never
has to infer a loop from the links it holds. No CPM pass runs, so `computable: true`
means no loop was found, not that every other scheduler check passes. Any project
member (Viewer and up) and an `mcp:read` token may read it; a non-member gets 403 and
an unknown or trashed project 404. If the scheduler input cannot be built at all, the
answer is 422 with a fixed `detail`, and no verdict either way. Reads share the
`cpm_on_read` rate limit with the derivation and driving-chain reads.

| Field | Type | Meaning |
|---|---|---|
| `computable` | `boolean` | `false` when the dependency links form a loop |
| `code` | `string \| null` | `cyclic_dependency` when the links form a loop. `null` exactly when `computable` is `true` |
| `cycle` | `array` | `{id, name}` for each task in the loop, in order, each once (the path returns to the first). Empty unless `code` is `cyclic_dependency` |
| `definition` | `string \| null` | One sentence defining `code`; `null` when computable |
| `as_of` | `datetime` | When the server checked the network |

:::note[Ships in 0.5]
The feasibility endpoint ships in 0.5. In 0.4 a loop left by an import surfaces only as
a failed recalculation run, whose `error_detail` carries the message.
:::

### Derivation vocabulary

:::note[Ships in 0.5]
In 0.4 the schema declares `kind` and `dep_type` as open strings and the response union has no discriminator.
:::

From 0.5, each entry of `contributions` (and `binding`) from `GET /projects/{id}/schedule/derivation/` will be typed in the OpenAPI schema: `kind` as `ScheduleDerivationContributionKindEnum` and `dep_type` as `DepTypeEnum` or null. `ScheduleDerivationResponse` will carry a discriminator on `pass`: `forward`, `backward` and `float` select the CPM shape, `monte_carlo` the percentile shape. The kind enum is open, so a client must tolerate a value it does not know. The payload itself does not change.

## Baseline comparison

`GET /api/v1/projects/{project_pk}/baselines/{baseline_pk}/compare/{to_baseline_pk}/?min_days=1` will ship in 0.5, marked [experimental](/api/stability/#experimental-endpoints). `baseline_pk` is the reference ("from") and `to_baseline_pk` the other side ("to"). Any project member will be able to read it, and so will an `mcp:read` token with Baselines read. It reads the two frozen snapshots and recalculates nothing. See [Baselines](/features/baselines/#comparing-two-baselines) for what each figure means.

| Status | When |
|---|---|
| `400` | Both ids name the same baseline (`code: "same_baseline"`), or `min_days` is not a whole number of 0 or more |
| `403` | Not a project member, or an agent token without Baselines read |
| `404` | Unknown project, baseline or page. A deleted baseline and one of another project are unknown, and the body does not say which |

## Project and program keys

Every project and program has a **key**, the short name that appears in its links
and IDs. The API field is still named `code`. Project keys are 2 to 10 letters and
digits and start with a letter (`PLAT`). Program keys are lowercase slugs of up to
40 characters (`atlas-platform-launch`). Keys are unique across the workspace for
each kind, compared case-insensitively, and a key is **never reissued**: renaming
a project keeps its old key as an alias that still resolves to it. After a
project is permanently deleted, its keys stay reserved, so an old link returns
`404` rather than opening a different project. A project reference is
`<KEY>-T-<n>` for a task, `<KEY>-SP-<n>` for a sprint, and `<KEY>-R-<n>` for a
risk.

- **Create.** `code` is optional on `POST /projects/` and `POST /programs/`. If
  you leave it out or send `""`, the server derives a key from the name (`PLAT`,
  or `PLAT2` when `PLAT` is taken) and returns it.
- **Rename.** Send a new `code` in a `PATCH` to rename. You need the same role you
  need to edit the General settings. The old key is retired. An object can have
  at most **10** retired keys; the next rename returns `400`. Project and program
  detail responses include `retired_key_count`.
- **Errors.** A `400` on `code` is one of: `This key is already in use.` (held now
  or in the past by any project, including one you can't see; the holder is
  never named), `That word is reserved.` (`new`, `settings`, `trash`, or a
  UUID-shaped value), or a format message.
- **Existing codes.** A project code created before keys were introduced may
  contain hyphens and be up to 12 characters (`GA-SEC`). It is kept and still
  resolves, and a `PATCH` that sends the unchanged value is accepted. A new value
  must use the current format.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/resolve/?kind=project\|program&ref=<ref>` | Resolve a key, a retired key, a UUID, or a `<KEY>-<T\|SP\|R>-<n>` reference to ids |
| GET | `/api/v1/keys/?kind=project\|program&name=<name>` | Suggest a free key for a name: `{suggestion}` |
| GET | `/api/v1/keys/?kind=project\|program&key=<key>[&object_id=<uuid>]` | Check a key: `{available, reason, suggestion}` |

Both endpoints require authentication and share the per-user `resolve` rate limit
(120/min, `TRUEPPM_THROTTLE_RESOLVE_RATE`).

:::note[Ships in 0.5]
The token checks below ship in 0.5. In 0.4 any token that authenticates reaches
both endpoints.
:::

An API token will need the `mcp:read` or full-access scope here; a token with
neither gets `403`. A token without full access will also be refused (`403`) while
agent access is switched off for the instance or workspace, and `resolve/` will
answer `404` for a project or program that has opted out of agent access. A token
whose owner or minter account is disabled gets `401`.

### Resolve

`ref` can be a current key, a retired key, a UUID, or (for `kind=project`) a
reference such as `PLAT-T-10`. The server reads the reference from its **last**
marker, so a hyphenated key still works: `GA-SEC-T-10` is task 10 of `GA-SEC`.

```json
{
  "type": "task",
  "id": "5b0f…",
  "project_id": "9c1e…",
  "program_id": "2d44…",
  "key": "PLAT",
  "canonical_ref": "PLAT-T-10"
}
```

`type` is `project`, `program`, `task`, `sprint`, or `risk`. `key` and
`canonical_ref` are always the **current** form, so a client that holds a retired
key gets the new one back. A project with no key yet has `key: null` and uses
its UUID as `canonical_ref`.

The lookup only searches projects you're an active member of (and programs you
belong to). With a project- or program-scoped API token, it is further limited to
that token's scope. If nothing you can read matches, the response is
`404 {"detail": "Not found."}`. That response is the same whether the key doesn't
exist, belongs to a project you can't see, is outside your token's scope, or is a
retired key of a hidden project.

:::note[Ships in 0.5]
A program-scoped token also requires its minter to still be a member of the
program, at any role. Once the minter is removed from the program, the token
resolves nothing and every lookup returns the same `404`.
:::

### Key suggestion and availability

With `name`, the response is `{"suggestion": "PLAT"}`. With `key`, it is
`{"available": false, "reason": "taken", "suggestion": "PLAT2"}`. `reason` is
`taken`, `reserved`, `invalid`, or `null` when the key is available. Pass
`object_id` when you're renaming: that object's own current and retired keys
are reported as available, because renaming back is allowed. An `object_id` you
can't read is ignored.

This endpoint tells you whether **some** project holds a key, even one you can't
see. That is by design: a workspace-wide unique name can't be refused without
saying it's taken. It never says which project holds the key.

## Project members

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/projects/{id}/members/` | List (Viewer+) |
| POST | `/api/v1/projects/{id}/members/` | Add member (Project Admin only; see the target rule below) |
| GET | `/api/v1/projects/{id}/members/{mid}/` | Retrieve |
| PATCH | `/api/v1/projects/{id}/members/{mid}/` | Change role (Project Admin only). `role` only — `user` is not accepted |
| DELETE | `/api/v1/projects/{id}/members/{mid}/` | Remove (Project Admin, or self) |

**Roster email visibility (ships in 0.5).** `user_detail.email` on project, program
and team roster rows will be `null` unless the caller is that member, holds the stored
workspace Admin role, or is an Admin of the roster being read (project Admin, program
Admin, or team Admin on `/api/v1/teams/{id}/members/`). Owning some other project does
not qualify. Treat the field as nullable; the current release returns it to every
roster reader. `lead_detail.email` on the project and program payloads follows the same
rule, with the lead in place of the member.

Program membership is the same shape, one tier up:

| Method | Path | Notes |
|--------|------|-------|
| GET | `/api/v1/programs/{id}/members/` | List (Viewer+) |
| POST | `/api/v1/programs/{id}/members/` | Add member (Program Admin only; same target rule) |
| GET | `/api/v1/programs/{id}/members/{mid}/` | Retrieve |
| PATCH | `/api/v1/programs/{id}/members/{mid}/` | Change `role` (Program Admin) or `role_title` (Program Manager+). `user` is not accepted |
| DELETE | `/api/v1/programs/{id}/members/{mid}/` | Remove (Program Admin, or self). On a closed program only self-removal is accepted; removing another member returns `403` |

### Who `user` may name

From 0.4 the caller's role decides who they may add, not just whether they may add:

- a workspace **Admin** or **Owner** may name any active account;
- anyone else may name themselves, or an account already on a project or program
  roster they belong to — including one whose membership was revoked, so re-adding
  somebody you removed keeps working.

Deactivated accounts are never accepted. An id outside the caller's reach is refused
with `400` and a `user` error carrying the **same message a nonexistent id gets**, so
this field cannot be used to test whether an account exists. To bring in somebody
further out, send a [workspace invite](/administration/workspace-settings/) — it is
keyed on an email address the sender already holds.

`user` is not part of a `PATCH` body on either route. A membership's account is fixed
at creation; remove the member and add the other account instead. See
[API stability](/api/stability/) for the Breaking-change record.

See [RBAC](/administration/rbac/) for the permission matrix and role escalation rules.

## Pinned projects and programs

`GET /api/v1/me/pinned/` lists the caller's own pinned projects and programs in
one merged list, in the order the caller arranged them. Pins never arranged come after
those, most recently pinned first. Pin and unpin with
`POST` / `DELETE /api/v1/projects/{id}/pin/` and `/api/v1/programs/{id}/pin/`.
No parameter selects another user's pins.

Pins list only what the caller can open: a project by the rule `GET /projects/{id}/`
uses, a program by membership. A pin that is left out keeps its place and returns when
the caller can open the item again; `position` skips its number meanwhile.

`POST /api/v1/me/pinned/reorder/` moves one of the caller's pins. Send its `id` (the
project's or program's id, as the list returns it) and exactly one of `before_id`,
`after_id` or `to_end: true`:

```json
{"id": "7b1c…", "before_id": "e40a…"}
```

The server computes the order and returns the whole list. Each item's `position` is its
rank, starting at 1, or `null` if it was never arranged.

| Status | When |
|--------|------|
| 400 | Not exactly one anchor, a malformed id, or an anchor the caller has not pinned |
| 404 | `id` is not one of the caller's pins, whether or not it exists |

:::note[Ships in 0.5]
`/me/pinned/` ships in 0.5. On the current release the list is served at
`GET /api/v1/auth/me/pinned/`, without `position`, and there is no reorder route. From
0.5 that path is a deprecated alias that returns
the same body plus `Deprecation`, `Sunset` and `Link` headers. Its earliest removal
is 0.6. See [API stability](/api/stability/#current-deprecations).
:::

## Project views

:::note[Ships in 0.5]
These routes ship in 0.5. On the current release, view visibility is the
workspace-wide `hidden_views` list on `/api/v1/auth/me/profile/`.
:::

Your own resolved tab set for one project, and why each view is shown or hidden.
Every route except `views/default/` reads and writes **only the caller's own** row;
no parameter names another user. Any project member (Viewer and up) may call those,
archived projects included, because they change navigation, not project data.
`PUT` and `DELETE views/default/` (ship in 0.5) are the exception: they write the
project's default, which everyone on the project resolves from. They require Project
Manager (Admin) or above and return `403` on an archived project. See
[Customize views](/features/view-focus/).

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/projects/{id}/views/` | Your resolved view set. Your first read for a project seeds it from your role lens; an `mcp:read` agent token's read reports that seed without writing it |
| PATCH | `/api/v1/projects/{id}/views/` | Change your view state (body below) |
| POST | `/api/v1/projects/{id}/views/apply-seed/` | Preview (`dry_run: true`, the default) or apply another lens's suggestions |
| POST | `/api/v1/projects/{id}/views/reset/` | Restore your current lens's suggestions. No body |
| PUT | `/api/v1/projects/{id}/views/default/` | Set the project's default view set (Project Manager or above). Ships in 0.5 |
| DELETE | `/api/v1/projects/{id}/views/default/` | Clear the project default (Project Manager or above). Ships in 0.5 |

The `GET` and `PATCH` response:

```json
{
  "views": [
    {"key": "board", "visible": false, "source": "seed", "binding": "advisory",
     "lens": "pm", "at": "2026-11-20T14:02:00Z"}
  ],
  "lens": "pm",
  "seeded_lens": "pm",
  "seed_line": {"lens": "pm", "hidden_count": 3},
  "lens_offer": null,
  "landing": "overview",
  "last_layouts": {"plan": "schedule"},
  "board_prefs": {"group": "person", "density": "compact"},
  "sprint_cards_seen": []
}
```

Each view's `source` says why it has its visibility:

| `source` | Meaning |
|----------|---------|
| `always` | A core view that cannot be hidden |
| `methodology` | The project's methodology does not include the view |
| `capability` | The workspace turned the area off |
| `seed` | Your role lens suggested hiding it (`lens` names which) |
| `user` | You hid or showed it yourself (`at` is when) |
| `project` | The project default decided it. Ships in 0.5 |
| `default` | Shown, with no rule applied |

`seeded_lens` is the lens whose suggestions are in effect, or `null` when none
are (for example a `pm` lens on a Waterfall project, where the methodology already
hides what `pm` would). `lens_offer` names your current lens only after it has
changed since the project was first opened or since suggestions were last applied,
and it clears when you apply or dismiss it, including an apply that changes nothing.

`binding` is `enforced` only for `capability`: the web shows the area as off and
asks you to contact an admin. Every other hidden view is `advisory` and still opens
from **More** and by URL. Neither value is authorization; never read
`visible: false` as forbidden.

Starting in 0.5, the response will also carry `project_default`: the view keys the
project default hides, or `null` when there is none. A default replaces the lens seed and
the methodology default for every view; your own entries and the workspace switch still
outrank it. With a default set, `clear_seed` also records your own "show" for each view
the default hides.

`PUT …/views/default/` takes `{"hidden_views": ["risk", "reports"]}` (`[]` shows
everything) and returns your resolved set. It writes nobody's personal choices. It is
refused with `400 last_plan_layout` when it would hide every Plan layout, and with `403`
on an archived project.

`PATCH` accepts any of these fields; send at least one:

| Field | Type | Effect |
|-------|------|--------|
| `key` + `hidden` | string + boolean | Record your own choice for one view. Sent together |
| `seed_line_dismissed` | boolean | Dismiss the "Shown for {lens}" line |
| `lens_offer_dismissed` | `pm` / `scrum_master` / `unified` | Dismiss the "Apply {lens} suggestions" offer for that lens |
| `clear_seed` | boolean | **Show all**: drop this project's seed hides, keeping your own choices |
| `use_project_default` | boolean | Drop your own show/hide choices for this project. Ships in 0.5 |
| `last_layouts` | object | Remember the last layout per view, at most 8 entries |
| `board_prefs` | object | How you left the Board, merged key by key: `group` (`phase` / `person` / `none`), `density` (`comfortable` / `compact`), `backlog_open` (boolean), `collapsed_lanes` (lane ids, at most 200; replaces the stored list) |
| `sprint_card_seen` | UUID | Record that this sprint's card has opened itself once. It joins `sprint_cards_seen`, which keeps the newest 50 |

`board_prefs` returns only what you have stored. An absent key means the Board's own
default: phase lanes when the project has phases, comfortable cards, the backlog closed.

`apply-seed/` takes `{"lens": "scrum_master", "dry_run": true}` (`pm`, `scrum_master` or `unified`). It and `reset/`
return the diff the confirm dialog shows, and change only `seed` entries; your own
choices come back under `kept`:

```json
{
  "lens": "scrum_master",
  "will_hide": ["calendar"],
  "will_show": ["board"],
  "will_open_on": "board",
  "kept": [{"view": "risk", "hidden": true}],
  "change_count": 2,
  "applied": false
}
```

A write that would hide the last visible Plan layout is refused with `400` on
`PATCH`, `apply-seed/` and `reset/`:

```json
{"code": "last_plan_layout", "detail": "Plan needs at least one layout. Show another layout first."}
```

## Workspace

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/v1/workspace/` | Any active member | Retrieve workspace config. |
| PATCH | `/api/v1/workspace/` | Workspace Admin+ | Update workspace config (partial). The area switches (`agile_enabled`, `resources_enabled`, `time_cost_enabled`, `mcp_enabled`) also need a session or JWT: an API token that sends one gets `403`. Ships in 0.5. |
| GET | `/api/v1/workspace/capabilities/` | Any active member; MCP (`mcp:read`) tokens too, refused while Agents is off | Only `{capabilities}`: the area switches, with no other workspace setting. The MCP tool `get_workspace_capabilities` reads it. Ships in 0.5. |
| GET | `/api/v1/workspace/methodology-provenance/` | Any active member; MCP (`mcp:read`) tokens too | `{set_at, set_by}`: when the saved methodology was last set, and who set it. `set_at` is `null` when nobody has set it and missing when the server does not know. `set_by` is a name for a signed-in workspace Admin, and `null` for everyone else and for every API token. Ships in 0.5. |
| GET | `/api/v1/workspace/onboarding/` | Workspace Admin+ (reads included) | First-run setup state: `{state, stage, completed_at}`. `state` is `pending`, `dismissed` or `completed`; `stage` is `workspace`, `first_project` or `invite`. Ships in 0.5. |
| PATCH | `/api/v1/workspace/onboarding/` | Workspace Admin+, session or JWT only (API tokens refused) | Move the stage (`{"stage": ...}`, only while `pending`) or the state (`{"state": ...}`). The server owns the transitions: `pending` to `dismissed` or `completed`, `dismissed` back to `pending`, nothing out of `completed` (`400` with `code` `onboarding_completed`; any other refused move is `onboarding_invalid_transition`). Repeating a transition returns `200` and keeps the first `completed_at`. An install that already has a project or program is upgraded as `completed`. `/auth/me/` carries a derived `onboarding_required` flag. Ships in 0.5. |
| GET | `/api/v1/auth/me/getting-started/` | Any signed-in user, own data only | The facts behind the getting-started checklist: `project_count`, `teammate_invited`, `schedule_project_id`, `schedule_has_items`, `schedule_has_dependencies`. Projects are counted from the caller's own memberships; a pending invite counts only when the caller is a workspace Admin. Ships in 0.5. |

From 0.5 the workspace response carries `capabilities`, one entry per area a workspace
Admin can turn off: `{key, enabled, enforced, changed_by, changed_at}` for `agile`,
`resources`, `time_cost` and `agents`, and so does `GET /api/v1/workspace/capabilities/`.
`changed_by` is shown only to a signed-in workspace Admin; everyone else and every API
token gets `null`. Only `agents` is `enforced`; the other three hide
the area and leave its API working. Turning Agile off while a sprint is active needs
`confirm_text` set to the workspace's exact name, or the answer is `400` with
`code: "confirm_required"` and `active_sprint_count`. Turning off Agile, Resources or
Time & cost while the area holds data also needs `counts_as_of`, a write-only value
echoed from the refusing `400`, which carries `counts` and `counts_as_of` and is valid
for 10 minutes. With no active sprint at stake that `400` has `code: "counts_required"`;
otherwise it stays `confirm_required`. A token that sends any switch
field is refused with `403` even if the value is unchanged, so leave them out when
writing other settings with a token. An optional `capability_reason` is
stored in the audit log. See [Workspace areas](/administration/workspace-areas/).

`timezone` is an IANA identifier (there is no `auto` sentinel — unlike the per-user
profile timezone, this one is resolved server-side). From 0.4 a non-IANA value is
rejected with a `400` instead of stored, and the field is the quiet-hours fallback for
a project that sets no timezone of its own — not a display timezone. From 0.5 it will
also be the fallback for that project's "today", and the clock for cross-project weeks. See
[Default timezone](/administration/workspace-settings/#default-timezone).

The workspace config includes `public_sharing` and `allow_guests` (the inheritance
defaults for all programs and projects) and `public_sharing_override_policy`
(`suggest`/`enforce`). `enforce` is an Enterprise-only lock and degrades to `suggest` in
the community edition. See [Sharing & Access Inheritance](/administration/sharing-and-access/).

The workspace config also carries the **attachment policy** root — the non-null
top of the Workspace → Program → Project inheritance chain (lower scopes leave
their override `null` to inherit these):

| Field | Type | Meaning |
|-------|------|---------|
| `attachments_enabled` | `boolean` | Whether task **file** uploads are permitted by default (external links are unaffected). |
| `allowed_attachment_types` | `string[]` | MIME allow-list (seeded from the system default). An empty list is a deliberate "no file types allowed" policy. |
| `attachments_override_policy` | `string` | `inherit` / `suggest` / `enforce` (default `suggest`). `enforce` is an Enterprise lock and is a no-op in the community edition. |

These three fields are writable by a Workspace Admin+. Writing a permanently
security-denied MIME type (`text/html`, `image/svg+xml`,
`application/xhtml+xml`) into `allowed_attachment_types` returns `400` — these
can never be allowed.

## Workspace members

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/v1/workspace/members/` | Admin+ (non-admin sees own row only) | List workspace members. Admin+ callers also get `has_password` on each row (`false` = no usable local password; the set-password-link target). The field is omitted for other callers. Ships in 0.5. |
| PATCH | `/api/v1/workspace/members/{user_id}/` | Admin+ | Change a member's role or status, or their availability baseline (`availability_percent` 0–100, `availability_effective_from`, `availability_effective_to`, `availability_notes`). |
| DELETE | `/api/v1/workspace/members/{user_id}/` | Admin+ | Deactivate a member. |
| POST | `/api/v1/workspace/members/{user_id}/send-set-password-link/` | Admin+, session or JWT only (API tokens refused); member's role must be lower than the caller's | Email a member who has no password a one-time, 30-minute set-password link. The link is never returned. `200 {"sent": true}`; `409` with `code` `member_has_password`, `member_inactive`, `member_has_no_email` or `set_password_link_unavailable`; `503 email_delivery_failed`. 10/hour per caller. Ships in 0.5; see [Restoring access for a member with no password](/administration/single-sign-on/#restoring-access-for-a-member-with-no-password). |

## Workspace invites

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/v1/workspace/invites/` | Admin+ | List invites. Defaults to `?status=pending`; pass a terminal status (`accepted`, `revoked`, `expired`, `failed`) or `all` to read the invite history. Rows carry `accepted_at` / `accepted_by`, both null unless the invite was taken up. |
| POST | `/api/v1/workspace/invites/` | Admin+ | Create an invite (email queued asynchronously). |
| DELETE | `/api/v1/workspace/invites/{id}/` | Admin+ | Revoke a pending invite. |
| POST | `/api/v1/workspace/invites/accept/` | **Public** | Accept an invite with a one-time token. Rate-limited: 20 req/min. |
| POST | `/api/v1/workspace/invites/bulk/` | Admin+, session or JWT only (API tokens refused) | Invite up to 20 addresses: `{"invites": [{"email", "role"}]}`. Idempotent per address: each row of `results` is `invited` (with the new `invite`), `already_pending` or `already_member` (no mail sent, `invite` null). Repeated addresses in one request collapse to the first row. A row asking for a role at or above your own refuses the whole request with `403`. Ships in 0.5. |
| GET | `/api/v1/workspace/invite-link/` | Admin+ | The shareable join link's metadata: `{active, role, created_at, expires_at, redemption_count, max_redemptions}`. Never returns the token. Ships in 0.5. |
| POST | `/api/v1/workspace/invite-link/` | Admin+, session or JWT only | Issue a new link and revoke the previous one. Returns the metadata plus `token`, shown once: the server keeps only its hash. Ships in 0.5. |
| DELETE | `/api/v1/workspace/invite-link/` | Admin+, session or JWT only | Revoke the link. `204`. Ships in 0.5. |
| POST | `/api/v1/workspace/invites/accept/link/` | **Public** | Redeem a link: `{"token", "email"}`. Sends an ordinary emailed invite at **Member** to that address; it creates no account. Always `202 {"queued": true, ...}`, whether or not a mail went out, so the response never says which addresses have accounts. A revoked, expired, used-up or unknown link, or one whose issuer is no longer an active Admin, is one `400`. Rate-limited: 10 req/min per client. Ships in 0.5. |

:::note[Ships in 0.5]
Bulk invites and the shareable invite link are not in the latest release. A link lasts
7 days and yields at most 50 invites; issuing a new one revokes the old one.
:::

See [Workspace Settings](/administration/workspace-settings/) for invite token security and the group-access cascade.

## Workspace groups

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| GET | `/api/v1/workspace/groups/` | Any member | List groups. |
| POST | `/api/v1/workspace/groups/` | Admin+ | Create a group. |
| GET | `/api/v1/workspace/groups/{id}/` | Any member | Retrieve a group. |
| PATCH | `/api/v1/workspace/groups/{id}/` | Admin+ | Update name, description, or lead. |
| DELETE | `/api/v1/workspace/groups/{id}/` | Admin+ | Delete group (removes group-conferred memberships). |
| POST | `/api/v1/workspace/groups/{id}/members/` | Admin+ | Add a member (triggers project-access cascade). |
| DELETE | `/api/v1/workspace/groups/{id}/members/{user_id}/` | Admin+ | Remove a member (triggers cascade). |
| POST | `/api/v1/workspace/groups/{id}/projects/` | Admin+ | Link group to a project with a conferred role (triggers cascade). |
| DELETE | `/api/v1/workspace/groups/{id}/projects/{project_id}/` | Admin+ | Unlink group from a project (removes group-conferred memberships). |

## Risk register export

:::note[Ships in 0.5]
This endpoint ships in 0.5. In the current release the risk CSV is built in the browser from the Risks view.
:::

```http
GET /api/v1/projects/{project_pk}/risks/export/
```

Returns the project's whole live risk register as `text/csv`
(`risks-<CODE>-<YYYY-MM-DD>.csv`), highest severity first, in the
[data-interchange CSV dialect](/features/csv-import-export/). Any project member
(Viewer and above) can call it. The columns are those of the Risks view's **Export
CSV** plus **Owner Name**; the file round-trips through the risk import. See
[Risk Register](/features/risk-register/).
