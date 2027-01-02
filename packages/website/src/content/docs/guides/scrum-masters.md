---
title: For Scrum Masters
description: How TruePPM supports sprint facilitation, WIP management, velocity tracking, and hybrid delivery — without forcing you to learn CPM.
documentedFor: "0.5"
---

You run sprints. You care about the board, velocity, and whether your team is healthy. You don't want to learn CPM (Critical Path Method — the scheduling math behind a PM's Gantt chart), and you shouldn't have to. TruePPM is built so your agile surface is fully native — and the translation to the PM's Gantt happens automatically, behind the scenes.

This is your guide. The PM's Gantt exists. You don't have to open it.

To set up your own project step by step, follow [Agile day one](/getting-started/agile-day-one/).

## Sprint lifecycle

TruePPM sprints have three states: **Planned → Active → Closed** (plus **Cancelled** for a planned sprint that never starts). Only one sprint per project can be active at a time.

### Planning a sprint

Open the Sprints workspace and use the **Plan next** button to create the next iteration. Set the name, start date, finish date, and an optional sprint goal. The default cadence is two weeks — adjust to match your team's rhythm.

When you close a sprint you choose whether unfinished stories carry to the next sprint or return to the backlog. Sprint planning happens on the board: drag stories from the backlog into the sprint, discuss, split, estimate.

→ See [Plan Sprint dialog](/features/plan-sprint/) for field details.

### Activating a sprint

When the team is committed, activate the sprint. Activation locks the sprint scope for burndown tracking — subsequent scope adds are marked as scope change events on the burndown chart so you can see what arrived mid-sprint vs. what was committed.

Capacity preflight runs automatically at activation: it checks whether the sprint's estimated story points are within the team's available hours. If anyone is over-allocated, you see it before you start — not on day 8 when it's too late. From 0.5, bookings made on the Team tab will not be counted in this check.

→ See [Capacity preflight](/features/capacity-preflight/)

### Closing a sprint

At the end of the sprint, use the **Close** action. TruePPM prompts you to choose what to do with unfinished stories: carry them over to the next sprint or return them to the backlog. Velocity is recorded from completed story points.

The retrospective panel is attached to the sprint. Each action item carries a **Promote to backlog** button; promoting one creates a real task in the project backlog, ready to pull into the next sprint's plan.

→ See [Retrospective panel](/features/retrospective/)

## The board

