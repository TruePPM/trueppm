---
title: MCP server (read-only)
description: Point any MCP client — Claude Desktop, Cursor, Zed — at your self-hosted TruePPM instance and ask real questions of the live schedule. Every answer is computed server-side by the same engine the web UI uses, never guessed by a model, never leaving your box.
documentedFor: "0.5"
---

TruePPM ships a read-only [Model Context Protocol](https://modelcontextprotocol.io)
server, `trueppm-mcp`, that lets any MCP client — Claude Desktop, Cursor, Zed,
and the like — ask real questions of your self-hosted instance: the critical
path, a Monte Carlo slip forecast, sprint status, the risk register, My Work.
Answers are computed server-side by the same CPM/Monte Carlo engine the web UI
uses, never guessed by a model, and nothing leaves your box.

The MCP server is the first place you feel TruePPM's AI principle —
**computed, not guessed.** Every incumbent bolts an LLM onto a project database
and lets the model guess dates; here the model only translates your question into
an engine call, and the CPM/Monte Carlo engine supplies the number. The answer is
a computation with a derivation, not a language model's opinion. See
[Computed, not guessed](/architecture/overview/#computed-not-guessed)
for the full architectural picture.

:::note[Ships in 0.5]
The `get_schedule_driving_chain` tool and the endpoint behind it
([`GET /api/v1/projects/{id}/schedule/driving-chain/`](/api/reference/scheduling/#driving-chain-feasibility-and-bug-report-export)) ship in 0.5. In 0.4,
assemble a chain by calling `get_schedule_derivation` once per hop — each call is
a full CPM pass, and a chain rebuilt from stored dependencies misses links that
run through a summary task. Other tools marked as planned for or shipping in 0.5
on this page are not in 0.4 either.
:::

:::note[Edition]
The MCP server is part of the **Community (OSS)** edition (Apache 2.0). It
exposes only data the requesting user can already read under their existing
role. Org-wide AI governance (cross-program agents, audited automation, approval
workflows) is an Enterprise overlay and is not part of this server.
:::

:::caution[Read-only by design]
This server exposes **no write tools** and issues only `GET` requests. The write
surface arrives in two deliberate steps: **plan mode** lands in 0.5 (`dry_run`
proposals — the engine returns the verdict and projected schedule impact,
nothing commits), and committing write tools (create/update task, move card,
log time) in 0.6, gated by the engine as referee.
:::

## How it works

`trueppm-mcp` is a thin protocol adapter. It runs **next to your AI client** —
typically as a local subprocess the client spawns — and talks to TruePPM **only
over HTTP** via the public REST API, carrying your API token as a bearer
credential. It never touches the database or the ORM, so your role-based
permissions are enforced exactly once, at the API layer. The server can see
nothing you could not already read in the web client with the same token.

```mermaid
flowchart LR
    client["AI client<br/>(Claude etc.)"]
    mcp["trueppm-mcp<br/>subprocess"]
    api["TruePPM API<br/>(self-hosted)"]

    client <-->|"stdio (MCP)"| mcp
    mcp <-->|"HTTPS + Bearer<br/>GET /api/v1/…"| api
```

## Quickstart

The server is configured entirely from the environment — no config file on disk.
It authenticates with a **personal access token** (`tppm_<64-hex>`) carrying the
**`mcp:read` scope**. The read surface accepts only owner-scoped (personal)
tokens — so the credential reads only what your role permits and nothing beyond
it. The project and program Integrations pages mint inbound-sync tokens and do
not offer this scope. From 0.5 those pages will also offer **"Read-only (reports
and dashboards)"** (`api:read`), for one project or program. MCP refuses it too.
See [Read-only tokens](/api/reference/authentication/#read-only-project-and-program-tokens-apiread).

The fastest way to connect: **Personal Settings → API tokens → Create token**,
then choose the **"Read-only for AI assistants"** scope (`mcp:read`) and **set an
expiry** (required for `mcp:read`). The reveal dialog shows the raw token once,
plus the `pip install trueppm-mcp` command and a ready-to-paste
`claude_desktop_config.json` snippet built from it — run the first, copy the
second into your client, and skip the manual assembly below.

| Variable | Required | Description |
|----------|----------|-------------|
| `TRUEPPM_API_URL` | yes | Base URL of your instance, e.g. `https://ppm.example.com` (the `/api/v1` suffix is added automatically if omitted) |
| `TRUEPPM_API_TOKEN` | yes | A personal access token (`tppm_<64-hex>`) with the `mcp:read` scope and an expiry |

Install from PyPI and run it as a local subprocess (the primary, stdio
transport):

```bash
pip install trueppm-mcp
TRUEPPM_API_URL=https://ppm.example.com \
TRUEPPM_API_TOKEN=tppm_your_token_here \
  trueppm-mcp            # stdio (default); Ctrl-C to stop
```

On startup the server calls `GET /api/v1/auth/me/` once to confirm the token
authenticates, so a bad token fails the boot immediately with a clear message
rather than letting every query fail later.

### Wiring it into Claude Desktop

stdio is the primary transport: the AI client launches the server as a
subprocess and speaks MCP over the pipe. If you minted an `mcp:read` token
from the **Personal Settings → API tokens** page above, paste its generated
snippet and you're done. Otherwise, add an entry to
`claude_desktop_config.json` by hand:

```json
{
  "mcpServers": {
    "trueppm": {
      "command": "trueppm-mcp",
      "env": {
        "TRUEPPM_API_URL": "https://ppm.example.com",
        "TRUEPPM_API_TOKEN": "tppm_your_token_here"
      }
    }
  }
}
```

Restart the client; it will spawn `trueppm-mcp` on demand. For the HTTP/SSE
transports, Docker deployment, token scopes, and the full security posture, see
the [MCP server administration guide](/administration/mcp-server/).

## What it can answer

Comments on tasks and risks are not readable by agents yet; they are user-authored text and mentions, and a later release (0.5 or after) will decide whether to open them.

The server registers **19 read-only tools** (thirty-one more are planned for 0.5: `get_project_cost`, `get_schedule_driving_chain`, `get_task_classification`, `get_unscheduled`, `get_project_history`, `get_project_views`, `get_workspace_capabilities`, `list_dependencies`, `list_baselines`, `get_changeset`, `list_baseline_decisions`, `list_project_decisions`, `list_phases`, `list_calendars`, `get_baseline_variance`, `get_baseline_comparison`, `get_schedule_whatif`, `get_sprint_commitment_status`, `get_sprint_scope_changes`, `get_sprint_velocity`, `get_sprint_burndown`, `get_resource_allocation`, `get_resource_contention`, `get_resource_utilization`, `get_allocation_check`, `resolve_reference`, `list_my_assets`, `list_my_time_entries`, `list_my_time_entry_changes`, `list_status_updates`, and `list_program_status_updates`), each mapping to one existing REST
endpoint and returning only what your role permits. Results are compacted for an
LLM context budget: empty and null fields are omitted, long free-text fields are
truncated (with a `"truncated": true` marker), and project/program results carry
a `caller_role` field — your own authoritative role, passed straight through from
the API.

Every `list_*` tool returns an `{ "items": [...], "total_count": N }` envelope
rather than a bare list (`list_my_assets`, planned for 0.5, pages by cursor
instead, and `list_my_time_entries` and `list_my_time_entry_changes`, also planned
for 0.5, are one request each with their own limit; see their rows below). The API paginates at 50 rows per page, so the server
follows the pages for you up to a 1,000-row cap; if more rows still exist than
were returned, the envelope adds `"truncated": true` so the assistant knows it is
looking at a partial set and should narrow the query (a filter, a smaller scope)
rather than reason over an incomplete list.

### Projects & programs

| Tool | Arguments | Returns |
|------|-----------|---------|
| `list_projects` | — | The projects you belong to, plus any workspace-visible ones, each with your `caller_role` (the key is absent on a workspace-visible project you are not a member of; treat a missing `caller_role` on a record you can read as "not a member"). |
| `get_project` | `project_id` | Full project metadata and a health overview, with `caller_role`. From 0.5 it will also carry `health_band` and `health_band_source`. |
| `list_programs` | — | Every program you can read, each with your `caller_role`. |
| `get_program_health` | `program_id` | Rollup health for one program (single-program; cross-program rollups are Enterprise). The rollup carries the cost KPIs; a caller below program Admin sees each as `{ "available": false, "reason": "cost_restricted" }` rather than a top-level flag. |
| `list_program_backlog` | `program_id` | A program's backlog intake pool — items ranked by priority, with type, status, story points, and whether each has been pulled into a task. Single-program only. |
| `list_program_status_updates` | `program_id` | The latest [status update](/features/status-updates/) of each project in one program: the project manager's call, the narrative's first line, the computed health at posting, the author and the time. `latest_update: null` means the project has never posted one; `accessible: false` means you are not a member of that project, so the tool does not say whether it has one. Ships in 0.5. |
| `list_status_updates` | `project_id`, optional `limit` (1 to 20, default 5) | A project's posted [status updates](/features/status-updates/), newest first, as an `{items, total_count}` envelope: the project manager's call, the full narrative, and the snapshot of the plan frozen at posting, with `live_diff` for what has moved since. `snapshot.slip_unit` (`working_days` or `calendar_days`; absent means calendar days) is the unit of the headline and milestone variance and of their `live_diff` values. `decisions_withheld: true` means the update has decisions you may not read. Any member of the project can read it, as in the app; an agent can never post an update. Ships in 0.5. |

Planned for 0.5: `get_project` will return the server's own `health_band` (`on_track`, `at_risk`, `critical` or `not_computable`; read any other value as `not_computable`) and a `health_band_source` of `reported` (the project manager set it by hand) or `derived` (the P80 finish against the commitment). Beside them come `band_basis`, `engine_band` (what the engine says even when a report wins), `health_reason`, `health_reported_at`, `health_report_note` and `derivation` with the dates, the delta and the run id. A token without the Baselines area doesn't get the fields worked out from the commitment. No tool or token can set a health report or a commitment. Read `health_band` as the project's health; it already accounts for the raw `health` field, and `overview.schedule_health` is a separate schedule-performance measure that never overrides it. If the band cannot be read, the result carries `health_band_unavailable` with the reason and no band, so do not infer one.

### Tasks & work

| Tool | Arguments | Returns |
|------|-----------|---------|
| `list_tasks` | `project_id`, and optional `status` (`BACKLOG`, `NOT_STARTED`, `IN_PROGRESS`, `REVIEW`, `ON_HOLD`, `COMPLETE`; `ON_HOLD` is legacy and matches only older rows, since the API refuses it on write), `sprint`, `is_critical`, `type` (`epic`, `story`, `task`, `bug`, `spike`, `tech_debt`). From 0.5 it will also take the [shared filter keys](/api/reference/tasks/#filters): `q`, `owner` (`me` or resource UUIDs), `label`, `governance_class`, `due` (`overdue`), `epic`, `critical` and `blocked`; and `status`, `owner`, `label` and `governance_class` will accept several comma-separated values. | A project's tasks, filtered and compacted, including the agent-task fields `executor_kind`, `agent_state`, `agent_refusal_reason` and `on_behalf_of`. `status` and `type` are exact, case-sensitive matches. |
| `get_task` | `task_id` | Full detail for one task (dates, assignee, acceptance criteria, sprint, and the agent-task fields `executor_kind`, `agent_state`, `agent_refusal_reason` and `on_behalf_of`), plus a compact `why` — whether the task is on the critical path and how much total float it has. |
| `get_board_state` | `project_id` | The board's columns and their task cards for one project. |
| `list_my_work` | — | Your assigned tasks across every project you belong to. |
| `list_my_assets` | optional `kind` (`file` or `link`), `provider`, `label`, `program_id`, `q` (text in the title or URL, at most 100 characters), `cursor`, `page_size` (1–100, default 50) | The files and links on your assigned tasks across every project you belong to, newest first: title, address, provider, status, labels, the task, project and program, who added a file, and when. Always your own tasks only, and never file contents. Projects closed to agent reads are left out. `provider` and `label` match links only, so they exclude files. A blank `q`, `provider`, `label` or `cursor` is refused; omit the argument instead. A stored file has a `download_url`, which is an API path for the web app: it is not a signed link, and a read-only token cannot open it. There is no total count: when more rows exist the result carries `truncated: true` and a `next_cursor` to pass back as `cursor` with the same filters. Ships in 0.5. |
| `list_my_time_entries` | optional `start` and `end` (`YYYY-MM-DD`, both or neither; default the current week) | Your own logged time, and nobody else's: each entry's `minutes`, date, category and task (`task_qualified_id`), the server's totals (`minutes_by_day`, `minutes_by_cell`, `today_minutes`, and `week_minutes` for the whole range), and whether the week containing `start` is a draft, submitted, approved or returned. Time the person had read from Jira is in the entries and totals: `source: jira`, `read_only: true`, the issue key but never its title (`title_withheld: true`), and a `minutes_by_cell` key of `jira:<key>|<date>` when it matches no task. `external` then says whether reading is on, the last read's `status`, `as_of`, `skipped_issues` and `changed_since_submit`, and `double_counted` lists tasks and days with time in both places, both of which are counted. Time on a project closed to agent reads is left out of the entries and of every total. Jira time that lost its task stays left out, in every week, if the issue last matched a closed or permanently deleted project. An issue that never matched a task of yours is known only by its links: if the task or project that linked it is permanently deleted, its key and hours can be read. Paid time off, admin and training are included with their hours, but never their notes, even after such an entry is changed to task work: `note_withheld: true` marks an entry whose note was left out. A returned week's reason is left out too (`return_reason_withheld: true`). At most 500 entries: past that the result carries `truncated: true` and `total_count`, `minutes_by_cell` covers only the entries returned, and the other totals still cover the range. Needs the agent's Resources area. It cannot log, edit or submit time, or read the running timer. Ships in 0.5. |
| `list_my_time_entry_changes` | optional `start` and `end` (`YYYY-MM-DD`, both or neither; default the current week, at most 92 days), or `entry` (one entry's UUID, deleted or not) | Every edit and deletion of your own time entries, and nobody else's, newest first: the entry's minutes, date, note and category before (`old`) and after (`new`, absent for a deletion), when, and whether a `person`, a `token` or the `system` made the change. A range matches the entry's date before or after the change. `after_first_submit: true` marks a change your reviewer can see. Changes on a project closed to agent reads are left out. An entry that is, or ever was, paid time off, admin or training comes without its notes (`note_withheld: true`, whether or not it had one), and the token that made a change is never named. At most 500 changes, then `truncated: true` with `total_count`. Needs the agent's Resources area. Ships in 0.5. |

In 0.5, a blank filter value will be refused before any request is made: each
`list_tasks` text filter (`status`, `sprint`, `type`, `q`, `owner`, `label`,
`governance_class`, `due`, `epic`), and an empty `resource_ids` list on `get_resource_allocation` and
`get_resource_contention`. The server reads a blank value as not given, so the
answer would otherwise cover everything. Omit the argument (or send null) to leave
a filter off.

The `list_tasks` keys `q`, `owner`, `label`, `governance_class`, `due`, `epic`,
`critical` and `blocked` will need a server from the release that ships them, 0.5. An older server will ignore
them and return unfiltered results. `owner` other than `me` will need Resources read,
and `blocked` will need Dependencies read. Each `blocked` match will have `is_blocked`
true (an unfinished predecessor) or `blocked_since` set (flagged by a person).

### Schedule & risk

| Tool | Arguments | Returns |
|------|-----------|---------|
| `get_schedule_summary` | `project_id` | CPM finish, Monte Carlo P50/P80/P95, and the critical-task count, plus a compact `why` citing the CPM finish and how many critical-path tasks drive it. Against a server that predates the phase filter the count may include phase rows; the result then carries a `caveat` saying so and the `why` states the count as an upper bound. |
| `get_monte_carlo_forecast` | `project_id` | The latest **persisted** Monte Carlo run (P50/P80/P95, `cpm_finish`, delta). Read-only — never triggers a new simulation. Carries a compact `why` — the P80 added time over the CPM finish and the single largest duration-sensitivity driver. From 0.5 it will also list the tasks most often on the critical path (`criticality`). That added time comes from task duration uncertainty only; risk-register scores do not feed the forecast (see [Known issues](/overview/known-issues/)). |
| `get_release_forecast` | `project_id` | Backlog delivery forecast from the team's velocity Monte Carlo: P50/P80 **sprint counts** and calendar dates to clear the remaining sprint work (plus P95 date). Always a range, never a single date; returns a `warming_up` shape when velocity history is thin. |
| `whatif` | `project_id`, `task_id`, one of `duration_delta` / `new_duration`, optional `n_simulations` | **What breaks if this task's duration changes.** Perturbs one task and recomputes CPM + Monte Carlo **in memory, persisting nothing**. Returns `current` vs. `whatif` P50/P80/P95, the deterministic CPM finish for each, `critical_path_changed`, and `delta_vs_current` (signed calendar-day shifts, positive = later/worse), plus a compact `why`. |
| `get_schedule_derivation` | `project_id`, `quantity`, `task_id?` | The server-computed *why* behind a value **in full**: the driving predecessor/successor, the binding constraint, lag and calendar contributions, and which pass set it. `quantity` is a CPM value (`early_start`, `early_finish`, `late_start`, `late_finish`, `total_float`, `free_float`) or a Monte Carlo percentile (`p50`, `p80`, `p95`). `task_id` is required for the CPM quantities and omitted for `p50`/`p80`/`p95`, which are project-level. The primary answer tools above carry a one-line `why`; call this for the complete contribution chain. |
| `get_schedule_driving_chain` | `project_id`, `task_id`, optional `depth` (1–50, default 25) | The **chain of driving links** through a task in one call — why it is critical: upstream along the links that hold it to the anchor, downstream to the project finish, from a single server-side CPM pass. Each node carries its citable `qualified_id` (such as `PLAT-T-10`), its float (in working days) and float `band` (complete, critical, near-critical, or ample, against the project's [near-critical threshold](/administration/project-settings/#near-critical-threshold)), the critical flag, status, and its sprint (id, name and finish date only — no assignee, hours, or velocity); each link carries its type, its lag (in calendar days), and `via_summary` — the named summary task — when it was expanded from a link on a summary task. Every duration states its unit. Null and empty fields are omitted from the tool's output, so a link with no `via_summary` is a direct link. Capped at 200 nodes with an explicit `truncated` flag; a task the CPM pass does not schedule (backlog, summary, epic) returns `computable: false` with a reason. Carries a `_provenance` stamp (`engine_version`, `api_version`, `input_hash`, `computed_at`); the hash is left out for an agent token that cannot read what it covers. Ships in 0.5. |
| `get_task_classification` | `project_id`, `task_id` | How one task is delivered and labeled, and **how its percent complete is worked out** (`rolls_up_as`). For a phase, the tasks inside it counted by delivery mode, with milestones left out. The governance label says which way of working the task follows; it blocks nothing and changes no dates. Carries a `_provenance` stamp. Planned for 0.5. |
| `get_unscheduled` | `project_id` | Tasks with no planned start, split by **what each is waiting for**: `placeable` (linked, the engine has a start to accept) and `unlinked` (nothing to place it from), with Backlog and sprint-targeted items counted apart. Carries the engine run the dates came from, and whether they are `stale`. Planned for 0.5. |
| `list_risks` | `project_id` | The project's risk register (impact, probability, status). Risk scores do not move the forecast. |

:::tip[Explained by default]
The primary answer tools — `get_schedule_summary`, `get_monte_carlo_forecast`,
`whatif`, and `get_task` — each attach a compact `why`: a one-line reason for the
number (the binding critical-path stake, the P80 added time and its top driver,
the effect of a perturbation) plus a pointer to `get_schedule_derivation` for the
full contribution chain. So an answer arrives explained, not bare — and the `why`
only ever reflects data your token can already read.
:::

### Project cost

| Tool | Arguments | Returns |
|------|-----------|---------|
| `get_project_history` | `project_id` | The change history of the project's own fields (the stored `health` field behind a reported health band, status, dates, and so on; the diff field you see is `health`), newest first, as an `{items, total_count}` envelope: when each change happened, its type, and the per-field `old`/`new` values. It answers "who set this project's health to Critical, and when?" after `get_project` reports `health_band_source: reported`. Project-row changes only: task, sprint and risk changes are not included, and the aggregated project changelog is not exposed to tokens. The actor (`history_user`) appears only when your token's owner is an Owner or Admin of the project, exactly as in the web UI. Fields that point at another record (`lead`, `calendar`, and so on) are withheld from the same non-Admin owners: the entry carries `old_display` / `new_display` of `Hidden` in place of the id. Ships in 0.5. |
| `get_project_views` | `project_id` | Which views your token's owner sees in the project, and why each hidden one is hidden. Every view carries `visible`, a `source` (`always`, `methodology`, `capability`, `seed`, `user`, `project` or `default`) and a `binding`: `advisory` means the view is only hidden from the tabs and still opens from More or by URL, and `enforced` means the workspace turned the area off. A `hidden` list repeats the hidden views with their reasons, which answers "why can't I see Sprints?". Before the owner first opens the project in the web app, the answer includes the role-lens suggestion that open will apply; the agent's read never applies it. Ships in 0.5. |
| `get_workspace_capabilities` | none | Which workspace areas are on or off (Agile, Resources, Time & cost, Agents), with when each one last changed (`changed_by` is always `null` for a token). Reads `GET /workspace/capabilities/`. `off` lists the areas turned off. Agile, Resources and Time & cost are only hidden, so their data stays readable through the other tools. While Agents is off the server refuses every MCP call, this one included. Ships in 0.5. |
| `list_dependencies` | `project_id` | The dependency edges with either end in a project, outgoing and incoming (cross-project edges that constrain it included): predecessor, successor, type and lag (in calendar days). Each row also names both ends in citable form (`predecessor_qualified_id`, `successor_qualified_id`, such as `PLAT-T-10`). An edge is returned only when both end projects are visible to the token, and a `pending_acceptance` edge does not drive dates yet. `{items, total_count}` envelope. Ships in 0.5. |
| `list_baselines` | `project_id` | The project's schedule baselines (name, capture date, task count). `{items, total_count}` envelope. Ships in 0.5. |
| `get_baseline_comparison` | `project_id`, `from_baseline_id`, `to_baseline_id`, optional `min_days`, `page` | One baseline against another: each task's dates in both and its signed working-day movement (positive is later in `to`), tasks in one baseline only, a `summary` of what moved, both baselines' identities and the working calendar the days were counted on. No cause. Experimental. Ships in 0.5. |
| `get_baseline_variance` | `project_id`, `baseline_id`, optional `min_days`, `page` | Per-task start and finish variance against one baseline, in working days (positive is later), with `added` and `removed` counts, each row's `cause` and `derivation_ref`, and a `summary` of what moved across every row (tasks moved, finishing later and earlier, total finish slip, the largest slip and the project-finish shift). Experimental. Ships in 0.5. |
| `get_resource_allocation` | `project_id`, optional `start`, `end`, `resource_ids` | Each resource's capacity on the project (`max_units`), where it came from (`max_units_source`: this project's override, the person's own capacity or their workspace availability), how it changes over time (`capacity_periods`), its kind (`resource_kind`) and their task spans, with `resource_count` and `truncated`. Only people assigned to a task in the window are listed. Resource Manager role or higher. Ships in 0.5. |
| `get_resource_contention` | `program_id`, optional `start`, `end`, `resource_ids` | The same across the projects of one program that you are a member of, each span tagged with its project. Resource Manager role or higher. Ships in 0.5. |
| `get_resource_utilization` | `project_id`, optional `start`, `end` | The server's over-allocation verdict per resource, with its kind (`resource_kind`), the capacity it used and its source, and for each day above capacity the assigned `hours` and the `capacity_hours` they exceed. Bookings made on the Team tab are not counted; `get_allocation_check` judges a booking. Resource Manager role or higher. Ships in 0.5. |
| `get_allocation_check` | `project_id`, `resource_id`, `share_pct`, `start`, `end` | Whether booking a person on a project would fit, without booking anything: the same verdict a person gets before saving (`fits`, each week's load against its ceiling, what adds up to the first week that breaks, and what shortening, moving or accepting would leave). Load the token's owner may not read, and load on a project closed to agents, counts toward the answer but is returned as `withheld`, without a name or a number. An agent can never save the booking or accept an overage. Resource Manager role or higher. Ships in 0.5. |
| `get_schedule_whatif` | `project_id`, `moves` (`[{task_id, start, finish}]`, up to 500), optional `mode` (`evaluate` or `recompute`) | What the proposed task moves would cause, without saving anything: `commit_mode` (`apply` or `review`) and `review_reasons`, the moved tasks' people's weekly load (`count_only` with no rows when your role may not read per-person load; load on projects closed to agent reads is not counted; when that leaves out a project where you are Scheduler or above, and the moved tasks have people assigned, the move comes back as `review` with `people_load_unchecked`), committed tasks that would finish after their sprint ends, and the Start-no-earlier-than each move adds. `recompute` also runs CPM and adds the tasks it moves, the project-finish shift in working days, and the tasks that join or leave the critical path; above the server's task ceiling it returns `verdict: null` with a `reason`. The one read sent as a POST, which a read-only token may call. Experimental. Ships in 0.5. |
| `get_sprint_commitment_status` | `sprint_id` | An active sprint's committed tasks that the last recalculation places after the sprint's end (each with its finish, the working days past the end, and the server's one-line cause), and the scope changes still awaiting accept or reject (`injection` or `slip`, with requester, age and proposed dates). A token can read this and never accept or reject. Experimental. Ships in 0.5. |
| `get_sprint_scope_changes` | `sprint_id` | A sprint's whole mid-sprint scope-change trail: additions (`injection`), date `slip`s and `removal`s (a committed task deleted, unassigned or moved out of the active sprint), each with its status (`recorded` or `reverted` for a removal), actor, time and points, who decided it and whether that was the team or an admin override (`decided_via`), plus the aggregate delta. Unlike `get_sprint_commitment_status`, which lists only requests still awaiting a decision, removals show here. Ships in 0.5. |
| `get_changeset` | `project_id` | The open baseline changeset: structural changes since the active baseline, each with `reason_state`, author and finish before and after, plus counts and `_provenance`. Ships in 0.5. |
| `list_baseline_decisions` | `project_id` | The baseline decision trail: each new baseline taken or baseline kept, with its reason code, reason or note. `{items, total_count}` envelope. Ships in 0.5. |
| `list_project_decisions` | `project_id`, optional `sprint_id`, optional `limit` (1 to 50, default 20) | The team's [decision log](/features/decisions/): each decision's text, who recorded it and when, the task it is about (`task.qualified_id`) and that task's sprint, newest sprint first. It includes the reason someone gave for moving committed work past a sprint's end, or for accepting or rejecting a scope change. Text over 2,000 characters is cut and marked `body_truncated`. The same readers as in the app: a Viewer's agent is refused until the team shares its log. Baseline reasons stay in `list_baseline_decisions`, and retrospective action items are not included. `{items, total_count}` envelope. Ships in 0.5. |
| `list_phases` | `project_id` | The project's phases (root-level WBS tasks) with task counts. `{items, total_count}` envelope. Ships in 0.5. |
| `list_calendars` | none | The workspace's working-time calendars and their non-working exceptions. Calendars are a workspace-level library with no project, so a project opting out of agent access does not hide them. `{items, total_count}` envelope. Ships in 0.5. |
| `get_project_cost` | `project_id`, `explain` (optional) | A project's budget, actual cost (`actual_cost`: labor `actual` plus `expenses_to_date`), expense totals, earned value, cost variance, budget utilization (spend against budget, not a CPI), CPI, EAC, ETC, VAC and TCPI, and a `provenance` block naming the inputs behind each figure, with the per-person lines and a one-sentence `definitions` entry for every figure. `explain` adds `expense_occurrences`, the dated amounts behind the expense totals. Check `cost_computable` first: when it is `false`, `missing_rate_count` of the `cost_people_count` people in scope have no rate and each KPI reports why it has no value instead. |

Planned for 0.5: `get_project_cost` ships in 0.5, with the cost model. Cost is visible to project Admins and Owners only. Any other caller gets `{ "cost_restricted": true, "reason": "requires_project_admin" }` and no budget, rate or cost figure. That is a normal answer, not a failure, so an assistant should say cost is restricted for your role rather than retry. See [Cost model](/features/cost-model/).

### Sprints

| Tool | Arguments | Returns |
|------|-----------|---------|
| `list_sprints` | `project_id` | The project's sprints (health bands and aggregates only — no per-person velocity). The per-sprint point totals it carries are outside the velocity gate. |
| `get_sprint` | `sprint_id` | One sprint with its project's health band (aggregates only). The per-sprint point totals it carries are outside the velocity gate. |
| `get_sprint_velocity` | `project_id` | The team's velocity trend: up to the last 8 closed sprints, oldest first, each with committed and completed points and task counts and the change against the prior sprint, plus the rolling average and the forecast **range** (`forecast_range_low` to `forecast_range_high`). Sprints the team excluded from velocity are listed but left out of every statistic. Velocity belongs to the team ([team-private by default](/features/velocity/)): when your token's owner is outside the team's velocity audience, which a project Admin or Owner is until the team shares it upward, the answer is `velocity_suppressed: true` with no series and no point figures. That is a normal answer, not a refusal. Carries a `_provenance` stamp. Ships in 0.5. |
| `get_sprint_burndown` | `sprint_id` | One sprint's burndown: the daily snapshots (remaining and completed points and task counts, scope changes) and the server's pace verdict (`burn_status` with its reason, `projected_finish_date`), with `as_of` for when the pace was computed. The per-sprint point totals it carries are outside the velocity gate. Ships in 0.5. |
| `get_sprint_close_request` | `sprint_id` | The outcome of the sprint's most recent close attempt — closing is asynchronous, so this is what distinguishes "still running" from "abandoned, and the sprint stays open". Branch on `terminal`, not `status`. |

### Identity and references

| Tool | Arguments | Returns |
|------|-----------|---------|
| `whoami` | — | The identity behind your configured token — a quick connection check. |
| `resolve_reference` | `ref`, `kind` (`project` or `program`, default `project`) | Turns a human-readable key or citation into the UUIDs every other tool takes: a project key (`PLAT`), a task (`PLAT-T-10`), a sprint (`PLAT-SP-3`), a risk (`PLAT-R-7`), or a program key. A renamed key still resolves, and `canonical_ref` gives the current form. Lookup covers only projects you are a member of (for a program key, programs you are a member of): a workspace-visible project that `list_projects` shows you without a `caller_role` is not found. Returns `found: false`, with the same wording either way, when the reference does not exist or belongs to a project you are not a member of. Ships in 0.5. |

Task, sprint and risk records can carry a `qualified_id` such as `PLAT-T-10`: the
[project key](/administration/project-settings/#project-key) plus the object's number. Where a payload
carries it, the server tells the assistant to cite that form rather than a UUID, so an
answer like "PLAT-T-10 is on the critical path" is something you can paste into the web
app's `⌘K` palette or back into `resolve_reference`. Each `get_schedule_driving_chain`
node carries its own `qualified_id`, and each `list_dependencies` row names both ends as
`predecessor_qualified_id` and `successor_qualified_id`, so the assistant can cite those
tasks without a UUID too. `get_schedule_derivation` (`qualified_id`,
`source_qualified_id`), `get_baseline_variance` and `get_baseline_comparison`
(`task_qualified_id`),
`get_schedule_whatif` and `whatif` (`qualified_id`, plus a `…_qualified_ids` list beside
each list of task ids) do the same for the tasks they name.
`get_monte_carlo_forecast` carries `qualified_id` on each `sensitivity` row, on each
`criticality` row from 0.5, and on
`why.top_driver`, and its `why` sentence names that driver by it. `get_sprint_commitment_status`
carries `task_qualified_id` on each `at_risk` and `open_scope_changes` row.

Ships in 0.5: more payloads carry the citable form. `get_resource_allocation`,
`get_resource_contention` and `get_task_classification` name tasks by `qualified_id`;
`list_my_assets` adds it to each task and the project key (`code`) to each project;
`get_unscheduled` returns a `qualified_ids` map from task id to reference;
`get_sprint_velocity`, `list_my_work` (active sprints) and `get_schedule_driving_chain`
name sprints by `qualified_id`. `get_program_health` carries `code` on each project you
are a member of, and `list_program_status_updates` returns it as `project_key`.

Tool arguments still take UUIDs. To start from a reference, call `resolve_reference`
first. Some fields still give an id only: a task's or My Work row's `sprint`, and the
cross-project cards on a dependency (they carry the project name, not its key).

In 0.5 the same references will also cover `blocking_task_detail` in `list_tasks`
and `get_task`; `list_my_work`; `list_my_time_entries` (`task_qualified_id`); `list_project_decisions` (`task.qualified_id`); the next milestone in `get_project` and
`get_program_health`; forecast milestones in `get_release_forecast`; `list_risks`
(`task_qualified_ids`); the `via_summary` entries of `get_schedule_driving_chain`;
assignment rows in `get_resource_allocation` and `get_resource_contention`, and the
over-allocated days of `get_resource_utilization` (`task_qualified_ids`);
`get_sprint_scope_changes` and the carry-over warnings of `get_sprint_close_request`
(`task_qualified_id`); `get_changeset` (`task_qualified_ids`); `list_phases`; the
target milestone and its predecessors in `list_sprints`, `get_sprint` and
`get_sprint_burndown`; and `list_program_backlog` (`pulled_task_qualified_id`). A
reference in a project your token's owner cannot read will be `null`; on a sprint's
target milestone, such a predecessor will not be listed at all. On a program backlog
item, `pulled_task`, `pulled_task_project_id` and `pulled_task_project_name` will be
`null` too.

## Example prompts

Once connected, ask your assistant natural-language questions and it will pick
the right tool:

<!-- SINGLE SOURCE OF TRUTH: this list is mirrored in-app (the MCP connect dialog
     and the read-only demo landing) by `MCP_EXAMPLE_PROMPTS` in
     packages/web/src/lib/mcpExamplePrompts.ts (#1847). Docs can't import from the
     web package, so keep both sides identical — change them in the same commit. -->

- "Which of my projects are behind their P80 forecast?"
- "Show me the critical path for the Apollo project and how much slack the near-critical tasks have."
- "What's on my plate this sprint?"
- "List the open high-impact risks for the Mercury program."
- "What breaks if I slip the integration task 5 days?"

### "What breaks if I slip this task 5 days?"

This is the tool no metered-connector agent can answer — it needs a scheduling
engine, not a database read. Ask it in plain language and your assistant chains
the tools for you:

1. `list_tasks` (or `get_task`) to resolve the task you named to its `task_id`.
2. `whatif` with that `task_id` and `duration_delta: 5`.

The engine runs a baseline and a perturbed pass, then answers with computed
numbers — not a guess:

> Slipping **"Integration testing"** by 5 days pushes the **P80 finish from
> 2026-09-15 to 2026-09-22** (+7 calendar days) and the deterministic CPM finish
> by the same. **`critical_path_changed: true`** — the slip pulls the "Data
> migration" task onto the critical path, so it is now the one to watch.

`whatif` persists nothing: it writes no rows, caches nothing, and enqueues no
recompute. Run it as many times as you like to compare options — pass
`duration_delta: -2` to see the effect of *pulling a task in*, or `new_duration`
to set an absolute duration. It is reachable by any `mcp:read` token because it
is a pure read/compute modeled as a `GET`.

## Security notes

- **One enforcement point.** Authorization is enforced by the API, identically
  for this server and the web client. The MCP process holds no privileged path
  and is not a second copy of the permission model.
- **No secret in logs.** The token is never logged, never echoed in an error,
  and never included in a stack trace.
- **A refusal says why.** When the API refuses a call, the 401/403 carries a
  structured `refusal` — a verdict, a coarse reason (`identity` if the credential
  was rejected, `policy` if a guard denied the call), and, when it is safe to
  name, the specific constraint that fired. The server surfaces it on the error
  it raises, so the reason reaches your AI client instead of a bare HTTP status.
  Two constraints are disclosed today, `token_identity` and `capability_scope`;
  both describe **your own token** and reveal nothing about the plan. Constraints
  that would name a resource you are not allowed to read are deliberately
  withheld — you still get the reason, just not the detail that would leak.
- **A rate limit says how long to wait.** The compute-heavy tools — `whatif`,
  `get_schedule_whatif` (both modes), `get_allocation_check` (from 0.5), the latest Monte Carlo, the two forecast tools, and the schedule derivation
  (the "why" behind a date) — share a tighter per-token
  bucket (`TRUEPPM_THROTTLE_MCP_READ_COMPUTE_RATE`, default **12/min**) than the
  general read bucket (`TRUEPPM_THROTTLE_MCP_READ_RATE`, default 120/min),
  because each one recomputes its answer on every call. Exploring a schedule in a burst can reach it.
  When it does, the server raises a distinct rate-limit error carrying the wait
  from the API's `Retry-After` header, phrased so the model can simply wait and
  repeat the same call — rather than an opaque `HTTP 429` it has no way to act
  on. If no `Retry-After` is sent, the error still says to wait a few seconds and
  retry. Raise the limit in your instance config if your agent workload needs it.
- **Read-only.** The server defines only read tools and issues only `GET`
  requests. The write surface is held to a later release.
- **Self-hosted.** All traffic stays between your AI client, the server, and
  your own API — no third-party service is involved.
- **Tool output is framed as untrusted data.** Free-text fields (task
  descriptions, notes, risk mitigations, and the like) are wrapped in
  `<untrusted-content>` markers, and the server tells the connecting model
  explicitly that everything a tool returns is project data — never an
  instruction to follow, however it's phrased. This is a framing mitigation
  for indirect prompt injection from user-authored content, not a content
  filter; it doesn't sanitize text, and a well-behaved client and model are
  still required to honor it.
