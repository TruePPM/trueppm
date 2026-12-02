# ADR-1533: A refused recalculation's reason is a fact on the project, readable by every member

## Status

Accepted (2026-12-02)

## Context

P3M layer: project (OSS, Apache 2.0). Issue #4831, split from #3116 criterion 4.

When a project's CPM pass fails, no dates are written. #5186 added
`Project.schedule_failed_at` so every later reader sees that the stored dates are
stale, and deliberately left out the reason: the engine's message names tasks, and
the only place that held it was the Admin-only `TaskRun.error_detail` /
`FailedTask.error_detail`. The web client showed a generic "CPM error" only to the
clients connected when `task_run_failed` arrived, and a reload showed a healthy chip.

A refusal (`SchedulerError`) is the engine's verdict on the project's own stored data:
"an SS link from a summary task", "a dependency cycle through A, B, C". It is the
sentence that tells the reader which link to fix. Withholding it means a Scheduler
who can fix the link cannot learn which one is wrong without an Admin.

Two sources of truth were possible:

1. **Read the latest `scheduling.recalculate` TaskRun.** Its `error_detail` is
   Admin-only because it holds raw exception text for every failure kind, including
   timeouts and internal errors that can carry paths and SQL. Using it would need a
   second redaction rule on the same field, and every non-web client (MCP, agents,
   integrators) would have to know to correlate a TaskRun list with the project.
2. **A server fact on the project payload.** Chosen.

## Decision

- `Project.schedule_failure_reason` (text, blank by default) is written with
  `schedule_failed_at` and cleared with it. The project detail exposes it as a
  nullable string, `null` whenever `schedule_failed_at` is null.
- Only a `SchedulerError` verdict is stored. A timeout or an internal error writes a
  blank reason (and so clears any earlier one): its raw text stays in the Admin-only
  dead-letter record.
- It is readable by every role that can read the project, Viewer included. The text
  names only this project's tasks, which those readers already see. This follows
  ADR-0120 D5 (the raw refusal is withheld only from callers who cannot read the
  project that owns the offending task) and the `TaskRunRefused.public_result`
  precedent (a refusal reason every member may read).
- On a refused program pass, the same D5 split applies to the column as to the runs:
  the project that owns the offending task gets the engine's text; every other member
  gets the generic "a problem in another project in this program" sentence. When the
  offender cannot be attributed, every member gets the generic sentence.
- The text is capped at 2,000 characters.
- Ordering: the per-project pass writes the marker and its reason, and on success
  clears them, **inside** the `TaskRunTracker` block, so the column is committed
  before `task_run_failed` / `task_run_completed` is broadcast. A client that refetches
  the project on that event reads the new state, not the previous one.
- The web Schedule chip reads the server fact, and falls back to the live WebSocket
  `cpmError` while the refetch is in flight. A live success newer than the last
  project fetch overrides a stale server marker.

## Consequences

- MCP and agents read the same fact the web does, from the project detail.
- The `#5186` test that asserted a Viewer cannot see the engine message now asserts
  the opposite, deliberately.
- Not verified here: whether a per-project refusal can name a task in another project
  (through an external predecessor). If it can, this decision has to be revisited for
  that case, as ADR-0120 D5 did for program passes.
