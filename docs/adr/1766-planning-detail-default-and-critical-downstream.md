# ADR-1766: Planning detail folds for contributors, and the board counts critical work downstream

## Status
Accepted

## Context

Role adaptation was applied to actions and not to surfaces (#2863). A Team Member who
came to correct one estimate met the governance and delivery-mode taxonomy, dependency
links and baselines that a Project Manager works in. The same question, "is this
planning detail for this reader", decides who sees the board's critical-downstream
badge (#610).

ADR-0773 §(d) requires that a client read the server's answer and not compare role
ordinals.

## Decision

### 1. `Project.shows_planning_detail`

One predicate, `role_shows_planning_detail` (Scheduler and above), emitted on the project
payload. It is a **display default**. Below the floor, clients fold planning detail behind
a disclosure; they never remove it and never add a gate. A Member keeps every write the
server grants. An unknown answer folds nothing.

What counts as planning detail: the classification taxonomy on the create form, and the
Dependencies and Baseline sections and the what-if on a task. Registered drawer sections
opt in with `planningDetail: true`, an optional field, so existing Enterprise sections are
unaffected.

### 2. `GET /projects/{id}/critical-downstream/`

The board badge reads one project-level answer: for each open critical task, how many
other open critical tasks come after it through dependency links. A second route lists
them for one task.

- **Count only, no slip figure.** #610 asked for "+4d on 3 downstream". The stored
  schedule has no fact that says how far each successor would move because of this one
  task, and which links are binding exists only during a CPM pass. A number here would be
  a prediction nothing computed. The what-if on the Schedule already answers it with a
  real pass, so the popover links there.
- **What the count claims.** Reachability over stored links, passing only through open
  critical tasks. It says those tasks come after this one on the critical path. It does
  not say each would move by the same amount: a link between two critical tasks can hold
  slack while another path binds.
- **Its own route, not a field on Task.** The task list is paged, polled and shared by
  every view. A field would repeat a whole-project graph read on every page of every
  consumer. The route costs two reads for any number of cards.
- **Summary links are honored.** A link to or from a summary stands for the leaves under
  it, as in ADR-0105, without expanding every pair.
- **Below the planning-detail floor the server refuses (403).** The badge exists only to
  feed planning detail, so the same predicate decides both. The critical flag and the
  links it is derived from stay readable where they already were.

## Consequences

- One function to change if the floor moves.
- The count follows the last recalculation, like every other CPM value on the board.
