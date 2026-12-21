# ADR-1686: Publish where an effective capacity came from, and the denominator behind a load verdict

## Status

Accepted (2026-12-21), #3592. Extends the capacity resolution of #3574. Extended next by #5113.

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

It names the stored fact that set the number, not a rule or a priority. Under the API
stability policy a new value on an open enum is Additive, so #5113 adds a value (for
example `member_availability`) and no field.

**3. One field name.** `max_units_source` sits beside `max_units`. Where the units field
has a prefix the source takes the same one: `effective_max_units_source` on the roster,
`assignee_max_units_source` on a task.

**4. A per-person verdict ships its arithmetic, at the grain of the verdict.**

| Read | Verdict | Published beside it |
|---|---|---|
| `projects/{id}/utilization/` | `days[].load_pct` | `days[].hours`, `days[].capacity_hours` |
| `projects/{id}/resources/heatmap/` | `util[]` | `util_hours[]`, `util_capacity_hours[]` |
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

**6. Cross-project reads.** `programs/{id}/resource-contention/` publishes `max_units`,
so it publishes `resource_default`. `me/people-load/`, the schedule what-if and
`allocations/check/` do not publish a `max_units`. Their denominator is stated in
`definitions` or as `ceiling_pct`, and it is the one #5113 changes, so they are left to it.

**7. MCP: the existing tools, no new one.** `get_resource_allocation`,
`get_resource_contention` and `get_resource_utilization` return the source, and the last
one the hours and capacity hours of each over-allocated day.

## Alternatives considered

| Option | For | Against |
|---|---|---|
| A nested `capacity: {units, source, hours}` object | One key, room to grow | Duplicates `max_units`, which cannot be removed without a deprecation window |
| A boolean `is_override` | Smallest | Cannot take a third source |
| Publish only `units_override` beside `max_units` | No new vocabulary | Every client re-derives the fallback, which is the #1582 and #3574 defect |
| The task's capacity as a SQL annotation | Same place as the flag | Every row of the hottest list pays two more subqueries to explain the few that are over |
| An MCP roster tool | Reaches a person with no assignment | `project-resources/` is not readable by agent tokens; opening it is a trust-boundary change that needs its own threat model |

## Consequences

- A client can say which of two different problems it is looking at, and check the division.
- A zero-capacity day or week is now visible as such. `load_pct` still reads 0 there, as before.
- A test fails when a response schema publishes a `*max_units` with no `*_source`.
- An MCP client cannot ask about a rostered person who has no assignment in the window.
  The tool description says so.
- The task read costs two more queries per project, only when the page holds a flagged row.

## Implementation notes

- Affected packages: api, mcp, web (types only). Migration: no. API changes: additive.
- OSS: one project's capacity, explained to the team that runs it.

### AI review

1. API-first / MCP-reachable: PASS, with the limit above. 2. Provenance: PASS, this is
the change. 3. Write safety: n/a, no mutation. 4. Decision memory: n/a, no decision is
recorded. 5. AI boundary: PASS, single-project and descriptive; no recommendation.

### Durable Execution

1. Broker-down behavior: N/A, read-only. 2. Drain task: N/A. 3. Orphan window: N/A.
4. Service layer: `resources/capacity.py` (`resolve_capacity`, `project_capacities`,
   `resource_capacity`, `project_user_capacities`).
