---
title: View focus
description: A per-user lens that organizes each project around the hat you're wearing — PM, Scrum Master, or both — without changing anyone's access.
documentedFor: "0.5"
---

:::note[Added in 0.3]
View focus was added in 0.3.
:::

If you wear two hats — running the waterfall program **and** facilitating the agile
team — **View focus** lets you tell TruePPM which one you're wearing right now. The app
then leads with the surfaces that hat cares about. Nothing about your data, your
permissions, or what your teammates see changes — it is purely how *your* view is
arranged for *you*.

There are three focuses, and **Unified Today** is the default:

| Focus | Opens a project on | Leads the view bar with |
|---|---|---|
| **Unified Today** (default) | the **Today** split view | the standard order |
| **PM** | the Schedule | Schedule, then Grid |
| **Scrum Master** | the Board | Board, then Sprints |

## What it does

- **Picks your default project view.** Open any project and you land on the surface your
  focus cares about — the Schedule in PM focus, the Board in Scrum Master focus, the
  **Today** split view in Unified Today. You can still navigate anywhere; this only
  changes where you *start*.

  :::note[Ships in 0.5]
  From 0.5 your focus will decide only where a project you have not opened in this
  browser starts. After that, the project will reopen on the view you last used
  there ([Role-based landing](/features/interface/#role-based-landing)).
  :::
- **Emphasizes your views.** Your focus moves its priority views to the front of the
  navigation rail, so the views you reach for most are first. Reordering hides and
  removes nothing — the same views are all there, just reordered. Unified Today keeps the
  standard order.

  :::note[Ships in 0.5]
  From 0.5 the tabs in the project header will keep one fixed order whatever your focus
  is. This reordering, and the third column of the table above, describe the left rail of
  the current release.
  :::

## Suggested views per focus

:::note[Ships in 0.5]
This section describes suggested views, which ship in 0.5. In the current release,
View focus only reorders views and picks where a project opens. **Customize views** hides
a view in every project at once.
:::

The first time you open a project, your focus suggests which views to keep out of your
tabs:

| Focus | Hidden from your tabs | Opens on |
|---|---|---|
| PM | Product backlog | Schedule |
| Scrum Master | Schedule, Calendar, Team | Board |
| Unified Today | nothing | as today |

- **Projects you already used are left alone.** When your install upgrades to the release
  that adds suggestions, a project you had opened before the upgrade keeps the tabs you
  knew: it gets no suggestions on its first open in the new header, even if you never hid
  a view. The suggestions apply to projects you join or open for the first time after the
  upgrade. Switching focus later still offers that focus's suggestions, as below.
- **A suggestion, not a rule.** A suggested-hidden view still opens from **More** and by
  its link, and you can bring it back to your tabs at any time.
- **Per project, in the new project header.** Suggestions and per-project hiding apply in
  the new project header (shell v2): each project keeps its own set, and hiding a view in
  one project leaves the others alone. The previous layout keeps one
  **Customize views** list for all your projects, so a change made there applies to every
  project you belong to, as before. Those choices carry into the new header as your own,
  including into a project you join after making them.
- **A one-time note.** The first time suggestions hide something, a line above the tabs
  says so (*Shown for Scrum Masters · 3 views hidden*), with **Show all**, a **Customize
  views** link and ✕ to dismiss it.
- **Methodology comes first.** A Waterfall project already hides Sprints and the product
  backlog, and an Agile project already hides Calendar. Your focus only narrows that.
  Schedule is always offered in Plan.
- **Your own choices win.** A view you hid or kept yourself stays that way. **Show all**
  clears the suggestions for this project (and any [project default](#project-default)
  hides), and **Reset to suggestions** restores the suggestions without touching your own
  choices. Where the project has a default, that button reads **Use project default**.
- **Switching focus never re-hides anything.** The tabs reorder right away. The project
  then offers *Apply Scrum Master suggestions…*, which shows exactly what it will hide,
  where the project will open, and which of your own choices it keeps, before you confirm.
  The offer appears only after you switch focus, once per switch: applying it (even when
  it would change nothing in that project) or dismissing it clears it.
- **Plan never empties.** You can't hide the last Plan layout, and if your choices would
  leave Plan empty, Schedule stays.
- **Keep it in your tabs.** Opening a hidden view from **More** doesn't un-hide it. The
  view opens with a one-line *Keep Schedule in your tabs* offer above it; choose it to
  bring the view back for this project.

To see and change every view at once, open **More › Customize views…**. *Views in
{project}* lists one switch per view with the reason for its state: **■ Always on**,
**Shown**, **◌ Suggested hidden · {focus}**, **⊖ Hidden by you · {date}**, **⊘ Off in
{workspace}**, or, where the project has a default, **Shown · project default** or **⊖ Hidden
by project default**. A view that is off for the workspace can't be switched on here; ask a
workspace admin. **Reset to {focus} suggestions** (**Use project default** where the project has one) and
**Show all** sit at the bottom.

Each view's state comes from the server, with a reason: always on, methodology, your
focus's suggestion, the project default, your own choice, or turned off for the workspace. The API serves it at
`GET /api/v1/projects/{id}/views/`, and AI agents can read it with the
`get_project_views` MCP tool. The older `hidden_views` preference on your profile keeps
working through 0.5 (a change to it applies to every project you belong to) and is removed
in the release after.

## Project default

:::note[Ships in 0.5]
A project-wide starting set of views is not in the 0.4 release.
:::

A Project Manager or Owner will be able to give a project a default set of views, so a
team starts from the same tabs. In **More › Customize views…**, arrange your own switches,
then choose **Set my views as default**. **Clear default** removes it.

The default will apply only in the new project header (shell v2). The previous layout,
which you can switch back to until 0.6, will not read it.

- The default will decide every view for anyone who has not chosen otherwise. It
  replaces the focus suggestions and the methodology's own hides for that project.
- **Your own choices will still win.** Anyone can show a view the default hides, or hide
  one it shows. **Use project default** drops your choices for this project, and **Show
  all** shows every view you have not hidden yourself.
- A view turned off for the workspace stays off.
- The default only arranges navigation. It never changes what anyone can open or do.

## The Today view

Unified Today focus opens each project on a purpose-built **Today** split screen — one
place for the dual-hat PM + Scrum Master, so you stop bouncing between the Schedule and
the Board:

- **A schedule pulse on top** — a compact, read-only strip showing the project's
  schedule health (On track / At risk / Critical), its SPI, percent complete, the count
  of critical and late tasks, and the next milestone. It reads the same numbers as the
  project Overview, so the two never disagree.
- **The active sprint's progress, right on the pulse** — the strip carries a small chip
  for the active sprint with a live progress bar. That progress is read straight from the
  board below (how many committed tasks are done), so the agile team's delivery shows up
  on the schedule view without anyone copying a number across. The link is one-way: the
  board feeds the pulse, never the reverse, and nothing about the sprint can be edited
  from the pulse.
- **The sprint board below** — the full board you already use, unchanged, filling the
  rest of the screen. Its [sprint panel](/features/board-sprint-panel/) starts
  collapsed, so on a typical laptop screen the first several rows of cards are visible
  without scrolling. In 0.5 this will be the redesigned Board, the same one the **Board**
  view shows.

`Today` is also a regular view, under **More** in the project header,
so anyone can open it — Unified Today focus just makes it your starting point. On a
project with no active sprint, the pulse simply reads "No active sprint" and the board
shows its own empty state.

:::note[Ships in 0.5]
The **More** menu ships in 0.5. In the current release, **Today** is in the **Track** group of the left rail.
:::

:::note[Ships in 0.5]
The links and the milestone confidence in this section ship in 0.5. In 0.4 the pulse shows
the figures as plain text.
:::

The figures on the pulse will open what they count:

- **Critical** and **Late** will open the Grid with exactly the tasks they counted. Phases
  and subtasks are left out of both the count and the list. A count of zero is not a link.
- The schedule health pill will open the Schedule.
- **Next milestone** will open that milestone's page.

**Milestone confidence** will appear beside the next milestone: High, Medium or Low, with
both ends of the date range and the sprint the forecast was made after. Read the dates
together with the word. The word says how steady the forecast is, not how likely the date
is. The pulse will say when the forecast is out of date: the plan has moved since, or the
forecast is older than its sprint is long (and more than a week old). When there is no
forecast it will give the reason. [Metric vocabulary](/features/metric-vocabulary/) defines the levels.

An agile project hides its schedule figures, so its pulse will have none of these links.

### How the pulse measures schedule health

Schedule health is a count-based SPI: the tasks due by today that are done, divided by
all the tasks due by today.

- **With an active baseline that has real schedule dates** (captured after the schedule
  was first computed), "due by today" means the baseline's finish dates. Work finished
  early still counts as done, so the ratio can go above 1.00.
- **With no baseline — or an active baseline captured before the schedule was ever
  computed**, so it has no reliable finish dates to compare against — "due by today"
  means the current plan's finish dates. Both counts come from the same tasks, so the
  ratio tops out at 1.00, and a task finished outside that window can't hide a late one.
- **Unknown** means nothing is due yet under whichever of those two references applies.

Phase rows are left out of the **Late** count and the no-baseline ratio. A phase's
status is rolled up from its children, so a phase whose children are all done never
counts as late.

:::note[Ships in 0.5]
Backlog cards, epics and recurring tasks are left out of every project overview
count (late, total, complete, critical), the attention list, and a program's overdue
count and rollup weighting. In 0.4 they are counted.
:::

### On a phone

In the Queue layout, each row shows the task name on its own line. The phase, status,
duration and owner sit on a second line below it. A task with no owner says
**Unassigned**. A task with no estimate shows **—**, except a milestone. The list
leaves room at the bottom so the last row can scroll above the **Add task** button.

On the hosted read-only demo, the board shows no **Add task** button, lane **+**, or
quick capture, because the demo would refuse the create. You can still drag cards; the
board keeps each move on screen and tells you nothing was saved.

## What it does not do

View focus is a presentation preference, not a role. Switching it **never grants or
removes any access** — a project's permissions are the same whether you're in PM, Scrum
Master, or Unified Today focus. It also changes nothing for anyone else: it's your own
view, invisible to your teammates.

## Where to find it in the app

- The **View focus** control in the user menu (the avatar dropdown, top right) — switch
  focus in one click.
- The **General preferences** page (**Settings → General**, `/me/settings/general`),
  alongside your **Default landing screen** and **Customize views** preferences.

Your choice is remembered and applies the next time you sign in, so the app always opens
the way your current hat expects.

:::note[Mobile]
View focus applies on the web app. Native mobile parity will come in a later release.
:::
