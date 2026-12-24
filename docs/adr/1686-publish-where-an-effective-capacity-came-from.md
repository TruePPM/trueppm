# ADR-1686: Publish where an effective capacity came from, and the denominator behind a load verdict

## Status

Accepted (2026-12-21), #3592. Extends the capacity resolution of #3574. Extended by #5113 (2026-12-21): decisions 8 to 11. Decisions 9 and 11 corrected 2026-12-24, before release.

## Context

P3M layer: Programs and Projects (OSS). #3574 made every per-project capacity read
measure against one figure: the roster's `units_override` when set, else the
resource's `max_units`. The figure is right and cannot be explained:

- `max_units: "0.50"` is the same value for a person who gives this project half their
  time and for a person who works half-time. The first has time elsewhere; the second
  does not.
- `load_pct`, `util` and the over-allocation flags are published without what they were
  divided by, so a person who disputes the verdict cannot check it.
- An agent reading through MCP got the units and the verdict, and neither the source nor
  the hours.

#5113 will add a third input, the workspace member's availability baseline
(`availability_percent`, with optional effective dates). The shape chosen here has to
take it without a breaking change.

## Decision

**1. The resolution returns the source with the units.** `resources/capacity.py`
returns an `EffectiveCapacity(units, source)`. A read that emits a capacity emits
`capacity_fields()`, which is both keys. There is no helper that formats units alone.

**2. One vocabulary, `CapacitySourceEnum`, open.**

| Value | Meaning |
|---|---|
| `project_override` | The roster's `units_override` on this project. `0` is a value. |
| `resource_default` | The resource's own `max_units`. |
| `assumed_full_time` | No resource or no stored capacity; 1.0 is assumed. |
| `member_availability` | The workspace member's availability baseline, where it is lower (#5113). |

It names the stored fact that set the number, not a rule or a priority. Under the API
stability policy a new value on an open enum is Additive, so #5113 adds a value.

**3. One field name.** `max_units_source` sits beside `max_units`. Where the units field
has a prefix the source takes the same one: `effective_max_units_source` on the roster,
`assignee_max_units_source` on a task.

**4. A per-person verdict ships its arithmetic, at the grain of the verdict.**

| Read | Verdict | Published beside it |
|---|---|---|
| `projects/{id}/utilization/` | `days[].load_pct` | `days[].hours`, `days[].capacity_hours` |
| `projects/{id}/resources/heatmap/` | `util[]`, `util_overallocated[]` | `util_hours[]`, `util_capacity_hours[]` |
| `projects/{id}/resource-allocation/` | computed by the client (ADR-0031) | `max_units` |
| `projects/{id}/attention/` overallocation item | the item | `peak_units`, `peak_date`, `max_units` |
| `POST /task-resources/` warning | the warning | `peak_units`, `peak_date`, `max_units` |
| `sprints/{id}/capacity/` and the activation warning | `is_over` | `max_units` (with the existing `available_hours`) |
| Task `assignee_is_overallocated` | the flag | `assignee_max_units`, null when the flag is false |

`capacity_hours` is per day although it is constant today. A baseline with effective
dates will make capacity vary inside one window, and a row-level figure would then be
wrong for some of its days.

**5. Aggregates do not carry a source.** `resources/summary`, the Overview's
`team_utilization_pct` and `me/active-sprints` sum several people, whose sources can
differ. The per-person read each one summarizes explains it.

**6. Cross-project reads.** `programs/{id}/resource-contention/` publishes `max_units`
and its source, never `project_override`. `me/people-load/`, the schedule what-if and
`allocations/` do not publish a `max_units`. Their denominator is stated in `definitions`
or as `ceiling_pct`.

**7. MCP: the existing tools, no new one.** `get_resource_allocation`,
`get_resource_contention` and `get_resource_utilization` return the source, and the last
one the hours and capacity hours of each over-allocated day.

