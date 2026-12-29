---
title: "Programs API"
description: "Programs, program membership sync, and the program backlog."
documentedFor: "0.5"
---

:::note[Ships in 0.5]
`GET /api/v1/programs/trash/` and `POST /api/v1/programs/{id}/restore/` ship in 0.5. In the current release a deleted program is not recoverable.

`POST /api/v1/programs/{program_pk}/backlog-items/pull-batch/`, the `digest-recipients/` routes and `POST /api/v1/digest-unsubscribe/` also ship in 0.5.
:::

## Programs

A program is a container for related projects (see [Programs](/features/programs/)).

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/programs/` | List (scoped to your memberships) |
| POST | `/api/v1/programs/` | Create (caller becomes Owner) |
| GET | `/api/v1/programs/{id}/` | Retrieve |
| PUT / PATCH | `/api/v1/programs/{id}/` | Update. From 0.5 `target_date` takes a signed-in session: a token that sends it gets a 403 |
| DELETE | `/api/v1/programs/{id}/` | Soft-delete. From 0.5 a token gets a 403 on delete and split when a project that would leave the program [holds a commitment](/administration/rbac/#health-report-and-commitment-date), and on restore when the program's target date would become a project's commitment |
| GET | `/api/v1/programs/trash/` | List soft-deleted programs you were a member of. Every member sees the row; `can_restore` is true only for the Program Admin (Owner) |
| POST | `/api/v1/programs/{id}/restore/` | Restore a soft-deleted program (Owner only). Re-attaches the projects it had when deleted, except any that were moved under another program in the meantime |
| GET | `/api/v1/programs/{id}/projects/` | The program's project roster — an unpaginated array of **roster rows**, not full project objects (see below). Any program member, Viewer included. Optional `?search=` (project name or code) and `?ordering=name` / `-name`; default order is start date, then name |
| GET | `/api/v1/programs/samples/` | List the bundled samples available to the demo loader |
| POST | `/api/v1/programs/load-sample/` | Load a bundled sample program (the in-app "Load demo data" action); body `{"sample": "<key>"}` |
| POST | `/api/v1/programs/{id}/shift-sample-dates/` | Re-anchor a bundled sample's dates to today (the in-app "Shift dates to today" action). **No request body** — the offset is always `today - sample_anchor_date` rounded to whole weeks, derived server-side. Owner only, and refused on a closed program. Idempotent: a sample already within a week of today returns `200 {"shifted": false}`, not an error. `400` with `code: not_a_sample` for a real program, or `code: no_anchor_recorded` for a sample loaded before this shipped (reload it instead). `404` if the program is deleted while the request is running; `remove-sample`, `split`, `close`, `reopen`, `transfer-sponsorship` and `DELETE /api/v1/programs/{id}/` answer the same way |
| POST | `/api/v1/programs/import/` | Import a JSON seed document as a new program (raw JSON body or multipart `file` upload); caller becomes Owner. Returns `202 Accepted` — the program shell is created synchronously, the subtree is built by a worker. Optional `replace` / `expected_program_id` fields confirm a replacement; `409` without them. From 0.5 a token that sends `replace` will get a `403` when the program being replaced [holds a commitment](/administration/rbac/#health-report-and-commitment-date) |
| GET | `/api/v1/programs/{id}/import/jobs/{job_id}/` | Poll one seed import job (Program Manager+). A `job_id` belonging to another program `404`s |
| POST | `/api/v1/programs/import/validate/` | **Dry run** — validate a JSON seed document and return every diagnostic, **persisting nothing**. Same request shapes and permissions as `import/`. An invalid document is `200 {"valid": false, "errors": [...]}`, not a `400`: the request succeeded, the document is what failed. Also echoes the schema version, program slug/name, project/task/resource counts the file claims, and a `replaces` object naming the program this import would replace (`null` when the slug is free), so you can confirm you grabbed the right file — and see what it would cost — before running the destructive import |
| GET | `/api/v1/programs/{id}/export/` | Download the program as a canonical JSON seed file (`Content-Disposition: attachment`) — Program Admin+, **signed-in session only** (an API token of any kind gets `403` from 0.5) |
| POST | `/api/v1/programs/{id}/export/` | Start an asynchronous program bundle export — Program Admin+, **signed-in session only** (an API token of any kind gets `403` from 0.5); poll `.../export/jobs/{job_id}/` and fetch `.../export/jobs/{job_id}/download/` (same rule, and the job list route `.../export/jobs/`). The project equivalents are under `/api/v1/projects/{id}/export/`. See [Data export](/administration/data-export/#export-a-program-bundle-async) |
| GET | `/api/v1/programs/{id}/methodology-provenance/` | When the saved methodology last changed, and who changed it: `{created_at, set_at, set_by}`. Any program member, and MCP (`mcp:read`) tokens. `set_at` is `null` when it never changed and missing when the server does not know. `set_by` is a name for a signed-in Program Manager+, and `null` for everyone else and for every API token. Ships in 0.5 |
| GET | `/api/v1/programs/{id}/rollup/` | The program's rolled-up health and enabled KPIs, computed on read over the program's own projects (any program member; see [below](#the-program-rollup)) |
| GET | `/api/v1/programs/health-summary/` | One row per program you are a member of, each with its own health band; paged like the program list (see [below](#the-program-health-list)). Ships in 0.5 |
| GET | `/api/v1/programs/{id}/rollup-config/` | Read the program rollup KPIs config (enabled KPIs + aggregation policy) |
| PATCH | `/api/v1/programs/{id}/rollup-config/` | Update the program rollup KPIs config (Program Manager+) |
| GET | `/api/v1/programs/{id}/risk-policy/` | Read the program risk & dependencies policy |
| PATCH | `/api/v1/programs/{id}/risk-policy/` | Update the program risk & dependencies policy (Program Manager+) |
| GET | `/api/v1/programs/{id}/digest-recipients/` | Who is emailed the program's weekly health digest: `{email_ready, recipients: [{id, user, name, added_by_name, created_at, opted_out_at}]}`. Program Manager+, **signed-in session only**. Ships in 0.5 |
| POST | `/api/v1/programs/{id}/digest-recipients/` | Add a current member; body `{"user": <user id>}`. `201`, or `200` if already listed. Refusals carry a [`code`](/api/errors/#digest-recipient-refusals). Program Manager+, signed-in session only, refused on a closed program. Ships in 0.5 |
| DELETE | `/api/v1/programs/{id}/digest-recipients/{recipient_id}/` | Remove an active recipient. `409` for someone who opted out. Same permissions. Ships in 0.5 |
| POST | `/api/v1/digest-unsubscribe/` | Stop the email with the signed `token` from its link. No sign-in, `30/min` per address. Every token the server signed gets the same `200`; anything else gets `400 invalid_token`. Ships in 0.5 |
| POST | `/api/v1/programs/bulk-fields/` | Bulk-set inherited settings (methodology, iteration label, risk policy) across multiple programs; body `{"ids": [...], "fields": {...}}` — only the named rows and fields change (Workspace Admin) |
| POST | `/api/v1/programs/{id}/bulk-project-fields/` | Bulk-set inherited settings (methodology, iteration label) across this program's projects; body `{"ids": [...], "fields": {...}}` (Program Manager+) |
| GET | `/api/v1/programs/{id}/resource-contention/` | Within-program resource contention across member projects (Resource Manager+; optional `?start=` / `?end=` window, repeatable `?resource=` / `?status=`) |
| GET | `/api/v1/programs/{id}/schedule/` | Program-true cross-project critical path — merges every member project's tasks and every accepted cross-project dependency into one CPM run, computed on read. Tasks in projects you cannot read are redacted to a minimal card (title + forecast dates only); links are flagged cross-project (any program member) |
| GET | `/api/v1/programs/{id}/split-drafts/` | Draft projects a split covers, which the project list leaves out: `{projects: [{id, name}], hidden_count}`. `projects` holds the drafts you are a member of. `hidden_count` counts the rest, which are not named: drafts you are not a member of and, for an agent token, drafts in a project that has turned MCP access off. Program Admin only. Ships in 0.5 |
| POST | `/api/v1/programs/{id}/split/` | Split a program into sub-programs and close the original (Program Admin only). Body: `{"splits": [{"name": str, "project_ids": [uuid]}, ...]}`. `409` when the split would separate the two ends of a cross-project dependency |

From 0.5, each `effective_<setting>` field on a program will have a matching
`<setting>_source` that names the scope that supplied it: `program`, `workspace` or `default`.
See [Resolved configuration](/api/reference/projects/#resolved-configuration) for what each
one means.

Both write endpoints carry a `6/min` per-account scoped limit (see
[Rate limiting](/api/reference/#rate-limiting) below).

### The program rollup

`GET /api/v1/programs/{id}/rollup/` owns the program-level figures (ADR-1314):
the program health band, the worst health band among its projects (`health_band`, with `health_reason`, `health_as_of` and a `derivation` that counts the projects it covers and names the one that set it when you are a member of it) and every KPI the program has enabled in
[Rollup KPIs](/features/settings/program-rollup/). It reads the program's own
non-draft projects only, never another program.

:::note[Ships in 0.5]
`as_of`, `definitions`, `summary`, `program_health_reason`, the
per-KPI `reason`, `projects_without_budget_ids` on `kpis.cost_variance` and
`kpis.budget_utilization` (the projects without a budget, for a caller who may see cost),
and a computed `p80_completion` ship in
0.5. `program_health` keeps its meaning: the rollup of each project's
schedule performance band. In 0.4 the response carries `aggregation_policy`,
`policy_available`, `policy_unavailable_reason`, `project_count`,
`program_health` and `kpis`, and `p80_completion` is
`{"available": false, "reason": "no_montecarlo_store"}`.
:::

```json
{
  "aggregation_policy": "worst",
  "policy_available": true,
  "policy_unavailable_reason": null,
  "project_count": 3,
  "program_health": "at_risk",
  "program_health_reason": null,
  "kpis": {
    "critical_tasks": {"available": true, "value": 4},
    "baseline_variance": {"available": true, "unit": "calendar_days", "value": null, "reason": "no_baseline"},
    "p80_completion": {
      "available": true, "unit": "date", "value": "2027-05-01",
      "as_of": "2026-11-04T09:12:00+00:00",
      "driver_project_id": "8c1e…", "projects_without_forecast": 1,
      "projects_with_stale_forecast": 1, "projects_with_stale_forecast_ids": ["4f2a…"],
      "percentiles": {
        "p50": {"value": "2027-03-20", "driver_project_id": "8c1e…", "projects_without": 1, "projects_without_ids": ["d07b…"]},
        "p80": {"value": "2027-05-01", "driver_project_id": "8c1e…", "projects_without": 1, "projects_without_ids": ["d07b…"]},
        "p95": {"value": "2027-07-12", "driver_project_id": "4f2a…", "projects_without": 1, "projects_without_ids": ["d07b…"]}
      }
    }
  },
  "as_of": "2026-11-07T14:03:11+00:00",
  "definitions": {
    "program_health": "Each contributing project's schedule performance band (the SPI proxy: completed planned work divided by work planned by today) combined under the program's aggregation policy, leaving out projects with nothing planned yet; unknown when none has. Not the project health band.",
    "critical_tasks": "Incomplete leaf tasks on the critical path, summed across the contributing projects.",
    "baseline_variance": "…",
    "p80_completion": "…"
  }
}
```

- `program_health` is `on_track`, `at_risk`, `critical`, or `unknown`. It is the
  program's project schedule performance bands (the SPI proxy) combined under the
  aggregation policy, the same value as the `schedule_health` KPI, and not a
  rollup of the project health bands. `unknown` comes with a
  `program_health_reason`: `no_projects` or `no_planned_work`; otherwise the
  reason is `null`.
- Each row in `projects` carries `spi`, the ratio its `schedule_health` band came
  from, and `spi_basis`: `baseline` when it is measured against the active baseline,
  or `no_baseline` when the project has no usable baseline and it is measured against
  the current schedule. Both are `null` when no work is planned by today or you are
  not a member of the project.
- Each `kpis` entry is `{"available": false, "reason": ...}` when it cannot be
  shown to you (the cost KPIs below program and project manager), and otherwise
  carries `value`. A value of `null`, or `unknown` for a band, comes with a
  `reason`: `no_projects`, `no_planned_work`, `no_milestones`, `no_baseline`,
  `no_completed_work`, or `no_forecast`.
- `p80_completion` carries its own `as_of` (the oldest forecast it read),
  `driver_project_id`, `projects_without_forecast`, and
  `projects_with_stale_forecast` with its `projects_with_stale_forecast_ids`: the
  forecasts it read whose `forecast_staleness` on
  `GET /projects/{id}/monte-carlo/latest/` is `aged`, `project_changed` or
  `engine_superseded`. Those forecasts stay in the value. The value is the latest
  of the per-project P80s, not a joint simulation of the program, whose P80 would
  be that date or later. From 0.5, `projects_ignoring_external_links` (and its `_ids`)
  will name forecasts run before a forecast waited for the other projects it depends on.
  They can be too early, so while the count is above zero the value is not a lower bound.
- `p80_completion.percentiles` (and `forecast.percentiles`) carries the program
  `p50`, `p80` and `p95`: each the latest of that percentile across the same runs,
  with its own `driver_project_id` and its own `projects_without` /
  `projects_without_ids` (every contributing project it leaves out, including a
  project whose newest result has no value for that percentile; an older run is
  never substituted). `p80` repeats the top-level value. None of the three is a
  joint probability: each is the latest of per-project marginals, so the program's
  own percentile would be that date or later, and the three can rest on different
  project sets. `definitions` carries `p50_completion` and `p95_completion` beside
  `p80_completion`.
- Every program member sees `projects_without_forecast_ids`,
  `projects_with_stale_forecast_ids` and the per-percentile `projects_without_ids`
  for every contributing project. Unlike the `summary` counts, they disclose no
  project figure.

- From 0.5, `open_risks` carries `value` (open or mitigating risks on every
  contributing project), `unowned_count` (of those, with no owner) and
  `overdue_count` (of those, mitigating with a mitigation due date before the
  project's today). It is counts only, and every program member reads the same
  numbers whether or not they belong to each project, unlike
  `summary.open_risk_count`, which counts only the caller's projects.

The sentences in `definitions` are listed on the
[metric vocabulary](/features/metric-vocabulary/#program-rollup) page.

### The program health list

:::note[Ships in 0.5]
`GET /api/v1/programs/health-summary/` ships in 0.5. In 0.4 no endpoint returns the health
of more than one program.
:::

`GET /api/v1/programs/health-summary/` will return one row for each program you are a
member of: `id`, `name`, `health_band`, `band_basis`, `health_reason`, `health_as_of` and
`derivation`. The last five are the fields the [rollup](#the-program-rollup) returns for
that program, with the same values for the same caller.

- `health_band` is `on_track`, `at_risk`, `critical` or `not_computable`. Treat a value you
  do not know as `not_computable`.
- `health_reason` says why a band is `not_computable`: `no_projects`, or
  `no_child_computable` when no project has both a commitment and a forecast.
- `derivation.driver_project` names the project that set the band only if you are a member
  of that project. Otherwise it is `null` and `driver_restricted` is `true`.
- A program that you can see but are not a member of has no row. Its rollup refuses you too.
- An API token gets the same rows as its owner. An agent token also loses what a program or
  project has [opted out](/administration/mcp-server/) of, and all five health fields if it
  has no read access to Baselines.

The response is paged, 200 rows by default and 500 at most, and takes `page`, `page_size`,
`search` (name or code) and `ordering=name`. Each row stands alone: nothing is counted or
combined across programs.

### The program project roster is a narrow row

`GET /api/v1/programs/{id}/projects/` is gated on **program** membership, and the
lowest program role passes it. It therefore lists every non-draft project in the
program — including projects you hold no project membership on — and each row is
deliberately much narrower than a project object:

```text
id  name  code  program  start_date
methodology  effective_methodology  inherited_methodology
iteration_label  effective_iteration_label
health  lifecycle  is_archived
overdue_count  at_risk_count
is_pinned  my_role  my_role_label  can_author  can_undo_batch_operations
```

The row answers *which projects are in this program, and how are they doing*. It
carries nothing about how a project is configured or who runs it — no project lead,
no sharing or guest posture, no `mcp_enabled` consent state, no attachment policy, no
surface-visibility map. Those are project settings, and they are served by
`GET /api/v1/projects/{id}/`, which requires membership on that project.

The last five fields answer only about **you**: your role on the row's project
(`null` when you hold none), whether you may author its plan or reverse a batch write
there, and whether you have pinned it. No field on this route reports another user's
role, pin, or identity.

### Seed import is asynchronous

`POST /api/v1/programs/import/` returns **`202 Accepted`**:

```json
{
  "queued": true,
  "program_id": "0f3a…",
  "import_request_id": "b71c…",
  "replaced_program_id": null
}
```

The program shell exists at `program_id` the moment this returns — validation,
the replace decision, the replacement itself, and the shell creation all happen
inside the request — so a client can navigate straight to it. Only the O(n)
subtree build (projects, tasks, sprints, dependencies) is queued. Poll:

```http
GET /api/v1/programs/{program_id}/import/jobs/{import_request_id}/
```

which returns `{ id, program, status, filename, replace, replaced_program_id,
result_summary, error_detail, expires_at, created_at, started_at, completed_at }`.
`status` is one of `pending`, `running`, `success`, `failed`. On success,
`result_summary` carries the entity counts `{ projects, tasks, sprints,
dependencies }`; on failure, `error_detail` carries the reason and the (empty)
program shell is deliberately left in place so you can see what happened and
retry or delete it. The poll endpoint requires **Program Manager+**, and a
`job_id` from another program `404`s.

A malformed or oversized seed document still returns `400` synchronously —
validation runs before anything is queued. `SEED_MAX_UPLOAD_MB` is enforced on
both the multipart upload and the raw JSON body.

### Replacing a program requires confirmation

A seed's `program.slug` is persisted as `Program.code`. If a **live program you
own** already uses that code, the import refuses:

```http
HTTP/1.1 409 Conflict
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

