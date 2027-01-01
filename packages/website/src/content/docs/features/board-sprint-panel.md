---
documentedFor: "0.5"
title: Board sprint panel
description: Active-sprint summary embedded above the Board lanes — goal, dates, burndown, velocity, and planning capacity in one collapsible surface.
---

:::note[Added in 0.3]
The **mid-sprint scope-change badge** and its **scope-change audit drawer**
were added in 0.3 (the agile team release), available since the `0.3.0-alpha.1`
pre-release (Jun 28, 2026). The rest of this page describes shipped
behavior.
:::

This page is for a Scrum Master or PM running an active sprint. When a project has
a sprint in progress, the Board shows a summary panel directly above the Kanban
lanes — the goal, the dates, the burndown, velocity (how much work the team
typically finishes per sprint), and planning capacity — so you can see how the
sprint is tracking without leaving the board to check the separate Sprints page.

:::note[Ships in 0.5]
The separate sprint header above this panel will start as a one-line strip, so the
board columns sit higher. See [Board](/features/board/). The panel itself is not
changed by this.
:::

## What you see

- **Header band** (always visible, even while the panel is collapsed): the sprint's short id,
  its goal, its dates, which day of the sprint you're on, how many days remain, and
  how many points are committed.
- **Body** (collapsible):
  - **Burndown** — the same burndown chart shown on the [Sprint burndown](/features/sprint-burndown/)
    page, scoped to this sprint.
  - **Velocity sparkline** — a small chart of the team's last 8 completed sprints,
    with the most recent one highlighted. The caption shows the average velocity
    and how much it typically varies. As of 0.3, a sprint flagged to be left out of
    velocity (for example, a one-off "Sprint 0" setup sprint) still appears here
    but is marked, and does not count toward that average. The full
    [Velocity panel](/features/velocity/) on the Sprints page also reports how
    many sprints were left out.
  - **Capacity card** — how many points the team planned to take on for this
    sprint, compared with how many are actually committed, shown as on-plan /
    at-risk / over-capacity.

## Visibility

The panel is hidden in two situations:

1. The project runs on the **Waterfall** methodology — there is no sprint to
   summarize (see [Methodology presets](/features/methodology-preset/)).
2. The project has no sprint currently active — again, nothing to summarize.

