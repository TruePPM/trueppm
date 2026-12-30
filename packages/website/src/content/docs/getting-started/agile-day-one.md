---
title: Agile day one — run your first sprint
description: Backlog, plan, activate, standup, close and retro on your own project, in the UI, with no API calls.
documentedFor: "0.5"
---

This is the Scrum Master's first week on **your own** project, not the sample. For a
read-only tour of a finished sprint, use the [Quickstart](/getting-started/quickstart/).

## Before you start

A running instance ([Installation](/getting-started/installation/)) and a project whose
methodology is **Agile** or **Hybrid**. A Waterfall project hides Sprints. Check
**Project settings → Methodology** ([methodology preset](/features/methodology-preset/)).

Check [what TruePPM does not do for agile teams](/overview/what-it-does-not-do/#agile-gaps)
before you commit a team to it.

## 1. Build the product backlog

1. Open the project and select the **Backlog** view.
2. Click **+ Add epic**, type the name in **New epic name**, and press Enter.
3. Click **+ Add story** and name the story. Repeat for the rest.

:::note[Ships in 0.5]
In 0.5, Enter will open the new story so you can size it straight away. Press
Shift+Enter to keep adding titles instead, or paste a list of titles into the field to
add them all at once.
:::

## 2. Make stories Ready

Open a story to see its detail drawer. Enter its story points and select **Save**, then
add acceptance criteria (**Add a criterion…**) and tick each one as met. Then, under
**Definition of Ready**, choose **Ready**. The drawer refuses **Ready** until the story
has saved points, at least one criterion, and every criterion met. Stories you cannot size
yet can be pulled into a sprint first and estimated with poker (step 4).

## 3. Plan the sprint

1. Open the **Sprints** view and click **Plan next sprint**. Enter a name, start and
   finish dates and a goal, then save. See [Plan Sprint](/features/plan-sprint/).
2. In the planned sprint, click **Pull from backlog**, select stories in the
   **Pull stories into …** dialog, and confirm. The readiness filter shows which are Ready.

## 4. Estimate, check capacity, activate

1. With the planned sprint selected, unestimated stories offer
   **Start poker · _story name_**. The team picks cards, you click **Reveal**, then
   **Commit · _n_ points**. See [Estimation poker](/features/estimation-poker/).
2. Read the [capacity preflight](/features/capacity-preflight/) on the Sprints view. It
   shows committed hours per person; who can see the names follows signal privacy.
3. Click **Activate →** on the sprint's card in the timeline strip. The button replaces
   **Edit** on the latest planned sprint from three days before its start date, so for
   a first try give the sprint a start date of today.
4. Optionally set a points ceiling (this needs the Resource Manager (Scheduler) role or
   higher). Only the previous layout has the field: choose **Switch to previous layout**
   from your account menu, open the **Board**, and in the sprint panel's **Capacity** card
   edit **Planned story-point capacity**. The Plan Sprint dialog has no points field, and
   neither does the redesigned board that 0.5 opens by default. In 0.4 there is nothing to
   switch: the Board already has the panel.

## 5. Run the sprint

1. Open the **Board** and move cards as work progresses.
2. To walk the board one person at a time, choose **Switch to previous layout** from
   your account menu, then click **Standup** in the sprint header
   ([Daily standup](/features/daily-standup/)). The redesigned board that 0.5 opens by
   default will not have the walkthrough.
3. **A mid-sprint scope change:** work added to an active sprint is marked as a scope
   change and can wait for acceptance. See [Sprints](/features/sprints/).

## 6. Link the sprint to a milestone

You need a milestone on the project's schedule
([Waterfall day one](/getting-started/waterfall-day-one/#2-build-the-wbs-phases-tasks-milestones)
shows how to add one). Do this while the sprint is active. With the Resource Manager
(Scheduler) role or higher, open the **Sprints** view, select the sprint, and in the
**Advancing to Milestone** card click **Promote to milestone**. In the dialog, either
**Create new** and click **Create & bind**, or **Bind existing** and click
**Bind & reforecast**.

## 7. Close the sprint

1. On the **Sprints** view, click **Close sprint**. The dialog is titled
   **Close _sprint name_?**
2. Under **Carry over incomplete work to**, choose one:
   - the **next sprint** (when a planned one exists): unfinished work moves into it;
   - **Project backlog**: tasks return to Backlog status and leave the sprint;
   - **Leave on this sprint**: the closed sprint keeps its history for the retrospective.
3. If items added mid-sprint were never accepted, the same dialog also asks whether to
   **carry them to the next sprint** or **Reject them**.
4. Click **Close sprint** in the dialog, then read the outcome cards on the closed sprint.

## 8. Retrospective

In the closed sprint's **Retrospective** panel, add cards and notes, add an action with
**+ Add item**, click **Save notes & actions**, then use the action's **Promote** button
to put it in the project backlog ([Retrospective](/features/retrospective/)).

**Velocity suggestions need history.** A **Velocity reforecast available** card appears
only after a sprint closes on a project that already has three earlier completed
sprints, so you do not see one in your first sprint. When it appears, a Project Manager
or Owner chooses **Accept** or **Dismiss** per task. Nothing is rewritten until then.

## Where next

[Scrum Master guide](/guides/scrum-masters/) · [Sprints reference](/features/sprints/) ·
[Hybrid setup](/getting-started/hybrid-setup/)
