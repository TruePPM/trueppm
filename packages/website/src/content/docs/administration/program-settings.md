---
title: Program Settings
description: Configure a program's identity, delivery model, rollup KPIs, cadence, risk policy, and lifecycle — and how each setting inherits from the workspace or is overridden per program.
documentedFor: "0.5"
---

:::note[Ships in 0.5]
Program Trash and program restore (the last paragraph of "Deleting a program" / the **Delete program** action) ship in 0.5. In the current release a deleted program cannot be recovered.
:::

:::note[Added in 0.2 (alpha)]
This page documents functionality added in **TruePPM 0.2**, available since the `0.2.0-alpha.1` pre-release (May 31, 2026). 0.2 is an alpha release; 0.4 shipped as the first beta.
:::

A **program** is a container for the related projects one PM or program manager
runs together (ADR-0070). It is a **Community (OSS)** entity — programs group
projects, roll their health up to a single view, and carry shared policy that
their projects inherit. (Portfolio governance across *multiple* programs is a
separate, Enterprise concern and is not configured here.)

Every program has a **Settings** area at `/programs/:programId/settings` — one
scrolling page (ADR-0146) whose sections you can jump to from the settings nav:
General, Projects, Access, External stakeholders, Rollup KPIs, Cadence, Working
calendar, Risk policy, Attachments, Integrations, and Lifecycle (shown in the
settings rail as **Archive / Close**). From 0.5 the nav will list General, Projects, Access
and Working calendar first and fold the rest under
[Advanced](/features/interface/#common-and-advanced-settings).

Fields carrying jargon, a policy choice, or an inheritance cascade also carry a
circled **ⓘ** contextual-help affordance that explains the setting and deep-links to
the relevant guide. See [In-product help](/administration/workspace-settings/#in-product-help)
for how it behaves.

## Inheritance: workspace default → program override

Many program settings are not standalone values — they **inherit the workspace
default and can be overridden per program**. When a program has no override of
its own, the control reads **Inherit (…)** and shows the value it would take from
the workspace. Set a value to override; clear it to fall back to inheritance. The
settings that cascade this way are:

- **Methodology** (ADR-0107) and **iteration terminology** (ADR-0116)
- **Estimation scale** (ADR-0510)
- **Near-critical threshold** (ADR-1381) — *ships in 0.5*
- **Sprint story picker "Ready only" default** (ADR-0758) — *shipped in 0.4*
- **Public sharing** and **guest access** (ADR-0135) — see [Sharing & Access Inheritance](/administration/sharing-and-access/)
- **Duration change → percent complete** policy (ADR-0151)
- **Monte Carlo forecast-history** retention (ADR-0144)
- **Attachment policy** (ADR-0153)
- **Working calendar** (ADR-0441)

A workspace can also *enforce* some of these values so downstream scopes cannot
override them. **Enforce is an Enterprise capability** — in the community edition
an enforced policy degrades to a suggestion (no lock), so a program can always
set its own value.

### Write access

Reading a program's settings requires membership on the program. **Writing them
requires the Program Manager role or above** — the program API gates
`PATCH /api/v1/programs/:id/` and the dedicated policy actions at the Admin tier.
Program roles are the 5-role model (Owner, Admin, Scheduler, Member, Viewer),
named on program surfaces as Program Admin, Program Manager, Resource Manager,
Team Member, and Viewer, and are **separate from project roles**; see
[Roles & Permissions](/administration/rbac/).

A **closed** program (see [Lifecycle](#lifecycle)) is read-only shell-wide: the
server rejects writes to its settings, members, and other program-level records,
even from a Program Manager or Program Admin, and the Add/Edit/Remove-style
controls in these settings sections are disabled or hidden, with a message saying
so. Reopen the program to resume editing. A few actions stay available because
they remove access instead of changing the program:

- **Leaving the program.** On the **Access** section you can still remove
  yourself (**Leave**) from a closed program. Removing *another* member is
  refused until the program is reopened, so the **Remove** button is hidden on
  every row but your own.
- **Revoking a program API token and deleting a program webhook.** A closed
  program stays readable, and its projects keep accepting writes, so a program
  token keeps its access and a program webhook keeps sending events. Revoking or
  deleting them is how you cut that off without reopening the program. Creating
  a token, or creating or editing a webhook, is refused on a closed program, and
  from 0.5 a test ping will be refused too.

## General

The **General** section edits the program's identity and delivery model. Settings
here affect every project in the program.

| Field | Description |
|---|---|
| Program name | Display name shown across the program's views. |
| Program key | The program's short name in its link, such as `/programs/atlas-platform-launch/overview`: lowercase letters, digits and hyphens, up to 40 characters, unique across the workspace. The **New program** dialog suggests one from the name and checks that it's available. When you rename it, links that use the old key keep working and switch to the new one, and the old key stays reserved for this program. A program can be renamed at most 10 times. |
| Accent color | Program accent swatch used in nav and health chrome. |
| Description | Free-text summary of the program's purpose. |
| Target date | The program's headline target finish date. The date picker follows your browser's locale; the chosen date is also shown beside it in your account's date format. |
| Program lead | The one person named as accountable for the program. A display field only — it grants no access. Permissions come from a member's program role (Program Admin, Program Manager, Resource Manager, Team Member, Viewer), set under **Access**. |
| Health | Manual health override (On track / At risk / Critical), or **Auto** to let the [rollup](#rollup-kpis) compute it. |
| Methodology | Planning model new projects created in this program start with. It seeds new projects only — projects already in the program keep their own. See [Methodology presets](/features/methodology-preset/). |
| Iteration terminology | What the program calls its iteration container (Sprint, Iteration, Cycle…). Inherits the workspace default. |
| Estimation scale | The estimate scale (story points, hours, T-shirt…) projects inherit. Inherits the workspace default. |
| Near-critical threshold *(ships in 0.5)* | How many working days of float or less make a task "near-critical" in the driving chain. Defaults to 10 at the workspace; a program can override it and its projects inherit. See [Near-critical threshold](/administration/project-settings/#near-critical-threshold). |
| Story picker shows Ready stories only, by default *(shipped in 0.4)* | Whether the [sprint story picker](/features/sprint-backlog/#story-picker) starts filtered to Definition-of-Ready stories for this program's projects. Advisory only — never a commit-time block. Inherits the workspace default. |
| Allow guests | Whether guests are meant to be added to this program's projects. It is stored and inherited, but no membership check reads it: turning it off does not stop a guest from being added. Inherits the workspace value — see [Sharing & Access](/administration/sharing-and-access/). |
| Public sharing | Whether read-only view links may be shared. Inherits the workspace value. |
| Keep Monte Carlo run history | Whether the program retains past [Monte Carlo](/features/monte-carlo/) forecast runs. Inherits the workspace policy. |
| Run history limit | How many forecast runs to keep before the oldest are pruned. |
| Run attribution visible to | Who can see which member ran a forecast. See [Retention](/administration/retention/). |
| Duration change → percent complete | Whether editing a task's duration re-derives its percent complete, and the override policy (ADR-0151). Inherits the workspace value. |


### Visibility

:::note[Ships in 0.5]
In the current release the Visibility control is disabled and every program is
membership-scoped.
:::

**Private** (the default) keeps the program members-only. **Workspace** lets any active
workspace member find the program and open its summary record, read-only; its projects,
rollups, and every other program view stay members-only, and editing always follows
program role. The summary record is the program's name, key, description, health,
visibility, color, target date, and methodology and iteration labels. It leaves out the
project and member counts, the lead and creator, the rollup and risk settings, and the
sharing, guest, and MCP settings; through the API those fields are absent and `my_role`
is `null`. Guests and deactivated accounts never see a program through this setting.
Upgrading to 0.5 sets every existing program to Private.

## Projects

The **Projects** section is a bulk matrix of the projects assigned to this
program. It lets you review and set the methodology and iteration label across
the program's projects at once. See [Methodology presets](/features/methodology-preset/).

**The program methodology seeds new projects; it does not flow down to existing
ones.** A project created in this program starts with the program's methodology,
and after that it keeps its own — changing the program's methodology later leaves
every existing project where it was. This matrix is how you move them. (The
iteration label is different: it is a true nullable override, so clearing it on a
project really does fall back to the program's.)

### After you save a methodology

From 0.4, saving the **Methodology** on the General section reports the
partition it left behind, immediately under the picker:

> Saved. 9 of 12 projects in this program run as Waterfall; 3 do not. Existing
> projects keep their own methodology. **Align the 3**

**Align the 3** scrolls you to this matrix with the *Deviates from default*
filter already applied, those rows already checked and **Methodology** already
chosen in the field picker. It does **not** stage a value, so **Apply** stays
disabled until you pick one — the link takes you to the change, it does not make
it. Where the program has no projects, or where every project already matches,
the message says that instead of showing nothing.

### Seeing which projects deviate from the default

Scanning a column of values tells you what each project runs on, not which ones
are a deliberate exception. From 0.4 the matrix answers that directly, at
three levels:

- **Per row.** A project whose methodology differs from the one it would inherit
  reads `Waterfall ≠ program (Hybrid)` — its own value, then the scope it was
  compared against and that scope's value. Rows that match show the value alone.
  The marker is text, so it survives print, monochrome, and a color-vision
  deficit.
- **Per column.** The **Methodology** header carries the tally —
  `Methodology · 12 differ`. When every project matches it reads
  `· none differ` rather than `· 0 differ`.
- **Across the list.** A **methodology filter** above the matrix narrows the
  list to one preset or to **Deviates from default**, with a count on every
  option. Changing it clears any selection you had made, so a bulk edit can never
  land on rows you can no longer see.

The comparison names the scope it actually made. Normally that is the program.
Under a workspace **Inherit** methodology policy the workspace default wins at
every scope, so the marker, the filter option, and the count all re-parent to the
workspace — `≠ workspace (Hybrid)`, **Deviates from workspace** — and the header
reads `Methodology · read-only · 21 differ`. A project that still differs under
that policy is a pre-lock override the policy has not reconciled, which is worth
seeing precisely because you cannot edit the column there.

All three are **reads**. They render for every role, including Viewer, and on a
closed program, where the bulk-edit controls do not.

:::caution[Deviates from the default is not the same as "someone chose this"]
`methodology` is a non-null column at every scope, so a project explicitly set to
Hybrid and a project nobody ever configured are identical on the wire. The marker
therefore answers *"does this differ from the value it would inherit?"* — which
is the question a scan is actually asking — and cannot tell you whether anyone
made a decision. From 0.5 each program's and project's General or Methodology settings
page will say [who set it](/features/methodology-preset/#who-set-it-and-when); the matrix
marker will not.
:::

On a screen narrower than 768px the matrix becomes a read-only card list: the
markers, the count, and the filter stay, and the bulk-edit controls are replaced
by a note that they need a wider screen.

### Before applying a methodology across the selection

From 0.4, pressing **Apply** with **Methodology** staged does not write
immediately — it swaps the action bar into a preview naming what the change
does before a second press confirms it:

- Setting **Waterfall** names how many of the selected projects have
  sprints or backlog stories, which that value hides — with the totals across
  the selection. Nothing is deleted; the preview says so.
- Setting **Agile** names how many of the selected projects have baselines
  or dependency links, which that value hides.
- Setting **Hybrid** states plainly that nothing is hidden, since Hybrid
  shows both.
- The preview also states how many of the selected projects already run on
  the value you are about to apply.

The counts come from the same read that loaded the matrix, so opening the
preview makes no additional request — if a count cannot be read, the preview
says so rather than show a number it cannot back up. **Iteration label**
is unaffected: it keeps applying immediately, since it hides nothing.

## Access

The **Access** section manages **who can see and manage the program**, using the
5-role model. From here a Program Admin can invite members, change a member's
role, and remove members (a Program Manager can tune the program's settings but
not its membership). The last remaining Program Admin cannot leave until another
Program Admin is assigned. Program membership is independent of the membership on the
projects inside the program. See [Roles & Permissions](/administration/rbac/).

## External stakeholders

The **External stakeholders** section is a registry of people **without a
TruePPM account** — client sponsors, vendor contacts, external reviewers — kept
as a **separate recipient list** for `@program-stakeholders` mentions. It is a
first-class CRUD list, not a free-text field: each row has a **Name**, an
**Email** (unique per program), and an optional **Note**, plus who added it.

They are deliberately *not* merged into the mention group itself, so an internal
`@program-stakeholders` mention can never silently reach a client.

### Who the alias actually reaches

The two halves of the alias have different fates, and the reach summary above the
table states both so you can see exactly who a mention touches:

- **External contacts are listed only.** No email or notification is sent to
  them yet — email delivery is a future, operator-enabled capability.
- **Viewer-role members get an in-app notification.** These are the members
  holding the Viewer role on any project inside the program, counted once each.
  If the program has no Viewer-role members, the summary says so plainly — the
  alias notifies nobody in-app.

Reading the summary requires the **Program Manager** role or above, the same
role that manages the list. The count comes from
`GET /api/v1/programs/{id}/mention-reach/`, which returns the two arms
separately and never a combined total.

### Managing the list

Add a stakeholder with the **Name / Email / Note** form at the bottom of the
list; a duplicate email within the same program is rejected inline rather than
silently creating a second entry for the same person. **Edit** on a row opens it
in place using the same fields as the add row — correcting a mistyped address is
an edit, not a remove-and-re-add. **Save** commits the change and **Cancel**
discards it; Save stays disabled until the name and a well-formed email address
are both present, and a malformed address explains itself under the row rather
than failing after a round trip. **Remove** asks for a one-click confirmation
before it deletes a row.

### Who can manage the list

Reading and writing the list both require the **Program Manager** role or
above — managing who is externally pinged is treated as an administrative
act, so Resource Manager, Team Member, Viewer, and non-members cannot see or
change it.
Writes are additionally blocked once the program is closed (reads still work).

### Endpoints

| Method | Path | Access |
|---|---|---|
| `GET` | `/api/v1/programs/{id}/external-stakeholders/` | Program Manager+ |
| `POST` | `/api/v1/programs/{id}/external-stakeholders/` | Program Manager+ |
| `PATCH` | `/api/v1/programs/{id}/external-stakeholders/{stakeholder_id}/` | Program Manager+ |
| `DELETE` | `/api/v1/programs/{id}/external-stakeholders/{stakeholder_id}/` | Program Manager+ |
| `GET` | `/api/v1/programs/{id}/mention-reach/` | Program Manager+ |

## Rollup KPIs

The **Rollup KPIs** section chooses which health signals roll up to the program
level (ADR-0169). Only the KPIs you enable appear on the program overview. The
available signals are Schedule health, Schedule variance (SV), Baseline
variance, Critical task count, Milestone health, At-risk tasks, Risk score, P80
date, Cost variance (CV), and Budget utilization. An **Aggregation policy**
controls how the member projects' health combines into the single program health
shown when General → Health is set to **Auto**. Editing the rollup config
requires the Program Manager role or above. See [Program rollup](/features/settings/program-rollup/).

Three of those signals have no data source yet and are **shown but locked**:
**Cost variance (CV)** and **Budget utilization** need project cost data, and
**P80 date** needs stored Monte Carlo runs. Their switches cannot be turned on,
and each row states why — enabling one would have saved a KPI that could never
render a value. They unlock automatically once the backing data lands; no
setting changes on your side. If a program enabled one of these before they were
locked, the switch stays available to turn **off** so you can clear it, and the
overview shows a dash with the reason instead of a number.

:::note[Ships in 0.5]
When 0.5 lands, no signal is locked. **Cost variance (CV)** and **Budget
utilization** compute from the [cost model](/features/cost-model/) (project
budgets and resource rates), and **P80 date** computes from each project's
latest Monte Carlo forecast (the latest of their P80 dates). A cost KPI
that cannot compute names what is missing instead (a project with no budget,
or people with no rate), and shows a value only to someone who is Program
Manager or above on the program **and** Project Manager or above on every
project in it. **Budget-weighted** then weights each project by its budget,
falling back to the average when any project has none.
:::

## Cadence

The **Cadence** section defines the program's recurring ceremonies — meeting
templates such as steering reviews or demos. Each ceremony carries a **name**,
**cadence**, **duration**, and **owner**, and an optional **phase-gate
calendar**.

These are **templates you record, not meetings TruePPM books**. Nothing is
scheduled, dispatched, or linked to a milestone on your behalf: saving a
ceremony stores its definition, and saving a phase-gate invite template stores
that text. Saving a phase-boundary milestone does not schedule a gate review —
you still book the meeting yourself, and the template is there to paste from.
The `{{milestone.name}}`-style placeholders are yours to fill in when you copy
the text out; nothing substitutes them. Dispatch is tracked as
[#2983](https://gitlab.com/trueppm/trueppm/-/issues/2983).

### Weekly email

:::note[Ships in 0.5]
Choosing who gets a program's weekly email ships in 0.5. In the current release each
person turns the weekly digest on for themselves in their notification settings.
:::

A Project Manager or above on the program will be able to send its weekly health email to
members who rarely sign in, such as a sponsor.

- **Who can be added.** Only a current member of the program with an active account and
  an email address. There is no way to enter an address.
- **What they get.** One email a week about this program, at the digest day and time in
  their own notification settings (Sunday 17:00 server time by default). It will show
  only what that person can see in TruePPM. Someone who already gets the weekly digest
  by email will not get a second one, and Do Not Disturb pauses it.
- **How it stops.** Every email will carry a link that stops it without signing in.
  Opening the link changes nothing until the person confirms on the page. After that they
  stay on the list as **Opted out**, and nobody can add them again. They can still turn
  their own digest on. Leaving the program also ends the email, including one that is
  waiting to be sent. If the person rejoins, the email will not start again until someone
  adds them again. Closing the program pauses it for everyone.

The server needs `TRUEPPM_FRONTEND_BASE_URL` set to write that link. Without it nobody can
be added and nothing is sent.

## Working calendar

The **Working calendar** section sets the calendar the CPM engine uses to
schedule the program's projects (ADR-0441). It **inherits the workspace default
unless you override it here**; a project can in turn override the program
calendar. See [Working calendars](/administration/working-calendars/).

## Risk policy

The **Risk policy** section (its own page header reads **Risk & deps policy**)
governs cross-project risk within the program (#529):

- **Slip policy** — what happens to links between projects when the task they wait on
  is late: no action, warn, or block new links. Default: **warn**.
- **Counts as slipping at** — how many days past its baseline finish that task must be
  forecast. Default: **3 days**.

Both are described in [Program risk policy](/features/settings/program-risk-policy/).

The risk-scoring matrix shown alongside these controls is a read-only reference.
These policy values are direct program settings — they are not inherited from the
workspace.

## Attachments

The **Attachments** section controls whether **task file uploads are allowed**
for this program's projects and **which file types** are permitted (ADR-0153).
It **inherits the workspace attachment policy unless you override it here**.
External links are always allowed regardless of this setting. See
[Attachment policy](/administration/attachment-policy/).

## Integrations

The **Integrations** section configures **program-wide webhooks and API tokens**,
which fire across every project in the program. Project-scoped integrations live
under each project's own settings instead. See [Webhooks](/features/webhooks/)
and the [MCP server](/administration/mcp-server/).

:::note[Ships in 0.5]
When you create an API token here, you will choose what it is for. **Full access** lets a CI
job or another tool push tasks in. **Read-only** lets a dashboard or report read the program's label data and its projects'
burn, flow, milestone and forecast data, and the full schedule, including task notes, as MS
Project XML. It refuses every change. A read-only token needs an
expiration date within a year, and stops working when the person who created it is removed or
disabled. See
[Read-only tokens](/api/reference/authentication/#read-only-project-and-program-tokens-apiread).
In 0.4 every token created here has full access.
:::

On a closed program you can still revoke tokens and delete webhooks, but you
cannot create a token or create or edit a webhook. This section does not hide
those controls yet, so on a closed program the create and save actions show the
server's refusal instead. From 0.5 the **Test** button will also be refused there,
and will report that the test could not be sent.

## Lifecycle

The **Lifecycle** section (shown as **Archive / Close**) holds the program's
lifecycle actions (#530). Every action here is logged and reviewable in the
[workspace audit log](/administration/audit-log/):

- **Close / Reopen** — end the program's active phase, or reopen a closed program. In
  0.5, in the new layout (the default), closing will ask you to type the program code
  first and say what it does (members, settings and ceremonies become read-only; member
  projects stay active). Reopening stays one click. The redesigned Lifecycle section will
  also stack its actions, including Delete, full width at 44px on a phone.
- **Transfer sponsorship** — hand the **Program Admin** role to another member. You
  step down to **Program Manager**, and can optionally reassign the **program lead**
  in the same step. The new Program Admin must already be a program member.
- **Split into sub-programs** — divide the program's projects into new programs.
- **Delete program** — remove the program for everyone. From 0.5 it goes to program
  Trash, where a Program Admin can restore it through the API; in the current release
  deletion cannot be undone. This is a destructive, confirmation-gated action; before deleting, consider exporting first — see
  [Data export](/administration/data-export/).

## See also

- [Programs](/features/programs/) — what a program is and how it groups projects
- [Workspace Settings](/administration/workspace-settings/) — the defaults programs inherit
- [Project Settings](/administration/project-settings/) — the scope below a program
