---
title: Filtering tasks
description: One task filter for the Grid, Board and Schedule that stays on when you switch views, with the same keys in the URL, the API and the MCP server.
documentedFor: "0.5"
---

:::note[Ships in 0.5]
The shared filter on this page will ship in 0.5. In 0.4 each view has its own filters,
they do not follow you to another view, and the Schedule has no text, owner or status
filter.
:::

The Grid, Board and Schedule will share one filter. You will set it once, and it will stay
on as you move between the three views of a project.

## What you can filter by

| Filter | URL key | What it will match |
|---|---|---|
| Search | `q` | every word in the task name, or a task reference such as `T-10` or `PLAT-T-10` |
| Owner | `owner` | tasks assigned to any of the people you pick; `me` is you |
| Status | `status` | any of the statuses you pick |
| Label | `label` | any of the labels you pick |
| Governance label | `governance_class` | any of the governance labels you pick, Hybrid included |
| Overdue | `due=overdue` | finish date before today in the project calendar, and not done |
| Sprint | `sprint` | one sprint, or no sprint |
| Epic | `epic` | tasks under one epic |
| Critical | `critical=1` | tasks on the critical path |
| Blocked | `blocked=1` | tasks that are blocked or flagged as blocked |
| No phases or subtasks | `leaf=1` | work tasks only, which is what the Critical and Late counts on Overview and Today count |

Several values in one filter will widen it: two owners show the work of either. Different
filters narrow it: an owner and **Overdue** show that person's late work.

A reference matches whole, so `T-1` will not find `T-10`.

## Set and clear a filter

- Select **Filter** to open the panel. **Mine**, **Overdue** and **Critical** are one-tap
  presets.
- Press `M` to show only your own work, and `F` to show or hide the chips.
- Remove one filter with the **×** on its chip, or all of them with **Clear all**. An
  **Undo** button will stay on screen for 10 seconds.
- On a phone, **Filter** will open as a sheet.

## What each view does with it

