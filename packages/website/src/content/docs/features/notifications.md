---
title: Notifications
description: The unified notification inbox — the TopBar bell, the panel and full-screen route, per-user preferences, snooze, mute, Do Not Disturb, and the weekly digests.
documentedFor: "0.5"
---

:::note[Ships in 0.5]
The "planned date or deadline of your task changes" notification fires on a
planned-start change in 0.4 and also on a change to the task's new `deadline`
field from 0.5.
:::

:::note[Added in 0.2, expanded through 0.3]
The notification inbox, the bell, and the @-mention preference matrix were
added in 0.2 (#311, ADR-0075). The project-delete notification, the
stale-task nudge, and the weekly digests described below were added since.
Do Not Disturb, per-notification snooze, inline mute, and the category filter
are called out individually below — they shipped in the 0.4 beta.
:::

:::note[Ships in 0.5]
The [new layout](/features/interface/#the-new-layout-shell-v2) has no TopBar bell:
notifications are reached from **Inbox** in the left rail. The bell and its panel described
on this page are in 0.4 and the previous layout.
:::

TruePPM has one notification system, reachable from one place — the bell in the
TopBar — regardless of *why* a notification exists: someone @-mentioned you, a
task you own changed state, a scheduled digest fired. This page is the single
reference for how it works. If you arrived here from a narrower page — the
mention and comment mechanics of [Task collaboration](/features/task-collaboration/)
or a single project's [Notification routing](/features/settings/project-notifications/)
— this page ties those together into the one inbox they both feed.

## The bell

The **TopBar bell** (`NotificationBell`) shows your unread count as a badge.
The bell is **always the same active glyph** — a resting, zero-unread bell
never swaps to a muted or "off"-looking icon, so a calm inbox is never
mistaken for notifications being disabled. The badge caps its *display* at
"99+"; the underlying count is exact. Once Do Not Disturb ships (below), a
small crescent-moon mark on the bell signals it is on — driven by the real
`dnd_enabled` setting, never inferred from the unread count.

- **Desktop (≥ md):** clicking the bell opens a right-anchored slide-out
  panel, 380–420px wide, that never traps the page's focus (it is a
  non-modal dialog — `aria-modal="false"`).
- **Mobile (< md):** the bell navigates to a full-screen route,
  `/me/notifications`, instead.

![The desktop notification slide-out panel: Do Not Disturb toggle, the read/unread/archived/snoozed tabs, a category filter, and the notification list](../../../assets/screenshots/notification-panel.webp)

The unread count refreshes on a **30-second poll** while the tab is in the
foreground; a backgrounded tab pauses the poll.

## The inbox

The slide-out panel (`NotificationPanel`) and the full-screen route
(`NotificationListPage`) render the **same list** — one component,
`NotificationRow`, shared between them — so what you see from the bell and
what you see at `/me/notifications` never disagree.

![The Notifications inbox with unread items: a project end-date shift and a mention, each with mark read, archive and snooze actions](../../../assets/screenshots/notifications.webp)

Every row shows who or what triggered it (a mentioner's name, or the event's
own subject), a relative timestamp, and a preview: a mention row previews the
comment snippet; an event-sourced row (a task assignment, a blocked flag, and
so on) previews its own body. Clicking a row's body marks it read and
navigates to where it happened — the source task, a settings section for a
[signal-visibility proposal](/features/settings/signal-privacy/), or the app
root for a notification about a project that was itself deleted (its
board/schedule routes no longer resolve).

### Read-state tabs

A tab strip — **All / Unread / Archived / Snoozed** — decides which
server-side list loads (`?unread_only=`, `?archived=`, `?snoozed=`). Every tab
that has no rows shows its own friendly empty copy — "Nothing snoozed",
"Nothing archived yet", "No unread mentions right now" — rather than a blank
list.

### Per-row actions

Each row carries **Mark read / unread** and **Archive**, also available in
bulk via the header's **Mark all read**.

- **Snooze** defers the row **1 hour**, **3 hours**, or **Tomorrow** (9am in
  the **server's** timezone — not the workspace default, and not your personal
  one). A snoozed row drops out of every other view —
  including the unread badge count — until its time passes, then reappears
  on its own; no background job is involved, it is a pure query-time
  comparison. The **Snoozed** tab lists what is currently deferred, and each
  row there offers **Un-snooze** to bring it back immediately.
- **Mute notifications like this** *(event rows only — a mention has no mute,
  since a mention is a person addressing you, not a recurring type)* turns
  off the **in-app** channel for that event type from here on. Email is
  untouched, which is why the confirmation reads "Muted in your inbox" with
  an **Undo**. This is a shortcut for flipping the same cell the preferences
  matrix below controls — it never opens a second, separate setting.

### Category — a second, orthogonal filter

A second selector — **All / Mentions / Tasks / Signals / Project** — narrows
*within* whichever read-state tab is active (`?category=`), classifying each
row by its underlying event type. Category is a radio group, not a second tab
strip, so its own "All" never collides with the read-state tab of the same
name. Filtering by category keeps whichever read-state tab you are on.

## Preferences: `/me/settings/notifications`

`NotificationPreferencesPage` is the per-`(event_type, channel)` toggle
matrix — one row per event, one column per channel (**In-app**, **Email**).
On desktop it renders as a table; on mobile each event becomes its own card
with a channel sub-row per column, so the same data has two layouts rather
than one being a cut-down version of the other. A toggle click debounces
300ms before saving, with a "Saved." indicator that fades after a few
seconds — there is no separate Save button.

The matrix derives its rows and columns from the preference rows the server
returns. Those rows are seeded for **In-app** and **Email** only, so registering a
channel against the `NOTIFICATION_CHANNELS` extension point does not by itself add
a column here.

### What's on the matrix

| Event | In-app default | Email default |
|---|---|---|
| You're @-mentioned individually | ON | OFF |
| A group you're in is @-mentioned | ON | OFF |
| A task assigned to you | ON | OFF |
| The planned date or deadline of your task changes | ON | OFF |
| A task you own is blocked | ON | OFF |
| Someone comments on your task | ON | OFF |
| A team signal-visibility proposal opens | ON | OFF |
| A signal-visibility proposal resolves | ON | OFF |
| A project you belong to is deleted | ON | OFF |
| The board or views you work on are reconfigured | ON | OFF |
| A task you own goes stale | ON | OFF |
| A task you own is carried to another sprint | ON | OFF |
| Work your task depends on slips and moves your task *(0.5)* | ON | OFF |
| A task you own moves onto the critical path *(0.5)* | ON | OFF |
| You're added to a project or program *(0.4)* | ON | OFF |
| Your role on a project or program changes *(0.4)* | ON | OFF |
| A risk is logged, in a project where you follow risks *(0.5)* | ON | OFF |
| A risk's severity rises, in a project where you follow risks *(0.5)* | ON | OFF |
| A sprint starts, in a project where you follow sprints *(0.5)* | ON | OFF |
| A sprint closes, in a project where you follow sprints *(0.5)* | ON | OFF |
| Your task is overdue, in a project where you turned this on *(0.5)* | ON | OFF |
| A card moves, in a project where you turned this on *(0.5)* | ON | OFF |
| A milestone is reached, in a project where you turned this on *(0.5)* | ON | OFF |
| A project you manage goes over budget, where you turned this on *(0.5)* | ON | OFF |
| Weekly program health digest | OFF | OFF |
| Weekly resource overallocation digest | OFF | OFF |

Email defaults to off across the board — a deliberate flip from the V2 Voice
of Customer pass so a new account is never opted into a second push channel
without asking. The two weekly digests are the only rows off on **every**
channel, including in-app, because a recurring send is traffic you have to
actually want; every other row is on in-app by default so nothing in your own
work goes unseen from day one.

The risk, sprint, overdue, card move, milestone and budget rows will ship in 0.5, and ON in
them will not send anything by itself. Each also needs the matching row in a project's own
[notification settings](/features/settings/project-notifications/#event-types),
which is off until you turn it on. Turning a row off here will mute that event in every
project.

From 0.5, **When a task is assigned to you** will also be checked against the project's own
[Task assigned to me](/features/settings/project-notifications/#relationship-to-your-personal-preferences)
row: a project can turn these notices off for you there, but it cannot turn on
something you turned off here.

A contributor with no admin access anywhere sees a simplified **Signal-only**
card first, with two choices: **Use signal-only** (in-app on for
"blocked" and "due date changed", and from 0.5 for @mentions and for risk, sprint, overdue,
card move, milestone and budget notices, which stay silent until you turn on a project's row; everything else off — one click instead of
auditing the grid cell-by-cell) or **Show all notification types** to expand
the full matrix. Workspace/project admins skip the card and land on the full
matrix directly.

### New accounts start on signal-only

:::note[Ships in 0.5]
In the current release every account starts on the full defaults in the table above.
:::

An account created from 0.5 on by accepting an invitation, by first single sign-on
login, or in the Django admin will start on signal-only: in-app alerts for blocked
work, deadline changes and @mentions, plus the scope-change and commitment-risk
notices that cannot be turned off. The in-app choices for risk, sprint, overdue, card
move, milestone and budget notices will also be on, but they send nothing until you turn on the matching row for a project.
Every other event, and every email, will be off until you turn it on.

- Accounts that already exist will not change on upgrade, including ones that never
  opened this page.
- While you are an Admin or Owner on any project, or a workspace Admin, events you
  have not saved a choice for will follow the full defaults. Opening this page saves
  a choice for every event, so a role you gain afterwards will not change them.
- **Team lead or admin? Switch to full settings** on the signal-only card will turn
  every notification choice to the recommended defaults. It replaces the choices you
  had saved.
- The card will also say whether blocker alerts are emailed to you. By default they
  are not.

### Do Not Disturb

A single account-wide **Do Not Disturb** switch, at the top of the
preferences page and mirrored as a quick toggle inside the bell panel (0.4 and the
previous layout). It
pauses **email and push only** — your in-app inbox and unread count keep
receiving everything, so nothing is lost while it is on. A handful of
critical signals — a blocked task, a signal-visibility proposal, a milestone
forecast shift — are never held back regardless of the switch.

Do Not Disturb reads and writes through `GET`/`PATCH /api/v1/me/notification-settings/`
— the same account-wide fact surfaces read-only on `/auth/me` so the web
client's current-user query carries it with no second request, and the same
endpoint serves mobile and MCP clients identically.

### A weekly email a program manager sets up

:::note[Ships in 0.5]
This email ships in 0.5. In the current release only you can turn a digest on.
:::

A program manager will be able to send you one program's weekly health email even if you
never turned a digest on. It will name the person who added you and carry a link that
stops it, no sign-in needed. Once you stop it, nobody can add you again for that program;
your own digest settings are separate and stay as they are. See
[Weekly email](/administration/program-settings/#weekly-email).

### The weekly digests and their schedule

The two digest rows above are the only notifications that arrive **on a
clock** rather than in response to an event: a program-health digest (which
programs are at risk or critical, and what is driving it) and a
resource-overallocation digest (whose assigned work is over 100% next week, for the
callers who are Resource Manager or above on the relevant projects). Neither
computes a health value of its own — each links to the same rolled-up numbers the
program overview and the resource heat map already show, so a digest line and
the screen it points to agree, with one exception. (The program-health digest's
cost line is the other difference: it is computed per recipient, as described
below.) For a program that uses the
**Budget-weighted** aggregation policy, the program-health digest always uses the
plain average. The health dot is not computed for a particular viewer, and budget
weighting is applied only for a viewer allowed to see every project's budget, so
someone who may see every budget can find the overview showing a different,
budget-weighted band than their digest. A week with nothing to report
still sends, with a subject line saying so, rather than going silent.

From 0.5, bookings made on the Team tab will not be counted in the overallocation digest, and the
email will say so. The People page counts them.

:::note[Ships in 0.5]
The program-health digest's cost line ships in 0.5. In the current release a
digest line names only the program's schedule-health band and the project
driving it.
:::

:::note[Ships in 0.5]
The P80 and reason lines in the program-health digest ship in 0.5.
:::

From 0.5, the project a line names as driving the program will be chosen only from
the projects you are a member of, as on the program overview. If you are on none of
them, the line will name the program and its band alone.

A program line will also state the program's **P80 finish** (the latest project
P80, as on the program overview), with a count of projects that have no forecast
or an out-of-date one. When a line names a contributing project, a further
line will say why it is named: how many days its P80 is past its commitment date,
and how many of its tasks are at risk. Those two figures come from that project's row
on the program overview.

:::note[Ships in 0.5]
The project manager's call in the digest ships in 0.5.
:::

When you are a member of the contributing project and it has a posted
[status update](/features/status-updates/), the line under the project also carries
the project manager's call and the first line of that update's narrative, for
example `PM's call: Red — Vendor slipped the engine delivery.`, cut to 140
characters. It is the same update the program overview's project row shows, and
the narrative is read only for projects you are a member of, so a non-member
sees neither the call nor the sentence.

Each program line in the program-health digest also carries a **cost line**.
What it says depends on the program's settings and on your role:

| The digest says | When |
|---|---|
| **Cost: over budget** | Actual cost is above the budget |
| **Cost: spending ahead of progress** | Within budget, but cost variance is negative: more has been spent than the work done is worth |
| **Cost: within budget** | Neither of the above |
| **Cost: unavailable, a project has no budget** / **someone has no rate** | A cost input is missing, so cost cannot be computed |
| **Cost: no projects yet** | The program has no projects to price |
| **Cost: unavailable** | A cost state the digest has no wording for; it never shows the raw value |
| **Cost: restricted to managers of every project** | You are not Program Manager or above on the program, or not Project Manager or above on every project in it |
| **Cost: not tracked in this program's rollup** | Neither cost KPI is turned on in the program's [rollup settings](/features/settings/program-rollup/) |

A program that is over budget, or spending ahead of progress, is listed even
when its schedule is on track, but only in the digest of someone allowed to
see its cost. The digest never contains a cost amount, a percentage, or a
count. A digest stays in your inbox after your access changes and can be
forwarded, so it states only the band. The figures are on the program
overview, which checks your access each time you open it. See
[Cost model](/features/cost-model/#in-the-weekly-digest).

Both digests are scoped to your **current** memberships. When your access to a
program or project is revoked, or the program or project itself is deleted, it
leaves the digest immediately — it is not named in the next send, and it is not
counted in the "showing the first 25 of N" line when you belong to more than the
per-digest cap.

Deactivating an account stops both digests outright, whatever its memberships
still say. Off-boarding disables the account without touching its project and
program memberships, so this is a separate stop from the membership scoping
above — a deactivated member is dropped from the audience before the send is
even considered. Any notification email already queued for them when they are
deactivated is dropped rather than delivered. See
[Off-boarding also stops outbound mail](/administration/workspace-settings/).

Turning on either digest reveals a **Digest schedule** card — a day and hour
picker, evaluated in your own timezone, that governs both digests together
(there is one schedule per user, not one per digest).

## Commitment notices

:::note[Ships in 0.5]
The notices below ship with 0.5. The current release sends none of them.
:::

Two events tell the people who can accept a change to a sprint's commitment that
one needs them, so a commitment change cannot pass silently:

- **A change to a sprint commitment awaits a decision** (`sprint.scope_change_requested`):
  a task was added to an active sprint, or a date change would move committed work
  past the sprint's end and was held for acceptance. One drag or one bulk placement
  makes **one** notice per person, worded "3 tasks · accept all / review", and the
  notice is rewritten if more of the same batch lands.
- **Committed tasks are now expected to finish after the sprint ends**
  (`sprint.commitment_at_risk`): a task that has just become at risk, checked after
  every recalculation and when a sprint starts. A task is announced once, and again only if it recovers and slips again.
  The notice and the webhook are saved together, so two checks finishing at the same
  time announce a task once, and if the server stops before saving them, the next
  check announces the task.

Both reach everyone who holds the scope accept authority (Admin and up, plus the
Scrum Master and Product Owner facet holders), except the person who made the
request. **The in-app row cannot be muted**: the matrix cell reads *Always on* and is
not a switch, the settings refuse to turn it off, and the inbox does not offer *Mute notifications like this*
for them. **Email and other channels follow your preferences** and are off by
default; Do Not Disturb still holds back email. Everyone else follows their own
preferences.

The answer will go back to the person who asked. When someone accepts or rejects a task
you added to an active sprint, including a rejection chosen when the sprint closes, you
get an in-app notice (`sprint.scope_change_decided`) naming who decided and any reject
reason. A bulk decision sends you one notice for all your tasks. You get none for your
own decision, after you leave the project, or for a removal or a date change. This is an
ordinary row in your preferences: you can mute it, and email is off unless you turn it
on. It ships in 0.5.

Someone who can accept a change can also move committed work past the sprint's end
without asking. Nothing awaits a decision then, so the notice will say what was done:

- **The other people who can accept a change** get one notice naming who moved which
  task, the new expected finish, and the reason. A bulk edit makes one notice for the
  whole batch. The check after the next recalculation can still send its own at-risk
  notice for the same task. Both are `sprint.commitment_at_risk` notices, so their in-app
  row cannot be muted: one person may make this change alone only because the others are
  told.
- **The task's assignee** gets one notice, or one for the whole batch. If the same change
  hands the task to someone else, the new assignee gets it and the previous one does not.
  It follows *When the planned date or deadline of your task changes*
  (`task.due_date_changed`), which you can mute. When you move the start of a single task,
  the assignee gets the ordinary reschedule notice with the old and new dates instead.
  An assignee who is also one of the people above gets their notice and not this one,
  except that moving the start of a single task sends them the ordinary reschedule notice
  as well.

The reason goes only to people who can open the [Decisions log](/features/decisions/#who-can-see-decisions).
Anyone else is told that a reason was recorded.

## Schedule notices

:::note[Ships in 0.5]
The two notices below ship with 0.5. The current release sends neither.
:::

Two events tell you when a schedule recalculation changed something about your own
work. Both read what the recalculation just wrote; neither computes a date.

- **Work your task depends on slipped and moved your task** (`task.dependency_slipped`):
  a predecessor's finish moved later, your task's finish moved later too, and the
  link between them is a *driving* one after the recalculation: the predecessor is
  what now sets your task's dates, as the scheduling engine reports it. The notice
  names your task and the predecessor that slipped, and its new finish date when
  one task moved. A slip that
  your task's float absorbs sends nothing, because nothing changed for you, and a
  predecessor that slipped but still has slack is not named even when your task
  moved for another reason. A task that is already under way is judged by its
  finish: its start date follows the remaining work, so a start that moved on its
  own is not a slip.
  A predecessor in another project of the program is not named; the notice says
  "a task in another project", since you may not be a member of it. A program whose
  [slip propagation](/features/settings/program-risk-policy/) is `none` sends no
  notice for a slip that crosses projects. On a committed plan, if the same
  recalculation already told you through a "committed plan changed" notice that the
  task moved, you do not get this one as well.
- **A task you own is now on the critical path** (`task.became_critical`): the task
  was not critical before the recalculation and is now, so any delay to it moves
  the project finish. A task that was already critical is not announced again.

Both reach the people assigned to the task (its resource assignments), not the whole
project. A project's first schedule sends neither, since there is no earlier schedule
to compare with, and finished tasks are never told. A recalculation caused by a
change that moves the whole schedule sends neither notice: changing the project's
start date, changing its working calendar, or shifting a sample program's dates to
today. Those move every task, and no piece of work slipped. If an ordinary edit is
waiting on the same recalculation as one of those changes, that recalculation also
sends nothing, because it cannot tell which change moved which task. One
recalculation makes **one**
notice per person per event: if it moved three of your tasks, you get one notice
naming all three. In-app is on and email is off by default, and both follow your
preferences like any other row on the matrix. Do Not Disturb holds back the email,
not the in-app row.

## Config-change notices

Removing a board lane, hiding a board column, hiding one of the Reporting,
Baselines or Monte Carlo views, or switching the methodology preset changes the surface **everyone** works on, not just the person who
clicked. All four send an inbox notice — though who receives it depends on what
moved.

(Hiding a *tab* from your own navigation with
[Customize views](/features/methodology-preset/#customize-views--your-personal-layer)
is a per-user preference that changes nothing for anyone else, and correctly
notifies nobody.)

**The notice names the consequence, not the setting.** It says which lane went
away, where its cards landed, and how many of *your own* items were in it —
each recipient's copy is written for them, with their own count. Some examples
of what actually arrives:

- *A board lane was removed — 3 items moved* — "Dana removed the “QA” lane from
  Review. Your 3 items in there now show in “Review” — the first lane of that
  column."
- *A board column was hidden — 2 items no longer on the board* — "Dana hid the
  “Review” column. Your 2 items with that status keep their status and dates,
  but the board no longer shows them — find them in the task list or search."
- *This project now runs as Waterfall* — "Dana switched this project's planning
  preset from Agile to Waterfall. Baselines and Monte Carlo are now shown. Your
  7 items keep their status, dates and assignments — what changed is where you
  find them."
- *The views in this project changed* — "Dana hid Reporting in this project.
  Your 7 items keep their status, dates and assignments — what changed is where
  you find them."
- *This project now runs as Waterfall* — "Dana switched this project's planning
  preset from Agile to Waterfall. Baselines and Monte Carlo are now shown.
  Nothing you own moved." — the same change, as a Product Owner holding no
  assigned task reads it. The count clause degrades to a plain sentence rather
  than disappearing, because an omitted clause reads as an unstated many.

**Notices arrive a few seconds after the change, and an identical repeat
collapses.** The notice is queued together with the change and delivered by a
background worker, so saving a change — including one applied to many projects
at once from the program settings matrix — no longer waits for everyone's inbox
to be written, and a notice queued while the worker is unavailable is delivered
once it recovers rather than lost. If the same person repeats a change whose
notice was just sent — hiding a column, showing it again, then hiding it again
within ten minutes — the repeat is not sent, because the last notice already
describes the board as it now stands. A different change, the same change by
someone else, or a change back after a different notice was sent in between
always sends. Operators can tune or disable the window with
`TRUEPPM_CONFIG_NOTICE_COOLDOWN_SECONDS`.

**A preset or view change reaches further than a board change.** A Product Owner
authors and prioritizes the backlog and is frequently assigned none of it; a
Scrum Master facilitates and is neither an assignee nor an assigned resource; a
project manager who owns the plan routinely assigns none of it to themselves.
Those are the three people a preset flip re-shapes hardest, and the ones everyone
else asks to explain it. So the preset and view notices also reach the project's
Scrum Master and Product Owner and everyone at **Resource Manager or above**, whether or
not they hold a task. Board-lane and board-column notices stay with the people
whose cards actually moved.

**A workspace-wide change is announced too.** *(ships in 0.5)* Switching the workspace
**Methodology override policy** to **Inherit**, or changing the workspace default method
while that lock is on, re-resolves the preset of every project in the workspace at once,
without touching any project's own settings. Each project whose effective preset actually
changed gets the same notice, to the same people, naming both presets. Projects whose
preset did not move get nothing. The notices are queued with the change and delivered by a
background worker, so a workspace with many projects does not slow the save. A change to a
*program's* methodology stays silent: under the default policy every existing project keeps
its own preset, so nothing on screen moves.

Who gets named is deliberate. A preset switch is the act, and the views that
appear or disappear are its consequence — so the preset clause is attributed and
the views are simply stated. Hiding a view directly *is* the act, so that clause
carries the name instead. Neither wording credits anyone with a decision they did
not make.

Three things this deliberately does **not** do:

- **It does not fire on every save.** A rename, a reorder, an accent color, a WIP
  limit, an added lane, a column being un-hidden — none of these move or hide
  anyone's work, and none of them notify. A notice on every write is noise, and
  noise gets muted.
- **It does not go to the whole membership.** A board change goes to everyone
  with work on that board — assigned as the task's owner *or* assigned to it as a
  resource. A lane going away moves *cards*, so holding a card is what makes it
  your business. A preset or view change adds the Scrum Master, the Product Owner
  and everyone at Resource Manager or above, as above. A Team Member or Viewer who holds
  no work, no facet and no gate is still told nothing, and a member who has been
  removed from the project is never notified, even if work is still on their name.
- **It never fires from a rejected change.** If the change is refused — a Team
  Member trying to re-shape the board, a Resource Manager trying to hide a view —
  nothing was saved, so nobody is told.

The row is filed under the **Project** category, and it is a durable inbox row
only: email is opt-in and off by default, and it is never a push interrupt.

## Endpoints

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/v1/me/notifications/` | Your inbox. `?unread_only=`, `?archived=`, `?snoozed=`, `?category=mentions\|tasks\|signals\|project` (category, shipped in 0.4). Every view except `?snoozed=true` excludes currently-snoozed rows, including the unread-count read, so a deferred notification never lights the bell. |
| `GET` | `/api/v1/me/notifications/{id}/` | Retrieve a single row. |
| `PATCH` | `/api/v1/me/notifications/{id}/` | `{ is_read, is_archived }`. |
| `POST` | `/api/v1/me/notifications/{id}/snooze/` | `{ preset: "1h"\|"3h"\|"tomorrow" }` or `{ until: "<iso>" }`; `{ until: null }` un-snoozes. Shipped in 0.4. |
| `POST` | `/api/v1/me/notifications/mark-all-read/` | Bulk mark-read; returns `{ updated: N }`. |
| `GET` | `/api/v1/me/notification-preferences/` | The matrix; defaults are backfilled on first read per user. |
| `PATCH` | `/api/v1/me/notification-preferences/{id}/` | `{ enabled }` on one `(event_type, channel)` row. |
| `POST` | `/api/v1/me/notification-preferences/apply-preset/` | `{ preset: "signal_only"\|"everything" }` — bulk-rewrites the whole matrix atomically. |
| `GET`/`PATCH` | `/api/v1/me/notification-settings/` | Do Not Disturb (`dnd_enabled`, shipped in 0.4) and the digest schedule (`digest_weekday`, `digest_hour`). |
| `GET`/`PATCH` | `/api/v1/projects/{id}/notification-preferences/` | Per-project routing — see [Project notifications](/features/settings/project-notifications/). |

All reads and writes on `/me/notifications*` are scoped to the authenticated
user by construction (the queryset filters on `recipient=request.user`) —
there is no cross-user access and no admin surface to edit another member's
routing; each person owns their own notification contract.

From 0.5, each row will also carry `agent_id`: the id of the agent a "Refused:
agent …" row is about, which is how opening that row selects the agent on the
Agents page. It is `null` on every other row. A refused-agent row has no project,
so the redaction below never applies to it.

### What an inbox row shows once you are not a member (shipped in 0.4)

A delivered notification is a record that a message was sent, not a live view
of the project — so the row is kept, and its **contents** are redacted instead.
Since the 0.4 beta, every read of a row whose project you are not a
*current* member of returns:

| Field | What you get |
|---|---|
| `subject`, `body`, `snippet` | `""` — the free text that names the project, the task or the comment |
| `project` | `null` |
| `task_id`, `mention.task_comment` | `null` — the deep link and the source-comment reference |
| `id`, `created_at`, `event_type`, `category`, read/archive state | unchanged — the row is still yours, still readable, still archivable |
| `mention.mentioner`, `mention.mentioned_group_key`, `mention.scope` | unchanged — who pinged you and which group it came through |

A project in Trash counts as one you are not a member of: its inbox rows are
redacted the same way, and restoring the project brings the content back. The
one exception is the "Project was deleted" notice, which stays readable so you
can find the project in Trash and restore it.

Two different people land here, and both get the same answer. One is a member
whose access was removed: their inbox stops naming a project they can no longer
open, but does not silently lose history. The other has **never** been a member
— a `@program-pms` or `@program-all` mention fans out across a program, so it
reaches people in sibling projects, and for them the row is the point. They are
told they were pinged, by whom, and through which group; they are not shown one
project's comment body, task or comment id.

The identifiers are dropped because nobody in either group can use one. Reading
a task or a comment re-checks live project membership on its own endpoint, so a
`task_id` handed to a non-member opens nothing. Keeping it would be a reference
to content you cannot reach, which is worth nothing to you and is worth
something to anyone who gets hold of your inbox.

Rows with no project at all are never redacted — the weekly digests are scoped
to your whole membership set rather than one project, so there is no membership
boundary to check them against.

## See also

- [Task collaboration](/features/task-collaboration/) — how a comment becomes
  an @-mention notification in the first place, and the acknowledge/react
  signals that deliberately never notify
- [Project notifications](/features/settings/project-notifications/) — the
  per-project routing matrix, quiet hours, and the pause-all switch, which sit
  alongside (not instead of) the account-wide preferences on this page
