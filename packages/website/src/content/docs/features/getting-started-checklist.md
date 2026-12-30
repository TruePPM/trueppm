---
title: Getting started checklist
description: The four-item checklist a workspace admin sees after creating the first project, in the left rail or on Home.
documentedFor: "0.5"
---

:::note[Ships in 0.5]
The getting-started checklist ships in 0.5. The current release has no checklist: after
first-run setup, the left rail shows its "No projects yet" message until a project exists.
:::

The getting-started checklist will be a small panel that tracks four first steps. In the new
layout, the default from 0.5, it will sit at the top of **Home** (see
[In shell v2](#in-shell-v2)); in the previous layout, in the left rail above the ⌘K search.
The four steps:

| Item | Done when |
|---|---|
| **Create a project** | You are a member of at least one project. |
| **Invite a teammate** | Another active member is in the workspace, or an invite is pending. |
| **Build a schedule** | Your newest project has items (`1 of 2`) and at least one dependency (`Done`). |
| **Set a commitment** | Your newest project has a date to measure its forecast against: an active baseline, its own commitment date, or its program's target date. |

Each row will be a link to where that work happens. Rows never reorder or disappear; a
finished row stays in place and reads **Done**.

A row updates when the work it describes is done, not when you ask for it. Creating or
deleting a project, a task or a dependency, sending, resending or revoking an invite, and
removing a teammate all refresh it at once, and so does saving a project's commitment date. An import ticks its rows when the import
finishes, not when the file is queued.

## Who sees it

Only **workspace admins and owners** will see the checklist. Members, viewers and other
contributors never do, and their account menu has no **Getting started** entry. The panel
also waits for the first project: on an empty workspace the rail shows its "No projects
yet" message instead, and the checklist will appear once a project exists, with its first
item already done.

The checklist covers first steps, not the upkeep of a plan. A commitment is on it because project
[health](/features/metric-vocabulary/#commitment) can't be computed without one. Suggestions about a specific schedule,
such as unowned items, come from the Schedule's own guidance strip.

## Dismissing and reopening

Select **Dismiss** at the bottom of the panel to hide it. Dismissal will be saved to your
account on the server, so the panel stays hidden on every device you sign in from. Focus
moves to your account menu button.

To bring it back, open the account menu and select **Getting started**, directly above
**Keyboard shortcuts**. The entry shows how many items are left. Reopening expands the
left rail if it was collapsed and moves focus to the panel's heading.

The preference is the `getting_started_dismissed` field on `PATCH /api/v1/auth/me/profile/`,
and the checklist's facts come from `GET /api/v1/auth/me/getting-started/`.

## On a phone

On a phone the checklist will not be in the navigation drawer. It will appear as one
collapsed row at the top of **My Work**, showing how many items are done. Tap the row to
see the items and **Dismiss**. After you dismiss it, the account menu will offer **Getting
started** while you are on My Work.

## In shell v2

In the [new layout](/features/interface/#the-new-layout-shell-v2), the default from 0.5, the
checklist will sit at the top of **Home** instead of in the left rail, whichever home your
role gives you. On a phone it will be the same collapsed row, at the top of Home rather than
My Work. The items, who sees them and how dismissal is saved do not change.

The account menu will offer **Getting started** while you are on Home. Reopening from there
leaves the left rail as you had it.

## Setting a commitment

**Set a commitment** opens your newest project's Overview with the **Set commitment** dialog open.
The dialog opens only for a project Admin or Owner, the roles that may save the date.

## Inviting a teammate

**Invite a teammate** opens the workspace settings at the **Members** section with the
invite email field focused.
