---
title: Resources & Skills
description: Maintain the Workspace Directory of people and other resources with skills and proficiency, build per-project rosters, and assign people to tasks with fractional capacity — with skill-fit and overallocation warnings.
documentedFor: "0.5"
---

This is for a resource manager or PM who staffs projects and wants to see who's available and who's overloaded. TruePPM models the people who do the work as **resources**. Resources live in a
Workspace-wide [Directory](#the-directory), carry **skills** at a proficiency level, join a **project
roster**, and get **assigned to tasks** at a fractional capacity. When you assign someone,
TruePPM surfaces soft warnings if their skills don't match the task or if they're
overcommitted.

:::note[0.1]
The Directory and the skill catalog shipped in 0.1 and are part of the **Community (OSS)**
edition. **Cross-program** resource leveling and portfolio-wide heat maps are part of the
Enterprise edition.
:::

## People, Directory, Team and Members

Four names, four different things:

| Name | What it is |
|---|---|
| **People** | The workspace destination for capacity, the Directory and rates. It arrives in 0.5 with the [new layout](/features/interface/#the-new-layout-shell-v2). |
| **Directory** | The catalog of everyone, and of anything else you can assign: one record per resource, workspace-wide. |
| **Team** | The people booked on one project, also called its roster. |
| **Members** / **Access** | Login accounts and the role each one holds. Workspace accounts are under **Settings → Members**; who can open a project or program is under its **Settings → Access**. |

A Directory record is not a login account, and being on a Team does not by itself grant access.

:::note[Ships in 0.5]
The name **Directory** lands in 0.5. In 0.4 that page is called **Resource Catalog**, and there is no **People** destination.
:::

## The Directory

A **resource** has a name, email, job role, an optional calendar (to model individual
availability), and a **max units** value expressing capacity — `1.0` is a full-time
equivalent, `0.5` is half-time. Resources are Workspace-level: create them once and use
them across projects.

Selecting a person in the Directory adds `?person=<id>` to the address, so a person can be
linked and survives a reload, even when that person is beyond the first page of the list; on a
phone the link opens their details directly. A link naming someone who no longer exists or is
deactivated opens the list with the first person selected and drops `?person=`. When more people exist than one page returns, a line under the list
reads "Showing N of M people" — search to narrow it.

:::note[Ships in 0.5]
The `?person=` link and the "Showing N of M people" line land in 0.5. In the current release
a selection is not kept in the address, and a long list is cut off without a notice.
:::

In 0.5 a person's name will link to this record from the project's Team detail panel, the
Capacity heat map and the [Rates](/features/cost-model/#people--rates) tab. It will be plain
text when the workspace has the Resources area turned off, and on Rates for a deactivated
person, whose record a link cannot open. In the heat map, press the left arrow from the first
week to reach the name.

The record will also show the person's [hourly rate](/features/cost-model/#people--rates),
read-only, to workspace admins and Rate editors.

When you type a job role in 0.5, both here and in the add form, TruePPM will suggest the roles
already in use, so one role is not spelled two ways in cost by role. You can still type a new
one.

:::note[Ships in 0.5]
The person links, the rate on the record and the job role suggestions ship in 0.5. In the
current release you find a person by searching the Directory.
:::

A resource can also carry an **employee ID** — your organization's own reference for the
person (a payroll or HR number, a badge number, a directory username). It is free text of
up to 64 characters, optional, and not required to be unique. Like `email`, it is HR data:
only a workspace Admin can read or set it (a person can also see the ID on their own
resource), and it is omitted from every other caller's responses. It is the field an HR-system integration matches resources against.

:::note[Ships in 0.5]
The employee ID field lands in 0.5. In the current release a resource has no field for your
organization's own reference.
:::

### AI agents, machines and crews

:::note[Ships in 0.5]
Resource kinds ship in 0.5. In the current release every resource is treated as a person.
:::

In 0.5 a resource will have a **kind**: person, AI agent, machine or crew. Resources you
already have will stay people. A workspace Admin will be able to change the kind of an
existing resource through the API only; no screen offers it. The change will be refused while
the resource has a current booking or an assignment on an unfinished task
([Changing the kind](/api/reference/resources/#changing-the-kind)). The other three kinds
are described by what they can finish, not by hours:

- **Throughput**: units finished per working day at 100%.
- **Concurrency**: tasks in progress at once. This is the resource's max units, so three tasks
  on an agent that holds three will read as full, not over-allocated.
- **Review capacity**: the human hours a day available to review the output, the minutes one
  unit takes to review, and the person who reviews.
- **Usage ceiling** (AI agents and machines): a limit in tokens, iterations or calls. It is a
  note for planning. TruePPM will not count usage against it, and it is never an amount of
  money.

- **Kinds of task**: a throughput, a review time, or both, for one kind of work, such as 20
  documents drafted a day but 5 pull requests reviewed. Whatever is not listed, or left blank,
  will use the figures above.

Finished work waits when review runs out. An agent that finishes 12 units a day, with 2 hours
of review at 15 minutes each, really delivers 8. TruePPM will work that out and mark the
resource **review-bound**. If a number is missing it will say which one instead of guessing.
Each kind of task will get its own verdict, for a day spent only on that kind. The verdicts do
not add up, because each one counts the whole day of review. You will not be able to mark a
task with its kind, and these figures will not change any task's dates.

The hours are the ones your team enters; nobody's review work is measured. Only workspace
Admins and the reviewer will see who the reviewer is.

On a project's Team tab, their capacity there will be a whole number of **tasks at once**,
with no percent of a full-time week and no hours a day. The Over-allocated and
Under-utilized cards will count them, as **resources**; Headcount and the capacity what-if
will count people only.

These resources have no login, do not log time and are not costed in 0.5. An AI agent can be
linked to its entry on the Agents page. The link is a label and gives the agent no access.

A workspace Admin will add one from the Directory: **+ Add resource**, then pick the **Kind**.
The form will show only the fields that kind has, and a **How it appears** card with the
numbers entered so far. The card will also give the server's verdict on them, before you save:
the effective rate, whether review limits it, or which number is missing. While you type, the
earlier verdict will stay up, marked as from the earlier numbers. A kind of task will join the
card once it has a name and at least one of its two figures. If the server cannot be
reached, the card will say so and show no rate.

For the **Calendar**, pick an existing one, keep the workspace default, or pick **Always on**:
a calendar with seven working days a week and no days off, for a resource that works every
day. The first use will add it to the workspace's calendars, and later uses will share it. If
someone gives it a holiday, the next use will add a fresh one.

In the Directory, on the Team tab, in the load grids and on the allocation views, these
resources will be drawn as a square tile with a tool icon instead of initials. So will the
owner of a task on the board, the backlog, the sprint pages, the Schedule and their printed
sheets, and the results of an assignee or command palette search. On the Team tab
a review-bound resource will read **◆ review-bound** in place of its peak percent. Headcount
figures will count people only, and the Rates list will not include these resources.

### Deactivating a resource

Removing a resource **deactivates** it rather than deleting it. Its task assignments are
kept, so the record of who did what survives an off-boarding — which is the moment that
record matters most. Everything that describes the *current* team drops the person
immediately:

- they leave every project roster;
- their load disappears from the resource heatmap, the daily utilization view, and the
  allocation timeline;
- they stop counting toward the project's headcount;
- they stop contributing capacity to the **Team utilization** denominator, so the card
  reports the remaining team getting busier rather than the team getting calmer;
- they drop out of program resource contention and sprint capacity;
- their skill tags stop appearing in the Workspace skill list.

While a resource is deactivated it cannot be added to a roster, assigned to a task, or
tagged with a skill — those writes are refused rather than silently creating a row no
view would show.

:::caution[Deactivating a resource is not off-boarding]
Deactivating a resource only changes the *Directory* record. It does **not** revoke the
person's login, their project memberships (so their role on every project, and any
organization-level authority derived from it, stays in place), or their API tokens. To
off-board someone, deactivate the member in **Settings → Members** (which also revokes
their sessions and Personal Access Tokens) and remove or downgrade their project
memberships under each project's **Settings → Access**. The deactivate confirmation in the
Directory says the same.
:::

**Restoring** the resource reverses all of it, including the roster memberships the
deactivation removed. A membership somebody had already ended by hand stays ended — a
restore puts back what the deactivation took away and nothing else.

## Skills and proficiency

A **skill** is a Workspace-level tag (optionally grouped into a category). Tag a
resource with the skills they have at one of three proficiency levels — **Beginner**,
**Intermediate**, or **Expert**. Skill names are de-duplicated case-insensitively, so
"React" and "react" resolve to the same skill.

Tag skills inline from a resource's detail panel: choose a proficiency, then search the
catalog under **+ Add skill**. Each selection is added immediately and the search clears,
so you can tag several skills in a row; skills already on the resource are hidden from the
results.

## Rosters and assignments

- **Project roster** — add resources to a project before (or without) assigning them to
  specific work. A roster entry can override the resource's job role or capacity for that
  project. The **capacity override** says "this person is only half on this project"; see
  [what the capacity override governs](#what-the-capacity-override-governs).
- **Task assignment** — assign a resource to a task at a fractional **units** value (e.g.
  `0.5` for half their capacity). Assigning someone who isn't yet on the roster adds them
  automatically.
- **Handing a task over** — from 0.5 you will select **Replace** beside a person in the task
  panel and pick someone else. The new person takes over the same units in one step, and the
  [load check](#checking-load-as-you-assign) applies to them as it does to any assignment.

![The Team roster tab in 0.4, listing each person with role and availability](../../../assets/screenshots/resources-roster.webp)

### Booking people from the Team tab

:::note[Ships in 0.5]
Booking from the Team tab ships in 0.5. In 0.4 the roster shows each person's role, skills
and availability, as in the picture above, and there is no booking.
:::

From 0.5 the project's **Team > Roster** page will show, for each person:

- **This project**: the share of their full time booked here, with − and + to change it in
  steps of 5%.
- **Dates**: the first and last day of the booking. Select them to change the dates.
- **Fullest week**: a bar and a line of text naming each share in the week that is furthest
  over the person's ceiling, or closest to it, over the next eight weeks.
- **Ceiling**: the most they can carry that week, from their max units or a lower
  [workspace availability](#workspace-availability).
- **Peak**: their load that week, marked **▲** and **Over** when it is above the ceiling.

Someone with no booking is offered the eight weeks shown. To book or change a booking:

1. Change the share or the dates. Nothing is saved yet. TruePPM checks the change and says
   whether it fits.
2. If it fits, select **Save booking**. At 0% the button reads **Remove booking**.
3. If a week breaks, the row shows which one, what it comes to and what adds up to it. You
   can take **shorter dates** or **later dates** if some fit, which are checked again before
   you save, or type a reason and select **Save over the ceiling**. On a phone this opens as a
   sheet from the bottom of the screen.

If the check cannot run, or the save is refused, your change stays on the row and nothing
is saved over the ceiling. The rules behind the verdict are in
[Checking an allocation before you save it](#checking-an-allocation-before-you-save-it).

Booking and seeing load need the **Resource Manager** role or above. Everyone else on the
project will see the booked share and dates, and **Withheld** for load, ceiling and peak.
A Resource Manager also sees **withheld** where a figure includes work on a project whose
load they cannot read. It never means zero. On an archived project bookings can be read but
not changed.

### Checking load as you assign

:::note[Ships in 0.5]
The check before an assignment is saved ships in 0.5. In 0.4 an assignment saves first and
an over-allocation is shown afterwards.
:::

From 0.5 TruePPM will check a person's load on every project before it saves an assignment.
This applies wherever you give a task to a person with a percentage: the task panel (opened
from the schedule, board, grid or sprints), the task form, and a bar on **Team > Allocation**.

- **It fits.** The assignment saves, and the panel says what their fullest week comes to.
- **It goes over their ceiling.** Nothing is saved. The picker shows the first week that
  breaks, what it comes to and what adds up to it. Give a reason and select **Save over the
  ceiling**, or cancel. The task form has its own Save, so there the button reads **Accept the
  overage**. The reason is kept in the task's activity. On a phone this opens as a sheet from
  the bottom of the screen.
- **Load not checked.** The assignment saves, and the message says why there was no answer:
  the person isn't on the roster of a project where you can see load, the task has no
  scheduled days left, it is a kind of task that adds no load, or it runs longer than the
  check covers. It does not mean the person has room. A new task is not checked in the task
  form, because it has no scheduled dates until it is saved.
- **The check could not run.** Your change is held, and you can check again.

Assigning needs the **Resource Manager** role or above. These are not checked, and save and
warn as before: naming people while typing a schedule row, pasting rows, adding an owner to
several rows with bulk edit, using **Copy assignees** after duplicating rows, and importing a
file.

## Assignments across projects

Opening a person's card in the Directory will answer the first
question a resource manager has — *what is this person working on?* The detail
panel will gain an **Assignments** section that lists every task the resource is
assigned to, **across every project**, grouped by project. Each task row links to
that task in its project schedule, and each project heading links to that project's
allocation view, so you can drill from the Directory straight into the work.

![Program resource contention: people staffed across projects in overlapping windows, flagged over-allocated by week](../../../assets/screenshots/program-resources.webp)

Every row shows the task's status, percent complete, and the resource's allocation
on that task (the raw `units` fraction of their capacity). A neutral summary — for
example *"3 tasks across 2 projects"* — sits at the top. The view does **not** compute a utilization score, flag overallocation, or roll up across
programs — cross-program resource leveling and portfolio heat maps remain part of
the Enterprise edition.

Because task and project names are project-scoped, the Assignments section will be
visible only to a **workspace Admin**. Everyone else, project admins included,
still sees the rest of the resource card
(role, capacity, skills) but not the assignments list. The view reaches into every
project in the installation, and a project-level role does not carry that far: any
account can create a project and become its Owner, so a project role cannot stand in
for installation-wide authority.

### Change several allocations at once

:::note[Ships in 0.5]
Editing from the Assignments section ships in 0.5. In 0.4 the list is read-only, and each
allocation is changed on its own task.
:::

From 0.5 you will be able to give several of a person's assignments the same allocation in
one save, across projects:

1. Open the person's card in the Directory and select **Edit allocations**.
2. Select the assignments, or use **Select all**, and enter the new allocation as a percent
   (1 to 200).
3. Select **Save**. Every selected assignment changes, or none does.

Only rows on projects where you hold the **Resource Manager** role or above will have a
checkbox. Seeing the list as a workspace Admin does not let you change work on a project you
don't staff, and archived projects stay as they are.

Before you can save, the person's load is checked with the whole selection counted, so two
increases that each fit alone are still caught when they don't fit together. If the change
takes the person over their ceiling, you will see the
[same warning as for a single assignment](#checking-load-as-you-assign) for each
project it breaks on, one after the other. Each needs its own reason, which is kept in the
activity of that project's tasks. Up to 50 assignments can change at once.

To see what someone is working on **within the projects you are a member of**, read
`GET /api/v1/task-resources/?resource=<id>`, which is scoped to your own
memberships and needs no elevated role.

## Skill-fit and overallocation warnings

You can attach **skill requirements** to a task — the skills (and minimum proficiency) the
work needs. When you assign a resource, TruePPM evaluates the fit and returns it with the
assignment:

![The Team heatmap tab: average utilization, over-allocated and under-utilized counts, and a per-person weekly utilization grid](../../../assets/screenshots/resources-heatmap.webp)

- **Exact** — the resource meets every requirement.
- **Partial** — some requirements met, some short on proficiency.
- **Missing** — the resource lacks one or more required skills (listed explicitly).

Separately, if a resource's committed allocation on any single working day exceeds their
max units, the assignment comes back with an **overallocation** warning naming that day.
Both checks are **soft** — they inform the assigner but never block the assignment, so you
stay in control.

The overallocation check windows by date against the same calendar-aware engine as the
heatmap, so the two cannot disagree about who is overcommitted: three 80% tasks that never
share a working day are 80% allocated, not 240%. Two consequences are worth knowing:

![The utilization heatmap grid, zoomed: each cell shows a person's committed percentage for that week, with a lighter cell for a week with no allocation](../../../assets/screenshots/resource-heatmap-cells.webp)

- **Non-working days are not conflicts.** Spans that meet only across a weekend, or only
  on a calendar exception, do not stack. A resource's own calendar wins over the
  project's, exactly as it does on the heatmap.
- **A task with no scheduled dates counts against every day.** An unscheduled task has no
  window that could rule out an overlap, so it is treated as concurrent with everything
  else. This keeps the warning meaningful on a project whose schedule has not been
  calculated yet — which is often when the first assignments are made.
- **A very large project may show a partial roster, and says when it does.** The
  allocation timeline and the program contention view cap how many assignments one
  response carries. The cut always lands on a whole person: someone is either shown with
  every one of their in-window tasks, or left out and counted in a notice above the list
  ("Showing 40 of 62 resources"). Nobody is ever shown with only part of their work,
  because a partial view of a person would under-report exactly the overcommitment these
  views exist to surface. The cap is set clear of the supported project size, so you
  should not meet it. If you do, the notice names the remedy that surface actually
  offers: the project allocation timeline can narrow the window or search by name, and
  the program contention view — which has no filters yet — points you at a member
  project's Resources view instead.

:::note[Ships in 0.5]
Over-allocation is never signaled by color alone: an over-allocated cell, bar or
row in the Utilization grid, the Team heatmap and its cell drawer, the allocation
timeline and the program Resources tab also carries a **▲**. So do the warning
shown after you assign someone and the over-allocated chip on a task. In 0.4 some
of these views mark it with a color or a dot alone.

The skill warning stays soft. Over-allocation will also be
[checked before the assignment is saved](#checking-load-as-you-assign) in the web app, where
going over someone's ceiling needs a reason.
:::

## Team utilization on the project Overview

The project Overview carries a **Team utilization** KPI card: this week's committed
load as a percentage of the team's working capacity. It is computed from the same
calendar-aware engine as the resource heatmap — hours per day × units × working
days, with a resource's own calendar winning over the project's — so the Overview
card and the heatmap cannot disagree about how loaded a team is.

:::note[Ships in 0.5]
The new layout's Overview will not carry this card. It stays on the previous layout's
Overview, and `team_utilization_pct` stays in the overview API.
[#5638](https://gitlab.com/trueppm/trueppm/-/issues/5638) tracks whether it returns.
:::

Three details are worth knowing:

- **The window is the current week (Monday–Sunday).** The card answers "how loaded
  is this team *now*", so work scheduled for next month does not raise it. A
  project-lifetime average would read as calm straight through a crunch week.
- **Everyone measured counts on both sides.** The population is the project roster
  plus anyone holding an assignment this week. A rostered person with no
  assignments is idle capacity and lowers the percentage; someone assigned without
  being on the roster still brings their own capacity, so they cannot show up as a
  phantom overallocation. A per-project **capacity override** on the roster wins
  over the resource's default max units — as it does on every other per-project
  capacity read; see [what the capacity override governs](#what-the-capacity-override-governs).
- **A task's load is measured over its full span, not its remaining work.**

  The heatmap and the Team utilization card both window a task's assignments
  on its **span** (`scheduled_start` through finish — see [the bar vs. the
  remaining-work window](/features/schedule/dates/#the-bar-vs-the-remaining-work-window)),
  not on the narrower *remaining-work* window that `early_start` shrinks
  toward as a task approaches completion. A person's allocation on a task
  does not shrink just because they finished part of it — reporting progress
  moves a task closer to done; it does not delete the load they were
  assigned in the first place.

**0%** is a real reading — it means nobody is allocated this week. When the ratio
is genuinely undefined the card is muted and says why, rather than showing a blank:

| The card says | It means |
| --- | --- |
| `Needs people on the project roster` | The project has no roster and no assignments, so there is nothing to measure. |
| `Roster has no working hours this week` | Everyone on the roster is at zero capacity, or every calendar is closed for the whole week. |

Clicking the card opens the Team view, which is available to the **Scheduler** role
and above; for a Member or Viewer the card is a static read rather than a link into
a permission error.

The Team summary's **over-allocated** count above the heatmap counts the resources with a red
cell in its next 8 weeks, so it uses the same capacity as the grid: the resource's units on
this project's roster and the project calendar when it has no calendar of its own. The
**Over-allocated** tile on the project Overview, shown to Schedulers and above, measures
against each resource's default units and own calendar instead (from 0.5, both counts will use
[workspace availability](#workspace-availability) where it is lower), so the two can differ
for someone on a part-time roster
slot or in a week with a project holiday. The Team summary is also not shown until the
schedule has been computed, where the Overview reads 0.

## What the capacity override governs

A roster entry's **capacity override** is a statement about *this project*: "this person
is only half on this project." Since 0.4 every capacity figure scoped to a single project
measures against it rather than against the resource's Directory-wide max units:

- the **resource heatmap** and the **Team summary** (weekly percent, over-allocated count)
- **daily utilization** and its load bands — on track, at risk, over
- the **Team utilization** KPI card on the project Overview
- the **allocation timeline** on the project's Team view
- the **overallocation warning** shown when you assign someone
- the **overallocated** row in the project's attention feed, and the overallocation
  indicator on a task
- the **sprint capacity** preflight panel

Two things it deliberately does not change:

- **Cross-project views keep the resource's own max units.** A person's row in a
  program's **resource contention** view spans several projects at once, so there is no
  single project whose override applies — and the overrides are slices of one person's
  time rather than capacities that add up. That view states the whole person.
- **`0` means zero, not "unset."** An override of `0` is a real value — rostered on this
  project, holding no capacity here — and is never read as an absent override. Clear the
  field instead to fall back to the resource's max units.

:::note[Ships in 0.5]
In 0.4 the API returns a person's capacity on a project without saying which of the two
values it is. From 0.5 it will name the source, so an integration or an assistant can tell
"half on this project" from "works half-time", and it will return the hours behind each
load percent. The **overallocated** row in the attention feed will state the capacity it
measured against, for example "Allocated 60% — over capacity (50% on this project)". The
fields are listed in the
[resources API reference](/api/reference/resources/#project-resource-roster).
:::

## Workspace availability

:::note[Ships in 0.5]
In 0.4 a member's [availability baseline](/administration/workspace-settings/#availability-baseline)
is stored and changes nothing on a project. This section describes 0.5.
:::

A workspace admin can record that someone is available for only part of full time, for
example 80% from July to September. That baseline will **cap** the person's capacity:

- **The lower figure wins; they are not multiplied.** Someone at 60% max units with a 60%
  baseline is available 60%, not 36%. A 50% capacity override with an 80% baseline stays 50%.
- **Only the days it covers count.** Both dates are inclusive and an empty date is open-ended.
  A task before the baseline starts is measured against the usual capacity. Where a view
  shows one percentage for a whole window, it is the lowest in that window.
- **100% means "not set".** It never lowers a max units value above `1.0`. `0%` is a real
  value: the person has no capacity on those days, and any work assigned on them is over capacity.
- **It needs a linked person.** A resource with no user account has no baseline.
- **Not everyone sees it.** On a project, the **Scheduler** role and above will see the capped
  capacity and what it changes. A Viewer or Member will see the usual capacity, with nothing
  to say that a colleague is available for less, except in their own figures. So the same
  person can read as over capacity to a Scheduler and not to a Member.

It applies to every view listed above, to a program's resource contention, to load across
projects and to the allocation check. Two 45% bookings on a person at 80% will be over
capacity, where before they fit. The API says when the baseline set the number
(`member_availability`), to the same people. The note on the baseline is shown only with the workspace member,
never on a project.

The overallocation indicator on a task changes for a second reason: it compared every
assignee against a flat 100%, with no capacity figure at all. From 0.4 it reads the same
capacity as everything else, so a person whose **max units** is not `1.0` is affected even
with no override — someone at `1.5` stops being flagged at 130%, and someone at `0.8`
starts being flagged at 90%. An assignee with no linked resource still uses 100%.

:::note[Ships in 0.5]
In 0.4 the overallocation indicator on a task, the attention feed's **overallocated**
row and the assignment warning count only resource assignments, so a task that has an
assignee but no resource assignment adds no load. From 0.5 those three will measure a
person's own load: the units of resources linked to their user account, on any open
task in the project, plus an assumed full-time `1.0` for each open task assigned to them
that carries no assignment of theirs. Someone else's assignment on a task you own will
no longer count toward your load.

When that assumed load is part of the over-capacity day, the task's indicator tooltip
and the attention row will say the figure includes an estimate. An assignee-only task on
some other date does not trigger the note. Adding an assignment with units removes the
estimate, but only if the assignment is on a resource linked to the assignee.

The same estimate will reach every other capacity figure in 0.5: the heatmap, daily
utilization, the Team summary's over-allocated count, the Team utilization card on the
Overview, the weekly over-allocation email, the cross-project **People** load and the
schedule what-if. See [assignee-only tasks](#assignee-only-tasks).
:::

### Assignee-only tasks

:::note[Ships in 0.5]
In 0.4 a task with an assignee but no resource assignment adds no load to the heatmap,
daily utilization, the Team summary, the Overview card or the weekly email, and nothing
says so.
:::

A task has two ways to say who works on it: its **assignee** (one person, no units) and
its **resource assignments** (one or more resources, each with units). Capacity is
measured from resource assignments. From 0.5, an open task whose assignee holds no
resource assignment on it is counted as if that person were assigned **full time
(`1.0`)** for the task's span, on the resource linked to their user account. "Open"
means not complete, not in the backlog, not an epic and not a recurring task.

- **The utilization figures use the same rule**: the heatmap, the Resources summary, the
  Overview tiles, the People load view, the what-if preview, the over-allocation email and
  the indicator on a task. Four surfaces do not yet count this estimate (#5290): the
  allocation timeline, program resource contention, the booking-conflict check and sprint
  capacity. They still read resource assignments only, and each will say so where you read
  it, as will My Work's **Load vs target** card (built on sprint capacity) and the
  roster's **Load** definition.
- **Estimated figures are marked.** A heatmap week or a utilization day that includes an
  estimate is flagged in the API (`util_includes_estimate`, `includes_estimate`), and the
  over-allocation email says when an over-capacity line includes one.
- **Adding a resource assignment for the assignee replaces the estimate** with the units
  you set. A retained assignment on a deactivated resource of theirs also stops the
  estimate, so a person who has left is not counted again through it.
- **The assignee follows reassignment.** From 0.5, removing or re-pointing the assignee's
  assignment through the task's Assignees or the assignment endpoints will hand the task to
  the newly assigned person, or the next one by resource name, or leave it unassigned; adding
  an assignment to an unassigned task the same way will set the assignee. Only project members
  with a linked user account qualify. On a summary or phase task a stale assignee will only be
  cleared, never replaced. Inline `@owner` authoring will leave the assignee alone, and so will
  linking a resource to a different user account.
- **An assignee with no linked resource adds no load anywhere.** There is no capacity to
  measure it against. `GET /projects/{id}/utilization/` counts these tasks in
  `unlinked_assignee_task_count`; link a resource to the person, or assign a resource
  with units, to make the work count.
- **The Resources Utilization view will say so.** Above the grid, a note will give the
  number of open tasks counted as an estimate and the number not counted at all.

## Load across your projects (People)

:::note[Ships in 0.5]
The cross-project load view and `GET /api/v1/me/people-load/` ship in 0.5, in
the [new layout](/features/interface/#the-new-layout-shell-v2). In 0.4
you read load one project at a time, on that project's resource heatmap.
:::

In the new layout, the rail's **People** item opens `/people` on the **Capacity**
tab: a heat map with one row per person and one column per week, eight weeks from
the current one. The [Directory](#the-directory) is the second tab,
labelled **Directory**. Workspace admins and Rate editors also get a
[**Rates**](/features/cost-model/#people--rates) tab. A person's cell is their load that week across every project where
you hold the **Scheduler** role or above. That is the same role you need to read a
project's own resource heatmap, so this view never shows you load you could not
already see one project at a time. A Member or Viewer role on a project, and a
program role on its own, adds nothing. Draft projects are left out. A project whose team has not shared its capacity signal with your role band is left out too.

- **Load = days counted ÷ capacity, time off removed.** On each working day, each project
  counts the larger of the person's assigned units and their
  [booking](#booking-people-from-the-team-tab) there, and the projects are added up. Tasks
  use up a booking and do not add to it: booked at 60% with 40% assigned is 60%, and with
  90% assigned is 90%. Capacity is their
  default units (the Directory record's capacity, not a per-project override) on each
  working day of their own calendar, or Monday to Friday when they have none.
  Time off on their calendar removes that day's capacity.
- Cells are banded **<40 · 40–59 · 60–79 · 80–100 · ▲ 101–115 · ▲ >115** percent.
  Over-allocated cells carry a **▲** as well as a color, and a line above the grid
  says how many resources are over capacity in the range. That count will include AI agents,
  machines and crews from 0.5.
- A week with no capacity (all of it time off, or 0% availability) shows a dash, not 0%.
  If there is any load in it, it is over-allocated and carries the **▲**, and the **≈** when
  that load is an estimate.
- A **dotted line** under the figure will mark a week where a booking adds load no task
  covers yet. Someone booked with no tasks will show at their booked share, not as free.
- **△** will mark a week that is not over 100% as a whole but is over capacity on its
  busiest day. The [booking check](#checking-an-allocation-before-you-save-it) judges a week by its busiest day and
  this grid averages the week, so a week at 90% here can still refuse a booking. Time off
  counts as load in that check. Only load you can see sets the mark.
- The grid is keyboard navigable: Tab reaches one cell, and the arrow keys, Home
  and End move from there.
- **Opening a week.** Click a cell, or press Enter or Space on it, to list the projects,
  bookings and tasks behind its figure, each task linked. A booking shows its share, its dates
  and the days it adds beyond the project's tasks. A task counts its units on each working
  day it covers that week, so half-time work on two days is 1 day, and the days of load
  over the days available give the cell's percent. A completed task still counts the units
  assigned on it. A task marked **≈** counts as full time because it has an assignee but
  no resource assignment. The list covers the same projects as the grid. Projects that are
  withheld are counted in the note, never named.
- The page states the definition and when the figures were computed. Both come
  from the server.

If you hold Scheduler or above on no project, or nobody is on those projects'
rosters or has work in the range, the view says **No load in this range**. If you
hold Scheduler or above but every such project's team has not shared its capacity
signal with your role band, it says **Load is withheld for your projects** and
counts them. A count of projects withheld for that reason also shows under the grid
whenever it is above zero; projects you hold below Scheduler on are not counted in it. The resource manager home shows the same grid (see
[The new layout](/features/interface/#the-new-layout-shell-v2)).

The week behind a cell is `GET /api/v1/me/people-load/{resource_id}/`
([reference](/api/reference/resources/#one-persons-week)).
The figure is `people[].cells[].load_pct` on `GET /api/v1/me/people-load/`
(parameters `week_start`, `weeks` from 1 to 26, and `program` to count one
program's projects only). It is a different figure from a sprint's capacity panel,
which covers one sprint on one project; the
[metric vocabulary](/features/metric-vocabulary/) explains the difference.

## What if we hire one more

:::note[Ships in 0.5]
The capacity model and `GET /api/v1/me/capacity-what-if/` ship in 0.5, in the
[new layout](/features/interface/#the-new-layout-shell-v2). In 0.4 there
is no such model.
:::

**What if we hire one more?** under the Capacity heat map will open `/people/what-if`. It
answers one question over the next 13 weeks: if one more person with this role started on
this date, how much of the work that takes that role's people over 100% could they absorb?
**Nothing is saved or booked.** No assignment, resource or record of the question is
written.

You will set:

| Input | Starts at | What it does |
| --- | --- | --- |
| Role | The role with the most person-weeks over 100% | Only people with the same job role give up work. Case and spacing are ignored |
| Start date | The Monday four weeks from this one | Work moves from the first **whole** week on or after it |
| Ramp-up, and productivity in the first week | 4 weeks, from 25% | Productivity rises evenly to 100% in the week after the ramp ends. 0 weeks means full from the start |
| Weekly capacity | 100% of a full-time week | A part-time hire takes less |
| Takes work from | Every project the model counts | Overflow on an unticked project stays where it is |

The page will show two heat grids on one week axis, **Before** and **After**, with the hire
as an outlined "modeled seat" and their start week marked. On a phone it shows one grid at a
time, six weeks wide. Two figures sum it up:

- **Person-weeks over 100%**: one person with load past their capacity in one week counts
  once. Bookings count, as on the heat map, so a hire can take over booked time too.
- **Peak after the start date**: the highest weekly load of any one person with the role
  from the hire's first whole week on. It can't be computed if the hire starts after the 13
  weeks, or if nobody with the role has capacity after the start date (0% availability, or
  time off, for example). The page will say which.

Under them, the page says what the hire does **not** fix and why: overflow before the start
date, more than the hire can take that week, or work on projects they take nothing from.
Overflow in other roles is counted apart, because this hire does not change it.

How the model works:

- Only the part of a week above 100% moves. A person who is not over keeps all their work.
- When the hire can't take everything in a week, the most loaded person is relieved first.
- The hire works Monday to Friday with no time off.
- The people and their load are the [Capacity view's own](#load-across-your-projects-people):
  projects where you hold **Scheduler** or above whose team shares its capacity signal with
  your role band. A project you can't read load on adds no person and no number. The
  Capacity view's full-time estimates are included too, and marked **≈**.

**Copy link** will copy the inputs, never the result: whoever opens it gets the same question
answered from the projects *they* can read, and a project they can't is left out and counted.
**Reset** goes back to the starting inputs.

The API takes the same inputs as query parameters: `role`, `start`, `ramp_weeks` (0 to 13),
`ramp_from` (0 to 100), `capacity` (10 to 100) and `projects` (comma-separated ids; leave it
out for every project, send it empty for none).

## Checking an allocation before you save it

:::note[Ships in 0.5]
Bookings and the allocation check, `POST /api/v1/allocations/`, ship in 0.5. In the web app
you book people [from the Team tab](#booking-people-from-the-team-tab) and
[check load as you assign](#checking-load-as-you-assign); the check is also in the API and MCP server. In 0.4 there is no booking: you set a roster entry's capacity
override or assign task units, and you see over-allocation after saving.
:::

A **booking** holds a share of one person's full time on one project, every week
from a start date to an end date. A project has one booking per person. Send it
with `?dry_run=1` to get the verdict without saving anything:

- The ceiling is the person's own **max units**, so someone at `0.6` is over at 70%. A
  lower [workspace availability](#workspace-availability) replaces it on the days it covers.
- Each week is judged on its busiest day across every project, counting only the
  days of that week inside the booking's window. If the person's availability changes
  during the week, it is judged on the day furthest over that day's ceiling. On a project, the booking and the
  person's assigned task units are not added together: the larger one counts.
  Tasks without scheduled dates, completed tasks, backlog tasks and a bare assignee
  do not count. Draft projects do not count; archived projects do, as on the
  people load view.
- Non-working days on the person's calendar inside the window take that part of
  the week out of their capacity, shown as a **time off** percentage.
- A week **breaks** when the booking leaves it over the ceiling and higher than it
  is without the booking. Only a breaking week refuses a save, so lowering a
  booking, or booking into a week that is already over for other reasons without
  adding to its busiest day, is never refused. Such a week shows as **over**.
- If a week breaks, the verdict names the first one, lists what adds up to it, and
  says what each way out would leave: **shorten** (end before that week), **move**
  (same length, the first later start within 26 weeks that breaks nothing) or
  **accept**.

**Whom you can check, and what you see.** The check follows the same rules as the
people load view. You can check a person only if they are on the roster of a live,
non-draft project where you hold the Resource Manager role or above; anyone else
gets the same answer as a person who does not exist. Load on a project whose
per-person load you can read there (Resource Manager or above, and the team shares
its capacity signal with your role) is shown by name and percent. Load on any other
project still counts toward the verdict, but it is not displayed as a number: it
appears as one unnamed **other work** line with no percent, and every figure that
includes it (that week's load, the peak, a resolution's peak) is empty and marked
`withheld`. This is not a privacy guarantee: because the check answers whether a
booking fits, load you cannot see can be inferred from repeated checks.

Bookings count in this check, the assignment check, the roster load below,
[the People capacity grid](#load-across-your-projects-people), the hire model and the
over-allocated count on a project's Overview. Project and team utilization, the allocation
timeline, program resource contention, sprint capacity and the weekly over-allocation digest
read assigned task units only, so a booking with no tasks behind it does not show there. Each
of those says so beside its figures. So do the over-allocation items in a project's attention
feed, the warning after an assignment is saved, the warnings at sprint activation, My Work's
**Load vs target** card, the board card's capacity figure and the task's over-allocated chip.

Saving a booking that is over the ceiling is refused unless you accept the overage
**with a reason**. The reason, the week it first breaks and who accepted it are kept
on the roster entry until a save leaves no week over (lowering a booking while the
person stays over keeps the record), and the person gets an inbox notification if their
resource is linked to a user account and someone else made the booking (the
project is named only if they are a member of it). If the check
cannot run, nothing is saved. Checking, saving and accepting all need the
**Resource Manager** role or above on the project.

**Assigning a task.** `GET /api/v1/projects/{id}/assignment-check/` will give the same verdict
for assigning a person to a task, over the task's remaining scheduled days: the load they
have now, the load they would have, their ceiling and the first week that breaks. Anyone who
can assign people on the project can ask. An assignment is held against the ceiling only when
the request asks for it, and it can then be saved over the ceiling with a reason, which is
recorded in the task's activity. Otherwise assigning task units still warns and saves. Some
assignments are not judged, and the answer says why: the person is on no roster you manage,
the task has no days left on the schedule, or it is a task that adds no load.

**The whole roster.** `GET /api/v1/projects/{id}/roster-load/` will list every person on a
project's roster with their booking there, their ceiling, their fullest week and what adds up
to it, over eight weeks from this Monday unless you ask for others. Every project member can
read it and see the bookings. Load, ceilings and the over flag are for the Resource Manager
role and above, and follow the same rules about work on other projects as the check.

**Agents.** A read-only agent token will be able to ask whether a booking fits, through
`GET /api/v1/projects/{id}/allocation-check/` or the MCP tool `get_allocation_check`. It
gets the verdict its owner would get, with two differences: load on a project that is
closed to agents is withheld from it, and a person who is only on the rosters of such
projects cannot be checked. It cannot save a booking or accept an overage.

## What a resource manager can do today

1. Maintain the Directory (name, role, capacity, calendar). From
   0.4, email addresses can be **set only by a workspace Admin** — creating and
   editing a Directory record needs the workspace Admin role (a Project Manager or Project
   Admin no longer can), and a write that includes `email` is held to the same floor
   that already governs reading it back. The seed import and MS Project import can
   still create Directory records without it, by design (see the import exception below). Anywhere the
   resource serializer renders a resource — the Directory **and** a
   project's roster (`resource_detail` on `GET /api/v1/project-resources/` expands
   the same serializer) — email is not returned to anyone except a workspace Admin
   and the person the resource represents. Both surfaces are readable by every
   signed-in user with access to the project or the Directory, so echoing every
   address, or letting any project creator overwrite one, would make either one an
   org-wide address book with no read protection at all. The project and program
   **resource-allocation** views and the project **seed export** build their
   responses separately from that serializer and still include `email` for
   resources attached to a project you administer.
   **Linking a resource to a person.** "Me" on a resource (`is_me`), and the Board
   **My tasks** view (`?mine=true`), follow the resource's linked user account, never
   its email address. A resource with
   no linked account is never yours, even when its email equals your sign-in email.
   From 0.5, a one-time migration will link each unlinked resource to the account
   whose email matches it case-insensitively, but only when exactly one account
   matches and that account has no linked resource already; ambiguous, unmatched and
   already-covered rows stay unlinked. If you had a second, unlinked resource with
   your email next to a resource already linked to you, tasks assigned to that
   duplicate counted as yours by email before the upgrade; after it, they drop out of
   your Board **My tasks** because the duplicate stays unlinked. From 0.5, a workspace
   Admin will link and unlink a resource in **People › Directory**: select the
   resource, then under **Linked account** choose **Link account** and pick a
   workspace member, or choose **Unlink**. A resource created after the upgrade (in
   the Directory, through the API, or by MS Project import) starts unlinked and becomes
   "me" for that person once it is linked. A person can have only one linked resource:
   linking someone who already has one is refused and names that resource, so unlink
   it first (a deactivated resource still holds its link, and you can unlink it while
   it is deactivated). Deactivated members are not offered. Every link and unlink is
   recorded in the [audit log](/administration/audit-log/) as `resource_user_linked`
   or `resource_user_unlinked`. Linking or unlinking also changes which resource's rate
   prices that person's logged hours in the [cost model](/features/cost-model/), and cost is
   computed live, so a link can re-cost their past hours. The API is `POST` / `DELETE`
   `/api/v1/resources/{id}/link-user/`, and the linked account's id is returned as
   `user` on a resource to workspace Admins only.
2. Maintain the Workspace skill catalog and tag resources with proficiency (in 0.5 this needs the workspace Admin role).
3. Build per-project rosters with role and capacity overrides.
4. Assign resources to tasks at fractional capacity.
5. Define per-task skill requirements and see skill-fit on assignment.
6. See overallocation warnings when someone is overcommitted.
7. View project utilization across the team, on the resource heatmap and as a
   this-week percentage on the project Overview.
8. See, from a resource's card, every task they are assigned to across all
   projects — grouped by project (shipped in 0.4, read-only there). Changing
   [several allocations at once](#change-several-allocations-at-once) from it ships in 0.5.
9. Deactivate and restore resources — deactivation takes the person off every
   roster and out of every capacity figure while keeping their assignment history,
   and restore reverses both (shipped in 0.4). Remove them from a roster (cascading
   task assignments when forced).

**Deactivating or restoring a resource in the Directory requires the
workspace Admin role (since 0.4)** — it soft-deletes a shared record and recalculates
the schedule of every project that person is assigned to, including projects the
actor cannot see. Taking someone off *your* project's roster is unchanged and stays
with the Resource Manager role.

## API

The Directory and assignment surfaces are exposed under
`/api/v1/resources/`, `/api/v1/skills/`, `/api/v1/resource-skills/`,
`/api/v1/project-resources/`, `/api/v1/task-resources/`, and
`/api/v1/task-skill-requirements/`. Reading resources requires any authenticated user.
Creating and editing Directory records and editing the skill catalog (including
tagging a resource with a skill) require the **workspace Admin** role rather than a
project role, since a project role is self-grantable by creating a project. This
applies to the Directory endpoints. Imports are a stated exception: the seed import
(`POST /programs/import_seed/`) and the MS Project import can still create Directory
records, skills and skill tags without workspace Admin. An import has to land its
people somewhere, and the importing account already holds the project role (or owns the
program) the import runs under. The abuse bound is a per-import cap, not a role:
`IMPORT_MAX_RESOURCES_CREATED` (default 200) for resources and
`TRUEPPM_IMPORT_MAX_SKILLS_CREATED` (default 200) for skills on a JSON seed import;
past a cap the import reuses existing rows, skips the rest and reports a warning. See
[Import limits](/administration/configuration/limits/).

In the web UI, the **+ Add resource** button, the resource edit form, skill tagging,
and the roster's inline "Create as a new resource" option are shown only to a
workspace Admin. Everyone else sees the Directory read-only and picks from existing
resources when building a roster. A Project Manager gets workspace Admin from
**Settings → Members**, granted by an existing workspace Admin (or by your identity
provider). Rosters and task assignments still need the **Resource Manager** role or
above on the project. Setting `email` on a create or edit also requires the workspace
Admin role: a request that includes `email` without it gets a `400`.

:::note[Ships in 0.5]
The workspace Admin requirement above ships in 0.5. In the current release, creating
and editing Directory records requires the **Project Manager** or **Project Admin**
role on at least one **active** project, and editing the skill catalog, rosters, and
task assignments requires the **Resource Manager** (Scheduler) role or above on at
least one **active** project. Since 0.4, roles held on an archived or deleted project
do not count. Setting `email` is the one exception in the current release: it
already requires the workspace Admin role.
:::

`POST /api/v1/skills/` de-duplicates on the case-insensitive normalized name, so
posting a name that already exists is not an error. Telling the two apart from the
status code — `201` when the skill was added to the catalog, `200` when an existing
row is returned unchanged — shipped in 0.4; before it, the endpoint answered `200` in
both cases. The response body is identical either way, so a client that needs to
know whether it created the skill must read the status code.

Since 0.4 the following four surfaces require the **workspace Admin** role
rather than a project role:

| Surface | Why |
| --- | --- |
| `DELETE /api/v1/resources/{id}/` and `POST .../restore/` | Soft-deletes a shared record and recalculates every project the person is assigned to. |
| `email` on Directory records, on a project roster's expanded resource detail (`GET /api/v1/project-resources/`), `?search=` by email, and *writing* `email` on a Directory create or edit | The Directory and project rosters are readable by every signed-in user with access; a project role would make either one an org-wide address book, whether by reading it off every row or by overwriting one to redirect who it belongs to. |
| `?include_deleted=true` on the Directory | Enumerates the deactivated pool. |
| `GET /api/v1/resources/{id}/assignments/` | Returns task and project names for one person across every project in the installation. |

Each of these reaches the whole installation, and a project role cannot bound it:
project creation is deliberately open, so any account can hold Owner on a project of
its own. A workspace role is different — it is granted from **Settings → Members** by
someone who already holds it (or by your identity provider, if you use SSO), so it
cannot be self-assigned. If you are the only administrator of a fresh install, you
already have it: an account with Django superuser rights and no workspace membership
row resolves to workspace Owner. Use `GET /api/v1/task-resources/?resource=<id>` for the membership-scoped
view of one person's assignments.