**8. How the three inputs combine (#5113).**

1. *Base*: `units_override` when set (`0` is a value), else `Resource.max_units`, else 1.0
   assumed. A cross-project read skips the override, because it is one project's slice.
2. *Cap*: on the days the member's baseline is in effect, capacity is
   `min(base, availability_percent / 100)`.

Every input is a share of full time, so they are compared and not multiplied: a person at
60% whose contract is recorded in both places is at 60%, not 36%. This supersedes the
workspace half of ADR-0190 Decision 4, which multiplied. On a tie the base keeps its
source, since the baseline changed nothing. A baseline of 100 is the column default and
cannot be told from "never set", so it states nothing and does not cut a `max_units`
above 1. A baseline of 0 is a value.

The baseline belongs to a `WorkspaceMembership`, so a resource with no `user` has none. A
person with a baseline and no resource is capped from the assumed 1.0.

**9. Dates make capacity a function of the day.** Bounds are inclusive and a null bound is
open. A verdict is reached per day, against that day's capacity. A weekly percentage is the
week's booked hours over its capacity hours, each day counted at its own capacity. The
allocation check reports the day of each week that is furthest over that day's ceiling, or
closest to it, with that day's `load_pct` and `ceiling_pct`; time off is spread over the
week. A single figure for a window is the lowest capacity in it, and the roster's
`effective_max_units` is today's.

Undated work could land on any day, so on its own it answers to every baseline that has not
ended, and to none that has. Where dated work falls inside a baseline, ended or not,
undated work counts beside it on those days, as it does everywhere else. The task flag
follows the same rule for the tasks the person holds.

**10. `capacity_periods` where the client computes the verdict.** Decision 2 expected no
new field. `resource-allocation` and `resource-contention` leave the check to the client
(ADR-0031), and one `max_units` for the window would flag days outside a dated baseline.
Both publish `capacity_periods`: consecutive runs of `start`, `end`, `max_units` and
`max_units_source` that cover every date. For the same reason the allocation check
publishes `ceiling_pct` per week, the capacity on the day it judged.

**11. Who may see it: Scheduler and above on the project, and the person themselves.** The
workspace shows a member's availability to its admins only: `GET /workspace/members/` gives
anyone else just their own row. A capped capacity discloses that fact (40% this month, 0%
while on leave), so it goes only to the people who staff the project. An earlier draft of
this decision said every member could already read it. That was wrong.

- Below Scheduler, a read returns the uncapped capacity, its source, and verdicts computed
  from it. It is the figure from before #5113, and nothing in the response says that a cap
  exists. `resources.capacity.BaselineAccess` carries this rule, and `CapacityLookup`
  requires one. The task flag is computed in SQL and applies the same rule there, against
  the role on each task's own project.
- A person's own baseline applies to their own figures for every role.
- Aggregates follow the same rule: on a small team, a percentage or a total gives one
  person's cap away.
- So two people can see different verdicts for the same person. That is the cost of not
  disclosing the reason, and the docs say so.
- WebSocket events and offline sync carry no capacity and no over-allocation verdict.
- An agent token has its owner's role, and also needs the Resources area; without it the
  task fields are stripped. `availability_notes` can hold a reason such as medical leave and
  is not published on any project surface, for any role.

Reads this gates: `project-resources/`, tasks, `projects/{id}/attention/`,
`projects/{id}/overview/`, `sprints/{id}/capacity/`, the sprint activation warnings,
`me/active-sprints/` and `POST projects/{id}/schedule/whatif/`. The utilization, heat map,
summary, allocation, contention, people-load and allocation-check reads already require
Scheduler.

The what-if publishes no capacity, but its `over_allocated_count`, `review_reasons` and
`commit_mode` are verdicts computed from one, and every project role can ask for it with
dates of its choosing. `compute_people_load` therefore requires a `BaselineAccess` too, and
caps a person only where the reader may see the baseline on every project in the total. The
what-if caches its verdict, so the access is part of the cache key.

The per-project engagement window (`ProjectResource.availability_percent`, #5112) is a
later input and is not combined here.

## Alternatives considered

| Option | For | Against |
|---|---|---|
| A nested `capacity: {units, source, hours}` object | One key, room to grow | Duplicates `max_units`, which cannot be removed without a deprecation window |
| A boolean `is_override` | Smallest | Cannot take a third source |
| Publish only `units_override` beside `max_units` | No new vocabulary | Every client re-derives the fallback, which is the #1582 and #3574 defect |
| The task's capacity as a SQL annotation | Same place as the flag | Every row of the hottest list pays two more subqueries to explain the few that are over |
| Multiply the baseline into the base (ADR-0190) | Reads "80% of a half-time person" | Counts one part-time contract twice, which is the common way both get filled in |
| Show the cap to every project role | One verdict for everyone | Tells a Viewer that a colleague is on leave, which the workspace withholds from them |
| Hide the source and keep the capped number | Smaller change | The number is the disclosure: 40% beside a full-time roster entry |
| Clip the window to one figure and drop `capacity_periods` | No new field | A baseline that starts in July flags work done in June |
| An MCP roster tool | Reaches a person with no assignment | `project-resources/` is not readable by agent tokens; opening it is a trust-boundary change that needs its own threat model |

## Consequences

- A client can say which of two different problems it is looking at, and check the division.
- Work booked on a day or in a week with no capacity is over-allocated. There is no
  percentage to give: `load_pct` and `util` still read 0 (null on `me/people-load/`), and
  `overallocated` and `util_overallocated` carry the verdict.
- A test fails when a response schema publishes a `*max_units` with no `*_source`.
- An MCP client cannot ask about a rostered person who has no assignment in the window.
  The tool description says so.
- The task read costs two more queries per project, only when the page holds a flagged row.

## Implementation notes

- Affected packages: api, mcp, web. Migration: no. API changes: additive.
- OSS: one project's capacity, explained to the team that runs it.

### AI review

1. API-first / MCP-reachable: PASS, with the limit above. 2. Provenance: PASS, this is
the change. 3. Write safety: n/a, no mutation. 4. Decision memory: n/a, no decision is
recorded. 5. AI boundary: PASS, single-project and descriptive; no recommendation.

### Durable Execution

1. Broker-down behavior: N/A, read-only. 2. Drain task: N/A. 3. Orphan window: N/A.
4. Service layer: `resources/capacity.py` (`resolve_capacity`, `CapacityProfile`,
   `CapacityLookup`, `BaselineAccess`, `baseline_access`, `own_capacity`,
   `project_user_capacities`).
