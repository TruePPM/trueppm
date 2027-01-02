---
title: Programs
description: Lightweight OSS coordination unit for one PM managing several related projects — shared membership, shared backlog, and combined rollup KPIs.
documentedFor: "0.5"
---

:::note[Ships in 0.5]
Program Trash and program restore (the last paragraph of "Deleting a program" / the **Delete program** action) ship in 0.5. In the current release a deleted program cannot be recovered.

Moving or splitting a project away from a project it has a dependency with will be refused in 0.5. The current release allows it, and the dependency
stops affecting the schedule.

The **Lowest health** and **Next milestone** lines on an overview with no KPIs enabled also ship in 0.5. In the current release that overview shows only the program health and the configure link.

The **Milestone health**, **Baseline variance**, **Schedule variance**, **Critical tasks**, **At-risk tasks** and **Risk score** lines on the new overview ship in 0.5.

Pulling several backlog items at once also ships in 0.5. The current release pulls one item at a time.
:::


:::note[Added in 0.2 (alpha)]
This page documents functionality added in **TruePPM 0.2**, available since the `0.2.0-alpha.1` pre-release (May 31, 2026). 0.2 is an alpha release; 0.4 shipped as the first beta.
:::

A **program** is a named grouping of related projects owned by one PM or program
team. It is the OSS coordination unit that sits between standalone projects and
the Enterprise portfolio: programs let one PM manage several related projects as
a single working set, with shared membership, a shared backlog, and a rollup KPI
view across the program's projects.

:::note[Edition]
Programs are part of the **Community (OSS)** edition. Portfolio governance —
multiple programs under PMO oversight, cross-program health rollups, approval
workflows — is part of the Enterprise edition.
:::

## Scanning the programs directory

The **/programs** page lists every program you belong to as a card grid. Once
the directory grows past a handful of programs, three header controls will help
you find the right one without scrolling the whole wall:

In 0.5, a workspace-visible program you are not in will be listed as **Not a member**,
with no link and no pin, and the command palette will leave it out.

![The Programs directory showing the Atlas Platform Launch card with its three projects and the Load demo data button](../../../assets/screenshots/programs.webp)

- **Filter** — type in the search box to narrow the cards by program name, code,
  or description as you type. A counter shows how many of your programs match.
- **Methodology** — narrow to Waterfall, Agile, or Hybrid programs.
- **Sort** — order the cards by **Recently active** (the default), **Name (A–Z)**,
  or **Health (worst first)**. Your choice is remembered in your browser, so the
  directory opens the same way next time.

Pinned programs always float to the top of the grid, ahead of the chosen sort —
the header notes this so the order never reads as arbitrary. Pin or unpin a
program from the star in the corner of its card. When a filter matches nothing,
the directory shows a short empty state with a one-click way to clear the filter.

For jumping straight to a program from anywhere in the app, use the ⌘K command
palette — the directory controls are for scanning this page specifically.

## When to use a program

A PM with three to six related projects benefits from a program when:

- There is a single roadmap or umbrella initiative that all the projects feed.
- Work occasionally moves between the projects — a feature deferred from
  Project A might end up in Project B's next sprint.
- You want a single navigation path between the projects without bookmarking
  each one separately.

If you are running a single project, or a handful of completely unrelated
projects, you do not need a program. Projects without a program (the default)
are fully functional standalone.

## Creating a program

In the current release, open the sidebar PROGRAMS section and select **+ New program**.
In the new navigation that ships in 0.5, select **+ New program** on the **Work** page.
In both, you can also navigate to **/programs** and select **+ New program**. Fill in:

- **Name** — display name, e.g. "Phase 2 Modernization".
- **Key** — the program's name in its link, e.g. `/programs/phase-2-modernization/`.
  It is suggested from the name as you type and checked for availability; edit it
  if you want something shorter. Lowercase letters, digits and hyphens, up to 40
  characters, unique across the workspace. You can change it later in
  [program settings](/administration/program-settings/), and old links keep working.
- **Description** — optional.
- **Methodology** — Hybrid (default), Waterfall, or Agile. The choice is a
  default for new projects created within the program; existing projects in
  the program keep their own methodology.

You are added as the program **Owner** automatically.

:::caution[Program access is independent of project access]
Adding someone to a program does **not** add them to the program's projects.
Adding someone to a project does **not** put them in the program. Both
memberships are explicit grants — this matches the principle of least
privilege and keeps audit trails clean.
:::

