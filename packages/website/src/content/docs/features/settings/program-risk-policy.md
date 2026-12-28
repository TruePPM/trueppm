---
title: Program risk policy
description: Decide what a program does when work in one project waits on a late task in another — nothing, warn, or block new links onto it.
documentedFor: "0.5"
---

This is for a program manager who wants to control what happens when a delay in one project threatens another. When a task in one project is a predecessor for a task in another project of the same **program**, a slip in the first can move the second. **Program → Settings → Risk & deps policy** decides what the program does about it.

:::note[Ships in 0.5]
Through 0.4 this page saves the policy but only **No action** has an effect. Enforcement of **Block new links** and the slipping-link count on the program overview ship in 0.5.
:::

The page has three parts:

1. A **read-only 5×5 risk matrix** showing the Workspace-wide probability × impact thresholds.
2. The **cross-project dependency slip** policy.
3. **Counts as slipping at**, a number of days.

This is intra-program only. The policy governs dependencies *between projects inside the same program*. Cross-program and portfolio coordination is out of scope — that is an Enterprise concern.

<!-- TODO(#722): screenshot — Program Settings → Risk & deps policy page showing the read-only risk matrix, the slip-propagation radio group, and the days input. -->

## Permissions

| Action | Minimum role |
|--------|-------------|
| View the risk policy | Program Viewer |
| Change the slip policy or the slip threshold | Program Manager |

A program Viewer sees the page in read-only mode. Only a Program Manager or above can change either.

## The risk matrix is read-only here

The 5×5 matrix (probability 1–5 × impact 1–5, scored low / medium / high / critical) is shown for reference but cannot be edited on this page. The thresholds are **Workspace-wide**, not per-program, so they are managed elsewhere and rendered here read-only so program admins can see the scale their slip policy operates against.

## What counts as slipping

A task is slipping when its forecast finish is later than its finish in its project's **active baseline** by at least the number of days in **Counts as slipping at** (1 to 30, default 3). It is the same figure the task shows as its baseline variance: calendar days, with a finish that only hops a weekend counted as no move.

Three kinds of task never count as slipping:

- a task in a project with **no active baseline**, because there is no plan to be late against
- a task the baseline does not include, or that has no forecast finish yet
- finished work

If you want **Block new links** to protect a handoff, [capture a baseline](/features/baselines/) on the upstream project first.

## The three policies

| Policy | Identifier | What happens |
|--------|-----------|----------|
| No action | `none` | Late predecessors are not flagged, and nobody is told when a cross-project link moves their work. |
| Warn only (default) | `warn` | Links are allowed. The program overview counts the links waiting on a slipping task, and people whose own tasks move because of one are notified. |
| Block new links | `block` | Same as Warn only, and creating or accepting a cross-project link onto a slipping task is refused. |

**Block new links** applies wherever a link can be made: the schedule, the task drawer, bulk edits, paste, and the API. It also applies when a downstream team accepts a proposed link: the proposal stays pending, and they can accept it once the predecessor is back on plan or decline it now.

It never touches links that already exist. They keep driving dates, and you can still change their lag or type. If a change of lag or type sends an accepted link back to the downstream team, they can accept it again even while the predecessor is late. A link that comes back when you restore a task or project from the trash is an existing link too. Deleting a link and adding it again makes a new one.

The refusal does not name the late task, its project or its dates, because the person proposing the link may not have access to that project.

A change to the policy applies to the next link someone makes.

## FAQ

**Why can't I edit the risk matrix here?**
The probability and impact thresholds are Workspace-wide so that a risk score means the same thing in every program.

**Does the policy apply across programs?**
No. It applies only to links between projects of the same program.

**Someone was refused, but the task looks fine. Why?**
Open the upstream task and read its baseline variance. If the plan has changed for good, capture a new baseline and make it active; the task is then measured against that.

**What is the API behind this page?**
`GET` and `PATCH` `/api/v1/programs/{program_id}/risk-policy/`, returning `slip_propagation` (`none` / `warn` / `block`) and `escalation_days` (1–30), the slip threshold. Reads require program Viewer; writes require Program Manager or above. A refused link returns `422` with `code: cross_project_slip_blocked`.