- **Grid** and **Board** will hide the tasks that do not match.
- **Schedule** will keep every row and dim the ones that do not match, because a hidden
  task still drives the dates of the others. See
  [Filter the Schedule](/features/schedule/view/#filter-the-schedule).

Some settings belong to one view and will stay there: **Milestones only** and **Only
matching rows** on the Schedule, and the lanes, priority, due-this-week and unassigned
choices on the Board.

When a view cannot apply a value, the chip will stay, drawn dashed with **⊘** and the
reason. For example, a backlog task has no place on the Schedule, so **Status: Backlog**
will do nothing there and apply again when you go back to the Grid.

## Share a filtered view

The filter is in the address bar, so you can copy the link. It will never show anyone more
than their role already allows. A value the app cannot read will be ignored with a notice.
An old link that uses `fl=` for labels will still work.

The Board's **priority**, **Due this week** and **Unassigned only** choices are remembered in
each reader's browser, so a link with only shared filters will still apply the reader's own.
A remembered choice the link rules out (**Unassigned only** beside an owner, **Due this
week** beside **Overdue**) will be ignored.

On the Board, an owner can no longer be combined with **Unassigned only**, nor **Overdue**
with **Due this week**. An older link that combines them will keep the owner or **Overdue**
and drop the other with a notice.

Naming another person by their **user id** in `owner` (as opposed to picking them in the
panel) will need the workspace **Admin** role. Everyone can use `owner=me` and the links
the panel writes.

## Share the view itself

The address bar will also carry some of how the view is set up, so a copied link opens
with those settings for the person you send it to. It does not carry every setting, so
what they see can differ from what you see; the settings left out are listed below.

| View | What the link will carry |
|---|---|
| Grid | Outline, Flat or Grouped mode (`mode`), the grouping (`group`), and the flat-mode sort (`sort`, `dir`) |
| Schedule | Grid or Timeline layout (`layout`), zoom (`zoom`, in pixels per day), **Milestones only** (`ms`), and the [baseline drawn](/features/baselines/#drawing-a-baseline-that-is-not-active) when it is not the active one (`baseline`) |
| Board | Card sort (`sort`), and the WIP limits (`wip`), card fields (`fields`) and SPI (`spi`) switches |
| Risk register | Segment (`segment`) and ordering (`order`). The **Mine** segment (`segment=mine`) shows the reader their own risks, not yours |
| Product backlog | Search (`q`), labels (`label`), readiness (`dor`), **Unestimated only** (`unestimated`), and By epic or Ranked (`layout`) |
| Sprints | The selected sprint (`sprint`), the sprint backlog's assignee and statuses (`owner`, `status`), and the project or my-teams scope (`scope`) |
| Team: Roster | Search (`q`) |
| Team: Allocation | Timeline or Utilization (`mode`), the dates shown (`from`, `to`), statuses (`status`, or `all`), search (`q`), and **My allocation** (`owner=me`), which shows the reader their own, not yours |
| Team: Heatmap | The first week (`week`), how many weeks (`weeks`), and grouping by role (`group`) |
| Calendar | Month or week (`calView`), the date shown (`calAnchor`), lanes by assignee in the week view (`calGroup`), and the mine-only switch (`calMine`), which shows the reader their own tasks, not yours |

A value in a link applies to that visit and will not replace the reader's saved choice. The
exception is `baseline`: a link that carries it will turn baseline bars back on for a reader
who had switched them off, and they stay on after the visit.

The Sprints filter belongs to one sprint. When another sprint becomes the active one while
the page is open, your own filter will reset, and a different filter from a link will stay.

The Team dates and week are left out while they are the current ones, so that link keeps
opening on today.

A link will **not** carry what belongs to one person or one moment: scroll position, which phases are expanded, column
widths, card density, and the Schedule's other Display menu choices. It will also not carry
these, which change what is on screen:

- On the **Schedule**, **Only matching rows**: the reader sees the others dimmed, not removed.
- On the **Board**, the lane grouping and the **Tech debt only** filter.
- On the **Risk register**, **Hide low severity** and the selected matrix cell.

An [external share link](/features/board-sharing/) is separate: it takes none of these
settings and shows its own read-only page.

## Save a filter by name

The **Filter** panel on the Grid and Schedule, and a **Saved views** button on the
[Product backlog](/features/product-backlog/), will list the project's saved views in 0.5. Set a
filter, choose **Save as a view** and name it. Everyone on the project will see it.

- A view saved on one of these pages will open on the others, and so will one saved on the
  older Board. Opening a view will keep you on the page you are on and replace its filters.
- A filter the page cannot apply will be named under the view, for example "Not on Grid:
  Priority", and again when you open it. The rest will still apply.
- **Owner: Me** in a saved view will mean whoever opens it.
- The address will carry `?view=` and the filters. Change a filter and the view's name will
  drop out of the address.
- Members and above will be able to save a view. Its creator, or a Scheduler or above, will be
  able to delete it. Viewers will only open them.

The redesigned Board will have no saved views, by design. My Work will not have them either: it
spans projects, and a saved view belongs to one.

## With the older layout

These rules describe the new layout. If you still use the older one:

- The **Grid** will use the shared filter.
- The **Board** will keep its own [filter panel](/features/board/#filters), and the
  **Schedule** its own toggles. Neither will apply the shared filter.
- The shared keys will stay in the address bar, so they apply again on a view that
  understands them.

## Offline or when the server cannot answer

The server decides which tasks match, so a new filter needs a connection.

- If you change a filter while offline or after a failed request, the view will keep the
  last result and say **Showing the last result**.
- If there is no earlier result, every task will show, with **Filter not applied, showing
  all**.
- **Retry** will ask again.

## API and MCP

`GET /api/v1/tasks/` and the MCP `list_tasks` tool accept the same keys with the same
meaning from 0.5. A malformed value will be refused with a `400` that names the parameter.
See the [tasks API reference](/api/reference/tasks/).