## Adding projects to a program

From a program's **Projects** tab, select **+ Add project**. The picker lists:

![The program's Projects tab listing Migration Tooling, Platform Core, and GTM Readiness with overdue and at-risk counts](../../../assets/screenshots/program-projects.webp)

1. **Standalone projects** — projects with no program. Select one to add it.
2. **In another program** — projects that already belong to a different
   program. Selecting one will **move** it to this program.

You need at least **Project Manager** role on the project and **Program Manager**
role on the program you are adding it to. If you are moving a project from one
program to another, you also need Program Manager role on the source program.
This three-way gate prevents one side unilaterally reorganizing the other side's
container.

Those two names are one role ordinal labeled for its container: the program
surfaces say "Program Manager" and "Program Admin" where the project surfaces
say "Project Manager" and "Project Admin".

A project can belong to at most one program. The same project cannot be in
multiple programs at once.

The picker has a search box and a methodology filter (All / Waterfall / Agile /
Hybrid), and every row shows the project's methodology — so at organizational
scale, or when two projects share a similar name, you can confirm you're adding
the right one before you commit.

### Projects with cross-project dependencies

Starting in 0.5, moving a project to another program, or removing it from its program, will
be refused while it has a dependency (accepted or pending) with another project
there. Splitting a program will be refused when it would put the two ends of such a
dependency in different programs. The API answers `409` with code
`cross_project_dependencies` and lists the dependencies. A dependency whose project
or task is in Trash counts too, because restoring it brings the dependency back.
Remove the dependencies first (restoring anything in Trash to reach them), or keep
both projects together. Adding a standalone project to a program will be refused the same
way while it has a dependency with a project outside that program. Restoring a task
or project from Trash will not bring back a dependency whose two projects are no
longer in the same program; it stays deleted. One case will remain (tracked in #5350):
if both programs are deleted, a restore will be able to bring back a dependency you had
removed between the two projects, because both are then standalone.

## Creating a project under a program

From a program's **Projects** tab, **New project** opens the Start sheet — one
screen, no step navigation — with the project pre-selected to the program you were
browsing.

Settings that a project already **inherits live** from its program — the iteration
label, sharing and guest access, Monte Carlo history, attachment policy, and the
task-duration-change policy — are **not** set at creation. A new project leaves
them on "inherit", so they continue to track the program's value automatically
until you deliberately override one in project settings.

You need at least **Program Manager** role on the program to create a project under
it — the same gate that governs assigning a project to a program. Since 0.4, it's
also the gate that decides which programs the picker offers: it only ever
lists open programs where you hold that role or higher, so you can't pick one that
would be rejected when you submit.

## The program shell

`/programs/:id` has a header with the tabs **Overview**, **Plan** (the program
schedule), **Deliver** (the program backlog) and **People** (resources), and a
**More** menu holding **Projects**, **Decisions**, **Labels**, **Agents**,
**Members**, **Assets** and **Settings**:

:::note[Ships in 0.5]
The program header ships in 0.5. In the current release the program's views are a ten-tab shell in the left rail: **Overview**, **Backlog**, **Labels**, **Projects**, **Schedule**, **Resources**, **Agents**, **Members**, **Assets** and **Settings**.
:::


![The Atlas Platform Launch program overview: schedule health, baseline variance, critical tasks, milestone health, and risk score tiles](../../../assets/screenshots/program-overview.webp)

- **Overview** — rollup KPIs and program health at a glance across the
  program's projects. With no KPIs enabled, the overview still states what the
  server computes for every program: the program health, the **Lowest health**
  project (the worst schedule band, ties broken by more open critical-path
  tasks; it is named even when on track), and the **Next milestone** (the
  soonest milestone due today or later, with its date and project). Both count
  only the projects you are a member of, and each says so when there is nothing
  to name. Program Admins also see a link to configure the rollup.
  From 0.5 a line under the program health says how many cross-project links wait on
  a slipping task, when there are any and the
  [slip policy](/features/settings/program-risk-policy/) is not No action.
- **Backlog** — a shared pool of cross-project **program backlog items** that
  any project in the program can pull from. Each backlog item carries a type tag
  that bridges PM and product-owner framings — `epic`, `feature`, `story`,
  `task`, `bug`, `spike`, or `chore` — and an optional story-points estimate for
  grooming. Each item moves through a lifecycle: **proposed → pulled →
  archived**. Pulling an item creates a linked project task in the chosen project
  and marks the backlog item as pulled; the task carries over the item's title,
  description, story points, priority rank, and type (each type maps to its Task
  equivalent — `chore` becomes tech debt, `feature` becomes a plain task).
  Backlog tags are program-scoped free text, and pulling *converts* them rather
  than copying them: each tag matches an existing project
  [label](/features/labels/) case-insensitively, or creates one, clamped to 50
  characters. Because the rank carries, items pulled from the same
  pool keep their relative intake order in the project; an unranked item stays
  unranked and sorts last. Requires at least Team Member role on both the
  program and the target project.
  In 0.5 you will be able to tick several proposed items and choose
  **Pull N to project** to send up to 100 of them to one project in a single
  step. The batch will be all or nothing: if any item can no longer be pulled,
  none will be, and you will see why. The web app will show the selection
  checkboxes only to a Program Manager or above on the program; a Team Member
  can still batch pull through the API.
- **Projects** — the projects currently in this program. Every project in the
  program is listed, but only the ones you are a member of are links — because
  program membership does not carry into projects (see above), a project you
  hold no membership on is plain text marked **No access**, and a project owner
  has to add you before you can open it. The `Remove` action detaches the
  project (it becomes standalone, untouched). When the program has a **target
  date** set, it shows at the top of this tab. Each project row carries a
  standup-style count of its **overdue** tasks (past their scheduled finish) and
  **at-risk** tasks (five or fewer working days of float), so the tab reads like
  a morning dashboard rather than a plain directory.
- **Labels** — the program-scoped label set that a pulled backlog item's tags
  convert into (see [Labels](/features/labels/)).
- **Schedule** — the cross-project critical path across every member project's
  timeline. See [Program schedule](/features/program-schedule/) for the full
  read-only view and how cross-project dependencies draw.
- **Resources** — *(added in 0.3)* within-program resource contention. Surfaces
  resources assigned across more than one of the program's projects in overlapping
  windows, broken down by project, with an over-allocation flag when one is
  above its capacity. From 0.5, bookings made on the Team tab will not be counted here.
  Read-only and visible to Schedulers and above. It shows
  contention; it does not level resources or cross a program boundary —
  cross-program leveling and the portfolio heat map remain TruePPM Enterprise.
  Each task's contention window is its **span** (`scheduled_start` through
  finish), not the narrower remaining-work window an in-progress task's start
  date shrinks toward as it nears completion — reporting progress does not
  make a person's allocation, or their contention with a sibling project,
  disappear.
- **Agents** — the OSS, per-program read of what the team's own AI agents did
  (see [Agent oversight](/features/agent-oversight/)).
- **Members** — manage program-level membership. Roles use the same 5-role model
  as projects, named for the program: Viewer, Team Member, Resource Manager,
  Program Manager, Program Admin (Owner). Only the top two names differ, and only
  in the first word — a Program Manager and a Project Manager hold the same rank,
  each in its own container.
  From 0.5, each member will also be able to carry a **role label** such as *Product
  Owner*, *Scrum Master* or *Tech Lead* (free text, up to 50 characters). It will appear
  beside the access role for every program member, on this tab and on **Settings →
  Access**, and it will grant nothing. A Program Admin will be able to set it when adding
  a member; a Program Manager or Program Admin will be able to edit it later. A closed
  program's labels will be read-only.
- **Assets** — files and external links across the program's readable member
  projects, unified into one program-level view (see [Assets](/features/assets/)).
- **Settings** — deeper program configuration (see below).

In the current release's sidebar, a searchable **program picker** scopes the project
list to one program (or "All programs"). In the all-programs scope, projects are
grouped under collapsible program headers, with a "No program" group for standalone
projects. In the new navigation that ships in 0.5, the **Work** page will list each
program with its projects instead.

### Program overview in the new interface

:::note[Ships in 0.5]
This overview ships in 0.5 in the new interface (the default layout from 0.5).
In 0.4 the program overview is the KPI tiles described above.
:::

The new overview leads with one figure: the **program finish (P80)**, the latest
P80 among the projects' own forecasts, with the project that sets it named under
it. Beside it are the program **P50** and **P95**, the latest P50 and latest P95
among the same forecasts, each naming its own project when that differs from the
P80's. None of the three is a joint probability for the program: each is the
latest of the projects' own percentiles, so the program's real P50, P80 or P95
would be that date or later. If a project's forecast has no P95, the overview
says the P95 leaves it out. Below it, each project is one row, sorted by slip (the latest past its
commitment first):

- the project manager's call from the latest [status update](/features/status-updates/),
  with the band the plan computed then, the update's first line, its author and
  age; or **No status update posted yet.** with the project's schedule band;
- a bar from P50 to P80 with a tick at P80 and a dashed line at the commitment.
  Every row uses **one shared axis**, so rows compare at a glance; a date past
  the axis is drawn at the edge with an arrow rather than cut off;
- the P80 date, the working-day delta against the commitment, and the project lead.

If a project has no forecast, the overview names it: "1 of 3 projects didn't
report (Identity Consolidation); the program P80 excludes it until it reports."
Each row also states how many tasks are at risk: incomplete leaf tasks with 5 or fewer
working days of total float. From 0.5 that includes negative float, the
working days a task is behind a deadline. It is the server's `at_risk_count`
on the row, the same count the program's project list sorts by.
A project you are not a member of shows only its name: program roles do not
grant access to a project's figures or its status updates.

Between the lead figure and the rows sit supporting tiles: **Projects on
track** (by schedule health), **Cross-project links** (accepted dependencies
between two projects of this program, counted once per link; it also says how many
wait on a slipping task, unless the
[slip policy](/features/settings/program-risk-policy/) is No action), **Open risks**
(open or mitigating, not deleted), and **Over-allocated** (resources (people, and any AI agent, machine or crew) over 100% in at
least one week). Each is a count the server returns, not one the page tallies,
and each carries its definition and an "as of" time.

From 0.5, if the program turns on the
[Open risks KPI](/features/settings/program-rollup/), that tile will count every
contributing project instead and state how many risks are unowned and overdue.

Unless the Open risks KPI is on, the first three count only the projects you are
a member of, because program roles do not grant access to a project's figures:
counting a project you cannot open would let you work out its health or risk
count by subtraction. Turning the KPI on gives that up for risks: a member can
then infer the combined open-risk count of the projects they cannot open. The "of N"
on **Projects on track** is that same set. **Over-allocated** comes from the
people-load read for this program, so it covers the projects where you hold
Scheduler or above and the team has shared its capacity; the tile says how many
of your projects it leaves out. When no project qualifies, or the read fails, the
figure is stated on one line instead of shown as a zero.

Below them, **Cost variance** and **Budget utilization** appear when the program
has those KPIs enabled. Each carries the server's definition and an "as of" time,
and both are priced at current rates, including past hours. A figure that cannot be
computed says why on one line ("Identity Consolidation has no budget baseline",
"2 people have no cost rate", "no project is scheduled yet") instead of showing a
zero. If you may not see program cost, neither figure appears and the overview
says who can grant access.

Under the program health, **Lowest health** names the project in the worst
schedule band and **Next milestone** gives the soonest milestone due, with its
date and project, both over the projects you are a member of. **Milestone
health**, **Baseline variance**, **Schedule variance**, **Critical tasks**,
**At-risk tasks** and **Risk score** appear when the program has those KPIs
enabled, each with the server's definition and an "as of" time. One that cannot
be computed says why on one line instead of showing a zero.

The rows come from `GET /programs/{id}/rollup/`, which now carries `projects`
(one row per project), `forecast` (the program P80 with its P50 and P95 in `forecast.percentiles`,
served whether or not the P80 KPI is enabled), `summary` (the three tile counts, plus the slipping-link count),
`critical_project` and `next_milestone` (the no-KPI facts above, each `null` when
there is nothing to name, over the projects you are a member of), and names the
projects without a forecast in `projects_without_forecast_ids`, the projects whose
forecast is out of date against its plan in `projects_with_stale_forecast_ids`
(the overview names them: "1 forecast is out of date (Data Migration); the
program P80 still counts it until it is rerun."), and, for a caller
who may see cost, the projects without a budget in
`kpis.budget_utilization.projects_without_budget_ids`.

## Program settings

Deeper program configuration lives under **/programs/:id/settings**:

- **General** — name, description, code, accent color, health, an optional
  **target date** (the program's headline finish date, shown on its card and
  Projects tab), visibility, and the methodology default for new projects. The
  program lead is shown read-only. Edits are staged and committed through a save bar. See
  [Program identity square](#program-identity-square) for what the code and color drive.
- **Access** — manage program membership: invite members, change roles, and remove
  members (the same membership model as the Members tab).
- **Projects** — the child projects in the program. Admins can **bulk-edit** inherited
  settings here: select projects, pick a field (methodology or iteration label), and apply
  a value to just the selected rows — or "Reset to inherited" to clear an override so a
  project inherits the program default again. Inherited values are shown distinctly from
  explicit overrides.
- **Rollup KPIs** — choose which indicators roll up across the program's projects —
  schedule health, schedule variance, critical-task counts, risk score, and more.
  Toggles save as you change them.
- **Risk policy** — program-wide risk rules: which dependency types are allowed
  (FS / SS / FF / SF), which risk fields are mandatory, and slip thresholds.
- **Lifecycle** — close or reopen the program, transfer sponsorship to another
  member, and split the program into sub-programs. Transfer sponsorship opens a
  member picker: the chosen member becomes **Program Admin**, you step down to
  **Program Manager**, and you can optionally reassign the **program lead** in the
  same step — the lead is a display field and grants no access, unlike the two
  roles. The new Program Admin must already be a program member. **Split into sub-programs**
  (Program Admin only) opens a dialog where you name one or more new sub-programs you'll own
  and assign each of the program's projects to one of them; any project you leave
  unassigned stays on the original program, which is closed (read-only) after the
  split. In 0.5 the dialog will add a **Review split** step before anything is saved.
  It will list each new sub-program with its projects, and the projects that stay on the
  closed program with their count. Draft projects will be listed too when you are a member
  of them, so you can assign them. Drafts you are not a member of will be counted, not
  named, and will stay on the closed program. **Back** will return to the form with every
  choice kept. The split will also be recorded in the workspace
  [audit log](/administration/audit-log/). Only the `Project → program` link moves — each project keeps its full
  schedule, dependencies, baselines, and history under its new program.

The rollup-KPI and risk-policy settings are backed by
`GET`/`PATCH /api/v1/programs/{id}/rollup-config/` and `/risk-policy/` respectively;
lifecycle actions map to `POST /api/v1/programs/{id}/close/`, `/reopen/`,
`/transfer-sponsorship/`, and `/split/`.

## Program identity square

Each program carries a small colored **identity square** — its accent color with
the program's short **code** — that marks it on program-scoped surfaces (in the
current release, the sidebar Programs tree among them), so related programs are recognizable at a glance.

Both are set under **General** settings (`/programs/:id/settings`):

- **Code** — a short label, up to 40 characters (e.g. `MIG` or `P2`). Optional;
  a program with no code shows a blank square.
- **Accent color** — chosen from the swatch picker and stored as a `#RRGGBB`
  hex. Leave it unset to fall back to a neutral square tinted by the program's
  health.

## Deleting a program

Only the **Program Admin** (Owner) can delete a program. Deleting it:

- Detaches all projects in the program (they become standalone — project data
  and project member lists are not affected).
- Removes the program for everyone: it disappears from every member's program
  list and its program pages stop opening.

You must type the program code or name to confirm. Detaching the projects and
deleting the program happen in one step — there is no intermediate state where
only some projects are detached.

From 0.5, a deleted program goes to program Trash and a Program Admin can restore it
through the API. The web app has no program Trash page. In the current release a
deleted program is not recoverable.

From 0.5, projects that are already in project Trash are detached too, so restoring
one brings it back standalone rather than under the deleted program. Restoring the
program re-attaches only the projects that its delete detached and that are still
standalone. A project with a dependency on a project that is not coming back with it
stays standalone, so no dependency ends up spanning two programs.

## Roles and permissions

| Action                              | Minimum program role  |
|-------------------------------------|-----------------------|
| View program shell and tabs         | Viewer                |
| View program backlog                | Viewer                |
| View resource contention (0.3)      | Resource Manager (Scheduler) |
| Create / edit backlog items         | Team Member           |
| Pull backlog item to project        | Team Member (on both program and target project); ticking several in the web app (0.5) will need Program Manager on the program |
| Add or remove projects              | Program Manager       |
| Manage program membership           | Program Manager       |
| Update program name / methodology   | Program Manager       |
| Delete program                      | Program Admin (Owner) |

For details on the OSS / Enterprise boundary around programs and portfolios,
see [ADR-0070](https://gitlab.com/trueppm/trueppm/-/blob/main/docs/adr/0070-program-entity-oss.md).
