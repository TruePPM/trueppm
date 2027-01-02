# ADR-1696: The project notification matrix suppresses, it never enables

- **Status:** Accepted (2027-01-02)
- **Date:** 2026-12-25
- **Issues:** #3016 (`task_assigned`; §4 adds the risk and sprint rows, 2026-12-31), #2904, #3378, #5678 (settled §3 and §4), #5700
- **Relates to:** ADR-0075 (per-user preferences and the email outbox), ADR-0085 (per-user
  email for task events), ADR-0086 and ADR-0204 (forward chain for stored payloads),
  ADR-0212 (mention groups), ADR-0292 (Do Not Disturb), ADR-1463 (web push)

## Context

Two preference models can both describe the same event for the same person.

- `NotificationPreference` is account-wide: one row per event and channel, the same on every
  project. Assignment notices default on in the inbox and off for email.
- `ProjectNotificationPreference` is per project: an event by channel matrix, a pause switch
  and a quiet-hours window.

Only comment mentions ever read the project matrix. The other eight rows were stored and
shown but had no effect. Before a second row can be wired, the two models need a stated
relationship, because both now have an opinion about `task.assigned`.

Quiet hours make the question sharper than it looks. They are on by default, 20:00 to 07:00 in
the project's timezone, and a member with no saved row is evaluated against those defaults.
Email inside the window is dropped, not queued. Applying them to assignment email would
therefore remove mail from people who opted in to it and never opened the project page.
Limiting that to members with a saved row does not help, since opening the page saves one.

### Simulated persona review

This is feedback simulated by a model from the project's personas (all grounded T0,
modeled). It is not user research and nobody was asked. It raised two points:

- **Contributor.** Wants fewer, opt-in notices, and treats a notice they did not opt in to as
  a reason to leave. A project cell that could switch email on over an account-wide "off" would
  break that. *Falsified if* real members ask for a project to be able to re-enable something
  they turned off for their account.
- **Contributor and delivery manager.** A preference that silently loses a message is worse
  than a noisy one, because neither the assignee nor the person assigning can see that it
  happened. *Falsified if* members who opted in to assignment email report being bothered by
  it at night.

What it could not see: how many members enable assignment email at all, and whether teams
spread over several timezones expect the project's clock or their own to decide what "night"
means.

## Decision

### 1. Suppress only

For an event listed in `PROJECT_MATRIX_ROW_FOR_EVENT`, a channel delivers only when **both**
models allow it. The project matrix can turn a channel off. It cannot turn one on.

| Account preference | Project cell | Delivered |
|---|---|---|
| on | on | yes |
| on | off, or project paused | no |
| off | on | no |
| off | off | no |

The In-app column comes first. `create_event_notifications` writes no inbox row, and so
no email, for a recipient whose in-app cell is off in either model, because `email_pending`
lives on that row. So In-app off in the account preference or in the project row also stops
the email, whatever the Email cells say.

The map is explicit. An event that is not in it ignores the project matrix, and it does so in
the open: `event_delivery` reports the row as `false`. The first entry is
`task.assigned` to `task_assigned`; §4 adds four more.

### 2. The row defaults on, and the all-off seed is read as the default

"On" in a suppress-only matrix means "this project does not suppress it". Rows created since
#2904 stored `task_assigned` off on every channel, while it did nothing. Read literally they
would silence assignment notices people receive today. The matrix payload moves from version 1
to 2, and two shapes of version 1 row are read differently. An all-off row takes the new
default. A row with in-app off and another channel on (the seed, then the member switched on
Email only) is read with in-app on and the other channels as stored, because off in-app would
drop the inbox row and the email with it. A row with in-app on is kept. Saving stamps the
current version, so a later opt-out is kept.

This overrides some real choices. Before #2904 the row defaulted on, and the page did not say
that it had no effect, so a member who turned it off everywhere meant it. Their row is
identical to the seed, and a member who turned in-app off while leaving another channel on is
reset the same way. The error is visible to them and takes one click to undo, whereas the
opposite error is invisible, so the reset stands and the docs disclose it.

### 3. Quiet hours and assignment email

