---
title: For Team Members
description: How TruePPM keeps you focused on your work — board, sprints, tasks, and updates — without PM overhead.
documentedFor: "0.5"
---

You want to know what you're working on, move things forward, and stay in sync with your team. TruePPM is designed to minimize the overhead of project management for people doing the actual work.

## Already have a login?

:::note[Ships in 0.5]
The account menu, **Home** and the project header tabs ship in 0.5. In the current release **My Work** is pinned at the top of the left sidebar, and a project's views are in the left rail.
:::

If your team already runs an instance, you don't need to install or configure
anything. Get your URL and credentials from your project admin, sign in, and
go straight to **My Work** (in your account menu; **Home** shows your assigned
work too) or your project's **Board** (**Deliver → Board**) — everything below this section still applies to what you
see once you're in, none of it is about setup. The rest of this guide,
including [evaluating it yourself](#evaluate-it-yourself-5-minutes), is for
someone standing up their own instance to try TruePPM out — skip it.

## Where to start: the board

The board is your primary view. Four working columns, **To Do → In Progress → Review → Done**, with the backlog in its own panel beside them. Your sprint's stories are here. Move a card to the right when its status changes.

When you move a card, that update propagates everywhere automatically — the PM's Gantt recalculates, the Scrum Master's burndown updates, and any connected clients see the change in real time. You did one thing. Everything else updated.

### What's on a card

Each card shows the task name, your avatar (if assigned), story points, the sprint it belongs to, and a progress ring. Cards with a red border have an unresolved dependency — check with your Scrum Master before pulling them into active work.

### WIP limits

A column can carry a WIP limit. At the limit it turns amber; over it, red. This is intentional — the limit is there to stop work from piling up in one state. If you see a red column, the right move is to help finish something already in flight before starting something new.

→ See [Board](/features/board/), [WIP overload detection](/features/wip-overload/)

## Sprints

Your sprint is the two-week (or whatever length your team uses) window of committed work. At the start of each sprint, you and your team have agreed on what to build. At the end, the Scrum Master runs a retrospective.

### Sprint backlog

The sprint backlog table shows all tasks in the active sprint, grouped by board column (Done / In Review / In Progress / Not Started / Backlog). You can update status and see the critical path indicator for each task from here.

### Subtasks

Stories can have subtasks — a depth-1 checklist of smaller steps. Each subtask can have its own assignee. Progress on subtasks rolls up to the parent story automatically. Use subtasks for internal to-do lists within a story, not for work that needs to be independently scheduled.

→ See [Sprint backlog](/features/sprint-backlog/), [Subtasks](/features/subtasks/)

## Updates that matter

When you complete work, TruePPM doesn't just record it — it recalculates:

1. The sprint burndown (remaining story points drops immediately)
2. The work package your story rolls up into (remaining work recalculated)
3. The CPM schedule (if the work package is on the critical path, the recalculation propagates)
4. Every connected browser (WebSocket push, no refresh needed)

This is why you don't need to fill in status reports. Your board moves **are** the status.

## Your assignments

To see everything assigned to you across all your projects and sprints, use the **My Work** view. It surfaces your active sprint tasks first, then any tasks not yet in a sprint. You can update status directly from My Work without opening the full project.

→ See [My Work](/features/my-work/)

## Real-time and offline

Changes you make appear instantly for everyone on the project. Changes others make appear instantly for you. No manual refresh.

The sync protocol supports offline clients that queue updates locally and replay them when the connection returns. No client implements it yet; the installable PWA in **0.5** is the offline surface, and a native mobile app is not currently scheduled. The web app today requires a connection for writes.

→ See [Real-time collaboration](/features/real-time/), [Offline sync](/features/offline-sync/)

## Your role and what you can do

As a **Member**, you can:
- View all project data (tasks, dependencies, resources, calendars)
- Move cards on the board
- Update task status and log progress
- Pull delta sync for offline/mobile access
- Connect to the real-time WebSocket

You can't accidentally modify the schedule structure or break dependencies. That requires the **Scheduler** role or above.

## API access

If you live in the terminal, the REST API is the primary interface. The OpenAPI schema documents every endpoint, and JWT (JSON Web Token) auth means you can script anything — trade your password for an **API token** once (see [Quickstart, Route B](/getting-started/quickstart/#route-b--build-a-project-via-the-api)) and use that token (`$TOKEN` below) on every request instead.

```bash
# Get your tasks in the active sprint
curl -s "http://localhost:8000/api/v1/tasks/?project=$PROJECT_ID&sprint=$SPRINT_ID" \
  -H "Authorization: Bearer $TOKEN" \
  | jq '.results[] | {name, status, story_points, is_critical}'
```

→ See [API reference](/api/reference/), [Quickstart](/getting-started/quickstart/)

## Evaluate it yourself (~5 minutes)

:::note[Ships in 0.5]
The directions below follow the 0.5 layout, where My Work will be in the account menu and a project's views will be tabs. In the current release **My Work** is at the top of the left sidebar and a project's views are in the left rail. To follow these directions on a hosted demo with the same layout, open [next.trueppm.com](https://next.trueppm.com), a pre-release that can change or break.
:::

**Start on the hosted demo, with nothing to install:** open [try.trueppm.com](https://try.trueppm.com) and click **Explore the demo**. You get the Atlas sample as a shared, read-only **Team Member**, with no account to create. You can browse any project's board there. The demo account has no assigned tasks, so its **My Work** is empty. Steps marked *(local install)* need your own stack, because they sign in as a named persona or change data.

The only question that matters: does this remove a click, or add one? Run these steps in order. The local ones start from a machine with nothing running.

1. **Start the stack and seed the demo — load a ready-made sample program with one command.** *(local install)* From your TruePPM checkout (if you have not installed yet, start with [Installation](/getting-started/installation/)):

   ```bash
   make up
   docker compose exec api python manage.py load_sample_project --with-personas
   ```

   The command prints the sample's persona logins (`atlas-alex`, `atlas-priya`, …) and their shared password when it finishes. On a local Docker stack (`DEBUG=True`) that password is `demo`; anywhere else it is `$TRUEPPM_DEMO_PASSWORD` if you set it, otherwise a random token printed once — copy it before you clear the terminal.

2. **Sign in as a team member.** *(local install)* Open `http://localhost:5173` and sign in as **`atlas-tom`** — Tom Becker, Engineer, a **Team Member** on Platform Core and Migration Tooling, carrying work in the active sprint.

3. **Open My Work.** *(local install)* Open your account menu at the bottom of the left rail and choose **My Work** (`/me/work`). Everything assigned to you, across every project, active-sprint tasks first. Update status right here — you never have to open the full project.

4. **Move a card on the board.** *(local install)* Open a project, then **Deliver → Board** in its header, and drag one of your cards to the next column. That one action updates the burndown, the work package, the schedule, and every other open browser. Check it: open **Deliver → Sprints** and the burndown has already redrawn.

5. **Notice what you don't have to do.** No status report and no project-management vocabulary to learn. Logging time is separate: if your team tracks hours, there is a [weekly timesheet](/features/timesheet/) with a **Submit week** button.

:::note[Ships in 0.5]
In 0.5, **Log time** will open the same short form wherever you press it. Pick the task if it is not already chosen, type the time (`2` means two hours, `90m` means ninety minutes), and press **Log**.
:::

:::note[If your card won't move]
Cards with a red border have an unresolved dependency, and the **Member** role can move cards but not restructure the schedule. Both are deliberate — see [your role and what you can do](#your-role-and-what-you-can-do).
:::

The two things you'd want that aren't here yet — automatic Jira sync so you never double-enter (shipped in **0.4** as a personal, read-only sync into My Work) and mobile time entry (offline-capable time entry via the installable PWA lands in **0.5**, with a push-triggered end-of-day quick-log prompt planned for **0.6**).

## Where to go next

Signed in already? Find the active sprint under **Deliver → Board** or
**Deliver → Sprints** and you're oriented.

- [My Work](/features/my-work/) — the cross-project view of everything assigned to you
- [Board](/features/board/) — columns, WIP limits, and what each card shows
- [Sprint backlog](/features/sprint-backlog/) and [Subtasks](/features/subtasks/) — working inside a story
- [API reference](/api/reference/) — if you'd rather live in the terminal