Two optional request fields confirm it — sent as multipart form fields alongside
`file`, or as sibling keys on a JSON body:

| Field | Type | Default | Meaning |
|---|---|---|---|
| `replace` | boolean | `false` | Authorizes replacing whatever collides |
| `expected_program_id` | UUID | — | Compare-and-swap: must equal the program that would actually be replaced |

`expected_program_id` exists so a client acting on an earlier dry run cannot
destroy the wrong program if the collision moved in between; a mismatch is
refused with `409` and `code: "seed_replace_mismatch"`, carrying the same
`conflict` object. Only programs on which you hold a live **Owner** membership
are ever candidates, which is why naming one back to you leaks nothing.

From 0.5 an API token that sends `replace: true` will get a `403`, with nothing replaced,
when the program has a target date or one of its projects has a commitment date or an
active baseline; see
[Health report and commitment date](/administration/rbac/#health-report-and-commitment-date).

The replaced program's projects move to project Trash, where each can be
restored individually as a standalone project — the program shell itself is
**not** recoverable, and a restored project does not return to it. Offline
clients receive real deletion tombstones for the removed rows.

### Loading a bundled sample is unchanged

`POST /api/v1/programs/load-sample/` still runs **synchronously** and returns
`201 Created` with a `{program, landing_project_id, sample_key}` envelope —
`landing_project_id` is the project board to land a contributor on so their
assigned work is visible (`null` when the sample has no open sprint), and
`sample_key` echoes the loaded sample. Its payload is a server-curated bundled
fixture of at most a few hundred entities, so a call takes seconds; allow a
generous request timeout and do not poll it. Reloading a sample still deletes
the previous copy outright — demo data is disposable — and never replaces a
program containing a real, non-sample project. See
[Sample projects](/getting-started/sample-projects/).

The `rollup-config` and `risk-policy` endpoints use a method-level permission
split: `GET` is open to any program member (closed programs remain readable for
audit), while `PATCH` requires Program Manager or above and is blocked on closed programs.
Both are partial updates — send only the fields you want to change — and every
successful `PATCH` is audited automatically.

`resource-contention` returns each resource with their task spans across every
member project of the program, each span tagged with its source project, so the
client can surface people over-allocated across sibling projects in overlapping
windows. Overallocation detection is intentionally client-side. The window
defaults to the earliest span start and latest finish across member projects; it
returns `409` if no member project has a computed schedule yet, and `400` for an
invalid date or a `start` after `end`. This is within-program visibility only —
cross-program leveling and the portfolio heat map remain Enterprise.

Both `resource-contention` and the per-project `resource-allocation` cap how many
assignment rows one response carries. When the cap is reached the response sets
`truncated: true` and `resource_count` reports how many resources were in scope, so a
client can tell a complete roster from a cut one. **The cut always falls on a resource
boundary**: a resource is either returned with every one of its in-window spans or left
out entirely, never returned half-complete. That matters because overallocation is
detected client-side by summing a resource's spans — a partial resource would report a
*lower* load than the real one, which is the one error a contention view must not make.
The cap is set clear of the supported project size — it is a backstop against a
pathological project, not a page size, and a project inside the documented envelope does
not reach it. If a response does come back truncated, narrow the window or pass
`?resource=` to see the resources it omitted.

`resource-contention` and the per-project `resource-allocation` share a response
shape but not a meaning for `max_units`: from 0.4 the per-project endpoint states
the resource's capacity **on that project** (the roster's `units_override` when one
is set), while `resource-contention` spans several projects at once and therefore
states the whole person — the resource's Directory-wide `max_units`, or from 0.5 their
workspace availability baseline where that is lower. A client that
joins the two must not compare one against the other.

