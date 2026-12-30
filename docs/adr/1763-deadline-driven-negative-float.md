# ADR-1763: Deadline-driven negative float

## Status

Accepted. Implements #804. Carries out [ADR-1049](1049-schedule-constraint-types-b-lite-with-a-soft-deadline.md)
§2, which fixed the shape (a *reporting* ceiling that never pins dates, and
`is_critical` as `total_float <= 0`), and stays inside
[ADR-1573](1573-retire-the-rust-wasm-engine-one-full-engine-one-advisory-preview.md)
item 7 (no new feature in the Rust crate).

## Context

`Task.deadline` (#690) stores the date a PM committed to, and nothing in the schedule
reads it. The engine measured float only against its own computed finish, so it could
not say "three days behind the committed date". The board card, the board cell cap and
the schedule print already render negative float; no engine output could reach them.

## Decision

**1. Field.** The engine reads its existing, until now reserved, `Task.planned_finish`.
The API feeds it from `Task.deadline`, in the one converter every pass shares
(`build_sched_tasks`). No engine name is added, so an API running on an older published
engine keeps working and simply reports no negative float. The API's own write-only
`planned_finish` request key (a resize that becomes `duration`) is unrelated and is
never passed to the engine.

**2. Meaning.** Finish on or before the end of that day. A deadline on a non-working
day is met by finishing on the last working day before it, on the task's own calendar.
A milestone meets it when the day it is *shown* on is on or before the deadline.

**3. It reports; it never schedules.** Early dates, `scheduled_start`,
`project_start`, `project_finish`, driving links and Monte Carlo percentiles are
unchanged by any deadline. Only late dates, floats and criticality move.

**4. Late dates.** A deadline is one more late-finish ceiling. It reaches predecessors
through the same link inversions the project finish does, so each late date is the
earlier of the network's and the tightest deadline's. The project-finish seed stays.

**5. Float.**

| Value | Rule |
|---|---|
| `total_float` | Signed working days from early start to late start, on the task's own calendar. `-3` is three working days behind |
| `free_float` | Never negative: `min(link slack, max(0, total_float))`. It describes slip that disturbs no successor, and a late task has none to give |
| `is_critical` | `total_float <= 0` and not complete |

`critical_path` therefore lists every task at or below zero float.

**6. By kind of task.**

- *No deadline on it or downstream of it*: unchanged.
- *Completed*: its deadline is ignored, and it passes no ceiling upstream. Float stays
  0 and it is never critical; whether it finished late is history, not slack.
- *In progress*: the ceiling applies to the remaining work. A link measured from a
  recorded start still bounds nothing.
- *Milestone*: measured between instants, like its network float. When the recorded
  milestone already misses its own deadline, predecessors still lose float to it
  although moving them changes nothing.
- *Summary*: a phase finishes by a date exactly when everything in it does, so its
  deadline is a ceiling on each leaf beneath it, and the tightest of the leaf's own and
  its ancestors' applies. The summary's float is the usual rollup, the minimum over its
  open leaves.

**7. A satisfied deadline.** On or after the project finish it changes nothing. Between
the task's early finish and the project finish it reduces float, to zero at the least:
the task really has only that much room before it breaks the commitment (this is also
what MS Project does). A project with no deadline gets the same bytes as before,
because the deadline step does not run.

**8. On by default, with no setting.** Setting a deadline is the opt-in. `Task.deadline`
has been in 0.5 alphas only, and stored deadlines take effect at the next
recalculation. Direct library users who stored a value in the reserved `planned_finish` will see
floats change; the changelog says so.

**9. Range.** A deadline more than 1,000 years before the project start is read as
1,000 years before it, so one mistyped year cannot make a project unschedulable.

**10. Rust/WASM engine: not implemented.** The crate keeps accepting `planned_finish`
and keeps ignoring it, so on a project with a deadline its late dates, float and
criticality differ from Python's; early dates agree. Nothing imports the crate, so no
user sees this. The conformance suite pins it: no shared fixture may carry a deadline
that binds, a Python test asserts which fields differ on one that does, and a Rust test
asserts the crate moves none. The browser drag preview
(`cpmEngine.ts`) is a forward pass and computes no float, so it needs no change: floats
on screen are always the server's.

## How it is computed

A second backward sweep (`engine/deadline.py`) runs after the network pass, only when a
live task has a deadline, and only over tasks that reach one. The result is the minimum
of the two. Link inversions are monotone, so this equals adding the ceiling to one pass.

It is separate because the network pass raises each late window to its early window
(#3963): a coordinate correction for dates on non-working days, which would erase a
real negative span. `_working_days_between` and `WorkingDayCounter.between` keep their
zero clamp, which Monte Carlo and public callers rely on. Total float uses a new signed
helper.

## Alternatives

- **Remove the floor and the clamp from the network pass.** Rejected: it changes results
  for projects with no deadline.
- **A separate `deadline_float` field.** Rejected: it contradicts ADR-1049, and every
  consumer already reads `total_float`.
- **Refuse deadlines in the Rust engine.** Rejected: new behavior in a crate scheduled
  for removal, with no caller to protect.

## Consequences

- Total float is no longer never-negative. The recompute self-check, the published
  invariants and the property tests now say "negative only where a deadline applies".
- Editing a deadline now recalculates the project.
- `FNLT` (#1441) can use the same sweep.
