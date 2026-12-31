---
title: "Editing the schedule"
documentedFor: "0.5"
description: "The task detail drawer, dependency types, creating dependencies, and placing unscheduled tasks on the timeline."
---

## Task detail drawer

### Opening a task

Every schedule row carries an **Open** button at the trailing edge of its name,
revealed when you hover the row or focus anything in it. It opens the task detail
drawer for that row, and it is present on **both** schedule layouts — Grid and
Timeline — because both render the same outline rows.

Two other ways in:

- **Alt + Enter** on a focused row, which needs no mouse.
- **Double-click a task's bar** on the Timeline canvas. Single-click on a bar stays
  selection-only (it draws the ring and the dependency chain), so double-click is
  the "show me the details" gesture there.

The task **name** cell is deliberately not the open target: it is an edit target,
taking inline rename, `F2`, and the name-autocomplete popover. A click that opened
a drawer would fight the thing that cell already does.

The drawer opens on the right (a bottom sheet on mobile). The
header shows the WBS number, a readiness chip, a **CP** marker when the task is
on the critical path, and the task name as an inline-editable field. Below it,
the drawer groups everything about the task into four tabs:

- **Details** — a schedule strip (Start, Finish, Duration, Float, with a
  critical-path banner when float is zero, or from 0.5 below zero), status and progress, assignees, the
  description, dependencies, and the secondary planning sections (sprint,
  estimates, recurrence). **Duration is editable right here** — click it and type
  a new value (e.g. `10`, or `2w` for two working weeks) instead of dragging the
  bar; Start, Finish, and Float re-compute the moment you commit. Milestones have
  no duration, and Viewers see it read-only. Since 0.4 the Float cell also
  carries a `free 2d` chip whenever this task's free float differs from its total
  float — that is, whenever it has a successor close enough to be pushed. When the
  two are the same number the chip stays away rather than printing it twice.
- **Subtasks** — the checklist breakdown, with a done/total count on the tab.
- **Activity** — notes, comments, an **All events** timeline (field changes plus
  system recalculations and schedule, risk, time and attachment events), and baseline.
- **Files** — attachments and external links.

:::note[Ships in 0.5]
For Team Members and Viewers, Dependencies, Baseline and the what-if will sit together under
one closed **Advanced** row at the foot of Details, in the drawer and on the task page.
Nothing is removed: opening the row will show the same sections with the same permissions.
Schedulers, Project Managers and Project Admins will see them where they are today.
:::

Picking a status, nudging progress, ticking a subtask, posting a comment, or
attaching a file takes effect immediately.

#### Saving

:::note[Ships in 0.5]
In 0.4 the name, the description, and the three estimates wait behind a **Save**
bar in the drawer, and closing it with unsaved edits asks first.
:::

From 0.5 there will be no Save button for a task. Each field will save when you
leave it: press **Enter** or **Tab**, or click somewhere else. This will work the
same way in the drawer, on the task page, and in the outline and Grid cells.

- **Planned start** will be under the Start, Finish and Duration figures. It is the start you
  ask for; **Start** is where the schedule puts the task. On a milestone the field is **Set date**.
- **Esc** will undo what you typed in that field. A second **Esc** will close the
  drawer.
- The **Description** will also save after five seconds without typing. Closing the
  drawer in the middle of a sentence will keep the sentence.
- A comment or note you have not sent is not a field. The drawer will still ask
  before it throws one away.

The header will show **Saved** with the time once the server has the change. If the
server refuses it, the field will keep what you typed and show the server's reason
with two choices:

- **Retry** sends the same value again.
- **Revert** puts back the last saved value.

A refused change will stay counted in the top bar after you close the drawer. In the
new layout, the default from 0.5, select **Review** there to see every refused change in one list, with
**Retry all** and **Revert all**.

If you are offline, the change will wait in the browser tab and be sent when the
connection returns. It is lost if you close the tab first, so the browser will warn
you.