**Decided 2027-01-02 (#5678): option A for 0.5, then option C (#5700).** Option A changes nothing for people who
already receive this email. Option B was rejected because it loses email without a sign. Option C is the goal and
needs its own migration. The same answer covers every other project notice (§4 and ADR-1797), and #5700 also
covers mentions.

| Option | Effect | Cost |
|---|---|---|
| **A. Leave assignment email outside quiet hours** (built) | Sent at any hour, as before | The page's quiet window covers mentions but not assignments, which needs explaining |
| **B. Drop it, like mention email** | One rule for every email on the page | Members who opted in lose night-time email by default, with no sign of it; the inbox row remains |
| **C. Defer it to the end of the window** | Nothing lost and nobody interrupted | Needs a send-after time on the notification, a drain that honors it, a migration, and a rule for a task reassigned overnight. If adopted, mentions should follow it too |

The switch is one call in `_build_project_matrix_gate`. Do Not Disturb (ADR-0292) is a separate,
account-wide gate and applies to assignment email under every option. ADR-1463 (web push)
follows #5700.

### 4. Risk and sprint rows are opt-in, open to every member

Added 2026-12-31. The recipient choice was confirmed on 2027-01-02 (#5678).

| Account event | Project row | Trigger |
|---|---|---|
| `risk.opened` | `risk_created` | a risk created Open, or one notice per CSV import (the ADR-0206 `risk.opened` rule; the webhook is not sent on import) |
| `risk.escalated` | `risk_created` | probability × impact rises (the ADR-0206 `risk.escalated` rule) |
| `sprint.activated` | `sprint_start` | the activate action (ADR-0147) |
| `sprint.closed` | `sprint_end` | the close worker commits COMPLETED (ADR-0147); a cancel is not a close |

- **Recipients:** every live, active project member except the person who acted, and then only
  those whose project row is on. The existing rule this follows is `project.deleted` (#1115),
  which also addresses the whole membership of the project it is about. Reading risks and
  sprints is open to Viewer and up, so the notice discloses nothing new. The narrower cohort in
  `_sprint_lead_recipient_ids` was not used: it exists for people who must decide something,
  and it would leave a Member with a toggle on their own page that does nothing.
- **Default off** on every channel in the project row, so the change sends nothing until a
  member asks. The account row defaults to in-app on, because in a suppress-only model an
  account "off" would silence a member who had just turned the project row on. For the same
  reason the four cells read in-app on under the signal-only profile (ADR-1768) too.
- **Old seeds.** A row created before #2904 was seeded on. The matrix moves from version 2 to
  3, and a risk or sprint row that still equals that seed exactly is read as off.
- **Written in the caller's transaction**, under a savepoint, not in an `on_commit` callback.
  The notification row is the outbox, so it commits with the event, a retried close leaves no
  duplicate, and only the email-drain nudge is deferred.
- **No quiet hours** until #5700 holds email until the window ends (§3).

Still not delivered when this section was written, and why (all four are decided in ADR-1797):

- `status_change`: every card move would address the membership.
  `upsert_grouped_event_notification` groups the rows of one request under one key; it has no
  time window, so it does not limit a day of separate moves.
- `task_overdue` needs a scheduled sweep and a rule for repeating the notice.
- `budget_alert` has no stored threshold.
- `milestone_reached` needs a trigger: a milestone can be completed by a single task edit or
  by a bulk edit, and nothing raises one event for both.

## Alternatives considered

- **Project matrix is authoritative.** The most specific setting wins, so a project cell could
  turn on what the account turned off. Rejected: the email cell defaults on, so every member
  would start receiving assignment email they never opted in to.
- **One merged model.** A single table keyed by person, event, channel and optional project.
  Rejected for now: it would have to replace two public endpoints and migrate stored choices,
  the two vocabularies do not match one to one, and it still needs a rule for which level wins.
  Suppress-only does not rule it out later.
- **Apply quiet hours only to members with a saved row.** Rejected: a `GET` on the settings
  endpoint saves a row, so looking at the page would start dropping email.

## Consequences

- A member can quiet assignment notices from one busy project without touching the others.
- Turning a project's email cell on may appear to do nothing until the account preference is on
  too, and turning in-app off also stops the email. The docs and the page's help text say so.
- Each further event needs its own entry in the map and its own answer on volume and
  recipients. The other four stay reported as not delivered.
- Events with a project row but no account-level twin need an account-level event first.

## Implementation notes

- **P3M layer:** Programs and Projects. One person's routing on one project, so it is **OSS**.
- **Packages:** `api`. `web` reads `event_delivery` and needs no logic change.
- **Django migration:** none. The matrix is a JSON payload upgraded on read by the forward
  chain of ADR-0086 and ADR-0204.
- **API:** no new endpoint or field. `event_delivery.task_assigned` becomes `true` and the
  row's defaults change. §4 turns three more flags `true` and adds four account events.
- **Query cost:** one preference query per fan-out, whatever the number of recipients or
  projects, and none for an event without a mapped row.

### Durable execution

- **Broker down at dispatch:** unchanged. The gate runs before the notification row is written;
  `email_pending` on that row is the outbox (ADR-0075).
- **Drain:** the existing `notifications.drain_notification_emails` task.
- **Orphan window, retries and dead letters:** unchanged from ADR-0075.
- **Service layer:** `create_event_notifications` and `create_event_notifications_multi_project`.
- **Idempotency:** the gate only reads. Option C would add state here and need its own answer.
