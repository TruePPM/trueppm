---
title: Board (Kanban)
description: Kanban board with a backlog rail, phase swimlanes, and configurable working columns for tracking task execution within a project or sprint.
documentedFor: "0.5"
---

The **Board** tab is where the whole team — PM, Scrum Master, and every contributor
— tracks day-to-day execution. It presents the project's tasks as cards in a
Kanban layout (a board of columns like To Do / In Progress / Done, with cards you
move across them as work progresses) and stays in sync with the Schedule view in
real time — moving a card here updates the task's status everywhere else in
TruePPM.

:::note[Ships in 0.5]
The task drawer will link a task between the Schedule and the Board. From a
desktop-width drawer, **Show in Schedule** will open the Schedule at that task's row, and
**Show on Board** will open the Board at its card with the drawer open. A link will not
appear for the view you are on, for a view you have hidden, or (for the Board) on a
summary, an epic, an on-hold task or a backlog task. A filter, a hidden column, or the Queue layout (which lists only recently finished work)
can still leave the card off the page; clear the filter or change the layout to see it. Unsaved edits will be kept until you save or discard
them. The Board opens scoped to the task's sprint. A task in no sprint opens it with every
task on the previous layout's Board, and on the shell v2 Board with a "Sprint: none" filter chip.
Removing the chip will show every task, not only the active sprint's.
:::

## Board layout

The board has two zones:

![The Platform Core board with the active sprint panel open: sprint goal, velocity, capacity and WIP tiles above the phase columns, with the backlog inbox on the left](../../../assets/screenshots/board.webp)

- **Backlog** — cards not yet committed to a phase live in a dedicated surface
  *beside* the working columns, not as a column of their own. Backlog is intake —
  undated, unrefined, not-yet-committed work — so it stays visible while you work
  the active board without it. Three layout variants are available from the
  toolbar's segmented control: **Rail** (left-side band, the default), **Drawer**,
  and **Queue**.
- **Working columns** — the committed-work columns, rendered as **phase
  swimlanes** (one row per phase of the project outline). Columns are
  configurable per project — labels, visibility, WIP limits (WIP means **work in
  progress** — a cap on how many cards a column can hold at once, so work doesn't
  pile up faster than the team can finish it), and accent colors — and default to:

| Column | Underlying status | Meaning | Default WIP limit |
|--------|-------------|---------|-------------------|
| To Do | Not started | Committed; work has not begun | — |
| In Progress | In progress | Work is active | 5 |
| Review | Review | Work complete; awaiting review / sign-off | 3 |
| Done | Complete | Done | — |

The toolbar's **Group** control changes what the swimlanes are: **Phase** (the
default), **Assignee** or **Epic**, plus the sprint on a project that runs sprints.
Grouping is a view of the same cards. Dragging a card into another assignee or epic
lane does not reassign it or move it to that epic.

Dragging a card from the backlog into a working column commits it (its status
changes to match the column). Dragging is not the only way: each backlog card's
**···** menu carries **File under…**, which files the idea into a phase and lands
it in **To Do** — the same move the drag performs, reachable from the keyboard and
comfortable on a touch screen. Dragging a To Do card back to the backlog opens a
confirmation dialog — demoting committed work is a deliberate decision. Cards
that are In Progress or beyond cannot be demoted to the backlog.

:::note[Waterfall wording — ships in 0.5]
On a Waterfall project the Board will call this holding list **Not started**, not the inbox or the backlog. The rail heading, its counts, the toolbar summary, the phone notice, the Queue group and the drag announcements will all use that wording, and counts will read "4 tasks not started". Cards still have the Backlog status. Agile and Hybrid projects keep the inbox wording used on this page.
:::