Each task span in `resource-contention` (and the per-project
`resource-allocation`) windows and renders on `scheduled_start`
through `early_finish` — the task's **span** — not `early_start` through
`early_finish`, the narrower *remaining-work* window `early_start` shrinks
toward as an in-progress task's `percent_complete` rises (ADR-0752). `early_start`
is still returned for tasks CPM has not populated `scheduled_start` on yet, in
which case the client falls back to it.

Program `split` is one transaction. Each entry in `splits` becomes a new program owned by
the caller, with the original's methodology, and its projects move under it. Projects that
no entry names stay on the original program, which is closed. A closed program cannot be
split.

## Program membership sync

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/sync/user/programs/` | Pull-only delta sync for `Program` and `ProgramMembership` rows — every program the caller belongs to, plus every co-member's membership row. No path parameter (scope is derived entirely from the caller's own live memberships, so there is no per-user IDOR surface). Complements `projects/{id}/sync/`, which cannot reach the user-scoped program layer |

## Program decision log

:::note[Ships in 0.5]
These endpoints ship in 0.5. The current release has no program decision log.
:::

The decisions a program is waiting on, and the ones it has made (see
[Program Decision Log](/features/program-decisions/)). Viewer and up read; Team
Member and up create and edit; Program Manager and up delete. A closed program
refuses every write.

| Method | Path | Description |
|--------|------|-------------|
| GET / POST | `/api/v1/programs/{program_pk}/decisions/` | List / create. `?status=awaiting`, `made` or `withdrawn` filters; awaiting sorts soonest-due first, made sorts most recently decided first |
| GET / PATCH / DELETE | `/api/v1/programs/{program_pk}/decisions/{id}/` | Retrieve, edit or change status, or soft-delete one decision |

`status` moves `awaiting → made | withdrawn` and back to `awaiting`; `made → withdrawn`
is refused with `400`. `decided_at` is read-only, stamped when `status` becomes `made`.
`impact_note` is the owner's free text and is returned verbatim. `owner`,
`linked_task` and `linked_risk` must resolve inside the program (an id outside it
returns `400` "does not exist"), at most one of `linked_task` / `linked_risk` may be
set, and the writer must be a member of the linked item's project. The read-only
`link` object will carry `title`, `short_id` and `qualified_id` only when the reader
is a member of that project; otherwise all three will be `null`. `short_id` is the
display reference (`T-10` for a task, `R-003` for a risk), the same string the
item's own endpoint returns as `short_id_display`; `qualified_id` will prefix it
with the project key (`PLAT-T-10`), or repeat the bare form when the project has
no key. The read-only `baseline_links` list will name each baseline a decision led to
(`kind: taken`) or kept (`kind: kept`), with `project_name` and `baseline_name` `null` for a
reader outside that project. Decisions are not exposed to MCP read tokens
([#4774](https://gitlab.com/trueppm/trueppm/-/issues/4774)), and the program seed
export does not include them yet
([#4776](https://gitlab.com/trueppm/trueppm/-/issues/4776)).

## Program backlog

The program backlog is the intake pool for a program: ideas and requests live
here until one is **pulled** into a specific project's backlog as a task.

| Method | Path | Description |
|--------|------|-------------|
| GET / POST | `/api/v1/programs/{program_pk}/backlog-items/` | List / create (filters: `?item_type=`, `?status=`, repeatable `?tags=`, fuzzy `?search=`; an unknown `item_type` or `status` returns 400) |
| GET / PATCH / DELETE | `/api/v1/programs/{program_pk}/backlog-items/{id}/` | Retrieve, edit, archive, or soft-delete one item |
| POST | `/api/v1/programs/{program_pk}/backlog-items/{id}/pull/` | Pull a `PROPOSED` item into a project's backlog |
| POST | `/api/v1/programs/{program_pk}/backlog-items/pull-batch/` | Will pull several items into one project (ships in 0.5) |

`pull` takes the target project, not a backlog item:

```json
{ "project_id": "9c2d0f7e-…" }
```

It responds `201` with a **two-key envelope** — the task it created and the item
it transitioned, so a client needs no follow-up read:

```json
{ "task": { … }, "backlog_item": { … } }
```

The created task lands in the project backlog (`status=BACKLOG`, no sprint);
`pull` never assigns a sprint. `?status=` defaults to `PROPOSED` on list, so the
default read is the active pool. The caller needs program-write **and** Team
Member+ on the target project — program authority alone cannot drop a task into
a project. A `project_id` outside this program returns `400`; an item that is no
longer `PROPOSED` returns `409`.

### Pulling several items

`POST …/backlog-items/pull-batch/` will pull up to 100 items into one project:

```json
{ "project_id": "9c2d0f7e-…", "item_ids": ["51b0…", "77aa…"] }
```

It will take the same permissions as `pull` and be all or nothing. A `201` will
list the new task per item, in request order:

```json
{ "results": [{ "item_id": "51b0…", "task_id": "c3d4…" }] }
```

An empty, repeating, or longer list returns `400`; an item that is not in this
program returns `404`; an item that is no longer `PROPOSED` returns `409`. In
each case no task is created.