The board is your daily view. Four working columns, **To Do → In Progress → Review → Done**, with the backlog in its own panel beside them. A column can carry a WIP limit: at the limit it turns amber, over it red. The default limits are In Progress: 5 and Review: 3. The limit [warns and does not block](/overview/what-it-does-not-do/#agile-gaps).

### What you see on each card

- Task name and assignees (up to 3 avatars)
- Story points
- Sprint chip (which sprint this story belongs to)
- Critical-path indicator (if the story is on the project's critical path — rare for sprint stories, but possible for baselined work packages)
- Blocked indicator (red border if the task has an unresolved dependency)
- Progress ring

### Daily standup — walk the board

:::note[Ships in 0.5]
The redesigned board that 0.5 opens by default will not have the standup walkthrough. The previous layout's board keeps it, and you will be able to switch back to that layout from your account menu until 0.6. It is described here as it works in the current release.
:::

The active sprint board has a **Standup** button in the sprint panel header. It opens a focused walk-the-board mode that guides the team through each person one at a time, with three columns per teammate:

- **Done since last working day** — calendar-aware (Monday includes Friday's completions)
- **In progress today** — their current In Progress and Review cards
- **Blockers** — blocked cards with blocker type and age; the private reason text is never shown on the shared screen

Navigate with the Prev / Next stepper, the ← / → arrow keys, or click any dot in the person rail to jump to a teammate. The Sprint Goal is pinned at the top throughout. Press Esc to exit.

→ See [Daily standup — walk the board](/features/daily-standup/)

### The daily delta panel

The Sprints view carries a **"what changed since yesterday"** delta panel — a team-wide, chronological view of status moves, new blockers, scope injected mid-sprint, the burndown swing, and per-person activity counts. It is pull-only and status-level. A window control lets you choose **24h**, **48h**, or **Since I last looked** (Friday-to-Monday replays the whole weekend). The standup walk-the-board footer links directly to this panel.

→ See [Daily standup — what changed since yesterday](/features/sprints/#what-you-see)

### WIP overload

Check the WIP overload panel if any column turns amber or red — this is a natural conversation topic after walking the board.

→ See [WIP overload detection](/features/wip-overload/)

## Velocity

TruePPM tracks velocity across all closed sprints. The velocity panel shows a bar chart of the last 8 sprints with a rolling average and standard deviation. This is the number that feeds the PM's forecast — no manual export, no spreadsheet.

### What velocity drives

Your team's velocity feeds duration suggestions for the work packages your stories roll up into. When sprint 4 closes and you delivered 34 points instead of the 40 the schedule assumed, the PM receives a revised duration suggestion in the task drawer — when they accept it, the schedule recalculates. **You didn't do anything** — and the PM's plan was never silently rewritten.

This is the core hybrid benefit: your team's actual delivery rate becomes the PM's schedule input without any intermediate sync.

→ See [Velocity panel](/features/velocity/), [Velocity calibration](/features/velocity-calibration/)

## Burndown

The burndown chart shows actual vs. ideal burn across the sprint. Key elements:

- **Solid line**: actual remaining story points (updates in real time as tasks complete)
- **Dashed line**: ideal linear burn from sprint start to zero
- **Amber dots**: scope additions (stories added after sprint activation)
- **Vertical dashed line**: today
- **Forecast chip**: extrapolated close date based on current burn rate

If the forecast chip shows a date after the sprint end, the conversation to have is "what do we cut?" — not "can everyone work this weekend?"

→ See [Sprint burndown](/features/sprint-burndown/)

## Retrospective → next sprint

The retrospective panel lives inside the sprint workspace. It has two sections:

1. **Notes** — free-form text for the retro discussion (what went well, what didn't, puzzles)
2. **Action items** — structured list with assignee, story points, and a per-item **Promote to backlog** button

A promoted action item becomes a real task in the project backlog — `BACKLOG` status, no sprint yet — and the item grows a task chip that opens the task it became. You pull it into a sprint at the next planning session like any other backlog story.

→ See [Retrospective panel](/features/retrospective/)

## Multi-team support

If you're the Scrum Master for more than one team, the multi-team lens aggregates your active sprints across projects. You see per-project summary cards: day N of the sprint, remaining story points, capacity %, trend, and forecast close date — sorted by most-behind first.

→ See [Multi-team Sprints lens](/features/multi-team-lens/)

## The hybrid handshake

The most important thing to understand about TruePPM's hybrid model: **you and the PM are not looking at two different tools that sync.** You're both looking at two views of the same data.

When the PM builds the schedule, they create work packages with CPM dependencies. Your team's stories are child tasks of those work packages — see [The data model, in 90 seconds](/overview/data-model/) for why that's a structural fact, not an integration. Your sprint work and the PM's schedule are structurally linked — not via integration, not via export, not via a Monday morning sync.

This means:
- You never have to update a "status report" for the PM. Your burndown is their forecast input.
- The PM never has to interrupt your sprint to ask "how confident are you?" — the aggregate milestone-health signals are always visible, and they can see your velocity trend when your team's signal audience includes the PM tier (velocity is team-private by default).
- When scope changes happen inside the sprint, the PM sees them as variance on their Gantt immediately.

Your job is still just: run good sprints, protect the team, facilitate retrospectives, track velocity. The hybrid side takes care of itself.

→ Read the full walkthrough in [The Story](/the-story/)

## Evaluate it yourself (~10 minutes)

:::note[Ships in 0.5]
The directions below follow the 0.5 project header, where a project's views will be tabs (**Overview**, **Plan**, **Deliver**, **Risks**, **People**) with **More** for the rest. In the current release they are in the left rail, under the **Plan**, **Deliver** and **Track** groups. The redesigned board in 0.5 will not have the **Standup** walkthrough; it stays on the previous layout's board, which you will be able to switch back to from your account menu until 0.6. To follow these directions on a hosted demo with the same layout, open [next.trueppm.com](https://next.trueppm.com), a pre-release that can change or break.
:::

**Start on the hosted demo, with nothing to install:** open [try.trueppm.com](https://try.trueppm.com) and click **Explore the demo**. You get the Atlas sample as a shared, read-only **Team Member**, with no account to create. Open the **Platform Core** project for steps 3–6. Steps marked *(local install)* need your own stack, because they sign in as a named persona or change data.


The test: you should never need to open the Gantt. Run these steps in order. The local ones start from a machine with nothing running.

1. **Start the stack and seed the demo — load a ready-made sample program with one command.** *(local install)* From your TruePPM checkout (if you have not installed yet, start with [Installation](/getting-started/installation/)):

   ```bash
   make up
   docker compose exec api python manage.py load_sample_project --with-personas
   ```

   The command prints the sample's persona logins (`atlas-alex`, `atlas-priya`, …) and their shared password when it finishes. On a local Docker stack (`DEBUG=True`) that password is `demo`; anywhere else it is `$TRUEPPM_DEMO_PASSWORD` if you set it, otherwise a random token printed once — copy it before you clear the terminal.

2. **Sign in as the Scrum Master.** *(local install)* Open `http://localhost:5173` and sign in as **`atlas-sam`** — Sam Okafor, flagged as Scrum Master on the Platform Core and GTM Readiness teams, with the **Resource Manager** project role. Other guides use the same account as the project scheduler. The agile-only **Aurora** sample has its own Scrum Master (`aurora-sam`), and the evaluation guide walks it.

3. **Open the Sprints workspace.** In the project header, select the **Deliver** tab, then **Sprints** (`/projects/:id/sprints`). Switch the sprint selector to a closed sprint: it carries a real burndown curve, and the velocity bar chart with its rolling average sits in the bottom half of the metrics row's right column — not a single fabricated number. Switch back to the active sprint and it sits mid-window.

4. **Walk the board.** Open **Deliver → Board** and find the column that has turned amber or red. That's WIP overload, surfaced *before* it becomes a team-health problem — not after.

5. **Open the retrospective.** Back on **Sprints**, select **Sprint 3** — the closed sprint whose retro the sample seeds — and scroll to the retrospective panel below the timeline. Two action items came out of that retro; "Split stories larger than 8 points" was promoted and carries a task chip that opens the real backlog task it became. No copy-paste out of Confluence.

6. **Notice what you didn't touch.** No schedule, no milestone, no dependency — you never opened the **Plan** tab. The velocity you just read is what feeds the PM's forecast automatically.

If the sprint reads as a first-class container — goal, dates, burndown, velocity — rather than a board with date columns, it clears your one-question filter: *does this respect the sprint boundary?*

→ The [evaluation guide](/getting-started/evaluation-guide/) adds the agile-only **Aurora** sample (added in 0.3) for a deeper, history-rich sprint tour.

## Where to go next

- [Installation](/getting-started/installation/) — stand up an instance, or send this to whoever will
- [Quickstart](/getting-started/quickstart/) — the shortest path from install to a populated project
- [Evaluation guide](/getting-started/evaluation-guide/) — the deeper, history-rich Aurora sprint tour
- [Sprints workspace](/features/sprints/) — the full feature reference
- [Board](/features/board/) — WIP configuration details
- [Daily standup](/features/daily-standup/) — walk-the-board mode and the daily delta panel
- [Agile gaps](/overview/what-it-does-not-do/#agile-gaps) — what TruePPM does not do yet
