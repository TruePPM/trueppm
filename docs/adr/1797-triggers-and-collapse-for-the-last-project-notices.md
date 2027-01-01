# ADR-1797: Triggers and collapse rules for the last four project notices

- **Status:** Accepted, effective when the MR for #3016 merges
- **Date:** 2027-01-01
- **Issues:** #3016, #5679 (the open question below)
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
  A rewrite also unarchives the notice, which the inbox would otherwise hide, and leaves a
  snooze in place.
  So a member receives at most one notice and one email per project per hour per event. A
  clock hour, not a rolling window, keeps the key a string with no stored state. Two
  concurrent first moves can write two rows.
- **Overdue** means not complete and either `scheduling.services.overdue_q` (the computed
  finish is before the project's today, what every page counts as late) or a `deadline`
  before today, over leaf rows. CPM never forecasts remaining work into the past, so with no
  status date each recalculation moves a late task's `early_finish` to today or later. A
  project recalculated daily can then hold a task that is weeks late and never matches
  `overdue_q`. The deadline is the one date on the task that says when it is due and that CPM
  does not move. No page's late count changes. Drafts and archived projects are skipped.
- **The overdue text** names a date only when a person set it, the deadline. The computed
  finish may already have been moved, so it is not presented as the date the task was due.
- **Budget threshold** is actual cost, as the cost endpoint serves it, strictly above
  `Project.budget`. A warning below 100 % or on a forecast would need a stored threshold and
  is not decided here. The budget is readable at Project Manager and up, so nobody below is
  told, and the notice carries no figures.
- **Episodes.** `NotificationEpisode` (kind, subject, project, plan, unique on kind and
  subject) is written when a sweep first sees a condition, whether or not anyone asked, and
  deleted when the condition ends. Turning a row on therefore sends no backlog. An archived
  or draft project's rows are kept, so restoring it repeats nothing.
- **When an overdue episode ends.** When the task is complete, deleted or back in the backlog,
  or when a person re-planned it: its `planned_start`, `deadline` or `duration` differs from
  the copy in `plan`, and the task is no longer late. A finish that merely stopped being in
  the past does not end it, because a recalculation does that every day.
- **A budget episode cannot flap the same way.** Actual cost is logged time and expenses dated
  today or earlier. Neither a recalculation nor the passing of a day lowers it, so it drops
  back only when someone edits time, an expense, a rate or the budget.
- **First run.** A task late for more than 3 days is recorded without a notice. Budget
  needs no age rule: at upgrade every row reads as off, so projects already over budget are
  recorded silently.
- **Area switches.** Card moves follow the Agile area and budget alerts the Time & cost area.

## Open: late work that no stable date shows

**Not decided.** Tracked in #5679. With no deadline, a task with several days of work left in a project that is
recalculated daily sends no overdue notice, and no page counts it as late. The first option is
built because it never says something false and never repeats.

| Option | Effect | Cost |
|---|---|---|
| **A. Scheduled finish or deadline** (built) | Notices are true under any plan | Misses the case above |
| **B. Also the active baseline's finish** | Covers every baselined task | After a re-plan without a new baseline, every moved task reads as overdue |
| **C. Also actual start plus duration** | Covers started work | A task started early and running long inside its float is not late |
| **D. Record the first computed finish after each re-plan** | Covers every task | A stored date per task, and a rule for a finish moved by another task |

Also open: a finish moved by another task's change, such as a longer predecessor, does not end
an episode, because the stored dates cannot tell that from the daily move. The next time such a
task is late it sends nothing.

## Alternatives considered

- **One notice per moved card.** A bulk edit of 200 cards would send 200 notices.
- **Repeat overdue notices daily.** Noise that teaches members to turn the row off.
- **Keying episodes on existing `Notification` rows.** They cannot say whether the condition
  ended in between, and rows for members who did not opt in do not exist.
- **End an overdue episode when `overdue_q` stops matching.** With a daily recalculation it sent
  the same notice every day.

## Consequences

- A member reassigned to a task that is already overdue is not told until a new episode.
- A deadline set more than 3 days in the past sends nothing.
- A phase's deadline does not make the tasks inside it overdue here.
- An overdue sweep handles 500 new tasks an hour, most recently late first.
- `PROJECT_NOTIFICATION_UNDISPATCHED_EVENTS` is now empty.

## Implementation notes

- **P3M layer:** Programs and Projects, **OSS**.
- **Packages:** `api`; `web` gains four labels on the account page and one deep link.
- **Migration:** `notifications.0016` creates `NotificationEpisode`. Additive.
- **API:** no new endpoint or field. Four account events are added, and four
  `event_delivery` flags become `true`.
- **Query cost:** in a project nobody follows, a status change made in a request costs one
  `Workspace` read (the Agile area switch), one preference read and a savepoint. Completing a
  milestone adds a second preference read and savepoint. The sweeps use a fixed number of
  queries per batch.

### Durable execution

- **Broker down:** notices are database rows written in the caller's or sweep's transaction;
  `email_pending` is the outbox (ADR-0075).
- **Drain:** the existing `notifications.drain_notification_emails`.
- **Orphan window, retries, dead letters:** the sweep task does not retry; a failed run rolls
  back and the next tick sees the same state.
- **Idempotency:** a singleton lock, plus the unique constraint on episodes.