From 0.5 the rail, its collapsed strip and the toolbar will count this list as the
inbox ("4 ideas in the inbox"), and hovering or focusing a count will say what it
includes. "Backlog" as a count means only the
[product backlog](/features/product-backlog/#what-backlog-counts).

The backlog rail captures with a **single field** at the top: type a name, press
<kbd>Enter</kbd>, and the idea is created — the field clears and keeps the caret
so you can fire off several in a row. A description, an assignee, or a date go in
the task drawer on the card you just made; intake is for catching an item that
has no place yet, and those are answers it does not have.

An old **On Hold** status still exists so projects created before TruePPM 0.1
keep working correctly, but it does not appear as its own column; on the board a
task in that state is treated like a backlog item. From 0.5 the API will refuse to set
it (`400`, code `legacy_status`) and a sprint close will carry an On Hold task over like
the backlog item it renders as; until then a closed sprint keeps it.

## The board grid

### Fixed-width columns that scroll

Working columns are **fixed-width tracks**. A board with more columns than fit does not
squeeze them thinner — it scrolls horizontally, so a card is the same size on a
four-column board and a nine-column one.

- Track width follows the **Zoom** stepper, not Density: **Small** 208px, **Normal**
  (the default) 272px, **Large** 336px, with the phase sidebar narrowing alongside it.
  Density changes what a card renders; zoom changes how much board fits on screen.
- **Resize one column** by dragging the right edge of its header. The handle is a
  keyboard-operable separator: focus it and press <kbd>←</kbd> / <kbd>→</kbd> to nudge,
  <kbd>Shift</kbd> + arrow for a coarse step. Widths are clamped to **200–800px**.
- A resized width is remembered **per browser**, not per project and not on the server,
  so it follows you around this browser and nobody else sees it.
- On a screen narrower than 768px the [mobile layout](#mobile) takes over and this grid
  does not apply.

### Sticky headers

The grid pins its chrome so you never lose your place in a long board:

- The **column header row** stays pinned to the top as you scroll down.
- The **phase sidebar** stays pinned to the left as you scroll sideways.
- The corner cell between them — labelled **Phase** — is pinned on both axes.

Each column header carries, left to right: a status dot, the column label, the count of
cards in that column **across the whole board**, and then a WIP trend arrow, an
**At limit** / **Over limit** chip, the WIP badge, the collapse button, and the resize
handle. The breach chip appears whenever a column is at or over its limit, whether or
not **Show WIP limits** is switched on in the **More⋯** menu — a breach is not something
you should have to opt into seeing.

![A board column header: status dot, column label, board-wide card count, and the collapse control](../../../assets/screenshots/board-column-header.webp)

### Collapse a column to a stub

Press the **«** button in a column header (*"Collapse In Progress column"*) to fold that
column down to a 34px **stub** with its label turned on its side and its card count.
Click the stub to expand it again.

- A collapsed column is **still a drop target** — drag a card onto the stub to move it
  there without expanding anything first.
- The stub keeps its signals: the count reads `6/5` when the column breaches its WIP
  limit, and a colored left edge marks a stub that is hiding at least one of *your*
  cards.
- A banner above the grid says how many columns are collapsed (*"2 columns collapsed"*)
  and, when relevant, *"1 of your card hidden"* with a one-click **Expand columns
  containing your cards**. A **1 over WIP** chip opens a **WIP limit status** popover
  listing the breaching collapsed columns; <kbd>Esc</kbd> closes it and returns focus to
  the chip. **Expand all →** restores every column.
- There is deliberately **no floor** — you can collapse every column at once. The banner
  is always the way back.
- Which columns are collapsed is remembered **per project in this browser only**. It is
  not stored on the server, so it does not follow you to another device and never
  changes what a teammate sees.

### Focus one phase lane

Each phase lane's header carries a crosshair toggle — *"Focus on Foundation"* — that
hides every other lane so you can work one phase of the WBS at a time.

- Focus **supersedes every other lens**: with a lane focused, My tasks, at-risk,
  due-soon, and critical-path lenses do not add lanes back.
- A banner reads **Focused on *Foundation* · other lanes hidden** with an **Exit
  focus →** button.
- Focus lives in the URL as `?focus=<phase id>`, so a focused board is a **shareable
  link** that survives a refresh, and the browser **Back** button exits it. Pressing the
  same lane's crosshair again also exits.
- If the link points at a phase that no longer exists, the board simply shows every lane
  rather than rendering empty.

Lane **focus** and lane **collapse** are separate controls on the same header: collapse
folds one lane away and leaves the rest, focus hides everything except one.

Neither column collapse nor lane focus has a keyboard shortcut.

## Board cards

![A single board card: readiness chip, task name and reference, story points, a signal chip, assignee initials, and the time-in-column footer](../../../assets/screenshots/board-card.webp)

Each card shows:

- **Task name** and **task reference** — `ENG-2026-T-8`, using the
  [project key](/administration/project-settings/#project-key) from Settings → General
  as the prefix. Without a key it reads `T-8`. The reference is
  formatted server-side, so the web app, a PDF export, and an MCP client all show the
  same string.
- **Assignee avatars** (up to three, with +N overflow)
- **Readiness chip** — `idea` / `estimated` / `ready` / `baselined`, shown only when the
  board holds more than one readiness value (see [Readiness states](#readiness-states))
- **Risk badge** — count of linked active risks, colored by max severity
- **Blocked indicator** — shown when any predecessor task is not yet complete
- **Sprint chip** — when the task is committed to a sprint
- **Progress ring** — % complete, fills as work progresses
- **CPI badge** — the cost performance index (a ratio showing whether the task is
  running under or over its budgeted cost), shown when cost data is available

:::note[Ships in 0.5]
**Epic chip.** At comfortable and detailed density, a card that belongs to an epic shows a chip with the epic's color and name (long names are truncated; hover for the full name). It is hidden when you group the board by epic, because the lane header already names it, and at compact density. In 0.4 the card shows only the color dot.

**Density labels.** The third backlog-card density is labeled **Detailed**, matching board cards. It reads **Full** in 0.4. Both settings default to **Comfortable** and are remembered in your browser.
:::

### Card health signal

0.4 consolidated a card's stacked delivery chips — float, dwell, cost, and the
schedule/cost performance ratios below — into a single **worst-offender badge**
that surfaces the one highest-severity signal at a glance. The severity order is
based on the task's actual delivery state, never on PM priority rank:

1. **Blocked** (⛔) — a predecessor is not yet complete, with the dependency count
2. **Stale** (⚡) — past the column's aging threshold and stalled; escalates when it passes twice the limit
3. **Critical path / late** (⚑) — on the critical path (the chain of tasks that
   directly controls the project's finish date), or running on negative **float**
   (float is how many days a task can slip before it delays the project or, from 0.5,
   misses a deadline — negative means it has already used that cushion up and is now the thing driving the delay)
4. **Behind** (📉) — behind schedule or over budget, when Earned Value Management
   (EVM) mode is turned on. EVM compares planned, actual, and earned cost/schedule
   progress to answer "are we ahead or behind, and by how much" — the schedule
   ratio is called SPI, the cost ratio CPI; under 1.0 means behind or over budget.

An on-track card shows no badge. Every badge carries a glyph and a label (never color alone), so the signal reads without relying on hue.

The badge is **expandable, not lossy** — the full chip set is one interaction away. At **comfortable** density (the default), hover, focus, or tap the badge to reveal the complete health chips and baseline-variance panel; the tap target meets the 44px minimum and the disclosure is keyboard- and screen-reader-operable (press <kbd>Esc</kbd> to collapse). At **detailed** density the full chip set stays inline with no badge; at **compact** density only the badge shows.

## Custom fields on cards

A project's custom fields — the **Text**, **Number**, **Date**, **Single-select**, **Multi-select**, **Person**, and **Checkbox** fields you define in **Project Settings → Workflow → Fields** — can show their value directly on the board card, so you can scan a task's metadata without opening the drawer.

This is **opt-in per field**. A field's value appears on cards only after someone with the **Scheduler** role or higher flips its **Show on card** switch in **Project Settings → Workflow → Fields**. Every field is off by default, so the card stays scannable until you deliberately add to it.

### How values render

Values render as compact, type-aware marks that reuse the card's existing chip vocabulary:

- **Single-select / Multi-select** — a colored option chip. The option's color is always paired with its label, never color alone.
- **Checkbox** — a neutral ✓ mark. A checked box is not a health signal, so it never reads as green.
- **Text / Number / Date** — a `Label: value` pair, so the datum is self-describing without a legend.
- **Person** — an avatar initials pill, grouped after the task's assignees and named by its field, so it is never mistaken for an assignee.

Custom-field marks are the **lowest-priority content on the card**. They render after every existing element and never displace the health badge or the story-point pill — a custom field can't push a delivery signal off the row. When space is contested, they are the first content to collapse into overflow. **Unset values render nothing** — no placeholder, no empty chip, no reserved space.

### Per density

How many marks show inline depends on the card **density** you are viewing:

| Density | What shows |
|---------|------------|
| **Comfortable** (the default) | Up to **3** marks inline, plus a **+N more** button that opens a tap-to-peek list of the rest |
| **Compact / mobile** | A single **⊕N** button on the card bar; tap it to peek every value |
| **Detailed** | All flagged values, inline |

### Hiding custom fields on your board

A per-user board switch, **Show custom fields on cards** (in the board's settings panel, on by default), hides the whole class from your own view in one click. It is a view preference: turning it off changes only what *you* see and leaves every field's **Show on card** setting untouched, so muting the cards on your board never changes them for the rest of the team.

:::note[Scope]
Custom fields on cards is single-project, team-level board presentation. Aggregating a custom field across projects or a portfolio, or governing field visibility by org policy, is out of scope for the community edition — that governance lives in the enterprise edition.
:::

## Moving cards

Drag a card to a new column to change its status. The status change is optimistic: the card moves immediately, and the API call fires in the background. If the API call fails, the card snaps back with a toast.

**Keyboard alternative**: every card's `···` overflow menu includes a **Move to…** item with a submenu. Arrow keys navigate the submenu; Enter commits. Screen readers announce the move as it happens.

### Other people's changes

The board is live. When a teammate moves, adds, edits, or deletes a card in the same project, your board shows the change without a reload. A move you are part-way through is not interrupted: it still lands where you drop it. Live updates need at least the Team Member role; Viewers get no live stream, and their task data refreshes from the server every 5 minutes (see [Real-time collaboration](/features/real-time/)).

The app says when live updates stop. In 0.5, the redesigned shell will show **Synced** in its status indicator while everything is current and **Live updates paused** if the connection stays down; a brief reconnect will not change it. The current shell's status bar shows **Live**, **Reconnecting…**, **Connection lost**, or **Disconnected**.

### Moving cards offline

The board keeps working with no signal. If you change a card's status while offline — by drag, the **Move to…** menu, or the keyboard — the card moves immediately and the change is saved to a durable on-device queue that survives a page reload. Each queued card shows a **Pending** badge so you can see at a glance what has not yet reached the server.

When you reconnect, the queued moves are sent automatically and the **Pending** badges clear. Moves apply last-write-wins per card: only the most recent status you set for a card is sent. If a card changed on the server while you were offline, your queued move is reverted to the server's latest state and a toast explains what happened, rather than silently overwriting someone else's change.

:::note[Ships in 0.5]
In 0.5, a queued card move will be sent only for the person who queued it, and only once the app has confirmed your session is still yours. A move queued by someone else who was signed in in another tab will be discarded, never sent as you. A move with no recorded owner will be discarded with a "couldn't be saved — please make it again" message; that includes anything still queued from before 0.5 and anything made on a cold offline start, before the app knew who you were. While your session can't be confirmed as the same user, the move will stay queued and be retried. The same identity rules will apply to [offline changes in My Work](/features/my-work/#working-offline). In 0.4, queued moves are sent automatically for whoever is signed in when you reconnect.
:::

The board also renders from its last successful fetch when you reopen it offline, so you can review the current state without a connection. Offline support currently covers card status changes and [flagging a task blocked](/features/my-work/#working-offline) — creating tasks, editing card details, and reordering phases still require a connection.

## The redesigned board

:::note[Ships in 0.5]
The redesigned board below ships in 0.5 as the default. In 0.4, and in the
previous layout, the board is the one described in the rest of this page.
:::

The redesigned Board page is rebuilt so the work is on screen first:

- **One toolbar row**: the **sprint line**, **Filter**, **Group**, **Density**, the **⋯**
  menu, **Backlog** with its count, and **+** to add a card. The **⋯** menu will hold **Card
  fields**, **WIP limits** (shows or hides them), **Columns & WIP limits…**, **SPI on cards**,
  **Sort cards by**, **Collapse Done**, **Collapse all phases**
  (<kbd>Shift</kbd>+<kbd>[</kbd>), **Export PDF**, which produces the same PDF as the board
  above from the lanes and filters you are looking at, **Print board**, which sends that
  PDF to your print dialog, and **Recently deleted…**, which opens the project's deleted tasks.
- **The sprint line** will show the sprint, how much of it is done and how long is left, such
  as "18 / 30 pts · 6 d left". The second number is the scope now, not the scope at the start.
  A sprint nobody has estimated counts tasks instead. The arrow beside the name switches the
  sprint. A sprint past its end date will read "◆ Ended Dec 5 · not closed" with a link to
  close it. With no sprint running, the line will offer to plan one. Waterfall projects with
  no sprints show nothing there.
- **Mid-sprint changes are chips**: "+1 pending", "+2 added after start", "−1 removed". A
  chip opens the sprint card on its list of changes. An Admin, the Scrum Master or the Product
  Owner will be able to accept or reject a pending addition there. Removals are a record, with
  nothing to decide. A decided addition will say who decided it, and
  [whether that was the team or an admin](/features/board-sprint-panel/#team-decisions-and-admin-overrides).
  A date change waiting on a decision will be its own chip, "1 date change waiting". It will open
  the list of changes, where whoever may decide accepts or declines each one.
- **The sprint card** will show the goal, the committed and done work, the end date and the
  scope changes, over the board rather than above it. It will open by itself once for each
  person in each sprint, then only when you choose the sprint name. Escape closes it.
- **Phases are lanes.** Each phase is a full-width group with its dates, its card
  count and "▲ N critical". Collapsing a lane leaves one summary line. **Group** will switch
  the lanes to **Person** (one lane per first assignee, with unowned cards under
  **Unassigned**) or **None**. Work outside every phase goes in a **No phase** lane, and a
  project with no phases opens ungrouped.
- **Adding a card to a phase**: each phase header will have a **+** that names the card inside
  that phase. The **+** in the toolbar will ask which **Phase**, with **No phase** as the
  default, and lists phases that have no cards yet. On a phone, **Add card** in the **⋯** sheet
  asks the same question.
- **Named lanes** will split a status column into side-by-side lanes under one column heading,
  each with its own name, card count and WIP limit. A lane over its limit shows
  "▲ WIP 3/2". A lane is never drawn narrower than a column may be: a board with more lanes
  than fit scrolls sideways. See [Named lanes inside a column](#named-lanes-inside-a-column).
- **Columns & WIP limits…** will open the column settings: each column's name, color, WIP limit
  and whether it shows. Schedulers and above can change them for everyone; other roles can read
  them. The same panel will turn custom fields on cards off for you alone.
- **Sort cards by** will order the cards in each column and in the backlog by **Priority** (the
  default), **Start date** or **% complete**. Cards without the value come last. The choice lasts
  until you leave the page.
- **Density** will be **Comfortable** or **Compact**. A compact card is one line: title, ID and
  avatar, with a glyph for critical and blocked.
- **The board will remember how you left it.** Group, Density, collapsed lanes and whether the
  backlog is open are saved for you in each project and follow you between browsers. Nobody
  else sees them.
- **Sprint scoping and WIP confirmation are the board above's.** The sprint
  switcher scopes the columns to one sprint (a shareable `?sprint=` link, and a
  closed sprint is read-only); a card pulled in under a planned or active sprint
  joins it. A move into a column that
  is already at its WIP limit asks first, with **Keep it here** as the default.
- **Moving a card by touch on a phone.** Every card on the phone layout has a
  **Move to…** button, 44 pixels tall, that lists the other columns, and each lane of a
  column split into [named lanes](#named-lanes-inside-a-column). Choosing one
  makes the same write as a drag. A move made while offline is queued and syncs when
  you reconnect. Viewers do not see the button.
- **Filter** will be the same control on the Grid and on this board, and will follow you
  between them. It narrows by **Owner** (with **Me**), **Status**, **Label**, **Sprint**,
  **Epic**, **Overdue**, **Critical** and **Blocked**, plus a task search that
  <kbd>/</kbd> opens. Active filters show as chips beside the button, with "9 of 41 cards"
  and **Clear all**, which can be undone for ten seconds. <kbd>F</kbd> hides or shows the
  chips and <kbd>M</kbd> toggles your own cards. Cards that don't match are hidden, in the
  backlog pane too.
- **Mine** will be on by default for a Team Member, and your own choice will be remembered for
  each project in this browser, shared with the older board's **My tasks**. It applies when you
  open the board from a link with no filters in it. A link that carries filters is shown as it
  is and does not change what is remembered. Turning **Mine** on or off yourself, including with
  **Clear all** or its **Undo**, does. In the shared read-only demo it will not be on by default.
  Offline, the board opens unfiltered. Like any filter, **Mine** follows you to the Grid and the
  Schedule, and turning it on or off there is remembered too.
- **A filter this board can't apply stays visible.** With one sprint selected, a **Status:
  Backlog** filter shows as a dashed chip, "not in a sprint", and hides nothing.
- **Priority**, **Due this week**, **Unassigned** and **Tech debt only** are the board's own
  filters, listed under **This view only**. They don't follow you to the Grid and don't narrow
  the backlog pane. All but **Tech debt only**, which lasts until you leave the page, are
  remembered per project in this browser.
- **Two pairs can't be combined.** Choosing people in **Owner** clears **Unassigned only**,
  and **Overdue** clears **Due this week**, and the other way round. The older board could
  show both of a pair together; this one can't.
- **Older filtered links keep working.** `?fa=`, `?fl=` and `?fd=overdue` are read and
  rewritten to the new names; anything in a link that can't be read is dropped with a notice.
  A link that combines a pair above keeps the owner or **Overdue** half and drops the other,
  with the same notice.
- **Equal columns** that fit at 1440, 1280 and 1024 pixels wide with no sideways
  scroll. A column is never narrower than 152 pixels; on a board with seven or more, **Done**
  folds to a narrow column that a click opens. The column header stays in view and shows a
  glyph, the name, the card count and the WIP limit; hover or focus **WIP** for its definition. A column over its limit
  shows **▲** and the number, not only an amber color. **Done** shows two cards,
  then "N more done".
- **Cards** mark a critical-path task with a red edge and a **▲ Critical** chip, a
  blocked task with a **■ Blocked** chip that names the blocker, and a near-critical
  task with a **◆** chip that states its float. Assignees show a 22px avatar, up to three
  and then a count; an unassigned card shows a dashed one.
- **Card fields**: under its title a Comfortable card will show what the task has, and leave out
  what it doesn't:
  - its ID, points, priority rank, epic and labels, and whether it is **Tech debt**
  - its due date, percent done, float in working days, and how far it has moved from the baseline
    in calendar days
  - how many dependencies and linked risks it has, with the highest severity
  - its readiness, when the cards on the board differ, and the age of its latest note
  - up to three custom fields marked **Show on card**

  A **◆** marks what to watch: overdue, later than the baseline, a high risk, or a card that has
  stalled or sat in its column past the age limit. Time in the column shows only then. A card
  added mid-sprint reads **Pending acceptance**, and a move made offline reads **Waiting to
  sync**. Schedulers and above also see **▲ Assigned 1.4× capacity** when an assignee is
  over-allocated. The figure reads assigned task units; from 0.5, bookings made on the Team tab
  will not be counted in it, and its tooltip will say so. A done card drops the fields about work left to do. Turning **Card fields**
  off leaves the title.
- **SPI on cards** will add each task's Schedule Performance Index and what it means, such as
  "SPI 0.82, behind schedule". It is off until you turn it on, and needs a baseline.
- **Keyboard**: Tab to a card, use the arrow keys to move between cards, press
  Space to pick one up, the left and right arrows to choose a column (the backlog
  is the first target), and Space again to drop it.
  Escape cancels. Click a card, or press Enter on it, to open its task detail.
- **Delete a card**: a card's own **⋯** menu will offer **Delete**, and <kbd>Delete</kbd> or
  <kbd>Backspace</kbd> on a focused card will do the same. Both appear only on cards you may
  delete, and the message that follows will offer **Undo**.
- **Backlog**: the toggle shows how many cards are waiting. The pane stays closed until you
  open it, and opens again on your next visit if you left it open. An empty backlog has no
  pane: the toggle says so and offers **Add to backlog** and, for Admins and above, **Import
  tasks**, which opens the schedule's spreadsheet import. Drop a card on the toggle or the
  open pane to unplan it. **Capture an idea** sits at the top of the pane, and of the phone's
  backlog column: type a title, press <kbd>Enter</kbd>, and type the next one.
- **Promote a backlog card**: its **⋯** menu will offer **File under…**, which moves it into a
  phase, or to the project itself, and into To Do, and **Schedule…**, which asks for a start
  date and adds it to To Do, and to the sprint you are viewing when that sprint is active or
  planned. **Delete** is in the same menu. Viewers and closed sprints offer neither move.
- **Group** will offer phase, person, epic or none. Phase is the default when the
  project has phases. Grouped by epic, each epic heads a lane, cards without one sit
  in **(No epic)**, and dragging a card never changes its epic. Epic grouping ships in 0.5.
- **Phone**: the sprint line, Filter and a **⋯** button share one row, over a lane picker and
  the status pills, one column at a time. The **⋯** sheet will hold Backlog, Group, Density,
  Sort, Collapse Done, Card fields, Schedule Performance Index (SPI), Columns & WIP limits,
  Collapse all phases, Add card and Recently deleted.
- **An empty board keeps its columns** and offers **+ Add task**. A filter that matches nothing
  will say so by name: "0 of 31 cards match Owner: Ana T. · Overdue", with a link that clears it.
  When only the selected sprint is empty, the board will say so, using your project's iteration
  label, and offer **Show all tasks**. It will do the same, without the sprint's name, while the
  sprint list is loading, when that list can't be read, and when the link names a deleted sprint.
  A project whose cards are all in the backlog will say how many are waiting there.
- **Offline or stale**: the board says "Board is showing your 09:12 copy" and queues
  moves, which sync when you reconnect. Moves keep the optimistic update and roll
  back on failure, exactly as above.

### Removed from the redesigned board on purpose

The redesigned board drops some of what the board above has. These are decisions,
not gaps waiting to be filled, and they will be revisited only if users ask
for them. Apart from the card popover, they
have no replacement. The board above still has them.

- **Saved views**.
- The **Flow analytics** panel.
- **The At risk toggle** for cards linked to a risk.
- The **Detailed** card density. **Density** offers Comfortable or Compact.
- The **standup** and **activity** panels.
- The **card popover**. A card opens in the task drawer instead. The dependency and risk counts
  on a card are text, and the drawer lists what they count.
- The **Cost** toggle and the **CPI** indicator. The board above has both, but no task carries
  the cost figures they would show, so they never displayed anything. Project cost is on the
  [Overview](/features/project-overview/).

Search, sprint scoping and the WIP-limit confirmation are kept, and a card opens
in the task drawer.

## Toolbar

The board toolbar (top of the board) groups its controls into these clusters:

- **Search** — a card search box (see below) that leads the toolbar
- **Primary chips** — **Group**, **Sort**, and **Density** popovers (card density, plus a separate backlog-card density)
- **Zoom** — a **Small / Normal / Large** stepper that scales the board surface (see below)
- **Filters** — a **⚑ Filters** button that opens the facet panel (see below); the button carries a badge with the count of active filters
- **Quiet toggles** — **My tasks** (only tasks assigned to you), **At-risk**, and **Cost**
- **Layout segmented control** — **Rail · Drawer · Queue** backlog layout variants
- **More⋯ overflow** — collapse/expand all lanes, **WIP** limit chips, column **Tints**, **EVM** mode, the **Columns** configuration panel, and **Export PDF** (see below)

:::note[Ships in 0.5]
**My tasks is scoped to this project.** While it is on, the banner above the board carries a **See work across all projects →** link to [My Work](/features/my-work/), which lists your tasks from every project. If none of your tasks are on the board, the empty state will offer the same link and say where they are: in another sprint, not in any sprint, or in the backlog (sprints are named with your project's iteration label). When some of them are outside the selected sprint, **Show all my tasks** will bring them onto the board. On a phone showing columns, the same sentence and button will sit in a strip above them, without the link. Only when you have no task anywhere in the project will it say none are assigned to you.

**Log time from a card.** Clicking a card opens its popover; **Log time** (shown only if you can log time on that task) expands an inline form for **Hours** (`1.5` or `1:30`), **Date** (defaults to today) and an optional note. Submitting logs the entry, closes the popover and announces "1.5h logged on *task name*". A refusal from the server appears inline and keeps the form open. **Escape** closes the form first, then the popover. The entry appears on your [Timesheet](/features/timesheet/).

:::note[Ships in 0.5]
In 0.5, the card's **Log time** will expand the [same form every other surface uses](/features/my-work/#log-time-shipped-in-04) in place of the **Hours** field: preset times, a **Time** field where a plain number is hours, date, note and **Start timer**. The confirmation will read "Logged 1:30 to *task name*". **Escape** will still close the form first, then the popover.
:::

**An empty board will say why it is empty.** When filters hide every card, the board, the queue and the phone columns will say that no tasks match and offer **Clear filters**. A filter will be named only when clearing it would bring a card back. When every card is still in the backlog, a board grouped by sprint, epic or assignee will say so instead of "No tasks yet"; a board grouped by phase will keep its empty lane, so you can drop a backlog card there, and will say so once a filter or My tasks is on. If some of those cards are on hold or in a hidden column, the message will say that too. When the project has tasks but all of them are on hold or were completed more than 2 weeks ago, the queue will say it leaves those out. A queue group that a filter or My tasks emptied will say how many tasks are hidden instead of saying the group is empty. On a phone, a status column that is empty only because the selected sprint leaves its cards out will say so and offer **Show all tasks**; a column that is empty either way keeps the plain "Nothing here yet". In 0.4 these cases read as if the project had no tasks.

These additions are on the previous layout's board, described on this page. The redesigned board (see below) has no card popover, offers **Mine** in its Filter in place of the My tasks lens, and its cards open the task detail drawer, where a **Log time** section will offer **Log hours** to anyone who can log time on the task. In 0.4 the My tasks banner has no My Work link, and the card popover offers only **Open detail** and **Edit**.
:::

## Search

The toolbar's search box finds cards by **title, description and comments** across the project (a card whose only match is in a comment still lights up). Press <kbd>/</kbd> anywhere on the board to focus it (typing in a form never steals focus to search).

- As you type, matching cards stay lit and the rest dim, so the card you want stands out in place — the board never reflows or hides cards.
- A chip shows the match count; clear the search with the **×** button or <kbd>Esc</kbd>.
- The query is reflected in the URL as `?q=…`, so a searched board is a **shareable link**.
- Search respects your project role: results never include cards from projects you are not a member of, and the search response carries no cost or other role-gated fields.

Matching is a case-insensitive substring (searching `foundation` finds *"Foundation pour"*). Title matches rank above description-only matches. Comment search will arrive with threaded comments.

## Filters

The **⚑ Filters** button opens a facet panel that narrows the board to the cards you care about. Press <kbd>f</kbd> anywhere on the board to open it (typing in a form never opens the panel). It offers four facet groups:

- **Assignee** — pick one or more people, plus an explicit **Unassigned** option for cards nobody owns yet.
- **Priority** — **High**, **Medium**, **Low**, or **Unranked**, bucketed from each card's priority rank.
- **Due** — **Overdue** or **This week**, derived from the card's finish date. Only *scheduled* cards (a committed start date, or a card pulled into a sprint) are eligible — an uncommitted backlog idea never counts as "due".
- **Label** — pick one or more of the project's [labels](/features/labels/). The facet lists the labels actually present on this board's cards, so it never offers a label that would match nothing.

Facets combine as you would expect: a card must match **every** group you have narrowed, and **any** of the values you picked within a group. Selecting *Alice* and *Bob* under Assignee plus *High* under Priority shows Alice's and Bob's high-priority cards.

- Cards that don't match dim to the background and drop out of keyboard and screen-reader navigation, so faceting never strands focus on a hidden card — the board never reflows.
- The **Filters** button shows a badge with the number of active facet values, and an **active-filter bar** below the toolbar lists each one as a removable chip so the lens is always visible. Remove a chip, or press **Clear all**, to widen the board again.
- If nothing matches, a **No cards match these filters** banner replaces the board with a one-click **Clear filters** action.
- The active facets are reflected in the URL (`?fa=…&fp=…&fd=…&fl=…`), so a filtered board is a **shareable link**, and your selection is also remembered per project in this browser.
- Saving the current board as a named view captures the active facets — including the **Label** facet — along with sort and display settings; loading that view restores them, so a saved view carries its filter state rather than leaving it stranded in the URL or this browser's storage. Creating or deleting a saved view requires the Member role or higher, and you can delete a view only if you created it or you are a Scheduler or above; a Viewer can load saved views but not change them, even one they created before being moved to Viewer. Deleting a saved view asks for confirmation, and its **×** button is always visible on touch devices (on desktop it appears on hover or focus). Renaming a saved view is available through the API and follows the same rule. From 0.5 this menu will list only views saved on a Board; views saved on the [Grid, Schedule or Product backlog](/features/filtering/#save-a-filter-by-name) will not appear in it. The same rule applies in the board: **Save current view** appears only for Members and above, and the **Remove it from this view** and **Create a replacement label** repairs on a saved view's deleted-label notice appear only to its creator or a Scheduler or above.

Filters compose with the **My tasks** and **At-risk** quiet toggles — those remain independent one-tap lenses alongside the facet panel.

## Zoom

The **Zoom** stepper (Small / Normal / Large) scales the **board surface only** — the phase-column width and the gaps between columns and cards — so you can fit more of a dense board on screen or spread it out for a presentation. Unlike browser zoom (<kbd>Cmd</kbd>/<kbd>Ctrl</kbd> <kbd>±</kbd>), it leaves the sidebar, top bar, and tabs at their native size.

- Use the **−** / **+** buttons, or focus the control and press the arrow keys.
- Your choice is remembered per browser and survives a refresh.
- Zoom is an **independent axis from Density**: Density controls per-card padding; zoom controls how much of the board fits on screen. The control is hidden on phones, where the [mobile layout](#mobile) governs sizing.

## Export to PDF

:::note[Added in 0.3]
Board PDF export was added in 0.3.
:::

**Export PDF** in the More⋯ overflow of the board described in this section (not yet the redesigned board above) produces a boardroom-clean PDF of the board for a deck or a client who has no portal access — no screenshots, no copy-paste. The export is a faithful, static projection of what you currently see:

- **Swimlanes and columns** mirror the on-screen layout: one block per phase, the same status columns.
- **Cards** carry their title, assignee initials, due date, and key chips (critical-path marker, blocked, story points, milestone).
- A **footer** stamps the project name, the generation timestamp, the exporting user, and the active filter / sprint context, so the artifact is self-describing.

**Print board**, beside **Export PDF** in the same overflow, sends the *same* rendered pages straight to your browser/OS print dialog instead of saving a file, so you do not have to download, open, and print. The bytes are identical to the download, so a printout matches the file exactly. Because the print dialog is owned by the browser and we cannot tell whether you printed or canceled, TruePPM confirms only that the dialog **opened** ("Print dialog opened"), never that anything was printed.

:::note[Ships in 0.5]
**Print board** ships in 0.5. In the current release the overflow offers **Export PDF** (download) only.
:::

The export honors your **current view** — the selected sprint scope and any active filters (My tasks, At-risk, Tech debt, search) carry through, because the PDF renders the same filtered card set the live board draws. Tall boards paginate automatically. The whole document is generated **in your browser** — nothing is uploaded, so anyone who can view the board can export it. The action is hidden on phones; export from a desktop.

## Critical tasks downstream

:::note[Ships in 0.5]
The downstream badge ships in 0.5. In the current release, open the Schedule to see what a
critical task holds up.
:::

A card on the critical path will carry a badge such as **3 downstream** when other open
critical tasks come after it. Clicking the badge will list them with their finish dates,
earliest first, and offer **View in Schedule**.

The badge counts tasks that follow this one through dependency links, directly or through
other open critical tasks in the same project. A link on a phase counts for the critical
tasks inside it. Finished tasks, Backlog cards and phases themselves will not be counted.

It will be a count, not a slip. It says which critical tasks could move if this one finishes
late, and does not say by how many days, because that needs a new schedule calculation: use
the what-if in the task drawer on the Schedule for the amount. The count will follow the last
recalculation.

Schedulers, Project Managers and Project Admins will see the badge. Team Members and Viewers
will not. The two boards will differ on compact cards: the previous layout's board will still show the
badge there, and the redesigned board will hide it, both in compact cards and when card
fields are off.

## Readiness states

Readiness is calculated automatically from the task's own data (not something you set directly), resolved in this order (most specific first):

| State | Condition |
|-------|-----------|
| `baselined` | Task is part of the project's active **baseline** — the frozen snapshot of the schedule the plan is measured against (always wins over the other states) |
| `idea` | No assignee **and** still in the backlog (unrefined, uncommitted) |
| `ready` | Has an assignee and at least one dependency link to another task |
| `estimated` | Has an assignee with no dependencies yet, **or** was moved out of the backlog without an assignee (committed but unowned) |

`idea` only applies while the task is in the backlog: once a card moves to any working column, a commitment decision has been made, so it reads as `estimated` even with no assignee.

The readiness chip drives the card's left accent bar color, except a task on the critical path always shows red regardless of its readiness.

Readiness is a **comparative** signal, so the chip is hidden when every card on the board
shares the same state — the steady state of any project past planning is "everything is
`baselined`", and a chip that is true of all of it tells you nothing while costing a line on
every card. The chip returns the moment two states are in play. The left accent bar still
carries readiness either way, and the state is always in the card's detail view.

## Named lanes inside a column

A team that works Review, QA and Blocked as distinct stages can split a single column
into up to **six named lanes**. Open **Project settings → Workflow → Statuses**, expand
**Lanes** on the column you want to split, and add a lane. Each lane gets its own
column track on the board, its own card count, and optionally its own WIP limit.

**What this does not change is the point of it.** A card in the QA lane still has
`status = REVIEW`. Burndown, throughput and cycle-time rollups, MS Project export,
saved views, the sprint report and every API integration read the same five canonical
statuses they always have — nothing downstream has to learn about your lanes. The five
statuses are still fixed: lanes divide a column, they never add one.

Practical notes:

- **A lane belongs to one column.** Lane names are unique across the whole project, so
  a lane names exactly one place on the board. Moving a card to another column clears
  its lane — the destination's lanes are different lanes.
- **Deleting a lane never loses a card.** Anything left in a deleted lane appears in
  the column's first lane, and the header count agrees.
- **Deleting a lane tells the people whose cards moved.** Everyone with work in the
  project gets an inbox notice naming the lane, where its cards went, and how many of
  *their own* items were in it — see
  [Config-change notices](/features/notifications/#config-change-notices). Renaming a
  lane, adding one, reordering, or changing a WIP limit notifies nobody: nothing moved.
- **A card with no lane set** sits in the column's first lane.
- **Collapsing a column** folds all of its lanes into one stub, and the stub's WIP
  band reads against the *column* limit, not any one lane's.
- **On a phone** the board still pages by status — lanes are a desktop grid feature.

:::note[Ships in 0.5]
On [the redesigned board](#the-redesigned-board), lanes will follow the same rules, with
these differences:

- The column keeps its own heading, card count and WIP limit above its lanes. Each lane shows
  its own count and limit below that.
- You will move a card between lanes by dragging it, or from the keyboard: Space picks it up,
  the arrow keys step through every column and lane, and Space drops it.
- Moving a card between two lanes of one column asks for no confirmation. Only the column's
  own WIP limit does, when a card comes in from another column. A lane's limit is a flag.
- On a phone, the status you are viewing will list its lanes with their counts and limits, each
  card will say which lane it is in, and **Move to…** will offer every lane.
- Only **Done** collapses, and its lanes fold with it. With seven or more columns and lanes in
  total, Done will start collapsed.
- **Export PDF** and **Print board** will group cards by status, without the lanes.
:::

## WIP overload

When a column exceeds its configured WIP limit, the column header turns amber and a warning badge appears. See [WIP Overload](/features/wip-overload/) for details.

## Sprint integration

When a sprint is active, committed tasks appear in the **To Do → In Progress → Review → Done** columns as normal. Sprint-committed tasks are never counted as unscheduled on the Schedule view, regardless of whether they have a planned start date.

### Sprint view

:::note[Added in 0.3]
The board sprint-view switcher was added in 0.3.
:::

By default the board shows every committed task in the project. A **scope switcher** in the toolbar (next to the saved-views dropdown) will let you focus the phase columns on a single sprint:

- **Project** — the default; all committed tasks.
- **A sprint** — only tasks committed to the selected sprint. The dropdown lists **active**, **planned**, and **completed** sprints (viewing a closed sprint's board is a legitimate retrospective read).

The selection persists in a `?sprint=` URL parameter, so a sprint-scoped board is a shareable link. The **backlog rail is unaffected** — it stays the intake source you drag from. While viewing an **active** or **planned** sprint, dragging a card from the backlog (or another phase) into a phase column **assigns it to that sprint** — for an active sprint it enters the team's [scope-injection review](/features/sprints/) as a pending item. A completed-sprint view is read-only for assignment.

### Sprint swimlanes

::::note[Ships in 0.5]
Sprint grouping will arrive in 0.5. In 0.4, **Group** offers phase, assignee and epic.
::::

**Group → By sprint** will draw one lane per sprint instead of one per phase. The label follows the project's iteration name, so a project that calls them iterations will read **By iteration**.

- The active sprint's lane will sit first and be marked **Active**, even when it holds no cards. Planned sprints will follow, nearest first, then completed sprints, most recent first.
- Cards in no sprint will collect in a **No sprint** lane at the bottom.
- Picking **By sprint** will widen the board to every sprint. Choosing one sprint in the sprint view afterwards will narrow the board to that sprint's lane.
- Dragging a card to another sprint's lane will not change its sprint; open the card to change it. A column change in the same drag will still apply.
- Like the other groupings, the choice will be remembered for you on this device. Saved views will not record it.
- The option will be absent on Waterfall projects, which hide sprints.

## Board cadence

:::note[Added in 0.3]
The board cadence picker and per-column aging thresholds were added in 0.3.
:::

Agile and hybrid projects can run their board on one of two cadences, set in **Project → Settings → Workflow & fields → Board cadence** (Resource Manager or above):

- **Sprint-based** (the default) — the board carries the full sprint chrome: the active-sprint panel, burndown, and sprint header.
- **Continuous flow (Kanban)** — a continuous-flow board with no sprint cadence. The sprint panel, burndown, and sprint header are hidden, and the board leans on the always-present [Flow analytics](/features/flow-analytics/) panel (cycle time, throughput, cumulative flow) instead. That panel also carries a **throughput forecast**: a Monte-Carlo estimate over recent weekly throughput that headlines a P80 "finish in ~N weeks — by &lt;date&gt;" answer for the remaining open work, so a Kanban team gets a forward delivery date without sprints or velocity. Cards still move through the same working columns.

Switching cadence is **non-destructive** — an in-flight sprint is preserved, not deleted, so switching back to sprint-based brings it back verbatim. Waterfall projects don't use sprints, so cadence doesn't apply to them.

### Aging cards

Each working column can carry an **aging threshold** in days, configured per column in **Workflow & fields** (Resource Manager or above). When a card sits in its column longer than that threshold it gets a calm "aging" badge showing its dwell time — a quiet nudge that work is stalling.

Every card with a recorded column-entry time carries a **dwell line** reading
`4d in this column · 60% done` (or `Moved here today` on the day it lands). The progress
clause is omitted at 0% and at 100% — a card in Done saying "100% done" adds nothing. The signal is board-local: it's visible to everyone on the board but is never rolled up into a program or portfolio metric. Leave a column's threshold blank to use the built-in default for that status.

:::note[Ships in 0.5]
The sprint header will start as a one-line strip showing the sprint name, day,
goal (on wider screens) and points left, with the **Standup** button beside it.
Select the strip to show the date range and compact burndown, and **Hide sprint
details** to close it. The choice will be remembered in your browser. In the
current release the header is always expanded.
:::

## Mobile

On a screen narrower than 768px, the board reflows into a **horizontal snap-scroll layout**: each status column becomes a full-width page, and swiping settles cleanly on one column at a time rather than leaving you half-scrolled between two. The phase swimlanes collapse on a phone — each column shows a flat list of its cards across every phase, so the narrow screen carries the status axis without nesting.

A **dot-strip** above the board names every column with its task count and a health dot, and acts as the map: the active column's bar fills solid, and tapping any segment jumps to that column. Card anatomy, WIP limits, and the critical / blocked treatment are unchanged from desktop — only the layout reflows.

The backlog rail and drawer are both desktop-only surfaces and never render on a phone, even if you picked **Rail** or **Drawer** from the toolbar before switching to a narrower screen — that choice is preserved and takes effect again once you're back above 768px. The snap-scroll columns only ever show tasks already in a workflow status, so a phone with **Rail** or **Drawer** selected has no way to see or triage existing Backlog items — switch to **Queue** to work the backlog on a phone. The floating **+** still covers new-task capture under any layout, landing new entries in Backlog by default under Queue.

The floating **+** opens a **compose bar** across the bottom of the screen rather than a full-screen form. It is one field, it names where a committed row will land ("Lands in To Do" — the column in view, or **Backlog** under the Queue layout), and it stays open after each entry so a run of items can be captured without reopening anything. The bar is not shown at all to a Viewer, or on a closed sprint.

## Large boards

:::note[Ships in 0.5]
The per-cell and per-column render ceiling described here ships in 0.5. In 0.4 every
card in a cell is drawn at once, so a board with several hundred tasks in one status
is slow to open and to drag on.
:::

A single board cell (one phase in one status column) or, on a phone, one status
column never draws more than **50 cards** at a time. When a cell holds more, a
button at the bottom reads "50 of 120 shown · show 50 more"; each press reveals
another 50. Cards that need attention are never hidden behind it: critical,
blocked, and running-late cards always stay on screen (plus, on the desktop board,
your own cards), and a card you focus or just moved into the cell is kept on
screen too. This ceiling covers board cells and phone status columns; other
lists, such as the Queue and Backlog views, are not windowed yet. The cell's task count and
any WIP-limit warning always count every card, shown or not.

This ceiling is separate from **Cap tall cells** in the More menu, which is an
optional tidy-up that collapses a cell to six cards. Both can be on together.

## Permissions

| Action | Minimum role |
|--------|-------------|
| View the board | Viewer |
| Move cards, update status | Member |
| Create tasks from the board | Member |
