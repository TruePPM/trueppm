# ADR-1550: A bare `Task.assignee` is a full-time capacity estimate on every capacity surface

## Status

Accepted (2026-12-06, #3605, implemented with #4936).

## Context

A task says who works on it in two ways. `Task.assignee` is one nullable user with no
units; it drives the "own tasks" RBAC restriction and is what every quick-assign path
writes (PATCH `/tasks/`, retro promotion, the importers). `TaskResource` is the
through table with fractional `units`, and the bridge from it to a person is
`Resource.user`. Capacity was computed from `TaskResource` only, so a task assigned the
simple way, with no `TaskResource` row, added zero load everywhere, and no surface said
so (#3605, raised by a simulated persona panel and verified in code).

#3047 and #3059 already changed three reads: the assignment warning, the task
overallocation flag and the attention feed count such a task as a full-time estimate
and say when a figure includes one. The utilization engine behind the heat map, the
Team summary, the Overview utilization card, the weekly over-allocation digest,
`/me/people-load/` and the schedule what-if did not (#4936), so one person could read
over capacity on the task and normal on the heat map.

#3605 asked for a recorded choice between three options: disclose the gap, materialize
a default `TaskResource` row when `assignee` is set, or derive one field from the other.

## Decision

1. **Estimate at read time, and disclose it.** An open task (`Task.committed` minus
   COMPLETE) whose assignee holds no `TaskResource` row on it, active or not, loads
   the assignee at `DEFAULT_MAX_UNITS` (`1.0`) over the task's span. The load lands on
   the first live resource linked to the assignee by `(name, pk)`. A retained row on a
   deactivated resource of the assignee suppresses the estimate (#3572).
2. **One rule everywhere.** The utilization engine (`projects.utilization`) applies it,
   so every surface built on the engine and the three #3059 reads agree about the same
   person. Undated tasks are left out of the engine's per-day figures, the same as
   undated tracked rows; the write-time warning and the attention feed keep folding
   them in as an every-day baseline, as before.
3. **Every estimated figure is marked.** `includes_estimate` on a utilization day,
   resource row, people-load cell and person; `util_includes_estimate` per week on a
   heat-map row; `assignee_load_includes_estimate` on a task (#3059); a sentence in the
   attention item and the digest line.
4. **The remaining zero is counted.** An assignee with no live linked resource has no
   capacity to load. `GET /projects/{id}/utilization/` counts those tasks in
   `unlinked_assignee_task_count`, next to `estimated_task_count`.

## Alternatives Considered

- **Materialize a `TaskResource` row when `assignee` is set.** Changes stored data on
  every upgrade, needs a data migration and a rule for when the row is later removed,
  and makes a quick-assign write a capacity commitment the user did not set. Rejected.
- **Derive one field from the other and deprecate a write path.** A model change that
  breaks the "own tasks" RBAC rule and every importer that writes `assignee`. Out of
  proportion to the gap. Rejected.
- **Disclose only, with no estimate.** Leaves the numbers wrong where #3059 already made
  three reads right, so surfaces would disagree. Rejected.

## Consequences

- Heat-map, summary, Overview and digest figures rise on upgrade for a project with
  assignee-only work. The figures are marked as estimates wherever they are served.
- The web client does not yet render the new estimate flags or
  `unlinked_assignee_task_count` on the heat map; the API carries them so it can.
- `/sprints/{id}/capacity/` keeps reading `TaskResource` only: it is sprint-scoped and
  named separately (ADR-1314 amendment, #4777).
- Cost: one correlated `EXISTS` on the engine's existing task query, and two queries
  to resolve the linked resources when any bare task is in the window, independent of
  the number of tasks.
