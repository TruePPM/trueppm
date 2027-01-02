---
title: My Work
description: A contributor's personal task list across every project, with zero project-management vocabulary.
documentedFor: "0.5"
---

:::note[0.1]
My Work shipped in 0.1.
:::

:::note[0.3]
As of 0.3, My Work groups your tasks into **Today / This Sprint / Upcoming** instead of by sprint, and flags **blocked** work with a badge.
:::

**My Work** is the contributor's page. It lists every task assigned to you, across every project you're on, grouped into what needs your attention today, what's committed to this sprint, and what's coming up. There's no Gantt chart, no work-breakdown tree, no critical-path math — just a flat list of what's yours, what's due, what's blocked, and what you can update with a tap.

Open it from **My Work** in your avatar menu; the route is `/me/work`. In 0.4, and in the [previous layout](/features/interface/#switch-back-to-the-previous-layout), it is also pinned at the top of the sidebar, with a due-today count badge when there's something actionable. The new layout that ships in 0.5 will have neither: if your home is the [contributor home](/features/interface/#the-new-layout-shell-v2), the rail's **Home** will show your assigned work.

## What you see

Each row shows:

![My Work for a team member on the Atlas sample: needs-attention and sprint tiles, a blocked task, the ship-date forecast, and the active sprint](../../../assets/screenshots/my-work.webp)

- **Task name** — clicks open the task in its project's Schedule view
- **Project · sprint** — the project the task belongs to, and the active sprint if it's in one
- **Program marker** — a small colored square and the program name, so you can tell at a glance which program a task belongs to. My Work spans every program you contribute to, so this cross-program cue lives on each row. A task on a project that isn't part of a program shows a neutral square with no name.
- **Status chip** — tap to change between `Not started`, `In progress`, `In review`, and `Complete`
- **Story points** — `5pts` or `5pts · 2 left` when remaining points differ
- **Due date** with a source label so you know what the date means:

  :::note[Ships in 0.5]
  In 0.4 the scheduling engine's estimate takes precedence over the sprint end, so a sprint task with no committed date reads `Due … (estimated)`. From 0.5 it reads `Ends with sprint`.
  :::

  - `Due May 30 (planned)` — the project manager committed to this date
  - `Due May 30 (estimated)` — the scheduling engine computed this date from the project's dependencies (shown only for a task that is not in a sprint)
  - `Ends with sprint` — the task is in a sprint and the project manager hasn't committed a date for it, so it ends when the sprint ends. The scheduling engine's own estimate never overrides the sprint end for a sprint task, so an on-track task doesn't read as due early
  - `Done May 28` — the task is already complete

A `⚠` icon to the left of the row appears when the task is on the schedule's critical path — a delay on that task delays the whole project or, from 0.5, misses a deadline. The icon's tooltip explains it in plain English; the words "critical path" never appear on the page.

## Narrowing to one project *(ships in 0.5)*

:::note[Ships in 0.5]
The current release shows one list across every project.
:::

When the rows loaded so far span two or more projects, a **Filter by project** menu will appear at the top of the page. It starts on **All projects**. While the loaded rows are all in one project, or there are none, there is no menu.

- Picking a project narrows the assigned task list and the blocked-count chip to that project. Connected-tool items and retro action items belong to no project in this list, so they are hidden while a project is picked.
- The greeting, the focus row and the side column keep covering all of your projects.
- The choice is kept in the page address (`/me/work?project=…`), so a reload or a bookmark brings it back. A link to a project you have no work in shows all projects.
- Picking a project loads the rest of your list, so the narrowed view is complete. The menu itself lists the projects in the rows loaded so far; on a long list, **Load more** can add to it.

## Your files and links *(ships in 0.5)*

:::note[Ships in 0.5]
The current release has no link to My Assets on this page. Open it from **My Assets** in the sidebar.
:::

The page header will have a **My Assets** link. It opens [My Assets](/features/assets/#my-assets), the list of files and links on tasks assigned to you, across your projects. The link will be there even when you have no tasks.

## Groupings

Tasks are grouped into three sections, computed on the server so every client groups them the same way:

1. **Today** — anything due today or overdue (and not yet done). What you should pick up first.
2. **This Sprint** — your remaining work committed to the current active sprint.
3. **Upcoming** — everything else assigned to you.

Within each section, **blocked** tasks sort first, then by due date and priority. A blocked task shows a red **Blocked** badge — and, when one is set, a **blocker type** ("External vendor", "Decision needed", and so on) and an **age** ("2d 3h blocked") so you can see at a glance what is stuck and for how long. At the top of the page, a **blocked-count chip** will show how many of your tasks are flagged; tap it to filter the list to just the blocked ones, and tap again to clear.

### What is shared, and what stays private *(added in 0.3, ADR-0124)*

A blocker has two halves. The **structured signal** — the blocker *type*, its *age*, who flagged it, and an optional "waiting on" link to another task — is team-shareable: it drives the notifications and roll-ups your Scrum Master and PM use to clear impediments. The **free-text reason** you type is private: only you (the assignee) and anyone you @-mention on the task can read it. It is never carried in a notification, a roll-up, or the standup, and a teammate who is not the assignee or @-mentioned has no way to read or filter on it. The type is the triage signal; your words stay your voice.

When you flag a task blocked, the **Scrum Master and PM are notified** (each can mute it in their notification preferences), and the task appears in the project's and the sprint's **blocked roll-up** — both carrying the type and age, never the reason.

:::note[Added in 0.3]
The Today / This Sprint / Upcoming grouping and the blocked badge were added in 0.3. Before 0.3, My Work grouped by active sprint.
:::

## Your focus row *(shipped in 0.4)*

Above your task list, a row of focus cards summarizes where you stand across every
program you work in. The worst signal leads, so the card you most need to act on is
the biggest and reads first. Each card shows a real, server-computed figure — and
where a figure has no real source yet, it is simply left off rather than estimated:

- **Needs attention** — how many of your tasks are blocked or on the critical path.
  When a schedule-health reading is available, the card adds a **schedule (SPI)** line
  — *on track*, *at risk*, or *critical* — rolled up across your projects, worst first.
- **Your sprint** — days left in your soonest-ending active sprint, with the real
  **burndown** behind the card's spark and a plain-English pace line ("5 pts behind",
  "on track", "3 pts ahead") when the sprint has a points baseline.
- **Your load** — how many open tasks you're carrying, with a due-today count. This is
  an honest task count, not a capacity percentage: TruePPM does not compute a
  cross-program "load vs target" figure, so it does not show one.

Beside the list, a **ship-date forecast** panel shows the Monte-Carlo **P80 finish
date** — the date by which your work is 80% likely to be done — for the project that
ships last among those you're on, but only once a forecast has actually been run for
it. A project with no forecast, no baseline, or no burndown history yet contributes no
signal, so a card or panel never shows a made-up number.

:::note[Ships in 0.5]
In 0.5, the panel's date will be the one each project's own forecast shows, including
a run that a team member started and that was not saved to the forecast history. In
0.4 the panel reads only saved runs, so it can lag the project's forecast by up to a
day. Hovering or focusing **80% confidence** will show the server's definition of the
date, and the [Metric vocabulary](/features/metric-vocabulary/) page will list it.
:::

## My projects health *(shipped in 0.4)*

If you're on **two or more projects**, a compact **My projects** strip sits above
your work and answers one question at a glance: *which of mine is on fire?* It tallies
how many of your own projects are **on track**, **at risk**, or **critical**, and
offers a one-click jump to the single project that needs attention most — so a PM
overseeing several projects can triage without opening each one.

- The band tallies count **projects**, not tasks. A project's band comes from its own
  health: the manual status a PM has set on it if any, otherwise derived from its
  open at-risk and critical task counts. From 0.5 the derived band will compare the P80
  forecast with the project's commitment, and a project with neither will count as
  **not computable** (see [Project health](/features/metric-vocabulary/#project-health)).
- The **needs-attention** chip is the worst project — highest band first, then the one
  with the most critical (or at-risk) tasks — and links straight to its Overview. From 0.5
  a tie will go to the project whose P80 is furthest past its commitment.
- When every one of your projects is on track, the strip simply reads **All on track**
  instead of pushing you toward a project that doesn't need you.

The summary is scoped to **your own projects** — it is a personal triage aid, not a
portfolio dashboard. A cross-program portfolio roll-up with health scoring is a
separate, enterprise-tier surface.

## Waiting on your decision *(ships in 0.5)*

:::note[Ships in 0.5]
This panel arrives in 0.5. On the current release, My Work does not list commitment changes waiting on you.
:::

If you can accept commitment changes on a project (project Admin or above, or the team's Product Owner or Scrum Master), a **Waiting on your decision** panel appears on My Work when something is pending. It shows how many commitment changes are waiting across all your projects and how long the oldest has waited, so a request nobody decides cannot age out of sight. Each row names the task, who asked, how long ago, and the project and sprint.

- **Date slips** have **Accept** and **Decline** on the row. The list refreshes after each decision and the panel disappears when nothing is left.
- **Added scope** rows link to the board's review, because declining added scope removes the item from the sprint and the board's review lets you undo that.
- The panel lists the 50 oldest requests and says so when there are more. Archived projects are left out.
- Anyone who cannot accept commitment changes sees no panel at all.
- Deciding needs a connection. Offline, the buttons are disabled with the reason, and nothing is queued.

## Status updates

Tap the status chip on any row. A small picker opens with four choices. Pick one and the task updates immediately — the change is sent to the server in the background and other people who have the project open see the new status within a couple of seconds.

If the update fails (server unreachable, conflict with someone else's change), the chip rolls back and a toast explains what happened.

## Log time *(shipped in 0.4)*

Every task row carries a **Log time** action — click it, or press **L** while the row has focus, and a compact popover opens right there, no navigation.

- **Presets for the common cases** — one tap for 15m, 30m, 1h, 2h, or 4h.
- **Or type your own** — `1:30` and `1.5` both mean an hour and a half; the big read-out shows what you're about to log.
- **Date** defaults to today and can be backdated within the entry window; add an optional **note** for context.
- **Press ↵ to log, Esc to cancel.** A confirmation toast offers **Undo** for a few seconds if you logged the wrong thing.

Each row shows what you've already **logged today**, and the page header keeps a running **today · this week** total, so a full day of logging takes seconds without leaving My Work. For the whole-week view — filling gaps and submitting — use the [Timesheet](/features/timesheet/). A running [timer](/features/timesheet/) is available too when you'd rather track live than log after the fact.

:::note[Ships in 0.5]
In 0.5, every place that logs time will use the same form: a task row, the top bar, **Cmd+K**, the account menu, a board card, the task drawer and **Log time · saves offline**. A plain number will be hours everywhere (`2` is 2:00), `1:30`, `1.5`, `90m` and `1h 30m` will also work, and a plain number over 10 will ask whether you mean hours or minutes before it can be logged. Opened without a task, the form will list up to five tasks you recently logged to and search every project you are in. You will be able to start a timer from it; if another timer is running, it will name that task and the time it will log. On a phone it will open as a bottom sheet.
:::

### The whole day on a phone *(ships in 0.5)*

:::note[Ships in 0.5]
In 0.5, the **Log time** button in the phone's bottom bar will open the whole day: your tasks that are due today or overdue, and those in progress, each with a time field and one **Save**.

- Step a row by half an hour with **−** and **+**, or type the time. `1:30`, `1.5` and `90m` all work, and a bare number over 10 will ask whether you meant hours or minutes before it can be saved.
- Each row will say what is already logged on that day, stopped timers included, and what you add will be a new entry on top of it. **Last 1:30** will fill in the time you last logged on that task; nothing counts until you press **Save**.
- Choose **Today** or **Yesterday**. Tap a task's name for the full form, with the note and the timer, or **Another task…** to log to a task that is not listed.
- A row the server refuses will stay, with the reason, while the others are saved.
- Offline, every row will be saved on the device and sent when you reconnect, for up to 7 days.
- From the Friday of a week, the sheet will also offer **Submit week**, with the week's total.

The current release has no whole-day sheet.
:::

## Working offline

The page is cacheable in the browser. Status taps queue while you're offline and replay when the connection comes back. **Flagging a task blocked works offline too** — open a task with no signal, flag it blocked with a reason and type (or clear the flag), and the write is saved to a durable on-device queue and replays automatically when you reconnect. While it is queued the blocker shows a **Pending** cloud-off badge so you can see it hasn't reached the server yet, and it syncs on reconnect even if you've moved on to another screen. A banner at the top of the page tells you when you're working offline so changes aren't a surprise.

:::note[Ships in 0.5]
In 0.5, an offline blocker change will be sent only for the person who queued it, and only once the app has confirmed your session is still yours. A change queued by someone else who was signed in in another tab will be discarded, never sent as you. A change with no recorded owner will be discarded with a "couldn't be saved — please make it again" message; that includes anything still queued from before 0.5 and anything made on a cold offline start, before the app knew who you were. While your session can't be confirmed as the same user, the change will stay queued and be retried. The same rules will apply to offline card moves on the [board](/features/board/#moving-cards-offline) and to the changes described next. In the current release, a queued blocker change replays automatically for whoever is signed in when you reconnect.
:::

:::note[Ships in 0.5]
In 0.5, status taps (including checking a task off) and time you log while you're offline will be saved on the device and sent when the connection comes back, even if you close the tab or app first. A task with a change still waiting will show a **Pending** badge, which turns to **Synced** for a moment once the server has it, and while you're offline a **Log time · saves offline** button will log time to any task on the list. **Undo** on a time entry saved this way will delete it from the server too if it was already sent. Elsewhere, pressing **Undo** while offline in a pop-up notification, on an undo that would have to reach the server, will change nothing and say so, and the notification will come back when the connection does. Undo from the Schedule's session trail or with Ctrl+Z (⌘Z) will likewise change nothing and say so; press it again once you are back online. This will not yet cover the Undo buttons that stay on the page, such as the ones offered after a paste or a CSV import. A change that can't be applied when it is sent (someone else changed the status first, the server refused it, or time that waited on the device for more than 7 days) will wait under **Offline changes that weren't saved**, where **Try again** or **Send anyway** sends it at once and **Discard** drops it. Signing out will delete changes that have not been sent; if your session expires and you sign back in, they are kept and sent as you, and if someone else signs in on the device they are deleted unsent. Each change will be sent only with a sign-in the server has confirmed is yours, even if another tab signs in as someone else. In 0.4, a status tap or time entry made offline waits only in the open tab: it is sent on reconnect, but closing or reloading the tab loses it.
:::

## Where tasks come from

Tasks appear in My Work when:

- A **project manager assigns** you to a task in their project, either as its assignee or through a resource assignment (the board's Assignees editor, an importer, or an `@owner` token) on a resource linked to your account.
- You **create a task** in a project you're a member of and put yourself on the assignee field.
- **An external tool pushes** a task into the project via [Inbound task sync](/features/inbound-task-sync/) — Jira, Linear, GitHub Issues, or any custom source. The payload's assignee email is resolved to a TruePPM user, so a pushed task that's yours lands here automatically.

:::note[Ships in 0.5]
My Work will count resource-owned tasks as described below. In the current release only tasks where you are the direct assignee appear.
:::

**What "assigned" means.** A task counts as assigned to you if you are its direct assignee, **or** if a live resource assignment on it points at a resource linked to your account. A task matched both ways appears once. Owning a task through a resource does not make you its assignee, so it never grants you edit rights the assignee field would. The same definition drives the Today / This Sprint / Upcoming grouping, your active sprints, the due-today badge on the previous layout's sidebar, and the retrospective follow-ups on this page. A resource that has been deactivated, or a project you no longer belong to, drops the task from your list.

Separately, [Connected accounts](/features/connected-accounts/) let you attach your own GitLab/GitHub credentials to see live MR, PR, and issue status on the tasks themselves.

## Work from connected tools *(shipped in 0.4)*

If you connect a personal, read-only Jira account, TruePPM surfaces your assigned Jira issues **alongside** your native TruePPM tasks in the same feed — folded into the same Today / Upcoming sections so your day is one list, not two. Connecting Jira is a separate step: go to **Settings → Connected Accounts** (`/me/settings/connected-accounts`) and link your own Jira account first. This is the personal, one-way, read-only pull, not an org connector — only you see your own external items, and nothing about them is shared with your team.

External items are **strictly read-only**. Each one shows:

- **The provider key** — for example `RIV-482`.
- **The title** — a deep link that opens the item in Jira in a new tab.
- **The raw provider status** — exactly as Jira reports it, not translated into TruePPM's status vocabulary.
- **A due date**, when the source has one.
- **A `Read-only` chip**, so it's always clear this row isn't yours to change here.

There is no complete checkbox, no timer, no log-time, and no status change on an external item. It is **never** a TruePPM task: it doesn't enter the schedule, the critical-path math, sprints, or the board, and it never counts toward your load or burndown. To act on it, open it in Jira via its title link. Items whose provider status is `done` are hidden from the feed, so the list stays focused on what's still open.

Under the external items, a per-source freshness line shows when each connection last synced — for example **"Jira · synced 2 min ago"**. If the connection's token has failed, that line becomes an amber **Reconnect Jira** link that takes you to **Settings → Connected Accounts** to re-authorize.

## What you don't see

This page deliberately omits:

- The schedule chart and dependency tree (those live in the project's Schedule view — click a task name to jump there)
- The work-breakdown structure tree and phase hierarchy
- Float, baseline, and other PM-only fields
- Other people's tasks — even your project manager only sees their own tasks on this surface

The PM-facing "My Tasks" view inside each project is a different surface. It shows tasks due this calendar week and is part of the project overview; My Work is your cross-project list and includes everything assigned, not just the immediate week.

## Default home screen and role-based landing

When you open TruePPM (or navigate to the app root), the app routes you to a screen based on your role instead of always dropping you on a project's Overview page.

- **Contributors** — anyone whose highest role across all projects is Team Member or Viewer — land on **My Work** automatically.
- **Project managers** — anyone who holds Scheduler, Admin, or Owner on at least one project — land on the **Overview of the project they most recently opened**.
- **Users with no projects** land on My Work's onboarding empty state, which prompts you to join or create a project.

A brief, dismissible hint explains why you landed where you did and links directly to the preference if you want to change it.

"Most recently opened" is tracked per user from the projects you actually visit — open a project and it becomes your landing default next time. Until you've opened one, TruePPM falls back to your most recently joined project. Visits are private to you; opening a project never changes where anyone else lands.

### Changing your default home screen

Go to **Preferences → General** (`/me/settings/general`). The **Default home screen** setting has three options:

| Option | What it does |
|--------|-------------|
| **Automatic** | Follows your role as described above. Updates if your highest role changes — promote to Scheduler and the app starts opening on a project Overview. |
| **My Work** | Always open on My Work, regardless of your role. |
| **Project Overview** | Always open on the Overview of the project you most recently opened. |

A **first-login prompt** on My Work lets you make the same choice without hunting through Settings.

## Notifications and settings

Two changes landed in 0.3 to make the contributor experience quieter and less PM-heavy:

- **Signal-only notifications.** Your notification preferences will offer a one-click **Signal-only** profile — you'll only hear about blocked work and deadline changes, with everything else turned off. From 0.5 risk and sprint notices will also stay available for any project where you turn them on. A "Show all notification types" link expands the full matrix if you want finer control. Project managers keep the full matrix by default. From 0.5, [new non-admin accounts will start on signal-only](/features/notifications/#new-accounts-start-on-signal-only).
- **A focused settings view.** If you don't administer any project or workspace, Settings will show just **Notifications** and **Profile** — the methodology, workflow, roles, and groups pages stay with the people who manage them.

## What's planned

- A `Blocked` indicator derived automatically when a predecessor task is incomplete — distinct from the explicit, teammate-raised blocker badge that landed in 0.3 (that one is a human signal, not computed from dependencies).
- Two-way status sync that pushes a status change back to the external tool the task came from. The OSS edition is import-only; the enterprise connector handles two-way sync.
- A "Team work" view for scrum masters who need the same list for everyone on their team — open as a sibling endpoint when the work is prioritized.

## API

`GET /api/v1/me/work/` returns the same data the page consumes. Limit/offset paginated (default page size 100, max 200). The response is a deliberately flat shape with no CPM fields. See the [API reference](/api/reference/) for the schema.

:::note[Ships in 0.5]
Each row will also carry the task's schedule span, `scheduled_start` and `scheduled_finish`
(both `null` for an unscheduled task), and the endpoint will accept `?open=1` to leave out
completed tasks. `?open=1` only narrows your own list; it can't return anyone else's tasks.
The weekly [timesheet](/features/timesheet/) uses both to pick which open tasks are rows for
the week you're viewing. On 0.4 a row carries `due` as its only date, and completed tasks
are always included.
:::

:::note[Ships in 0.5]
`GET /api/v1/me/commitment-requests/` backs the **Waiting on your decision** panel. It returns the pending scope changes of both kinds on projects where you can accept them: `pending_count`, `slip_count`, `injection_count`, the oldest request's `oldest_requested_at` and `oldest_age_seconds`, and up to 50 `requests` oldest first (`truncated` when there are more). `?sprint=` and `?kind=injection|slip` narrow it. A caller who cannot accept anywhere gets the same shape with zero counts, not a 403. Decisions use `POST /api/v1/scope-changes/{id}/accept/` and `/reject/`.
:::

`GET /api/v1/projects/health-summary/` backs the **My projects** strip: one row per project you're a member of (archived excluded), each with the same `health_band` and at-risk/critical task counts the single-project status summary gives. It is scoped server-side to your own projects.

From 0.5, when a health report you filed is 14 days old or more, My Work will ask whether it is still right and list each one. **Reconfirm** keeps them all as they are and resets their dates. See [Project health](/features/metric-vocabulary/#project-health).

Status updates use the standard task PATCH endpoint with a `X-Source: my_work` header so downstream webhook subscribers can distinguish a status flip from My Work from a status flip from the schedule canvas.
