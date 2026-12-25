# ADR-1697: One task-filter vocabulary, answered by the server

- **Status:** Accepted
- **Date:** 2026-12-24
- **Issues:** #2443, #2444, #5200
- **Amends:** ADR-0620 decision 1 and ADR-0624 (per-view filter models)
- **Relates to:** ADR-0199 (Board facet bar), ADR-0631 (the Schedule dims, never hides),
  ADR-0124 (blocker privacy), ADR-1522 (agent capability scope)

## Context

The Grid, Board and Schedule each had their own filter model, URL keys and client-side
predicates, so a filter died on a view switch and the same word could mean two things.
ADR-0620 shared the label control but deliberately kept the per-view models, partly to
protect `?owner=` and `?status=` links. The API accepted a different, smaller set, and an
agent could not ask for overdue or blocked work at all.

## Decision

### 1. Nine canonical keys, one definition

`q`, `owner`, `status`, `label`, `due`, `sprint`, `epic`, `critical`, `blocked`. They are
the URL keys on every view, the query parameters of `GET /tasks/`, and the arguments of the
MCP `list_tasks` tool. Each has one implementation, in
`packages/api/src/trueppm_api/apps/projects/task_filters.py`. Values OR within a key; keys
AND together.

| Key | Accepts | Matches |
|---|---|---|
| `q` | text, at most 200 characters | every term in the task name, split as `search` splits; a term that is a task reference (`T-10`, `PLAT-T-10`) also matches that task |
| `owner` | `me`, resource UUID, user id; several | an assignment held by any of them |
| `status` | `TaskStatus` values; several | status in the set |
| `label` | label UUIDs; several | any live label in the set |
| `due` | `overdue` | `early_finish` before the project's today, and not `COMPLETE` |
| `sprint` | sprint UUID or `none` | that sprint, or no sprint |
| `epic` | task UUID | `parent_epic` |
| `critical` | `1`, `true` | `is_critical` is true |
| `blocked` | `1`, `true` | `is_blocked`, or flagged blocked by a person |

`search`, `labels`, `mine` and `is_critical` keep working. `is_critical=false` is the one
question the canonical keys do not ask.

### 2. The server answers which rows match

`GET /tasks/?project=…&ids_only=1&<keys>` returns `{count, ids}`, unpaginated. All three
views use it, and none evaluates a predicate itself. The Schedule still loads the whole
project from `GET /schedule-tasks/`, which takes no filter keys: WBS numbers come from
sibling position, so a filtered row set would draw a wrong plan. The Grid and Board hide
rows outside the set. The Schedule dims them, under ADR-0631.

It is a parameter on the list rather than a new route so that the same view code, scoping
and filters produce both answers. The cost is that the 200 response is a union in the
schema.

### 3. Malformed is refused, unknown matches nothing

A value a key cannot take is a `400` keyed by the parameter, with
`code: invalid_filter_value`. An ignored filter returns rows that read as an answer. The web
app is lenient with a pasted link instead: it drops the value and says so once. An id that
does not exist and one the caller cannot see both match nothing, so the answer does not
tell them apart.

The API has no `unapplied_filters`. It has no view, so it applies every key it is given.
"Not applied here" is a property of a view and lives in the web app's capability table.

### 4. A filter may not reveal what a row withholds

Keys compose on the membership-scoped queryset, so none can add a row. Three facts are
withheld on the row and could be read back one query at a time:

- **Which account a resource is linked to** is readable by workspace Admins only. Another
  person's user id in `owner` is therefore a `403` for everyone else. Members use the
  resource UUID, the id a task row already carries.
- **An agent without Resources read** gets a `403` for any `owner` but `me`.
- **An agent without Dependencies read** gets a `403` for `blocked`.

`blocked` reads whether a reason exists, never its text. The flag is the shared triage
signal of ADR-0124; the words stay private.

### 5. Overdue is one predicate

`scheduling.services.overdue_q` is used by the filter, the project overview's late count and
the program drift counts. The aggregates add a leaf-only population, because a phase's
finish is its child's. The filter judges each row, so a phase or subtask that is late is
returned as late; `is_cpm_rollup=false&is_subtask=false` gives the overview's set.

### 6. The Schedule dims by the same answer

Shell v2's Schedule mounts the same control and passes `ids` to `classifyScheduleRows`.
Rows, dates and dependency arrows stay. Bars outside the set are painted at 42%, and a
critical bar's outline stays at full strength. Outline names step down to the secondary ink
instead of 42% opacity, which would leave them near 2:1 against the 4.5:1 they need. Every
dimmed row carries `aria-description="doesn't match filter"`. A match has a leading accent,
so contrast is never the only sign, and a phase that does not match says how many of its
tasks do. When nothing matches, nothing dims, and the page says so.

Two switches belong to this view and are not carried. **Milestones only** (`ms=1`) removes
other rows. **Only matching rows** removes the dimmed ones; it is off on every visit and has
no URL key, because hiding a predecessor hides the reason for a date.

The filter is the one flexible zone in the measured toolbar. Its chips fold to "+N more"
before the ladder gives up a control.

### 7. The v1 Schedule controls, one by one

| v1 control | URL key | Shell v2 |
|---|---|---|
| Critical path | `crit` | the shared `critical` key; `crit=1` is read as `critical=1` and rewritten |
| Milestones | `ms` | **Milestones only**, in this view's part of the Filter panel |
| CP only (arrows and rows on the critical path) | `cp` | removed on purpose; `critical` with **Only matching rows** is the nearest view |
| Focus mode | `focus` | removed on purpose |
| Show N changes | none | kept, as the re-forecast panel's own control |
| Dependency lines, baseline bars | none | display toggles, in More and the toolbar |
| Name placement, progress pills, sprint bands | none | removed on purpose |

Shell v2 ignores `cp` and `focus` in an old link. It has no switch to undo them, so
honoring them would narrow the page for good. **N no committed start**, in the item list's
footer, is a v2 control with no shared key.

The shell v1 Schedule is unchanged. It keeps its own toggles, applies none of the shared
keys, and leaves them in the URL.

## Alternatives considered

- **Client predicates over loaded rows.** Rejected: the client's "today" is the browser's,
  it cannot see every blocked flag, and the definitions had already drifted.
- **Filter the Schedule bootstrap.** Rejected: a partial set renders wrong WBS numbers.
- **`owner` by user id only.** Rejected: rows carry no user id, contractors and crews have
  no account, and the link is Admin-only.

## Consequences

- A filter costs one extra request per view, and results are as fresh as the last refetch.
- `sprint=<not a uuid>` answers `invalid_filter_value` instead of `invalid_uuid`.
- A deleted label no longer matches through `labels`.
- Adding a key means one function in `SHARED_FILTERS`, one schema parameter and one refusal
  case; a test fails if any is missing.
