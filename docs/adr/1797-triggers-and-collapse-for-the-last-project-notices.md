# ADR-1797: Triggers and collapse rules for the last four project notices

- **Status:** Proposed
- **Date:** 2027-01-01
- **Issues:** #3016
- **Relates to:** ADR-1696 (the project matrix suppresses, it never enables), ADR-0075
  (email outbox), ADR-1324 (project cost), ADR-1485 (grouped notices)

## Context

ADR-1696 left four matrix rows with nothing behind them: `task_overdue`, `status_change`,
`budget_alert` and `milestone_reached`. Each needs a trigger, a rule against repeating
itself, and a limit on volume. All four follow ADR-1696 section 4: the row defaults off on
every channel, a row still equal to its pre-#2904 "on" seed reads as off (matrix version 4),
only live members are addressed, and the person who acted is left out.

## Decision

| Row | Account event | Trigger | Recipients | Repeat and volume rule |
|---|---|---|---|---|
| `status_change` | `task.status_changed` | `task_status_changed` for an existing task, while serving a request | members with the row on | one notice per member, project and clock hour, rewritten and marked unread |
| `milestone_reached` | `milestone.reached` | the same signal, when a milestone becomes Complete | members with the row on | the same hourly rule, listing the milestones completed in the hour |
| `task_overdue` | `task.overdue` | hourly sweep | the task's assignee | one per overdue episode |
| `budget_alert` | `budget.exceeded` | hourly sweep | Project Manager and up with the row on | one per crossing |

- **Request-bound writes only** for the two write-path events. A background write (the sprint
  close carryover, a worker-run sync, seed replay, a management command) has no actor to
  leave out and can touch hundreds of rows. A new task is not a move, and importers use
  `bulk_create`, which sends no signal.
- **Collapse.** The first move of an hour writes the notice and queues any email. Later moves
  rewrite that notice through `upsert_grouped_event_notification` and queue no more email.
  So a member receives at most one notice and one email per project per hour per event. A
  clock hour, not a rolling window, keeps the key a string with no stored state. Two
  concurrent first moves can write two rows.
- **Overdue** is `scheduling.services.overdue_q` over the leaf rows the project summary counts
  as late. Drafts and archived projects are skipped.
- **Budget threshold** is actual cost, as the cost endpoint serves it, strictly above
  `Project.budget`. A warning below 100 % or on a forecast would need a stored threshold and
  is not decided here. The budget is readable at Project Manager and up, so nobody below is
  told, and the notice carries no figures.
- **Episodes.** `NotificationEpisode` (kind, subject, project, unique on kind and subject) is
  written when a sweep first sees a condition, whether or not anyone asked, and deleted when
  the condition ends. Turning a row on therefore sends no backlog.
- **First run.** An overdue finish more than 3 days old is recorded without a notice. Budget
  needs no age rule: at upgrade every row reads as off, so projects already over budget are
  recorded silently.
- **Area switches.** Card moves follow the Agile area and budget alerts the Time & cost area.

## Alternatives considered

- **One notice per moved card.** A bulk edit of 200 cards would send 200 notices.
- **Repeat overdue notices daily.** Noise that teaches members to turn the row off.
- **Keying episodes on existing `Notification` rows.** They cannot say whether the condition
  ended in between, and rows for members who did not opt in do not exist.

## Consequences

- A member reassigned to a task that is already overdue is not told until a new episode.
- A finish date moved far into the past sends nothing.
- An overdue sweep handles 500 new tasks an hour, newest finish first.
- `PROJECT_NOTIFICATION_UNDISPATCHED_EVENTS` is now empty.

## Implementation notes

- **P3M layer:** Programs and Projects, **OSS**.
- **Packages:** `api`; `web` gains four labels on the account page and one deep link.
- **Migration:** `notifications.0016` creates `NotificationEpisode`. Additive.
- **API:** no new endpoint or field. Four account events are added, and four
  `event_delivery` flags become `true`.
- **Query cost:** one query per status change in a project nobody follows. The sweeps use a
  fixed number of queries per batch.

### Durable execution

- **Broker down:** notices are database rows written in the caller's or sweep's transaction;
  `email_pending` is the outbox (ADR-0075).
- **Drain:** the existing `notifications.drain_notification_emails`.
- **Orphan window, retries, dead letters:** the sweep task does not retry; a failed run rolls
  back and the next tick sees the same state.
- **Idempotency:** a singleton lock, plus the unique constraint on episodes.