The panel starts **collapsed for everyone**, whatever their role: only the header band
shows, so the board's columns sit above the fold when you open the Board or the
[Today view](/features/view-focus/#the-today-view). Select the chevron at the right of
the header band to expand the velocity, capacity, and work-in-progress cards and the
**Burndown** disclosure. Whichever way you leave it, TruePPM remembers your choice for
that project in this browser, and the Board and Today views share it.

## Planning capacity

This is the team's planning ceiling — how many story points the team plans to take
into the sprint, set before the sprint starts by the Scrum Master or Resource
Manager. It is **distinct** from two other numbers you might see nearby:

- **Committed points** — captured the moment the sprint activates, from whatever
  is in the backlog at that instant, and fixed after that.
- **Available hours** — worked out from who is assigned and their time off;
  measured in hours, not points.

Planning capacity answers "how many points do we plan to take on?" — not "what
does the backlog hold right now?" or "how many hours is the team actually
available?" All three are useful at different points in the cadence.

### Who can edit it

- You can change it while the sprint is being planned or is active (a team's
  capacity may shift mid-sprint — time off, a new joiner). It is locked once the
  sprint is completed or cancelled.
- Only the **Resource Manager role or above** can change it — capacity is the team's
  shared planning artifact, not a per-contributor field. Team Members and below
  can see the panel and the current planned value, but the editor is hidden from
  them, and the server refuses the change even if someone attempts it directly.
- Every change is recorded, so a coach or PM can review the history of capacity
  revisions.

## Mid-sprint scope changes

:::note[Added in 0.3]
This badge and its audit drawer were added in 0.3.
:::

When tasks are added to a sprint **after** it has started, the panel header shows
a warning badge counting how many — the scope the team did not agree to at
planning.

Clicking the badge opens a **read-only log** of these changes. Each row shows:

- **Who** added the task and **when**.
- The **task** itself, with a link straight to its card.
- How many **points** it was worth when it was added.
- Its **status** — accepted, pending, or rejected — so you can tell scope the team
  has already absorbed from a proposal still waiting on a decision.
- From 0.5, **who decided it**, and [whether that was the team or an admin](#team-decisions-and-admin-overrides).

This log is for visibility, not approval — you cannot accept or reject anything
from here. The same log is also reachable from the milestone side, via the
[scope-changed indicator](/features/sprint-milestone-rollup/#scope-change-audit-chip)
on the milestone rollup.

An added task also carries a neutral **Pending acceptance** tag on its board card
(and in the assignee's My Work list) until someone decides on it. Any team member
can tap the tag for a plain-language explanation — that the task was added after
the sprint started and will not count toward the committed plan until someone
accepts it. Tapping it only explains the situation; accepting or declining is
reserved for the Scrum Master, Product Owner, or an admin.

:::note[Ships in 0.5]
From 0.5, whoever added the task will get an in-app notice when it is accepted or
rejected, with any reject reason. See
[Commitment notices](/features/notifications/#commitment-notices).
:::

### Team decisions and admin overrides

:::note[Ships in 0.5]
The current release does not record whether a decision came from the team or from an
admin, and the log does not name who decided.
:::

Scope is the team's call, made by its Scrum Master or Product Owner. A project Admin or
Owner can still decide when neither is around. From 0.5 the log will tell the two apart
on every accepted or rejected row, including [date slips](#commitment-slips):

| The row reads | Who decided |
|---|---|
| **Decided by Sam for the team** | The Scrum Master or Product Owner, whatever their project role. An Admin who also holds one of those two is acting for the team. |
| **Decided by Dana as an admin override** | A project Admin or Owner who was neither at that moment. |
| **Decided by Ada (team or admin not recorded)** | Someone who decided before TruePPM recorded this, or who rejected the addition by closing the sprint and could no longer decide scope when the close ran. |

An override has the same effect as a team decision; nothing is blocked. The log keeps
what was true at the time, so making Dana the Product Owner later does not turn her
earlier override into a team decision. If you run scope for the team and your decisions
show as overrides, ask for the Scrum Master or Product Owner facet on the project's team.

A date slip that TruePPM closed itself names nobody. An addition rejected as part of
closing the sprint will, from 0.5, name whoever chose to reject at close, with the time and
the reason "Rejected when the sprint closed." A close that no person asked for records the
time and reason only.

### Removals from a running sprint

:::note[Ships in 0.5]
Removals are recorded from 0.5. On the current release, deleting a committed task
or taking it out of a running sprint leaves no row in this log, and deleting it
sends no notice.
:::

Taking committed work **out** of a running sprint is recorded too. When a task
that was part of the commitment (there at activation, or an accepted addition) is
deleted, taken out of the sprint, or moved to another sprint, the log gets a
**Removed** row with who removed it, when, and the points it carried, and the
sprint's leads get the same in-app notice as for any other sprint change. A
removal needs no decision, so it has no accept or reject. Removing a task from a
sprint that has not started, or one that has closed, records nothing.

A task that was still **pending acceptance** when it was deleted or taken out
never entered the commitment, so nothing is recorded as removed: its pending row
is marked **Reverted** and drops out of the list of things to decide.

**Undo** within a minute of the delete puts the task back as
committed work: its removal is marked **Reverted**, no new addition is created, and
the leads get no second notice. A removal notice they have not opened is marked
read, and one they already opened is relabeled "Reverted". Restoring a deleted task
from the Trash counts as a new addition, and waits for acceptance
like any other. The same goes for ⌘Z pressed more than a minute after the delete. Undoing an ungroup that took its wrapper task out of a running
sprint reverts the removal the same way.

*Screenshot TODO: Board sprint panel header showing the `⚠ 3 tasks added
mid-sprint` badge, and the open scope-change audit drawer.*

### Sprint-scoped activity, and a heads-up when scope moves

The board's **Activity** feed can be narrowed to just the current sprint. Opened
from a sprint's board, it defaults to **"This sprint"** — with a **"Whole board"**
toggle to see the whole project's history instead — so you read what changed for
this sprint's tasks without scanning past everything else. A filter chip labeled
**"Scope changes"** makes the sprint-membership events easy to find on their own.
If a task is removed from the sprint, that removal still shows up in the sprint it
left, even after the task moves on.

:::note[Ships in 0.5]
Remembered filters and the destination-column filter ship in **0.5**. In 0.4 the
panel opens unfiltered each time.
:::

From 0.5, the Activity panel will reopen with the filters you last used on that
project (event type, person, time range, sprint scope, and destination column),
remembered in your browser. With **Cards** selected, a column menu will let you
show only the cards **moved to** one status, such as Review or Complete. Cards
created directly in that status are not moves, so they are not listed.

Separately, whenever a task actually **enters or leaves an active sprint**,
everyone who can act on that change gets an **in-app notification**: the **Project
Manager** and **Project Admin**, plus the team's **Scrum Master** and **Product
Owner** — whatever their formal project role happens to be — minus whoever made
the change. That last point matters in practice: a Product Owner is often set up
with the ordinary Team Member role, so a notice that only looked at formal roles
would miss the very person it exists for. (The Resource Manager is *not* on this
list, since that role cannot accept or decline scope changes, so there is nothing
for them to do with the notice.)

This closes the gap where someone could quietly add a task to an active sprint
without the team noticing: the change is now both visible in the activity feed
*and* pushed to the people who can act on it. The notification arrives in-app by
default (with an email option), can be turned off per person in
[Notification settings](/features/settings/project-notifications), and honors
Do Not Disturb. It never fires for a sprint that is only planned, or one that is
completed or cancelled, or for an edit that changes nothing.

## Where to find it in the app

- Open any project's **Board**, at `/projects/:projectId/board`.
- Tab: **Board** — the second tab in the standard view order.

## For developers and integrators

The panel is a UI composition over data the rest of TruePPM already has — building
it added one new field, the team's planning capacity, and one new endpoint for the
mid-sprint scope-change log. These are the endpoints it reads and writes:

| Method | Endpoint | Purpose |
|---|---|---|
| `GET`  | `/api/v1/projects/{id}/sprints/` | Reads the project's sprint list to find the active one |
| `PATCH` | `/api/v1/sprints/{id}/` | Updates the planning-capacity field (gated to the Resource Manager role and above) |
| `GET`  | `/api/v1/sprints/{id}/burndown/` | Burndown series for the active sprint |
| `GET`  | `/api/v1/projects/{id}/velocity/` | Rolling 8-sprint velocity for the sparkline |
| `GET`  | `/api/v1/sprints/{id}/scope-changes/` | Read-only audit of tasks added to the sprint after activation — backs the mid-sprint scope-change badge and drawer *(added in 0.3)*. From 0.5 each event also carries `decided_via` (`team`, `admin_override`, or `null` when not known) |
| `GET`  | `/api/v1/projects/{id}/board/activity?sprint={sprintId}` | Board activity feed narrowed to one sprint's scope — backs the "This sprint" activity rail *(shipped in 0.4)* |

The scope-changes endpoint is the one genuinely new addition (added in 0.3); the
rest of the panel reads data that already existed. A future release will add an
optional sprint filter to the board activity feed, plus a notification event fired whenever a
task enters or leaves an active sprint, sent to everyone authorized to accept or
decline it.

## Related

- [ADR-0073](/architecture/decisions/) — Sprint planning capacity and Board panel
- [ADR-0037](/architecture/decisions/) — Sprint model (this panel completes the
  "slim banner" anticipated there)
- [ADR-0072](/architecture/decisions/) — Role ordinals extension point (all role
  checks here use the same rank comparison)
- [Sprint burndown](/features/sprint-burndown/), [Velocity panel](/features/velocity/),
  [Capacity preflight](/features/capacity-preflight/)

## Commitment slips

:::note[Ships in 0.5]
Commitment slips arrive in 0.5. On the current release, a date change on committed sprint work applies for anyone who can edit the task, and nothing records it for the sprint.
:::

A **commitment slip** is a date change that moves committed work in the active sprint past the sprint's end date. Changing a task's start, its duration, or its finish can each cause one.

- **If you can accept scope changes** (project Admin or above, or the team's Product Owner or Scrum Master), the change applies. You must give a reason, and the sprint records the slip as accepted. The other people who can accept scope changes get [one notice](/features/notifications/#commitment-notices) saying who moved the work and why.
- **If you can't**, the change will not apply yet. The schedule shows "Waiting for a Sprint N decision", and the sprint gets a pending slip that holds your proposed dates. When someone accepts it, your dates apply. When someone rejects it, the task keeps its dates.

A change to work that is already in progress is measured from the work that remains. If a task is 80% done, adding a day to its duration only adds to the remaining part, so the change is a slip only when that remaining work now ends after the sprint. A task that has an actual start is still held to its planned start: moving the planned start later pushes the remaining work out, and is a slip when that work now ends after the sprint. Moving it earlier does not pull started work in, so it is never a slip.

An offline sync can't ask you for a reason. So when someone who can accept scope changes syncs a slip without a reason, the slip waits for a decision like anyone else's, and the rest of the sync still applies. In a bulk edit, that row alone is refused and asks for a reason.

Every slip from one change, such as a bulk edit or one offline sync, shares a batch. People who can accept scope changes can decide the whole batch or one row at a time. API tokens and agents can cause pending slips, but only a signed-in person can decide them.

### Deciding a pending slip

When the active sprint has a pending slip, the sprint panel's badge reads "N date changes waiting", even if no tasks were added mid-sprint. Select it to open the scope-change drawer. Each slip will show the requester's reason, when they gave one. If you can accept scope changes, each pending slip there shows:

- **Accept**, which applies the proposed dates, and **Reject**, which keeps the task's dates.
- An optional **Reason** box. Whatever you type is saved as the reason for your decision.
- **Accept all N** and **Reject all N**, on the first slip of a batch with more than one pending slip. These decide the whole batch.

If a slip no longer fits (see below), accepting it tells you it was closed without applying. If the server can't apply a slip, you'll see a message and the slip stays pending. The board and the schedule refresh after each decision.

### Pending slips on the sprint band

:::note[Ships in 0.5]
The count and in-place decisions below arrive in 0.5. On the current release, pending slips are decided from the scope-change drawer only.
:::

The sprint band shows "N date slips pending a decision" under the sprint name. It counts slips only; added scope keeps its own pending-acceptance count. Every project member sees the count, since a pending slip is a fact about the commitment.

If you can accept scope changes, the line also has a **Review** button. It opens the sprint's pending slips in place, each with **Accept** and **Decline**, and the list refreshes after every decision. Everyone else sees the count and nothing to click.

Deciding needs a connection. Offline, **Accept** and **Decline** are disabled and say so, and nothing is queued: a decision replays or discards the proposed dates on the server. If a slip no longer applies, the sprint band shows the server's explanation and the slip leaves the list.

A slip that comes from a schedule recalculation, after an earlier task moves, is not blocked. In 0.5 it will be flagged instead: the sprint's [commitment status](/api/reference/sprints/) will list the task as at risk, and the people who can accept a change will get the *Committed tasks are now expected to finish after the sprint ends* notice (see [Notifications](/features/notifications/)).

A pending slip can stop applying before anyone decides it:

- **The same person proposes again.** When whoever proposed a slip proposes another for the same task, their older pending slip closes as *Not applied* ("Superseded by a newer proposed change to this task"). A request made with their API token counts as theirs. Someone else's pending slip on the task is left alone, so a task can have more than one waiting. Accepting one closes the others as *Not applied* ("Not applied: another proposed change to this task was accepted."). Accepting several at once applies the newest.
- **The task changed underneath it.** Accepting a slip applies its dates only while the task still has the start and duration it had when the slip was proposed, is still committed to that sprint, and the sprint is still active. Otherwise the accept is refused with `commitment_slip_stale`, the task keeps its current dates, and the slip closes as *Not applied* with the reason. Accepting a whole batch applies the slips that still fit and lists the refused ones separately.
- **The sprint closes.** Closing the sprint closes every undecided slip as *Not applied*, whichever option you pick for pending scope changes. The task keeps its dates and stays where the close put it; a slip is never carried to the next sprint or counted as a pending scope change.

Slips appear in the sprint's scope-change history marked as date slips. They never count toward the points added or removed there.

