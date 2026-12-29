---
title: "Place tasks by dependencies"
description: "Schedule a selection of undated tasks in one step: each task starts after its predecessors, never before a date you choose."
documentedFor: "0.5"
---

:::note[Ships in 0.5]
Placing by dependencies ships in 0.5. In 0.4, the unscheduled tray's **Schedule N…** button opens the bulk-edit sheet, where you write a start date on the selected tasks yourself.
:::

When tasks arrive without dates (an import, a brainstorm, a backlog pulled into the plan), select them in the outline and press `⌘⇧K` (`Ctrl+Shift+K`). The bulk-edit sheet's **Place by dependencies** section will schedule them in one step.

To accept the engine's own dates, or to link several tasks after one, use the [unscheduled strip](/features/schedule/editing/#put-an-unscheduled-task-on-the-timeline) instead.

## On a phone

There is no selection to make on a phone. Below the two unscheduled cards, people who can edit the plan will see **Place N tasks by dependencies…**, which takes every task under **Can be placed** and **Not linked** (Backlog items and tasks targeted to a sprint are not included). It will open the same form: a date and, for tasks with no dependencies, the choice below. The result will stay on screen until you go back to the plan.

One placement will take 500 tasks. With more than that, the first 500 in the list are sent. Running it again will not by itself move on to the rest: tasks left undated or not placed still count toward the next 500, so choose **Chain them in list order** or **Start them on the floor date** to reach the rest. Without a connection nothing will be sent or queued, and the screen will say so.

## How placement works

1. Choose **Start no earlier than**. Every placed task gets this date as its start floor.
2. The server recalculates the schedule once. A task with a predecessor starts after it; a task without one starts on the date. The engine places them, including tasks whose predecessors are themselves undated.
3. A line under the button states what happened: how many tasks were placed, how many were left undated, and which were not placed and why.

## Tasks with no dependencies

Dependencies say nothing about where a task with no links goes, so the sheet names those tasks and asks:

| Choice | What happens |
|--------|--------------|
| **Leave them undated** | They are not written. |
| **Chain them in list order** | They are linked finish-to-start in the order they appear, so they run one after another from the date. Creating the links needs the dependency permission (Admin or above); for a Member these tasks are not placed and the line says why. |
| **Start them on the floor date** | They start on the date. |

The sheet remembers your last choice for each project, in this browser. On a shared login, such as the read-only demo, it does not. The first time, it suggests chaining when every unlinked task came from an MS Project, CSV, Jira, or seed import, whose list order is the file's outline order.

## Tasks that are not placed

| Reason | Why |
|--------|-----|
| A phase | Its dates roll up from the tasks inside it. Place those instead. |
| Already started | Its start is recorded, not planned. |
| You cannot edit it | The same rule as editing the task directly. |
| Waiting for the sprint owner | Placing it would move committed sprint work past the sprint's end, and you cannot accept that yourself. The change is sent for acceptance as one request for the whole placement and is not applied until someone with the accept authority accepts it. |
| Moves committed work past the sprint end; add a reason | The same move, but you hold the accept authority (Admin or above, or the Scrum Master or Product Owner on the project's team), so it can apply directly once you say why. A reason field appears under the date; enter the reason and place again. Nothing was recorded on the first attempt. |

## API

`POST /api/v1/projects/{id}/tasks/bulk/` with a `place_by_dependencies` object instead of `operations`: `task_ids` (up to 500, in list order), `floor_date`, `unlinked` (`leave`, `chain_in_list_order` or `start_on_floor`) and an optional `slip_reason`, which an accept-authority holder needs when a task would move committed work past its sprint's end (without it that task comes back with code `slip_reason_required`). The 207 response carries `placement` with `placed`, `left_undated` and `unplaceable` (each refusal has a `code`). Send an `Idempotency-Key` header: a retry with the same body returns the stored response, and the same key with a different body is refused with 422. A placement made with an API token is recorded as one entry in the agent activity log, listing each task's outcome.
