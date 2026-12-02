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
  blank reason (and so clears any earlier one): its raw text stays in the run's Admin-only
  `error_detail` and the operator-only dead-letter record.
- It is readable by every project member, Viewer included; a workspace-visible
  non-member sees neither it nor the marker. The text names only this project's tasks,
  which members already see, while ADR-1434 gives a non-member the project record and
  nothing under it, so the field stays out of `WORKSPACE_NON_MEMBER_PROJECT_FIELDS`. This follows
  ADR-0120 D5 (the raw refusal is withheld only from callers who cannot read the
  project that owns the offending task) and the `TaskRunRefused.public_result`
  precedent (a refusal reason every member may read).
- The stored text names tasks, not uuids. The engine is a separate library with no
  ORM, so its refusals name a task by its uuid (`summary task '<uuid>'`, a cycle's
  `'<uuid>' → '<uuid>'`). Before the text is stored, the API replaces each uuid that is
  a live task of this project with `'<name>' (T-<n>)`, keeping the engine's wording
  around it, in one query for all the ids the message names
  (`apps/scheduling/failure_reason.py`). A uuid that is not one of this project's
  tasks is left as it is. The 2,000-character cap applies after resolving.
- On a refused program pass, the same D5 split applies to the column as to the runs:
  the project that owns the offending task gets the engine's (resolved) text; every
  other member gets the generic "a problem in another project in this program"
  sentence. When the offender cannot be attributed, every member gets the generic
  sentence. **The offender gets the engine's text only when every task id the refusal
  names is its own.** A cycle through several member projects names tasks of each, and
  the offender's Viewers may not be able to open those projects; in that case the
  offender does not get the engine's text. Every member whose own tasks the cycle runs
  through (the offender included) instead stores a sentence saying a dependency loop
  runs through this project and another project in the program, and asking them to
  review the cross-project links on their tasks and ask the other project's members to
  do the same; it names nothing from the other projects. Members outside the loop keep
  the generic sentence. The same scan of the ids a message names
  (`task_ids_named`: a cycle's full path, plus any uuid in the text) drives both the
  name resolution and this check.
- The text is capped at 2,000 characters.
- Ordering: the per-project pass writes the marker and its reason, and on success
  clears them, **inside** the `TaskRunTracker` block, so the column is committed
  before `task_run_failed` / `task_run_completed` is broadcast. A client that refetches
  the project on that event reads the new state, not the previous one. This holds for
  every failure kind: a refusal, a timeout and a final internal error each write the
  marker inside the block (the last two with a blank reason, which clears an earlier
  refusal's), so a refetch cannot show an earlier refusal as this failure's reason.
  The timeout path's `cpm_error`, broadcast after its dead-letter row commits, also
  refetches the project.
- The web Schedule chip reads the server fact, and falls back to the live WebSocket
  `cpmError` while the refetch is in flight. A live success on the **same project**,
  newer than that project's last fetch, overrides a stale server marker; a success on
  another project never does.

## Consequences

- MCP and agents read the same fact the web does, from the project detail.
- The `#5186` test that asserted a Viewer cannot see the engine message now asserts
  the opposite, deliberately.
- A per-project refusal names only that project's tasks. The single-project pass feeds
  the engine only edges whose two ends are both among this project's tasks
  (`_run_schedule` keeps a dependency only when its predecessor and successor are in
  `included_ids`), and a project with any accepted cross-project edge escalates to the
  program pass before the engine runs (ADR-0120 D3). So a per-project message cannot
  carry another project's task id; the cross-project case exists only on the program
  pass, where the own-tasks-only rule above applies.
