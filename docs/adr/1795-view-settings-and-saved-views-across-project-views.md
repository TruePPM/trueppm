# ADR-1795: View settings in the URL, and saved views on every filtered project view

- **Status:** Accepted
- **Date:** 2027-01-01
- **Issues:** #3886, #2445
- **Amends:** ADR-0053 §2 (the Grid's mode is not in the URL)
- **Relates to:** ADR-1697 (one filter vocabulary), ADR-0204 (config schema versions),
  ADR-0199 (Board facets), ADR-0245 and ADR-0265 (external share links)

## Context

Layer: Programs and Projects, one project, OSS.

!4054 put the Schedule's, Board's and risk register's settings in the URL. The Grid's mode
and grouping, and the settings of the Sprints, Product backlog and Team pages, stayed in
component state or browser storage, so a copied address opened something else.

Saved views exist only on the Board: a name and a `config` JSON on `BoardSavedView`. The
shell v2 Board, the default since ADR-1774, never got the control, so by default no view
offers one and a `?view=` link does nothing. ADR-1697 has since given the Grid, Board and
Schedule one filter shape, which is what a shared saved view needs to store.

**Evidence.** #2445 comes from a simulated persona audit. The tracker holds no report from a
real user about saved views. A short simulated pass over the open choices raised two things
this design answers: a shared view must say what it is not applying, and "mine" must mean
the reader. Neither is user feedback. What would prove the design wrong: readers who open a
Grid view on the Schedule and expect to be taken to the Grid.

## Decision

### 1. Settings that change what is on screen live in the URL

- A value in a link applies to that visit, outranks the reader's remembered choice, and is
  never saved over it.
- A remembered choice is written to the URL, so a copied address says what its sender sees.
- A setting nobody has chosen stays out, so an untouched address is clean.
- A choice remembered for one sprint or project goes with it. When the active sprint changes
  while the Sprints page is open, filter keys that equal the old sprint's remembered filter
  leave the URL and the new sprint's own filter applies. A filter that came from a link and
  differs from the remembered one stays.
- A value never leaves the reader without its control. The My Teams lens needs two active
  sprints, and sprint grouping needs agile features; otherwise the link opens the default.
  A filter that a link brings to a phone keeps a way to clear it.
- Where the shared vocabulary has a key with the same meaning (`q`, `owner`, `status`,
  `label`), the other pages use that key. ADR-1697's carry rule is unchanged: only the
  Grid, Board and Schedule pass filters to each other.

This amends ADR-0053 §2 for the Grid: `?mode=` and `?group=`. A mode is still not a route.
A count's drill-down link names no mode and still opens as a flat list.

### 2. External share links take none of these settings

A share link answers an anonymous reader with a fixed set of fields that its creator chose
(assignees are hidden unless opted in). Most settings name something that set leaves out: an
owner, a label, a sprint, an estimate, a baseline. Carrying them would either disclose it or
apply a filter the reader cannot see. Doing it properly needs a new field on the share link,
set by its creator, and a threat model. That is a separate change, and #3886 stays open for
it.

### 3. One saved-view store, widened in place

`BoardSavedView` keeps its table, its routes and its permissions. `config` moves to schema
version 4, which adds:

| Key | Holds |
|---|---|
| `home_view` | `board` (default), `grid`, `schedule` or `backlog`: where it was saved |
| `filter_q`, `filter_status`, `filter_governance`, `filter_sprint`, `filter_epic` | the rest of the shared filter |
| `filter_critical`, `filter_blocked`, `filter_leaf` | shared yes/no filters |
| `filter_readiness`, `filter_unestimated` | the Product backlog's own filters |

Owners, labels and overdue already have keys (`filter_assignees`, `filter_labels`,
`filter_due`). `filter_assignees` may now hold `me`, which is the reader, not the author. A
version bump is a data change on read, so there is no migration (ADR-0204).

Every list keeps the #2395 bounds (200 entries, 128 characters), and `filter_q` the API's
200 characters. Ids are not checked for existence, as for labels today: they are criteria,
not access, and a deleted one must stay visible as a filter that is not applied. A PATCH that
leaves out a version 4 key keeps its stored value, because a 0.4 client repairs a deleted
label by sending the whole `config` it knows.

Version 4 costs an older web app something. The server returns `schema_version: 4` for every
saved view, whether or not it uses a new key, and the 0.4 app refuses a version above 3 for the
whole list. A tab still running it shows an empty saved-views menu on the Board until it is
reloaded. We accept that: nothing is lost, and a reload ends it.

A saved view does not store settings such as zoom or grouping. The classic Board keeps its
sort, WIP and SPI choices, which it already saved.

### 4. Opening a view stays where you are

The Grid, Schedule and Product backlog list every saved view of the project, their own first, each
other one tagged with its home. Opening one applies it **here**: it replaces the filters in
the URL and sets `?view=<id>`. It never navigates. What this view cannot apply is listed
under the name in the list ("Not on Grid: Priority") and said once when it opens. A shared
key that has no effect here keeps its dashed chip (ADR-1697).

A `?view=<id>` link with no filter of its own applies the view. With filters beside it, the
filters in the link win, because the sender may have changed them since.

A link's view is called deleted only after a list read since the link was opened lacks it. A
list already in the cache may be older than the view, so a missing view is looked for once
more; if that read fails, the reader gets the failed-read notice below and the link is kept.

The **redesigned Board** gets no control. Leaving saved views out of it was a deliberate
choice, recorded in the Board documentation, to be revisited only if users ask. #2445 does
not ask for it, so `?view=` still does nothing there. The **classic Board** keeps its menu and
its links, and lists only views saved on a Board, because it cannot apply the shared filter.

The control has these states. Loading says so; a failed read says so and offers Retry; an
empty list says how to make a view, and only to a reader who may save one. A `?view=` link whose
list cannot be read also says so in a notice, once, because the control may be closed. "Save as a view"
is offered when a filter is on. A refused name (names are unique in a project) stays in the
form with the server's sentence. Deleting asks first, in place, because the view is everyone's.
On a phone the list is in the filter sheet, or in its own sheet on the Product backlog. There
is no offline mode of its own: a list that cannot be fetched is the failed read above.

The new control does not rename a view or save over one. The API does both, and the classic
Board offers neither. A reader changes a view by saving a new one and deleting the old one.

### 5. Who may do what

Unchanged: every member reads; Member and above creates; the creator or a Scheduler and
above changes or deletes. The server enforces it.

### 6. My Work is left out

My Work lists one person's tasks across projects. A project's saved view is readable by that
project's members, and its label, sprint and epic ids mean nothing in another project. My
Work needs its own store, owned by the user, and its own filters. That is separate work.

## Alternatives considered

| Option | Why not |
|---|---|
| A new `SavedView` model, with the old rows copied | A migration, new routes and a second broadcast event for the same shape. A 0.4 client would not see views saved to the new routes even after a reload |
| Store the URL query string | Cannot be validated or bounded per key, and freezes key names into data |
| Opening a view goes to its home view | Loses the reader's place, and the issue asks for the opposite |
| Put a "Views" button in each toolbar | The Schedule and Board toolbars are fitted to one row; the Filter panel holds the same filters, on a phone too |
| List only the views saved on the current view | Brings back a set of saved views per view |

## Consequences

- Positive: one list of named questions per project, opened from three more views.
- Negative: the model and route keep "Board" in their names. Renaming a public route for
  that is not worth breaking a client.
- Risk: a view with many unsupported filters can look broader than its name. The list and
  the notice say so.

## Implementation notes

- Packages: api, web. OSS. No migration, Celery task, or outbox row.
- AI readiness: a saved view is readable through the API with every criterion as a named
  key, and the shared ones, except `filter_leaf`, are arguments `list_tasks` takes.

### Durable Execution

1. Broker down: N/A. No task is queued; the writes are synchronous.
2. Drain task: none.
3. Orphan window: N/A.
4. Service layer: none new; the existing viewset and serializer.
5. API response: synchronous.
6. Outbox cleanup: N/A.
7. Idempotency: unchanged; a repeated save of one name is refused by the unique constraint.
8. Failure handling: N/A. The existing `board_view_*` broadcasts stay in
   `transaction.on_commit` and carry an id only; a lost one leaves a list stale until reread.
