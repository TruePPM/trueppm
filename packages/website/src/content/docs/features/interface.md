---
title: Interface & command palette
description: The v2 interface refresh — a unified app-shell bar, the ⌘K command palette, a methodology-adaptive context bar, and grouped view tabs that adapt to how your team works.
documentedFor: "0.5"
---

:::note[Added in 0.3]
The v2 interface refresh (epic #1163) was added in the 0.3 milestone, available
since the `0.3.0-alpha.1` pre-release (Jun 28, 2026).
:::

:::note[Ships in 0.5]
0.5 will open in a [new layout](#the-new-layout-shell-v2), and the shell bar and left rail
described on this page will become the **previous layout**. You will be able to
[switch back](#switch-back-to-the-previous-layout) from your account menu until 0.6.
The command palette, keyboard shortcuts and pins work in both.
:::

TruePPM's v2 interface is a single, calm workspace shell built on the navy/sage
design system. Everything you need to orient — where you are, what's healthy,
what to do next — lives in **one** top bar, and a keyboard-first command palette
gets you anywhere without reaching for the mouse.

## The unified app-shell bar

The top of every project and program is a single bar (it merges what used to be
two stacked rows). Left to right it carries:

- **Adaptive identity** — a breadcrumb of your current program / project. It
  shows in the bar only when the left rail is collapsed or you're on a phone, so
  wayfinding is never duplicated.
- **Project switcher** — a compact, searchable dropdown at the left edge of the
  view tabs that lets you jump between the projects you're a member of without
  leaving the project view. Selecting a project keeps you on the same view you
  were looking at (Schedule stays on Schedule), and it's fully keyboard- and
  screen-reader accessible. On a project, it shows the current project's name
  (or, when you belong to just one, plain non-clickable wayfinding). Off a
  project — on My Work, Notifications, or a listing page — the same control
  becomes a **"Jump to project…"** picker so any project you're a member of is
  one hop away from anywhere; it's hidden only when you belong to no projects at
  all.
- **View tabs** — the grouped, methodology-adaptive navigation (below). The strip
  scrolls horizontally on narrow screens rather than dropping or clipping labels.
- **The health cluster** — one bordered context read-out (below).
- **Context-aware "+ New"** — a create menu whose default action matches where you
  are (a new task on the board, a new risk on the risk register, and so on).
- **Presence, run status, notifications, and your account menu** — including the
  Light / Dark / Auto theme toggle, which lives only here.

## Background task runs

A small badge on the right side of the top bar reads "N background operation(s)
running" and appears **only** while at least one task is in flight (a schedule
recalculation, an import, an export job); it disappears the moment the count
returns to zero, so the calm shell stays quiet rather than carrying a
permanently-visible, empty run indicator. A spinner and a live count sit inside
it, and it's announced to screen readers as a live status update.

The badge updates itself the moment a background job starts or finishes. It is
fed by the live connection of the project you have open, so it counts the runs
announced there while you were connected. It is not a list of every run you
have in flight, and you cannot open it to see run details. In the
[new layout](#what-is-different) that ships in 0.5, the same count will appear in
the status pill instead of a separate badge.

The only other places the web app uses run records are the Monte Carlo
simulation, which waits on its own run, and the Schedule view, which reads the
recalculation history to report a failed recalculation. Browsing run history and
canceling a run are **API-only**; no screen does either.

| Endpoint | Scope |
|---|---|
| `GET /api/v1/task-runs/{id}/` | A single run by id, from anywhere. |
| `GET /api/v1/task-runs/active/` | Every pending/running run across the projects you belong to — a personal in-flight view, not a PMO rollup. No screen reads it. |
| `GET /api/v1/projects/{project_id}/task-runs/` | A project's own run history; `POST .../task-runs/{id}/cancel/` (Project Manager or above) requests cancellation of one still in flight. |
| `GET /api/v1/projects/{project_id}/scheduler-runs/` | The scheduler-recalculation subset of a project's run history, filterable by status and date range (an unknown `status` value returns `400` naming the valid values; an empty value is ignored) — the history the Schedule view reads to report a failed recalculation. |

Fields, statuses and who sees `error_detail` are in the [run history reference](/api/reference/scheduling/#run-history).

## The command palette (⌘K)

:::note[Ships in 0.5]
On a phone there is no keyboard, so the top bar carries a **Search** icon that opens the same palette by tap. Results come from the data already loaded in the open tab, so projects and tasks you have visited stay searchable offline until you reload the page. That cache is held in memory only, so a cold start while offline has an empty palette. Searches that need the server (people, workspace-wide results) fill in once you reconnect.
:::

Press **⌘K** (Ctrl+K on Windows/Linux) anywhere to open the command palette. It
is the fastest path to:

![The command palette opened over the project Overview: current sprint, current project actions, recent projects, and jump-to views](../../../assets/screenshots/command-palette.webp)

- **Jump to any view** — "Go to Board", "Go to Schedule", including views you've
  hidden from the tab bar.
- **Navigate** between your projects and programs — resolve any project or program
  by name from anywhere, not just your current one.
- **Pick up where you left off** — a **Recent** group lists the projects you've
  most recently opened (with their program and a "2h ago" recency hint) the moment
  you open the palette, before you type a thing.
- **Find people** — start typing a name to search across your teammates and jump to
  them.
- **Find any work item anywhere** — type a name to search across every program and
  project you belong to, without opening each one first. Results arrive in **Epics**,
  **Stories**, **Milestones**, and **Tasks in all projects** groups, each carrying a
  program ▸ project breadcrumb (never a WBS code): pick one to jump to it in the
  schedule, or a backlog item to land on its program backlog. Plain tasks and
  milestones are included by default, so a waterfall project with no epics or stories
  is fully searchable. The search is access-scoped on the server — you only ever see
  work you already have access to.
- **Open a task** — on a project, type to find a task and open it inline. When the
  project has an active sprint, that sprint's tasks get their own **Current sprint
  tasks** group with room for more results, so a search scoped to the sprint you're
  working in isn't cut short.
- **Filter tasks by label** — on a project, type a label's name and a **Labels** group
  offers it with its color swatch and how many tasks carry it. Pick one to land on the
  Board with that label filter already applied, so "show me everything tagged *Rework*"
  is two keystrokes rather than a hunt through the filter menu. Labels belong to a
  project, so the group offers the current project's labels.
- **Jump to a settings section** — start typing and a **Settings** group surfaces the
  exact section you want (type "smtp" for *Email & SMTP*, "oidc" for *Single sign-on*,
  "tokens" for your personal *API tokens*). Workspace sections appear for workspace
  admins; your personal settings appear for everyone, each labeled **Workspace** or
  **Personal** so same-named sections stay clear. Pick one to land right on it.

:::note[Ships in 0.5]
From inside a project or program, the **Settings** group will also list that
project's or program's own sections, first, each labeled with its name (for example
**Project · Atlas**). Only sections you can open are listed. Project sections are
searchable only from inside a project, and program sections only from inside a program.
When your query matches sections of the kind you are not in, and none of the kind you
are in, the palette will say which are not listed.

A section that only reports a value set by the server operator (**API rate limiting**,
**Observability**) will carry a **Read-only** badge in the palette and in the settings
rail's filter results.

The palette will also open with a **Recent settings** group: the last few settings
sections you visited, most recent first. It is kept in your browser, per signed-in
user, shows only sections you can open where you are (a project's sections appear
while you are in that project), and disappears once you type.
:::

- **Run actions** in context.

:::note[Ships in 0.5]
The palette will list **My Assets**, the files and links on your own tasks. You
can also find it by searching for *files*, *links*, *attachments* or *documents*.
See [My Assets](/features/assets/#my-assets).
:::

:::note[Ships in 0.5]
**Log time on your last task** is not in the current release. It lands in 0.5: the palette
will offer a **Log time on *\<task name\>*** action whenever you have opened a task
and you are a Member or above on its project (Viewers never see it). Pick it and the
palette will close and the same **Log time** form as everywhere else will open with
that task chosen. A plain number will be hours, `1:30`, `1.5` and `90m` will also
work, and a plain number over 10, such as `45`, will ask whether you mean hours or
minutes before it can be logged. The time is logged against today unless you change
the date, and a message offers **Undo**. "Last task" is remembered in your browser,
per signed-in user, so it does not follow you to another browser or device. Until
then, log time from **My Work** or the **Log time** button in the top bar.

The new layout will have no top-bar **Log time** button. The full quick-log form will
open from **Log time…** in the ⌘K palette or, on a desktop or tablet, in your account
menu. On a phone, the center **Log time** button will open the
[whole-day sheet](#what-is-different).
:::

:::note[Ships in 0.5]
Result ranking and the no-match fallback change in 0.5. When your query exactly matches
or starts a project, program, or view name, that row moves to a **Best match** group
above everything else, ordered project, then program, then view, so Enter opens the
project rather than a task that merely starts with the same words. When a query matches
nothing, a **Views in other projects** group lists the matching views your projects have
(for example "Sprints — Platform Core"), limited to views each project's methodology
shows, and it uses each project's own name for sprints (for example "Iterations"). The list is
built from what each project's methodology shows, so it cannot know your role or a view a
project has turned off: views that need a higher role (Team, Settings) are left out, and a
view a project has turned off may still be listed. Today the palette shows only "No matches" and groups tasks above projects.
:::

:::note[Ships in 0.5]
**Find by key** is not in the current release. It lands in 0.5: type a
[project key](/administration/project-settings/#project-key) such as `PLAT` to find
that project, or a reference such as `PLAT-T-10` (a task), `PLAT-SP-3` (a sprint) or
`PLAT-R-7` (a risk) and a **Reference** group at the top of the palette offers it;
Enter opens it, wherever you are. A reference is resolved on the server, so a key
that was renamed still finds the same item and the row shows its current form. The
lookup covers only projects you are a member of (for a program key, programs you are
a member of); a reference outside them reads "No matches", the same as one that does
not exist. An item found this way is listed once, with its name under the reference,
and the palette reads "Looking up" until the server answers. Until then, open the
project and search its tasks by name.
:::

:::note[Ships in 0.5]
The palette's placeholder, its opener buttons and its "No matches" state will name
what it searches: tasks, people, epics, projects and settings. When the server has
more work-item matches than it returned, the palette will say the list is partial; type
more of the title to narrow it. In the previous layout, the Schedule will also carry a
search button that opens the palette when no other opener is on screen: on a phone, and
while the sidebar is collapsed.
:::

Type to filter; arrow keys move; Enter activates; Escape closes. The palette is a
pop surface with a focus trap, so keyboard and screen-reader users get the same
reach as a pointer.

![The command palette, zoomed: the search field, a Current sprint group, a Current project group, and the navigate / open / search keyboard hints along the bottom edge](../../../assets/screenshots/command-palette-panel.webp)

### Filtering the settings rail

Once you're inside settings, the left navigation rail has a **filter box** at the top.
Type to narrow the section list — it matches synonyms as well as labels, so "smtp"
finds *Email & SMTP* and "oidc" finds *Single sign-on* — and press **Enter** to jump to
the first match. Clearing it (the **✕**, or Escape) restores the full rail. The filter
is on the desktop rail; on a phone the settings header keeps its **Jump to section**
menu.

:::note[Ships in 0.5]
The rail filter and the ⌘K **Settings** results will also find individual controls,
not only sections: try "column limit", "purge schedule", "webhook deliveries" or "time
zone". Matching controls appear under their section in the rail, and as **Settings
fields** in the palette. Picking one scrolls to it, focuses it and outlines it briefly.
Workspace, program, project and personal settings are all covered. The personal pages
have no rail, so reach their controls from the palette.

You will only be offered controls in sections you can open, and a control your role does
not get (the project budget fields below Project Admin) is left out. Some things are
found through their section only: rows that repeat per member, token, webhook or
notification event; fields inside a dialog or drawer you have to open first; and
controls shown only for one saved choice (for example the SMTP host of a particular
email provider).
:::

### Common and Advanced settings

:::note[Ships in 0.5]
The settings navigation will open with a short **Common** list and put everything else
behind one **Advanced** control:

| Scope | Common |
|---|---|
| Workspace | General, Members, Methodology defaults, Working calendar, Email & SMTP |
| Program | General, Projects, Access, Working calendar |
| Project | General, Access, How this team works, Team, Working calendars, Labels |

(**Team** appears on agile and hybrid projects only.) Nothing will be removed: every section
stays on the page, below the common ones, and every existing link will still work. Advanced
opens by itself when you scroll, search or follow a link into one of its sections. If you
close it while you are in one, it names the section you are in. The filter box searches both
lists. On a phone, the **Jump to section** menu lists every section, with the advanced ones
under headings that start with "Advanced".
:::

## The methodology-adaptive context bar

The health cluster is a single bordered unit whose three segments adapt to the
project's methodology, so you always see the right three signals:

- **Agile** — active Sprint · Points (or item count) · Velocity
- **Waterfall** — Forecast (P80) · At-risk · Critical
- **Hybrid** — Sprint · Forecast · Critical

The forecast shown here is a **P80** date — the date the schedule's forecast is
confident about roughly 8 times out of 10 — and **Velocity** is how much work the
team typically finishes per sprint. Slots are fixed: a zero or empty segment reads
calmly ("0 critical", "—", "No active sprint") rather than vanishing, so the bar
never reflows. At-risk and critical counts above zero open a task popover; a
forecast date is neutral (informational, not a risk colour); and team-private
velocity shows a team-private wall rather than a number when the team's
privacy policy withholds it.

### The health word, and where it came from

The chip's word — **On track**, **At risk**, or **Critical** — is the project's
health as the server decides it, and a project manager's **manual health report**
outranks the task counts. So the word can be worse (or better) than anything in
the rows beneath it: a PM who reports **Critical** on a plan with no at-risk and
no critical tasks knows something the schedule's own numbers — float included
(how many days a task can slip before it delays the project or, from 0.5, misses a
deadline) — do not.

When that is what you are looking at, the popover says so. Under the word you get
**Reported by the project manager**, with **View on Dashboard ›** taking you to
the project's Dashboard, where the report lives and — if you are a Project Manager or Project Admin
— where you change it. Without that line, the word came from the plan itself, and
the at-risk and critical rows below it are the whole explanation.

This matters most on **Schedule** and **Board**, where the top bar is the only
health reading on the page.

### When health can't be read

If the health summary fails to load, the chip does **not** fall back to a
reassuring word. It shows a muted **Health —** with a hollow dot; opening it tells
you the read failed and offers **Retry**, which re-runs just that request rather
than reloading the app. A calm "On track" over a project nobody could read is
worse than saying nothing. While the summary is still loading for the first time,
the chip is a plain placeholder — no word, no colour.

## Grouped, methodology-adaptive project views

:::note[Ships in 0.5]
The header tabs ship in 0.5. In the current release a project's views are rows in the left
rail, grouped into **Plan**, **Deliver** and **Track** bands with a **Workspace** band
pinned below them. The [previous layout](#switch-back-to-the-previous-layout) keeps those
bands until 0.6.
:::

A project's views are tabs in its header. Five tabs name the question you are asking, and
**More**, at the end of the row, holds the rest:

![The Platform Core project Overview: the header tabs Overview, Plan, Deliver, Risks, People and More above overdue and blocked task counts and the forecast finish date](../../../assets/screenshots/project-overview.webp)

| Tab | What it holds | What it answers |
|---|---|---|
| **Overview** | The project's Overview | How is it going? |
| **Plan** | Schedule · Grid · Calendar | When is the work, and how is it broken down? |
| **Deliver** | Board · Sprints · Backlog | What is the team doing this iteration? |
| **Risks** | The risk register | What could go wrong? |
| **People** | The project's roster | Who is on it? |
| **More** | Today · Reports · Activity · Assets · Settings | Everything else about the project |

Plan and Deliver hold more than one layout, so they carry a toggle beside the tabs. The
tabs keep the same order on every project, and a view never moves from one tab to another.
Methodology decides which layouts exist: an Agile project has no Calendar, and its
**Plan** tab opens on Grid with Schedule one click away; a Waterfall project has no
Sprints or Backlog, so **Deliver** holds only the Board. **People** shows for the Resource
Manager role and above.

You can tailor the tabs with **Customize views**, under **More**. A view you keep out of
your tabs is listed under **More** and stays reachable from the command palette.
**Overview** and **Settings** can never be hidden, so your navigation can never end up
empty. The views you hide are set per project, and your
[View focus](/features/view-focus/#suggested-views-per-focus) suggests a starting set the
first time you open each project. The previous layout keeps one **Customize views** list
that applies to every project you belong to.

### Collapsing the rail

:::note[Previous layout]
This section describes the left rail of the previous layout, which is also the current
release.
:::

Press **⌘B / Ctrl+B**, or use the **≡** in the shell bar, to collapse the rail to a
narrow icon rail. Collapsed, it keeps every row as an icon with its name on hover and
for screen readers, keeps the band structure, and keeps any counts — so you can still
see where you are and whether anything is waiting for you without giving up the width.
Press the same chord again to expand it.

Two things do not appear at icon width: the **Customize views** control and the
**Browse projects and programs** switcher, both of which need more room than the rail
has. ⌘K reaches everything the switcher does, and expanding is one keystroke.

Once you have eight or more programs and projects, the Browse switcher gains a filter box at the top. Typing narrows the tree by name and opens any program that holds a match. While a filter is active the program groups stay expanded, and closing the switcher clears the filter.

The rail never disappears entirely. If you want the maximum canvas for a wide
Schedule, that is a separate need and is not what collapse does. See
[View focus](/features/view-focus/) for the role-based lens that re-orders and
re-points these surfaces for you — it re-orders the three verb bands only, and leaves
Workspace alone.

## Live-state badges on view tabs

:::note[Ships in 0.5]
Live-state badges ship in 0.5.
:::

Turn on **Live-state badges** to read a project's state from its tabs without opening
each view. It is off by default. Switch it in **Customize views** (in shell v2,
**More**, then **Customize views**). The setting is yours alone and applies to all your
projects.

| Tab | Badge | Shown when |
|---|---|---|
| Sprints | `6/10 ↘` | A sprint is active: day 6 of 10. The arrow says whether points are ahead of or behind the ideal line. |
| Board | `WIP` | A column, or a [named lane](/features/board/#named-lanes-inside-a-column) inside one, is over its WIP limit. The Board marks which with `▲`. |
| Schedule | `Slip` | An incomplete critical task is past its early finish date. |

Screen readers hear the state in words as part of the tab name. In shell v2 a closed
**Plan** or **Deliver** tab carries the badges of the views inside it. The sprint trend
follows the project's velocity signal privacy: if you may not read velocity, the badge
shows only the day.

## Keyboard shortcuts

Press **?** to open the list of keyboard shortcuts. It does nothing while you are typing
in a field. On the Board, and on the Schedule in build mode, **?** opens that view's own
list instead.

:::note[Ships in 0.5]
The list will be grouped by where each key works: everywhere, the command palette, My Work,
Board, filters, Sprints, Schedule, Schedule build mode, Product backlog, Program backlog and
Grid. It will also list keys it leaves out today, such as <kbd>Cmd</kbd>+<kbd>Shift</kbd>+<kbd>E</kbd>
to export the Schedule, <kbd>/</kbd> and <kbd>P</kbd> to search and pull in a program
backlog, and, on the Grid, <kbd>Delete</kbd> to delete and <kbd>Cmd</kbd>+<kbd>Z</kbd> to undo it. **?** will also do
nothing while a dialog is open; an open task panel beside the page does not count as one.
:::

## Pinned projects and programs

Pin the projects and programs you return to daily and they collect in a **Pinned**
group at the top of the sidebar, so the handful you actually work on are one click
away regardless of how many you can see. In [shell v2](#the-new-layout-shell-v2),
pins will sit in the rail and at the top of the **Work** page.

Pin from any of these:

- the **pin in the Project Overview header**, beside the project's actions;
- the **pin beside a program's name** on its Overview;
- the **pin in the top corner of a program card** on the Programs directory;
- the **project rows on a program's Projects tab**;
- the **project and program rows** in the sidebar's Browse switcher;
- the command palette — <kbd>Cmd</kbd>+<kbd>K</kbd> (<kbd>Ctrl</kbd>+<kbd>K</kbd> on
  Windows and Linux) opens on your pins, and typing a name offers **Pin** and
  **Unpin** as commands. <kbd>Alt</kbd>+<kbd>P</kbd> pins or unpins the highlighted
  row without closing the palette.

:::note[Ships in 0.5]
[Shell v2](#the-new-layout-shell-v2) will have no pin in the Project Overview header
or beside a program's name, and no Browse switcher. There, pin from a program card,
from a program's **Projects** page (under **More**), from the command palette, or from
a project's row on the **Work** page grouped by **Status** or **Pinned**.
:::

Select the pin again to unpin. Every confirmation carries **Undo** for a few
seconds, so nothing here is a one-way door.

On a touch device the pin is always visible — you do not need to hover to find it.
On a mouse, an unpinned row reveals its pin as you hover, and keyboard focus
reveals it too.

### Arranging your pins

:::note[Ships in 0.5]
Arranging pins will ship in 0.5, in [shell v2](#the-new-layout-shell-v2).
In earlier releases pins are listed most recently pinned first.
:::

Until you arrange them, pins are listed most recently pinned first. To choose the order,
select **Arrange** beside **Pinned** in the sidebar or on the **Work** page. Each pin
will show **Move up** and **Move down**; select **Done** when you finish. Programs and
projects share one order, so a project can sit above a program.

- The buttons work with a mouse, by touch and from the keyboard. Focus stays on the
  button as the row moves, and a screen reader announces the new position.
- The order is saved to your account, so it is the same on every device.
- A pin you add later goes to the end. Unpinning gives up the pin's place.
- The sidebar shows your first seven pins. The Work page shows all of them.
- You need a connection to change the order.

Pins will list only what you can open. If you lose access to a project, or leave a
program, its pin will leave the list, and it will return to its place if you get access
back. Unpinning needs membership, so a workspace-visible project you left will stay
listed.

The order also applies to the pins in the command palette. The previous layout's sidebar keeps
programs above projects and follows your order within each. The Programs directory
keeps using the sort you choose there.

### Where pinned items appear

On the Programs directory, pins are lifted into their own **Pinned** group above
**Everything else**. Each heading names its count and confirms that whichever sort
you chose still applies inside the group — pinning changes the grouping, never the
sort. Turn the **Pinned first** checkbox off for one flat list in pure sort order,
with pinned cards keeping their mark. Searching flattens the groups, so a pin never
outranks a better text match.

A newly pinned card **stays where it is** rather than jumping to the top under your
cursor. It moves into the Pinned group the next time you open the page, or straight
away if you choose **Re-sort now** in the confirmation.

A pin is **private to you**. It is a personal shortcut, not a signal about the
project: pinning grants no access, changes nothing for anyone else, and no screen,
export, or API response tells another person what you have pinned, what order you
keep it in, or how many people pinned a given project. Teammates cannot see your pins, and you cannot see
theirs.

You can pin up to 100 items. Past that, unpin something before adding another —
the app says so plainly rather than silently dropping the new pin.

## Role-based landing

Opening a project lands you on the view that matches your **View focus** lens — a
PM lands on the Schedule, a Scrum Master on the Board, and the neutral default
lands on Today. The lens is presentation only: it never changes your
permissions or what anyone else sees.

:::note[Ships in 0.5]
From 0.5, a project will open on the view you last used there. A rail row, a pin,
the command palette and the bare project URL will all follow the same order: your
last view on that project if you can still see it, then your View focus view, then
Overview. A link that names a view will always open that view. The last view will
be kept in your browser, per user, so it will not follow you to another device. A
project's **Default view** setting will not change where it opens. In the current
release, a project row opens the Dashboard and the bare URL follows View focus.
:::

## Light, Dark, and Auto

The whole interface supports Light, Dark, and Auto themes via a single toggle in
your account menu. Chrome and content adapt together — there is never a dark
sidebar stranded on a light app.

The hosted demo defaults to Light until you pick another theme.

## When you're signed out

If your session ends while you're working — a timed-out token, a password
reset, an admin deactivating your account, or a signed-out tab left open —
TruePPM tells you rather than silently dropping you onto the login screen with no
explanation. What you see depends on what was at stake:

- **Nothing was being saved and the page has loaded.** A slim "You've been signed
  out" banner appears at the top of the screen and the page stays readable. It
  does not take focus from whatever you were typing into. Click **Sign in again**
  when you are ready.
- **A change was being saved, or nothing had loaded yet.** A "You've been signed
  out" prompt blocks the screen. It says "Your last change did not go through"
  only when a change really was interrupted. From there you can **Sign in**, or,
  if the page has loaded, **Continue viewing (read-only)** to swap the prompt for
  the slim banner without losing your place.

Read-only mode never fetches new data (nothing more can load until you sign in
again) and never sends writes. If you try to save, complete, or otherwise change
anything while read-only, TruePPM blocks the attempt before it reaches the
server: the first attempt shows a short "That change wasn't saved" notice, and a
second one brings the sign-in prompt back rather than failing silently.

Cached content stays on screen for at most 15 minutes from the moment your
session ended, whether the prompt or the banner is showing. Choosing **Continue
viewing** or trying another change does not restart that time. When it is up, the
cached content is cleared and only **Sign in** remains.

If you have TruePPM open in several tabs, they move together. A session refused
in one tab signs the others out too (a brief network or server error does not),
signing out from the account menu signs out every tab, and signing in again in one
tab brings the others back without a second sign-in. If you sign in as a different
person, the other tabs drop what they had loaded for the previous account. A tab
waiting on another tab's sign-in shows "Signing in…" in the status bar. In the new
layout that ships in 0.5, the [status pill](#what-is-different) will show it.

## The new layout (shell v2)

:::note[Ships in 0.5]
0.5 will open in the layout described in this section, called **shell v2**, on every
install. In 0.4 the layout is the one described above.
:::

### Switch back to the previous layout

The previous layout will stay available for one release, and 0.6 will remove it. It will get
security and data-loss fixes only. To use it:

- **From the app:** open your account menu and choose **Switch to previous layout**. The same
  menu offers **Switch to new layout** when you want to return. If a settings form has
  unsaved changes, save or discard them first. If another form, such as an open task, holds text you have not sent,
  you are asked before it is dropped.
- **From a link:** add `?ff=-shell_v2` to any TruePPM address. `?ff=shell_v2` returns you to
  the new layout.

Either way you stay on the page you were on. The exception is a page that only the new layout
has, which opens its nearest equivalent instead: **Home** (`/home`) opens your usual landing
page, **Work** (`/work`) the Programs page, **People** (`/people`, and its what-if page) the
resource directory, and a project's **Forecast** page its Overview.

The choice belongs to that browser. It survives a reload and signing out, and it
does not follow you to another device. A switch made in one tab reaches your other open tabs
when each next loads, so it cannot drop what you are typing there. A browser where you had
already used either link before the upgrade will keep that choice.

An operator who builds the web app can start everyone on the previous layout with
`VITE_FEATURE_FLAGS='{"shell_v2": false}'`. For the container image, use the build command
in [Upgrading to 0.5](/getting-started/upgrade/#the-app-opens-in-a-new-layout). A person's own choice still wins.

### What is different

Shell v2 separates two questions the previous layout answers in one place:

- **Where am I** is the **global rail** on the left: Home, Inbox, Work, People
  and Agents, followed by your pins and your account menu. The rail carries no
  view list, no health dots and no gear.
- **How am I looking at it** is the **context header** above a project or
  program: its name, its health band (shown once, here and nowhere else), the
  P80 finish with when it was computed, and a row of at most five tabs —
  Overview, Plan, Deliver, Risks, People — plus More. Plan holds the layout
  toggles Schedule / Grid / Calendar; Deliver holds Board / Sprints / Backlog.
  A tab opens on the first layout it has, so your methodology shapes the
  default by deciding which layouts exist; it never moves a view between tabs,
  and Board is under Deliver on every project. **Every project has Plan, and
  Plan always offers Schedule**, including Agile projects. On an Agile project
  the Plan tab itself opens on **Grid**, with Schedule one click away in the
  toggle row; if you hid Grid, it opens on the first layout you still have. A
  view you hid in your own settings stays hidden.

  The header will also show who else has the project open, on a desktop or tablet:
  their avatars and, while the live connection is up, a **Live · N viewing** count
  that includes you. It says who is online, never who is editing what. A project
  that is still a draft will show a **Draft** chip in the header on every view.

  When a project's health cannot be worked out, the header chip will read **Not
  computable** and say why. Hover it or focus it with the keyboard to see what is
  missing: health compares the P80 forecast with a commitment date, so it needs
  both. Click it, press Enter or tap it to open a short panel with the next step:

  - **No commitment date.** A Project Manager or Project Admin gets **Set
    commitment**. A committed baseline, or the program's target date, will also
    supply the date. Other roles are told who can set it.
  - **No forecast yet.** A Resource Manager or above gets **Run the forecast**,
    which opens the Forecast page. The forecast needs tasks in the schedule. Other
    roles are told who can run it.

Other changes you will notice:

- **A home for your role.** Signing in, opening `/`, and the
  rail's **Home** item take you to `/home`, which shows the home the server
  picked for you. If you are a Scheduler, Admin or Owner on any project or
  program you get the delivery home; if you are a Member, or have tasks
  assigned to you, you get the contributor home; if you only view projects and
  have nothing assigned, you get the executive home, which shows one program at
  a time. A **My Work** or **A project's Dashboard** preference you saved picks
  the contributor or delivery home instead. Each home shows its own page:
  - **Contributor home**: your assigned work grouped Today, This Sprint and
    Upcoming, with a greeting, a blocked filter and the time you logged today.
    It has no schedule health, forecast or critical-path figures.
  - **Delivery home**: the program's P80 finish date with its "as of" and how
    many working days it sits past or inside the commitment, the finish-date
    curve of the project driving that date, a **Biggest slip** card, a
    **Blocked** card (both cover only the project driving the program's P80
    date, not a maximum across the whole program), the decisions waiting on an answer, and a table of the
    program's projects with the server's health word and at-risk and overdue
    task counts. Under each agile or hybrid project, the table also states the
    running sprint: its goal, the days left, and how many items were added after
    it started, with any still waiting to be accepted counted apart. Select it to
    open that sprint on the project's Board. A sprint past its finish date reads
    "ended, still open" until someone closes it, and a project with none says so.
    A waterfall project says nothing about sprints. The wording follows the
    project's own name for a sprint. For a project on the program's list that you
    aren't a member of, the row says sprint details are for its members. Rows stay
    in the same order, and no velocity, points or comparison between teams is
    shown. If a forecast behind the program P80 is out of date, the
    forecast card says so; the date still counts it. It opens on the first
    program the server lists for you; when you see more than one, a **Program**
    switcher changes what is shown.
  - **Executive home**: the same forecast, decisions and projects for **one
    program at a time**. It opens on the program the server chose, and the
    **Program** switcher lists the programs you can see and changes only the
    view. Its project table has no sprint lines. If the server chose no program it opens on a "Choose a program"
    message. There is no view across programs. **Share status** lists, for each project
    in the selected program, the public links that are live (name, what it
    shows, when it expires and how often it was opened), each with a **Revoke**
    that asks again before it acts. Only project admins can read a project's
    links; for anyone else the row says so.
  - **Resource manager home**: **Team load**, the same load heat map as the
    People destination, over the projects where you hold the Scheduler role or
    above and whose team has shared its capacity signal with your role band,
    with a count of resources over capacity and a link to People. Turn it on
    under **Settings > Preferences > Home screen**
    (**Open on the Resource Manager home**); turning it off returns you to the
    home that fits your role. Saving a **Default landing screen** also turns it
    off. **Make this my home** on the People page sets the same choice in one
    step, and then reads "Capacity is your home screen." In the previous
    layout, `/home` sends you to your usual landing page.
- **The getting-started checklist is on Home.** Workspace admins will see the
  [getting-started checklist](/features/getting-started-checklist/#in-shell-v2) at the
  top of Home, not in the rail.
- **People is the capacity view.** The rail's **People** item opens `/people` on
  a load-by-person-by-week heat map, with the [Directory](/features/resources/#people-directory-team-and-members) as its
  second tab. See
  [Load across your projects](/features/resources/#load-across-your-projects-people).
  Open a cell to see the projects and tasks behind that person's week, and from
  0.5 the bookings too.
- **A forecast view.** `/projects/<project>/forecast` shows the project's
  Monte Carlo finish-date curve with its P50, P80 and P95 dates, when the
  forecast was run, and a **Run forecast** button. Under the dates, a line says the
  risk register does not move them, with an info button that explains how they are
  computed. 0.5 will disclose this and will not change it: feeding the register into the
  forecast is planned for 0.6 ([#3660](https://gitlab.com/trueppm/trueppm/-/issues/3660)). A project that has never been forecast says **Not run yet**. When the project has changed since the last
  run, the view says so in place of the "as of" time and asks you to run it
  again. In the previous layout the address sends you to the project's Overview.
  Below the curve, a histogram shows how many runs finished in each day, or
  each few days when the spread is over 30 days, and marks the bars that hold
  P50, P80 and P95. Select a bar, by click, tap, or the arrow keys and Enter, to
  read its finish date (a date range when it covers several days), its run count
  and any percentile it holds. When the first bar covers more than one day, it
  reads "Through" its last day. Under the charts,
  **What's holding the date** ranks the tasks that move the finish, with a
  **Rank by** choice of what the bars measure, and **Forecast history**, collapsed
  until you open it, lists earlier runs and how far the dates moved between them.
  When some runs reach the sprint horizon, a line says that P80 and P95 are lower
  bounds. Open the view from the
  **Forecast** link in the project's header, next to the P80 stamp. The link
  appears at desktop widths; on a phone, reach the forecast view from the
  **Why this date?** link on the home.
- **One breadcrumb.** Program / project / view, with a single separator, is the
  only place the app states where you are.
- **One status pill** in the top bar replaces the stacked status banners and the
  background-runs badge. It shows the highest-priority condition and folds the rest
  behind a "+N" you can hover or focus. In order, the conditions are: offline,
  signed out, waiting on another tab's sign-in ("Signing in…"), rate limiting off
  (workspace operators only), offline changes that were not saved, changes not
  saved, live updates paused or changes syncing, background operations running,
  and **No live updates** when your role gets none on the project you are in.
  Changes made offline and still waiting to send count toward "Offline · n
  changes pending" and, once you reconnect, "Syncing n…". While you are offline it
  also warns you to keep the tab open, because scheduling changes need a
  connection; below 1024 pixels wide the warning shows when you hover, focus or
  touch the pill. When nothing is wrong it will read "Synced" with the server's
  time of your last saved change, for example "Synced · 09:41".
- **Sync detail, and changes that were not saved.** Selecting the pill will open
  **Sync status**: the current state, when you last synced, the changes still
  pending with **Retry now**, and why live updates are off. If the server refuses
  a change, the pill will turn red, count it, and open a **Review** list instead,
  with **Retry** and **Revert** for each one and for all of them. An offline change
  that could not be saved will turn the pill into a link to **My Work**, where each
  one is listed. The signed-out bar with its **Sign in again** button still appears
  when it applies, because it carries an action, not just status. A read-only demo
  is not a pill condition: a marker in the top bar
  [says so](/getting-started/try-it/#how-the-demo-says-it-is-read-only).
- **A running timer** will show as a chip beside the pill, with **Stop**, on every
  page.
- **A visible route to every project at laptop width.** Between 768px and
  1279px the rail is a 64px icon rail; hovering **Work**, or pressing the right
  arrow key on it, opens a flyout with a search box, your pins, and every
  program with its projects (clicking **Work** opens the full-page list).
  Escape closes it and puts you back on Work.
- **A full-page Work list.** On the expanded rail and in the phone bottom bar,
  **Work** opens `/work`: your pins, a search box, and every program with its
  projects as a keyboard-operable tree. Use the up and down arrows to move,
  the right and left arrows to expand or collapse a program, and Enter to open
  the item. It shows the same items in the same order as the flyout. In the
  previous layout, `/work` sends you to the Programs list.
- **Creating and importing from Work.** **+ New project**, **+ New program** and
  **Import a project**, which the previous layout keeps in its sidebar, will be
  buttons at the top of the **Work** page; the server still decides whether you may
  create one. Above the tree, a **Programs** heading will link to the Programs
  directory. On a phone, an **Organization** section will link to **People**, which
  the five-item bottom bar has no room for.
- **Health on the Work page.** Each program and each project in the tree will show its own
  health badge, the same one its overview shows. A program that is **Not computable** will
  say why under its name: it has no projects, or no project has both a commitment and a
  forecast. A program you are not a member of will show no badge. If the badges can't load,
  the page will say so and offer a retry. Nothing is totaled across programs.
- **Grouping on the Work page.** **Group by** will offer three choices, remembered in
  your browser. **Program** is the tree. **Status** lists projects under Critical, At
  risk, On track, Not computable, Draft and No status, worst first. **Pinned** lists what you have not
  pinned below your pins. Status and Pinned show each project's program, and a pin
  button on each project you are a member of.
- **Program names that tell you whether you can go there.** Being on a project does not
  put you in its program. The Work page will list the project under its program's name
  either way, and the name will be a link only if you are a member of the program. In
  either layout, on the Programs directory a program you are not in will read **Not a member** and will not
  be a link, and the command palette will leave it out.
- **A bottom bar on every phone route.** Home, Inbox, a Log time button, Work
  and Search are always present — including on My Work, which previously had no
  navigation on a phone — and your account menu moves to the top bar. Inside a
  project the tab row and its layout toggles scroll sideways as the lens
  switcher.
- **The whole day on the phone.** The center **Log time** button opens a sheet
  listing your tasks that are due today or overdue, plus your tasks in progress
  even when they are due later. Each row says why it is there and what is already
  logged on it that day, stopped timers included, and has a time field with **−**
  and **+** in half-hour steps. Type the time instead if you like; a bare number
  over 10 asks whether you meant hours or minutes before it can be saved.
  **Last 1:30** fills in the time you last logged on that task, and nothing counts
  until you press **Save**, which logs every filled row as its own entry. A
  refused entry stays on screen with the server's reason, and offers to save again
  only when trying again could work. **Today** / **Yesterday** chooses the day; the
  sheet opens on **Today**, and time you have already filled in moves to the day
  you choose. The day is fixed when you press **Save**, so an entry saved offline
  keeps it when it is sent after midnight. Yesterday is refused like any other
  entry if that week's timesheet is already approved. Tap a task's name for the
  full form, with its note and timer, or **Another task…** for a task that is not
  listed. From the Friday of a week, the sheet also offers **Submit week**, with
  the week's total.
  Offline, if the full list has not loaded, the sheet lists what My Work has
  loaded or last saved on this device, and says some tasks may be missing. **Save**
  keeps the entries on the device, says so above the button, and sends them when
  you reconnect, for up to 7 days; signing out deletes any that have not been sent,
  and so does someone else signing in on the device. Escape, the **×** or tapping
  the dimmed page closes the sheet and returns focus to the button, and **Open
  timesheet** takes you to the week.

Shell v2 also redesigns the content of some pages, and some of them drop view
options on purpose. They will be revisited only if users ask for them:

- Schedule: Focus mode, CP only, task-name placement, progress pills and sprint
  bands. See
  [Removed from the redesigned Schedule page](/features/schedule/view/#removed-from-the-redesigned-page).
- Board: saved views, the Flow analytics panel, the At risk toggle, the Detailed card
  density, the standup and activity panels, and the card popover. See
  [Removed from the redesigned board](/features/board/#removed-from-the-redesigned-board-on-purpose).

### What moved and what was removed

People who already had an account when an install upgrades to 0.5 will see a short notice
the first time they open shell v2: **The layout has changed**. It lists the main moves, says
how to switch back, and links here. Dismiss it once and it stays dismissed on every device; an account created
after the upgrade never sees it. The read-only demo does not show it.

| In the previous layout | In shell v2 |
|---|---|
| **My Work** in the sidebar | **Home** opens the home for your role; the contributor home is your assigned work. **My Work** itself is in your account menu. |
| **Notifications** in the sidebar | **Inbox** in the rail. |
| **Browse projects and programs** in the sidebar | **Work** in the rail. |
| **Resources catalog** in the sidebar | **People**, on the **Directory** tab. On a phone, open **Work**, then **People**. |
| **New project**, **New program** and **Import a project** in the sidebar | The buttons at the top of the **Work** page. |
| The **Programs** heading link in the sidebar | The **Programs** heading on the **Work** page. |
| **Dashboard** | The **Overview** tab. |
| **Schedule**, **Grid**, **Calendar** | The **Plan** tab. |
| **Board**, **Sprints**, **Backlog** | The **Deliver** tab. |
| **Risks** | The **Risks** tab. |
| **Team** | The **People** tab. |
| **Today**, **Reports**, **Activity**, **Assets**, **Settings** in a project | **More**, at the end of the tab row. |
| A program's **Backlog** and **Resources** | The **Deliver** and **People** tabs. |
| A program's **Projects**, **Labels**, **Agents**, **Members**, **Assets**, **Settings** | **More**, at the end of the tab row. |
| **Customize views** | **More › Customize views…** |
| The settings gear in the sidebar | Your account menu: **Workspace settings** for an admin, **General** for your own. |
| **My Assets** in the sidebar | The link at the top of **My Work**, or ⌘K. |
| **Timesheet** in the sidebar and top bar | Your account menu: **Timesheet**. On a phone, **Log time › Open timesheet** also gets you there. |
| Sprint, forecast and critical counts in the top bar | The project header shows the health band and the P80 finish. |

Removed, with no replacement planned:

- **Board**: saved views, the Flow analytics panel, the At risk toggle, the Detailed card
  density, and the standup and activity panels. A card opens in the task drawer instead
  of a popover. See
  [Removed from the redesigned board](/features/board/#removed-from-the-redesigned-board-on-purpose).
- **Schedule**: Focus chain, CP only, task-name placement and progress pills. See
  [Removed from the redesigned Schedule page](/features/schedule/view/#removed-from-the-redesigned-page).

The notice's state is the `shell_change_notice_pending` field on `GET /api/v1/auth/me/`.
`PATCH /api/v1/auth/me/profile/` can clear it but not set it.
