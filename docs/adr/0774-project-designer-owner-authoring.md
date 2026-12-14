

## Amendment (2026-12-14, #5366): the assignee follows assignment changes

Reassigning through the assignment endpoints (`/task-resources/`, and a forced
roster removal) left `Task.assignee` naming the previous person. The server now
moves it, and only when the change made it stale or filled an empty one:

- the assignee's last assignment on the task is removed or re-pointed: the newly
  assigned person on a re-point, else the first remaining assignment by
  `(resource name, resource pk)`, else nobody;
- an assignment is added to a task with no assignee: that person.

Only an active project member with a login on an active resource qualifies (the
`PATCH` rule, #5003). An assignee with no assignment behind it is left alone, and
inline `owners` authoring still never writes `Task.assignee` (section 1). Nested
`assignments` on a task list the assignee's rows first, then by the same order.
