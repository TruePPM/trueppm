---
title: Project Settings
description: Configure a project's identity, membership, board workflow, notifications, and lifecycle from the project settings pages.
documentedFor: "0.5"
---

Every project has a **Settings** area (under `/projects/:id/settings`) where Admins
configure the project's identity, who can access it, how its board works, and its
lifecycle. This page covers the settings that are available today.

:::note[Edition]
Project settings are part of the **Community (OSS)** edition.
:::

Fields carrying jargon, a policy choice, or an inheritance cascade also carry a
circled **ⓘ** contextual-help affordance that explains the setting and deep-links to
the relevant guide. See [In-product help](/administration/workspace-settings/#in-product-help)
for how it behaves.

## What the Start sheet sets at creation

The **New project** Start sheet — one screen, no step navigation — collects only
what changes what happens next. It opens with the way in: one choice among three
peer ways to start (Template, Blank, or Import). Below that come the project's own
fields — name, [key](#project-key), program, and start date — and the **working calendar** sits in the
pinned footer above the actions, where it stays in view however long the template
list gets. Planning model is derived from the way you choose and shown read-only,
never asked for directly.
See [Creating a project under a program](/features/programs/#creating-a-project-under-a-program)
for the full field list and [Project methodology preset](/features/methodology-preset/)
for how the derived line resolves.

Nothing is created until you press the sheet's commit button — which is what the
footer tells you, naming whichever button is on screen (it reads **Create &
import spreadsheet** on the Import way). The sheet does not create a draft as you
type, so closing it leaves no project behind and no notification, webhook, or
rollup sees anything until you commit. Note that it does not preserve your entries
either: there is no autosave today, so a closed sheet starts fresh.

Everything else on this page — default view, board cadence, visibility, the
[default role for new members](/features/settings/project-members/#default-role-for-new-members),
and the sharing, attachment, and Monte Carlo policies — starts on the program or
workspace default (inherited, not copied) and is set here, in project settings,
immediately after creation. There is no create-time "copy settings from another
project" step: a new project always starts on live inheritance from its program
or workspace, which you can override per setting whenever you choose.

## Settings in the new layout

:::note[Ships in 0.5]
In the [new layout](/features/interface/#the-new-layout-shell-v2), the default from 0.5, settings will keep every page and every setting it has today and change how they look and behave. The scope switch at the top of the settings navigation gains a **Personal** segment beside Workspace, Program and Project. Form rows keep a 240px label column with a hint and cap the control at 420px, and toggles write their state in words ("Enabled"). A **save bar** appears only while something is unsaved and names the sections that changed; **Cmd/Ctrl+S** saves, and leaving with unsaved changes asks first. In the current release these pages use the existing settings layout.
:::

:::note[Ships in 0.5]
In either shell, the settings navigation will show a short **Common** list and fold the rest
under **Advanced**. See [Common and Advanced settings](/features/interface/#common-and-advanced-settings).
:::

On **Lifecycle**, archiving a project in the new layout will ask you to type the project code first and say what archiving does, keeping the existing danger treatment.

## General

The **General** page edits the project's identity:

![Project settings, General: project name, code, description, lead, program, health override, visibility and guest access](../../../assets/screenshots/project-settings.webp)

- **Name**, **description**, and **key** — see [Project key](#project-key) below
- **Health** indicator and **visibility** — see [Visibility](#visibility) below
- **Time zone** — the clock this project's
  [quiet hours](/features/settings/project-notifications/#quiet-hours) are read in, and
  from 0.5 it will also decide what "today" is for this project. When the project has
  no status date, the schedule and Monte Carlo will floor remaining work at today's
  date in this zone. Overdue and due-today counts, SPI, sprint days remaining, burndown
  days, the standup's window and the date of a time entry that an API call creates without
  one will use the same clock (the web app's time-entry forms fill in your browser's date
  instead). In 0.4 only quiet hours read it. It does not change how dates are displayed to
  you: task dates are calendar dates, so no time zone moves them, and timestamps follow your own
  [personal time zone](/features/timezone-and-date-format/#timezone). Leaving it on
  **Workspace default** uses the workspace's
  [default timezone](/administration/workspace-settings/#default-timezone); only when
  the workspace sets none either does it fall back to the server's time zone, which is
  UTC.
- **Default view** — the view this project states it leads with. TruePPM does **not**
  route on it: opening a project takes you to the view your own
  [view focus](/features/view-focus/) prefers, so two people opening the same project
  land in different places regardless of what is set here. From 0.5 the view you last
  used on the project will come first
  ([Role-based landing](/features/interface/#role-based-landing)); this setting stays
  a hint. The value is saved, returned
  by the API, and shown on an empty schedule among the project's stated facts. From 0.5
  the API will say so itself: `surface_consumers.default_view` will be `false`.
- **Public sharing** and **guest access** — these inherit from the workspace (or the
  project's program) and a Project Manager or Project Admin can override them per project. A control with no
  override reads **Inherit (On/Off)**, showing the value that would apply from the parent
  scope. See [Sharing & Access Inheritance](/administration/sharing-and-access/).

- **Sprint planning** — whether the [sprint story picker](/features/sprint-backlog/#story-picker)
  starts filtered to Definition-of-Ready stories for this project. Inherits the program or
  workspace default unless you override it here (Resource Manager or above may set it — PO/team
  territory, alongside estimation scale). Advisory only: the picker's own "Show all" toggle
  always reveals a not-ready story, and committing one is never blocked.

Changes are staged and committed with a save bar, so you can review edits before
applying them. If you edit several sections and one fails to save, that section shows the
error in its own card and the save bar names it and says how many sections saved and how
many are still unsaved; sections after the failure are not attempted and stay unsaved.

The **General** page also carries the project's **Working calendar**
override, which inherits the program or workspace default unless you set one — see
[Working calendars](/administration/working-calendars/).

### Project key

The **project key** is the project's short name in links and IDs: `PLAT` in
`/projects/PLAT/schedule`, and the prefix of references like `PLAT-T-12`. (The API
field is still called `code`; see
[Project and program keys](/api/reference/projects/#project-and-program-keys).)
A key is 2 to 10 letters and digits and starts with a letter. It is unique across
the workspace, and capitalization doesn't matter.

- **At creation**, the Start sheet fills the **Key** field from the name as you type
  (Platform Migration suggests `PM`) and says whether it's available. Type your own
  to take it over; clear the field to go back to the suggestion. If a key is already
  in use, the sheet offers the next free one, such as `PM2`. If you leave the field
  blank, a key is derived for you.
- **Renaming** is done in the **Project key** field here and saved with the save
  bar. Old links keep working: a link that uses the old key opens this project and
  the address bar switches to the new key. The old key stays reserved for this
  project, so no other project can take it. A project can be renamed at most 10
  times. After that the field is read-only; contact your workspace admin.
- **Links.** Links that use the project's ID instead of its key also keep working,
  and they switch to the key when opened. A key that doesn't match any project you
  can see shows **This project isn't available**. This is the same message as for a
  project you don't have access to.
- **Read-only.** If you can't edit General settings, the key is shown as text with a
  **Copy project link** button.

Keys appear in URLs, browser history and server logs, so don't put confidential
words in one. A key created before 0.4 may contain hyphens (`GA-SEC`). It keeps
working, but a new key can't use hyphens.


### Visibility

:::note[Ships in 0.5]
In the current release the Visibility control is disabled and every project is
membership-scoped whatever it says. The behavior below arrives in 0.5.
:::

Visibility decides who can **find** the project, not who can work in it:

- **Private** (the default) — only project members see the project. Members of its
  program still see it as a row in the program's project list.
- **Workspace** — any active workspace member can find the project in the project list
  and open its summary record, read-only, without being a member. Its tasks, board,
  schedule, and every other part of the project stay members-only, and nothing about
  editing changes: editing always follows the member's project role. Guests and
  deactivated accounts never see a project through this setting, and a draft project
  stays members-only.

The **summary record** a non-member sees is the project's name, key, description, health,
visibility, lifecycle, start and status dates, and methodology and iteration labels. It
leaves out everything that describes the work or the team: task and member counts,
percent complete, budget, the lead, and the sharing, guest, and MCP settings. If the
project belongs to a Private program the viewer is not a member of, the program's name
is left out too. Through the API, these fields are absent from the response, not null, and
the response's `my_role` is `null`.

Upgrading to 0.5 sets every existing project and program to **Private**, which is the
access they already had, so nothing becomes visible until an Admin chooses Workspace.
Program settings carry the same control with the same meaning for the program record.

## Access

The **Access** page manages project membership using the 5-role model (Owner, Admin,
Scheduler, Member, Viewer). From here you can invite members, change a member's role,
and remove members. Inviting is restricted to the project **Owner**. See
[Roles & Permissions](/administration/rbac/) for what each role can do.

The page also sets the **default role for new members** — the role someone receives when
added without one chosen, overridable per person at any time — and the project's
**mention groups**, custom `@groups` that notify a curated set of project members from a
comment. See [Project members](/features/settings/project-members/).

## Budget

:::note[Ships in 0.5]
The Budget section ships in 0.5. The current release has no budget on a project.
:::

One number for the whole project, with actual cost, the workspace currency and who can see
cost beside it. Project Managers and the Owner only. See
[Set a budget](/features/cost-model/#set-a-budget).

**Show cost on share links** is off by default. When on, status-update links you make from
then on show rounded project totals to anyone holding the link. Turning it off removes them
from every link at once. See
[Show cost on share links](/features/cost-model/#show-cost-on-share-links).

## How this team works

**Methodology**, **Workflow & fields** and **Sprint guardrails** are one section in
the settings rail — *How this team works* — not three. They are one decision: the
planning model a team uses, the stages its work moves through, and the rules it
holds itself to. Splitting them across the rail meant a delivery lead standing a
team up had to find all three before they could see the shape of what they had
configured.

The section opens with a plain restatement of the preset — what this team runs, and
how its work is paced — followed by a jump strip to the three blocks below, in
order:

| Block | What it sets | Detail |
| --- | --- | --- |
| Methodology | The planning model, and which surfaces lead | [Methodology](#methodology) |
| Workflow & fields | Board cadence, phases, statuses and their lanes and WIP limits, custom fields | [Workflow & fields](#workflow--fields) |
| Sprint guardrails | Which composition mistakes warn and which the Owner blocks | [Sprint guardrails](#sprint-guardrails) |

Board columns appear here as the **Statuses** list, with each column's WIP limit and
its lane expander — the same editor described under
[Workflow & fields](#workflow--fields). There is no second column editor.

**The preset communicates; it does not enforce.** It decides which planning
surfaces a project *leads with* — the ones it leaves out are hidden, not
withdrawn, and changing the preset brings them straight back. Note that
[Surfaces](#surfaces) is a different control: it toggles the four optional
surfaces (Reports, Time tracking, Baselines, the Monte-Carlo forecast), not Board
/ Schedule / Sprints.

Two things on this page *can* stop an action, and neither is the preset:

- **[Sprint guardrails](#sprint-guardrails)** — a Project Admin may escalate a
  composition rule from **Warn** to **Block**, and a Block has no override. That
  is a deliberate, Project Admin-only, per-rule decision, which is the opposite of a
  preset silently deciding for a team.
- **A phase committed to a sprint** is rejected unconditionally by the API — a
  data-integrity rule, not a preset consequence. See
  [Sprint guardrails](#sprint-guardrails).

Everything else here configures what a team *does*, not what it may do.

### Old settings links keep working

The three addresses these sections used to answer on still resolve, in both forms:

| Old address | Now resolves to |
| --- | --- |
| `/projects/:id/settings/methodology` | `/projects/:id/settings#how-this-team-works` |
| `/projects/:id/settings/workflow` | `/projects/:id/settings#how-this-team-works` |
| `/projects/:id/settings/guardrails` | `/projects/:id/settings#how-this-team-works` |
| `/projects/:id/settings#methodology` | `/projects/:id/settings#how-this-team-works` |
| `/projects/:id/settings#workflow` | `/projects/:id/settings#how-this-team-works` |
| `/projects/:id/settings#guardrails` | `/projects/:id/settings#how-this-team-works` |

The address in the bar becomes the section's, but the page scrolls to the **block**
the old link named — `…#guardrails` still lands on the guardrail matrix, not on the
top of a section three blocks tall. A settings URL in a runbook, a bookmark, or a
link someone mailed a colleague does not break, and does not land short, because
the navigation was tidied.

## Methodology

A block within [How this team works](#how-this-team-works).

The **Methodology** block picks the project's planning methodology (its delivery model).
The choice drives which planning surfaces appear — Board, Schedule, Sprints — so a
predictive project does not carry sprint chrome it never uses, and an agile one does not
lead with a Gantt. See [Methodology preset](/features/methodology-preset/).

Surfaces switched off by the methodology can still be re-enabled individually on
[Surfaces](#surfaces); the methodology sets the default, not a hard limit.

## Team

The **Team** page assigns facilitation and ownership. Roles control who can manage the
team; **facets** separately mark the Scrum Master and Product Owner. The two are
independent — a Scrum Master is not required to be a project Admin, and marking someone
as Product Owner grants no extra permission by itself. See
[Project team](/features/settings/project-team/).

The page appears only for methodologies that have a team ceremony model; a purely
predictive project does not show it.

## Templates and template divergence

The **Templates** page publishes this project's shape (phases, dependencies,
durations — never owners, dates, or progress) as a reusable starting point for
future projects, and **Template divergence** reports how far a project adopted
from a template has drifted from it since. Both are feature-level, not
administration settings, so the full picture — what a template carries, what it
strips, and how divergence is computed and reported — lives in
[Project templates](/features/project-templates/).

### Correct a template after the process changes

:::note[Ships in 0.5]
In 0.4 you can publish a new version, but the gallery keeps listing the old one next to it,
and a template cannot be retired. The steps below ship in 0.5.
:::

A phase was renamed, a gate was added, or a step is no longer required. A published
template is never edited, so the correction is a new version:

1. Open a project that has the corrected shape. You can start one from the current version
   of the template and change it.
2. Go to **Settings → Templates** and choose **Publish as template…**.
3. Enter the **same name** as the template you are correcting, then publish it as the next
   version when the form offers it.

The gallery will then list only the new version. Projects created from the earlier one will
not change, and their divergence page will still name the version they came from.

You can publish the new version if you published the one it replaces, or if you are a
workspace admin. The source project must also be in the same program as the template, or in
no program when the template is workspace-wide.

To withdraw a template with no replacement, open **Settings → Templates** on the project it
was published from and choose **Retire** next to its newest version. It will leave the
gallery together with its earlier versions. Projects already created from it will not
change. To bring it back, publish the same name again.

Two kinds of template are on no project's Settings page: the bundled starters, and a
template whose source project was deleted. Retire those through the API, with
`POST /api/v1/project-templates/{id}/retire/`. A bundled starter has no publisher, so this
takes a workspace admin.

## Workflow & fields

A block within [How this team works](#how-this-team-works).

The **Workflow & fields** block configures how the board behaves for this project:

- **Board columns** — the column configuration the board renders.
- **Custom fields** — define task custom fields (add, edit, remove) that appear on
  cards and task detail.

:::note[Ships in 0.5]
From 0.5 a project holds at most 200 phases: creating a 201st returns `400`, and
`GET /projects/{id}/phases/` returns at most 200 root-level tasks as a plain array
with no pagination envelope and no indication that the list was truncated.
:::

Each status row carries a **Lanes** expander. Adding a lane splits that one column into
named tracks on the board — Review into *Peer review* and *QA*, say — up to six per
column. Requires the **Resource Manager** role or above, the same gate as the rest of
the board column configuration.

A lane is a board-presentation split, not a sixth status: a card in the QA lane still
carries `status = REVIEW`, so burndown, throughput rollups, MS Project export and every
API integration are unaffected. Lane names must be unique across the whole project.
Removing a lane never deletes or hides a card — anything left in it reappears in the
column's first lane.

## Effective configuration

:::note[Ships in 0.5]
The **Effective configuration** page ships in 0.5. In 0.4, each settings page shows only where
its own values come from.
:::

This page will answer "why is this project configured like this?" in one table, so you do not
have to open the project, program and workspace settings in turn. Every project member will be
able to read it, and nothing on it can be edited.

| Column | What it will show |
|---|---|
| Setting | Each setting the project can inherit |
| Value | The value in force |
| Decided by | **This project**, **Program**, **Workspace**, **Server**, **Methodology default** or **Built-in default** |
| Can this project change it? | Yes, with a link to the control for project admins, or what holds the value |

A few rows need care:

- **Workspace** means the value stored on the workspace. It may be the initial value that
  nobody has changed.
- **Methodology** is stored on every project, so **This project** will decide it unless a
  workspace policy locks it. The row will also say when it was set, or that no choice has
  been recorded since the project was created. A project created before 0.5 has no record
  of a value picked at creation.
- **Time tracking view** and **Allow guests** will be marked **Not enforced**, because nothing
  in TruePPM reads them.
- **Public links on this server** and **Agent access on this server** are the operator's
  switches. While one is off, the matching project setting has no effect.

The same facts will be available from
[`GET /api/v1/projects/{id}/settings/`](/api/reference/projects/#resolved-configuration).

## Labels

The **Labels** page manages the project's colored labels. A label categorizes tasks
across the board and the schedule independently of status, sprint, or WBS position, so
it is the right tool for a cross-cutting concern ("needs design", "customer-committed")
that does not fit the workflow columns. See [Labels](/features/labels/).

## Working calendars

The **Working calendars** page manages the calendars this project can schedule against —
working days, working hours, and holiday exceptions. The calendar a task uses determines
how CPM converts a duration into dates, so a change here moves dates. The project
inherits the program or workspace calendar unless it defines its own. See
[Working calendars](/administration/working-calendars/).

### Near-critical threshold

:::note[Ships in 0.5]
The near-critical threshold ships in 0.5, together with the driving-chain view it
shades (ADR-1381).
:::

A task is **critical** when its total float is zero (from 0.5, zero or less, which
includes a task that misses a deadline). It is **near-critical** when it
has float, but no more than the **near-critical threshold** —
`near_critical_threshold_days`, counted in **working days**, default **10** (two
weeks). The driving-chain view marks near-critical tasks amber and returns the same
classification as a `band` on each node, so a chart, a copied summary and an MCP client
all agree. The threshold only shades that band: it never moves a date.

The setting inherits **workspace → program → project**. The workspace holds the default
(`PATCH /api/v1/workspace/`); a program can override it for its projects
(`PATCH /api/v1/programs/{id}/`, Program Admin); a project can override the program
(`PATCH /api/v1/projects/{id}/`, **Scheduler** and up). A project with no override of its
own reads `effective_near_critical_threshold_days` from its program or the workspace;
`inherited_near_critical_threshold_days` is what it would fall back to if the override were
cleared. Send `null` to clear an override. Values run from **1 to 260** working days.

A short threshold suits a short project, where two days of float is the whole buffer. A
long program usually wants more: at the default, anything within two weeks of slipping
the finish is flagged.

## Notifications

The **Notifications** page sets **per-member notification preferences** — each member
controls which project events notify them. Preferences are stored per membership, not
as a single project-wide switch.

### Stale-task threshold

A daily background scan nudges the **assignee** of any task that has sat in a
non-terminal status (anything other than *Complete*) longer than the project's
**stale-task threshold** — `stale_task_threshold_days`, default **7 days**. The nudge
lands in the assignee's notification inbox (and, if they opt in, as email) via the
*"When a task you own goes stale"* preference on their personal
[notification settings](/features/settings/project-notifications/). Re-runs dedupe
against the existing unread nudge, so a still-stale task is not notified twice.

The threshold is a board-level setting on the project, editable by a **Project Manager
(Admin)** or **Project Admin** under **Settings → General → Notification thresholds →
Stale-task nudge after** (1–365 days). The same value is available through the API via
`PATCH /api/v1/projects/{id}/` with `{"stale_task_threshold_days": <1–365>}`. Unassigned stale cards are surfaced by the board card's
*stalled* chip rather than a notification, since there is no single owner to nudge.

### Project end-date shift threshold

When a schedule recompute moves the project's overall finish date by more than the
project's **end-date shift threshold** — `end_date_shift_threshold_days`, default
**5 days** — the project's **Project Manager (Admin)** and **Project Admin** members are
notified. The comparison is against the project's most recently recorded forecast
snapshot (a background record of the project's schedule finish over time, captured on
every recompute), so a slip is reported once, not once per recompute — a recompute
that leaves the finish unchanged produces no repeat notification. The move is measured
in working time: a milestone finish shown at the start of a Monday is the same finish as
the end of the Friday before it, so a finish whose shown date only hops a weekend or
holiday is not a shift and notifies nobody (see
[Scheduler Conventions](/features/scheduler-conventions/)). Notifies only
Project Manager and Project Admin members; Resource Manager, Team Member, and Viewer roles do not receive this digest.

The threshold is a board-level setting on the project, editable by a **Project Manager
(Admin)** or **Project Admin** via the API, `PATCH /api/v1/projects/{id}/` with
`{"end_date_shift_threshold_days": <1–365>}`. In the app, set it under **Settings →
General → Notification thresholds → Notify on end-date shift of** (1–365 days), next to
the stale-task threshold above.

## Lifecycle

The **Lifecycle** page handles a project's end-of-life:

- **Archive / unarchive** — take a project out of active rotation without deleting it. From 0.5 an API token will not be able to archive a project that [holds a commitment](/administration/rbac/#health-report-and-commitment-date).
- **Transfer ownership** — hand the Project Admin (owner) role to another member.
- **Delete** — remove the project (Project Admin only). Deleting also removes the project's
  tasks, sprints, risks, and baselines, and the project stops resolving at its URL.
  Deleting a *program* is different: its projects are detached and kept intact rather
  than deleted.

## Diagnostics

:::note[Ships in 0.5]
The Diagnostics section ships in 0.5.
:::

Visible to Scheduler and above, including roles below Admin who see no other section
except template divergence. **Download schedule file** saves the project's redacted
engine input as `trueppm-schedule-<id>.json` to attach to a scheduling bug report.
Names and team velocity are left out; dates, durations, dependencies and calendars stay in,
so review the file before posting it publicly. If the engine is busy, or you export too
often, the section shows how long to wait and you can try again. See
[How to report a scheduling bug](/overview/known-issues/#how-to-report-a-scheduling-bug).

## Sprint guardrails

A block within [How this team works](#how-this-team-works).

The **Sprint guardrails** block configures the per-project guardrail policy as a
rule-by-rule matrix: each sprint/phase composition rule is either **Warn**
(default — the team sees a warning and may override) or **Block** (no override).
Only the project **Owner** may escalate a composition rule to Block — sprint
composition stays team-owned. The `subtasks_split` rule is advisory-only and
cannot be escalated. When the policy was supplied externally (an Enterprise
resolver), the page shows a banner naming who set it, and composition Blocks
stay inert until the team toggles acknowledgement.

**Phase in a sprint is a hard block, not a policy toggle.** Committing a *phase*
— a task that rolls up one or more real child tasks — to a sprint always double-counts
velocity, so it is rejected unconditionally regardless of this policy: the API returns
`400` with the stable error code `phase_in_sprint_forbidden`, and the sprint picker does
not offer a phase as a target. This block is not owner-escalatable and cannot be relaxed
to Warn. The `phase_in_sprint` matrix row therefore has no effect on phases; the softer
Warn/Block matrix still governs the summary, out-of-window, and recurring rules. Assign the
tasks *inside* the phase to the sprint instead. (A leaf task decomposed into drawer
subtasks is not a phase and remains a legitimate, warn-only `summary_in_sprint` case.)

## Signal privacy

The **Signal privacy** page controls how far each team signal — the health and flow
readings the team generates — may travel. The team owns the ceiling; a Scrum Master
moves the dial below it but cannot raise it past what the team set. The page appears
only for methodologies that produce team signals. See
[Signal privacy](/features/settings/signal-privacy/).

## Attachments

The **Attachments** page controls whether task file uploads are allowed on this project
and which file types are accepted. It inherits the program or workspace policy unless
you override it here. External links are always allowed regardless of the policy — the
setting governs uploaded files, not references. See
[Attachment policy](/administration/attachment-policy/).

## Surfaces

The **Surfaces** page turns optional surfaces on or off for this project. Each inherits a
default from the project's [methodology](#methodology) unless overridden here.

:::note[Ships in 0.5]
The Monte-Carlo forecast will have one exception: an Agile project with at least one completed
sprint will have it on by default. A canceled sprint does not count, and an explicit setting on
this page still wins. See [Monte Carlo](/features/monte-carlo/#where-it-is-on-by-default).
:::

Hiding a surface removes its chrome only — **the data stays computed and reachable by
direct link.** Turning off the Schedule surface does not stop CPM from running or make
the schedule private; it removes the navigation entry. Treat this as decluttering, not
as an access control. Use [Access](#access) for permissions and [Sharing](#sharing) for
external exposure.

### Time tracking is stored but not read

Three of the four toggles do what they say. **Time tracking does not**, and the row is
shown inert rather than editable so you are not offered a save that changes nothing.

Every time-logging surface in TruePPM is **personal and cross-project** — the top-bar
timer, **Quick log**, [My Work](/features/my-work/), and your
[timesheet](/features/timesheet/) each cover every project you are on. None of them is
per-project chrome that a per-project setting could hide, so there is nothing for the
toggle to switch off.

The column, the API field, and the methodology default are all still live: the value
saves, round-trips on reload, and is returned by `GET /api/v1/projects/{id}/`. Only the
consequence is missing. Hiding it also no longer notifies the team — a
[config-change notice](#notifications) about a change nobody can see is noise, so this
one surface is excluded from that notice.

Making it real needs a per-task delivery signal on the My Work payload, which is a
feature rather than a wiring fix; nothing tracks it yet. Until then, treat the row as a
statement of intent, not as a control.

From 0.5, the project payload will carry this fact so that a client or an AI agent does
not have to know it. `GET /api/v1/projects/{id}/` will return `surface_consumers`, a
read-only map of `reporting`, `time_tracking`, `baselines`, `monte_carlo` and
`default_view`. `false` means that nothing in TruePPM acts on the stored value, so
`effective_surface_visibility.time_tracking: false` does not mean that your team cannot
log time. The map is the same for every project and is not a permission signal. The
settings page will take its inert rows from the same map.

## Sharing

The **Sharing** page generates public, read-only links to this project's schedule or
board. Anyone holding a link can view it with no login, so a link is a credential —
revoke it here when it should stop working. The page is always available, but
creating a link depends on the workspace (or program) public-sharing policy, which an
Owner or Admin may override per project. When the effective policy is off, **Create
link…** is disabled and a line beside it says where the policy is set. See [Sharing & access](/administration/sharing-and-access/).

## Agents

The **Agents** page sets **Agent read access** — whether an AI agent connected over
[MCP](/administration/mcp-server/) may read this project's data. Inherits the program
or workspace setting unless you override it here. Turning it off blocks the read
outright (it does not affect people signed in through the web or mobile app, or a
member's own personal API token) and cannot be reversed by a program or workspace
administrator — only this project can re-enable it. See
[Team-level opt-out](/administration/mcp-server/#team-level-opt-out) for the full
inheritance and audit behavior.

## Integrations

The **Integrations** page manages this project's outbound webhooks and inbound API
tokens: add, edit, test, and delete webhooks (with a format picker and delivery log),
and mint and revoke API tokens. Per-user credentials are not configured here — those
live under User → Connected Accounts.

:::note[Ships in 0.5]
When you create an API token here, you will choose what it is for. **Full access** lets a CI
job or another tool push tasks in. **Read-only** lets a dashboard or report read this project's
burn, flow, milestone and forecast data, and the full schedule, including task notes, as MS
Project XML. It refuses every change. A read-only token needs an
expiration date within a year, and stops working when the person who created it is removed or
disabled. See
[Read-only tokens](/api/reference/authentication/#read-only-project-and-program-tokens-apiread).
In 0.4 every token created here has full access.
:::

See [Webhooks](/features/webhooks/),
[Personal access tokens](/features/personal-access-tokens/), and
[Git-event automation](/administration/git-event-automation/). A program-scoped
equivalent, firing across every project in a program, is documented at
[Program settings → Integrations](/administration/program-settings/#integrations).

## Backing API

The functional pages map to these endpoints:

| Page | Endpoint(s) |
|------|-------------|
| General | `PATCH /api/v1/projects/{id}/` |
| Access | `GET`/`POST`/`PATCH`/`DELETE /api/v1/projects/{id}/members/…` |
| Workflow & fields | `GET`/`PUT /api/v1/projects/{id}/board-config/`, `…/custom-fields/…` |
| Lifecycle | `POST /api/v1/projects/{id}/archive/`, `…/unarchive/`, `…/transfer/`, `DELETE /api/v1/projects/{id}/` |
| Integrations | `GET`/`POST`/`PATCH`/`DELETE /api/v1/projects/{id}/webhooks/…`, `…/api-tokens/…` |
| Sprint guardrails | `GET`/`PATCH /api/v1/projects/{id}/guardrail-policy/` |