If someone else changes the same field while you are typing, the server will refuse
your version rather than overwrite theirs. **Retry** will then keep yours, and
**Revert** will take theirs.

The Description supports lightweight **Markdown** — `**bold**`, bullet and
numbered lists, and `` `inline code` `` — so acceptance criteria, checklists,
and governance notes stay scannable. When the field is unfocused it renders the
formatted result; click it to edit the raw Markdown, and blur to return to the
rendered view. Viewers see the rendered description read-only.

The tabs are extension points: each section registers against the
`task_detail.section` slot with a priority and a tab, so TruePPM Enterprise can
add its own sections without the community edition knowing about them.

### Progress-to-100 auto status

Dragging the progress slider (or the schedule grid's inline percent cell) to
**100%** is a status transition, not just a number. If the edit doesn't also
set a status explicitly, and the task isn't already past sign-off, TruePPM
auto-promotes it:

- **Project Manager and Project Admin**: straight to **Complete**,
  which also stamps today as the actual finish date.
- **Everyone else who can edit the task** (Team Member): to **Review**,
  pending PM/PMO sign-off — the task does not show as Complete yet.

A task already in **Review**, **Complete**, or **Backlog** is left alone —
promoting a Backlog idea straight to done is an edge case that requires an
explicit status change instead.

Because the outcome depends on who is dragging the slider, a confirmation
dialog names the actual target status before the write commits — "Mark task
Complete?" or "Send task to Review?" — so the same gesture never produces a
surprising, invisible difference between two people's screens. Cancel and the
slider reverts to its last saved value with no write sent. Setting status
directly (from the **Status** dropdown, or from the Board) always takes that
explicit value and skips this auto-promotion entirely.

## Dependency types

Finish-to-Start dependencies render as collision-avoiding Manhattan-routed arrows; the other three (SS, FF, SF) render as cubic-Bézier curves:

| Type | Name | Meaning |
|------|------|---------|
| FS | Finish-to-Start | Successor starts after predecessor finishes |
| SS | Start-to-Start | Successor starts after predecessor starts |
| FF | Finish-to-Finish | Successor finishes after predecessor finishes |
| SF | Start-to-Finish | Successor finishes after predecessor starts |

For a picture of which end of the predecessor drives which end of the successor, including a lagged link, see [the dependency-type diagram](/features/scheduler/#dependency-types).

All dependency arrows are drawn in charcoal (`COLOR.arrowNormal`) — critical-path state is conveyed by the bar color, not the arrow. Arrows route orthogonally and divert around intervening task bars and milestone diamonds, so a line never visually pierces another row's object on its way to the successor.

**Driving vs non-driving links.** In a dense chain, arrows carry a weight hierarchy so the sequence that actually controls dates reads as the strong line through the graph. A **driving** link — the predecessor whose relationship free float is zero, so it pins its successor's start — draws at full weight; a **non-driving** (slack) link draws thinner and at reduced contrast and recedes. Which links drive is a scheduling-engine fact, not a client guess: the CPM pass computes it and the API carries it per dependency (`is_driving`), so the two arms of a merge point read differently even though both endpoints may be off the critical path. Weight and contrast do the work — never color — so this never collides with the critical-path bars or the blue/green hover-chain interrogation, which still take precedence. Until a project has been recomputed the weighting is dormant and every link renders at full weight.

:::note[Ships in 0.5]
A link will also be reported as driving when it places its successor: the date it imposes, read in the successor's working time, is the successor's early date. A link with zero relationship free float stays driving. In 0.4 a link that alone holds its successor can be drawn as non-driving when the two tasks are on different calendars, such as a seven-day-week task feeding a Monday-to-Friday one, or when a calendar-day lag lands on a weekend.
:::

## Creating a dependency

**Drag-to-link (mouse / trackpad).** Hover a task bar to reveal its link handle, then drag from it to another bar to draw a **Finish-to-Start** dependency — the bar you start on becomes the predecessor, the bar you drop on the successor. A dashed guide line follows the cursor while you hunt; it snaps solid with a target ring over a valid successor, and shows a *not-allowed* cursor over an invalid drop (such as a link back to the same task). Release to create the link: the dependency arrow appears immediately, so the drawn arrow is its own confirmation. A drop that would form a cycle is refused with an error. Drag-to-link is pointer-fine only — on touch, and for keyboard users, use the picker below; the two are equivalent.

The **picker** — a search-and-pick dialog for the same result, and the way to create the other three dependency types — opens from two places:

- **Right-click a task row** in the task list and choose **Add dependency…**.
- **Open the task detail drawer**, expand the **Dependencies** section, and use the same **Add predecessor** / **Add successor** controls — or, for a task in another project, the **Search another project in this program…** link underneath them.

![The dependency picker: a program-scoped task search with the Dependency type direction, the Relationship and lag fields, and the plain-language line restating the link about to be created](../../../../assets/screenshots/dependency-editor.webp)

The task detail drawer's own **Dependencies** section lists existing predecessors and successors with their type and lag inline, and offers the same add controls without opening the picker. Under the lists it will say that lag counts calendar days while durations count working days, with an info button that explains the rule. 0.5 will disclose the two units and will not change them; whether lag should count working days is open in [#2535](https://gitlab.com/trueppm/trueppm/-/issues/2535):

![The Dependencies section of a task's detail page, expanded: predecessor and successor lists each with an inline type and lag field, and the cross-project search link below each](../../../../assets/screenshots/task-detail-dependencies.webp)

For a standalone project, the picker searches only that project's tasks. For a project that belongs to a program, it gains a **This project / Program** toggle: Program scope searches every sibling project in the program and groups the results by project, so you can gate a task against work owned by another team. A cross-project link you create may land as **pending** rather than immediately active — see [Program schedule](/features/program-schedule/) for how the counterpart team accepts it and how the link is drawn once accepted.

:::note[Ships in 0.5]
Changing the type or lag of an accepted cross-project link sends it back to **pending** unless you have Resource Manager access or higher on the successor's project; it stops constraining that project until its team accepts it again. Changing the type or lag of a link that is still pending does not accept it, whatever your access; it still has to be accepted explicitly. The link cannot be edited while the successor's project is archived. You can still remove it from the predecessor's side. In 0.4 such an edit takes effect without downstream acceptance.
:::

**Stating the link's terms.** Above the results sit three controls.

**Dependency type** is the direction: whether the task you pick becomes this task's **successor** (the default — it runs after) or its **predecessor** (it runs before). Because it is a field rather than a consequence of which menu item you used, picking the wrong side costs one dropdown rather than closing the dialog and retyping the search.

**Relationship** is which ends are tied together, and its four options are worded for the direction in force — in successor mode "This finishes → successor starts", in predecessor mode "Predecessor finishes → this starts". They describe the same four types either way; the wording exists because an arrow alone means opposite things on the two sides. Changing direction resets this to Finish-to-Start, since a relationship chosen for one side rarely survives the flip. A **?** beside the field explains all four types and how lag reads.

The **lag** field takes a lag in **calendar days**, weekends and holidays included, and the resulting date then moves **forward** to the next working day. A **negative** number is a *lead*: `-2` counts two calendar days back from where the link would otherwise put the successor. This differs from MS Project, which counts lag in working time by default.

For example, on a Monday-to-Friday calendar a predecessor finishes on Monday 8 March 2027. With no lag the successor starts on Tuesday 9 March. With `-2`, counting back lands on Sunday 7 March, which moves forward to Monday 8 March: one working day earlier, not two. See [the project manager guide](/guides/project-managers/#automatic-cpm-critical-path-method-on-every-change) for how a weekend can also absorb a positive lag.

Under the three, a plain-language line restates the link you are about to create, naming both tasks — "“Foundation” must finish before “Framing” starts." Before you highlight a row it names the gap instead ("the task you pick"), so it is readable while you are still deciding. Whatever the two say is what the next link you add is created with, so a non-Finish-to-Start link is stated once, here, rather than created as Finish-to-Start and corrected afterwards in the drawer.

Both settings persist while the picker is open, so adding three Start-to-Start links in one visit is one decision rather than three. They apply to the link being added, not to links already on the task — to change an existing link, use the **Dependencies** section of the task detail drawer, which is still where links are edited and removed.

The drawer's **Dependencies** section takes the same two settings when you add a link there: its **Add predecessor** / **Add successor** rows carry a type dropdown and a lag field, so a link created from the drawer states its terms up front too.

**Searching the picker.** Type to narrow the list. A term starting with a **digit** is read as a **WBS prefix** — `1.` returns everything in phase 1 — and anything else as a **name substring**. Whichever part of the row matched is highlighted, so you can see at a glance *why* a row is in the list. A `3 of 4 matches` count sits above the list in both scopes; when more rows match than the list can show, it says so and asks you to keep typing.

**Working the picker from the keyboard.** The search field keeps the cursor the whole time, so you never have to tab into the results:

| Key | What it does |
| --- | --- |
| `↓` | Steps into the results list, landing on the **first** row; press again to move down |
| `↑` | Moves up; from the first row it hands the cursor back to the search field |
| `Space` | **Adds the highlighted row and keeps the picker open**, so you can link several predecessors in one visit |
| `Enter` | Adds the highlighted row and closes |
| `←` / `→` | Switches between This project and Program scope |
| `Esc` | Closes without linking |

`Space` only adds once `↓` has moved you into the list — before that it types a space, so you can search for `site plan` without creating anything. The footer hint tracks which of the two you are in. Each row you add leaves the list as it lands, and a line above the results counts what you have linked so far. Clicking a row still adds that one link and closes the picker; adding several in one visit is a keyboard gesture.

In Program scope the search runs on the server and matches a task's **name or its notes**, so a match found only in the notes highlights nothing in the row — and a term starting with a digit is matched as a name substring there rather than as a WBS prefix. That search returns at most 200 rows; when it hits that ceiling the count says so and asks you to narrow.

## Sprint blast-radius hint

:::note[Ships in 0.5]
When you hover a task whose successor chain contains sprint-committed work, the Schedule will show a small counter in the lower right, such as **3 sprint-committed downstream**. The same line will appear under **Add dependency…** in the task list's right-click menu. A task counts when it sits downstream of the one you are on and is committed to a sprint that is planned or active; work still waiting to be accepted into a sprint does not count. The counter is information only: it will never block an edit, and it stays hidden when the count is zero. In 0.4 there is no such counter.
:::

## Dependency chain on touch

:::note[Ships in 0.5]
On a touch screen, tapping a task in the list, or its bar or milestone on the timeline, will pin its dependency chain: predecessors in blue, successors in green, and everything else dimmed, the same view a mouse hover gives. Tapping the same task again, or empty space in the list or timeline, will clear it, and tapping another task will move the pin there. In 0.4 the chain follows hover only, so it has no reliable touch gesture.
:::

## Put an unscheduled task on the timeline

A task with no **planned start** draws no bar. The engine still calculates a start for it, but that is the engine's answer, not yours, and it moves whenever a predecessor does.

:::note[Ships in 0.5]
The two counts described here ship in 0.5. In 0.4, a single tray named **Unscheduled** lists To Do and Backlog tasks together, with a `···` menu on each row and a **Schedule N…** button.
:::

In 0.5, a strip under the Schedule will count unscheduled tasks by what each one is waiting for, because the two need different things from you:

| | What it means | What you can do |
|---|---|---|
| **◇ Can be placed** | The task is linked after work the engine schedules, so the engine already has a real start for it | **Accept** the engine's dates, one row at a time or for the rows you check |
| **○ Not linked** | Nothing leads to the task, so the only start the engine can give it is the earliest one the project allows | **Link** it after another task, **set a date**, or assign it to a **sprint** |

Each half will have a button that opens its list. One list is open at a time. When a half has no tasks the other takes the full width, and when neither has any the strip goes away.

### Can be placed

Each row shows the link behind the date, such as "FS after 2.2 Elevator vendor install (+1)", the start and finish, and the time of the engine run they came from. While the schedule is being recalculated the dates read **recomputing…** and **Accept** waits for the new ones.

If the links form a loop, the engine cannot date these tasks. The strip will name the loop, and **Show cycle** will select its tasks in the outline.

### Not linked

A task that other work follows, but that follows nothing itself, is marked **has successors only · still needs a start**. A task whose only predecessor is a Backlog item is here too, because the engine leaves Backlog items out.

- **Link N after…** picks one task the checked rows follow. Finish-to-start with no lag is the default. Before you add the links, a line shows the result: the new start, what happens to the project finish, and anyone it would push over 100%. Linking needs the Admin role or above.
- **Set start for N…** gives the checked rows one start date. A date in the past is allowed, with a note, and the tasks stay To do.
- **Assign N to sprint…** moves them into a planned or active sprint. Work added to an active sprint waits to be accepted, as it does everywhere else.

The list also says how many of these tasks have people assigned. Until you place them, their load is counted at the engine's earliest date, so the [resource views](/features/resources/) can show it in the wrong week.

### One change, one Undo

Every action on several rows will be one change: one recalculation, one message with **Undo**, and one entry in the session trail that `⌘Z` can take back. Dates you accept from the engine can also be undone later, from [**Activity → Batches**](/features/project-activity/#undoing-a-batch-later).

You can also **drag a row from either list onto the timeline** to commit the date you drop it on. If that date has already arrived, the task also moves to **In progress**.

Press `F7` to walk these tasks in the outline, the ones that can be placed first and then the ones that are not linked. `Shift + F7` goes back.

### What is not counted

Backlog items will no longer be counted as a scheduling problem. A line under the strip says how many there are, with a link to the backlog, and how many are targeted to a sprint.

### Sprint-targeted rows are read-only

Backlog items already targeted at a sprint are grouped under a **Targeted: {sprint}** header and cannot be dragged onto the timeline. From 0.5, the sprint's name in the line under the strip opens the group. Their timing comes from the sprint, and the team commits to them at Sprint Planning. A date set from the timeline would look exactly like a team commitment afterwards, with nothing to tell the two apart.

:::note[Ships in 0.5]
The server will enforce this rule as well. In 0.4 only the gutter does: the same task can still be dated by selecting it in the task list and using bulk edit (`⌘⇧K`), or through the API. From 0.5, a write that sets a start or finish date on an undated **Backlog**-status task in a **planned** or **active** sprint will be refused for every role, including Owner and Admin. These are the rows the gutter shows as read-only. The API returns `sprint_committed_dates_locked`, and a bulk edit rejects just that row. Each task also reports `dates_locked_by_sprint`, so clients can show the lock before anyone tries. The rule closes the direct side door only: it applies to updates, not to creating a task, and a write that moves the task out of Backlog (as the Board's Schedule task dialog does) or into the sprint at the same time is still accepted.

The lock covers Backlog-status rows only. Sprint tasks that are Not started, In progress, or In review are committed work, so the lock does not apply to them. Dragging or resizing their bars on the timeline still works, and so does **Commit start** on an in-progress task. Rescheduling a sprint task that already has a date stays allowed. Tasks with no sprint are unaffected, and so are tasks in a completed sprint, which keep their existing status freeze.

To date one of these tasks directly, remove it from the sprint first. Some writes are still allowed on purpose:

- **Add to a sprint** on the Board adds a task to a sprint and dates it in one step. Adding to an active sprint goes through the existing pending-scope review.
- You can remove a task from its sprint, then add it back with a date.
- You can move a task out of Backlog status and date it in the same edit.

Every Backlog row that is in a sprint is listed read-only under its **Targeted** header, whether or not the server would accept a date for it. In the task edit form, **Planned start** is disabled on a locked row, with a note that names the two ways out: change the status from Backlog, or take the task off the sprint.
:::
