# ADR-1756: Compare two baselines, draw a non-active one, and show phases on a status share

## Status

Accepted (2026-12-29)

## Context

P3M layer: Programs and Projects. Issues: #5609 (split from #101) and #5610 (split from #147).

**#5609.** A project can hold many baselines, but every comparison reads the active one.
`GET .../baselines/{id}/variance/` (ADR-1485 D3) compares one baseline with the live plan, and the
Gantt ghost bars (#3821) come from `useActiveBaselineDates`. Nobody can ask what changed between v1
and v2, or look at v1 on the Gantt, without activating v1. Activation changes what health is
measured against (ADR-1464), and a committed plan refuses it (ADR-1477).

**#5610.** A status-update share link and the update's PDF show forecast figures and milestones, but
no picture of the plan. Both are drawn from the update's sealed snapshot, which holds no phases. The
share page is an anonymous read surface.

Decided by the maintainer before this ADR:

- The phase section is opt-in per share link ("Show phases", default off).
- Each phase bar also shows the active baseline's span and the signed slip in working days, frozen
  with the update, behind the same opt-in.
- The comparison gets a read-only MCP tool. Its response names both baselines and the calendar.
- Re-baseline reasons inside the comparison are a separate issue (#5624).

A simulated persona panel (modeled, not user research) raised the constraints on naming the drawn
baseline, on the API contract, and on telling an absent phase section from an empty one.

## Decision

### Part A: phases on the status share and PDF (#5610)

**A1. What a phase is here.** A root-level WBS row of `Task.committed` that is not a subtask and has
at least one committed structural child: root `wbs_path`, `is_subtask=False`, and
`task_has_committed_child_expr()`. Two nearby definitions are wrong on an anonymous surface:

- `PhaseViewSet` and the MCP tool `list_phases` return every root row, childless ones included. A
  root row with no children is a work item, so its name is a task name.
- `task_is_phase_expr()` counts BACKLOG, EPIC and recurring children. A task whose only children
  are of those kinds is still a leaf to the CPM.

Nested summary rows (level 2 and below) are not included. Root rows left out are not counted or
mentioned in the public payload.

**A2. Capture.** `build_snapshot` gains two keys, and `SNAPSHOT_SCHEMA_VERSION` becomes 2:

```
"phases": [{
  "task_id", "short_id", "name",
  "cpm_start", "cpm_finish", "cpm_finish_at_day_start",
  "baseline_start", "baseline_finish", "baseline_finish_at_day_start",
  "variance_days",      # signed working days, positive = later than the baseline; null = not comparable
  "variance_reason"     # null | "no_baseline" | "not_in_baseline" | "no_cpm_finish"
}],
"phases_truncated": bool
```

- Field names follow the snapshot's milestone rows, so one document has one vocabulary.
- `cpm_start` is `scheduled_start or early_start`, the span start the baseline capture froze
  (ADR-0752). Rows are in outline order (`wbs_order()`; a bare `order_by("wbs_path")` puts 10 before 2).
- `SNAPSHOT_MAX_PHASES = 50`, the milestone cap.
- The baseline is the active one with `has_cpm_dates=True`, the same filter `_milestones` uses.
- Both finish edges go through the summary readings (`live_summaries_at_day_start`,
  `baseline_summaries_at_day_start`) and the variance read's `finish_delta`, which counts
  working days. The milestone rows use `lazy_finish_shift_days`, which counts calendar days, so
  the two `variance_days` have different units. A phase that ends on a
  start-of-day milestone must not report a slip the milestone does not have (#5442). A test asserts
  that a phase's `variance_days` equals `finish_delta_working_days` from the variance read.
  *Note (2026-12-30, #5626):* the calendar-day statement about milestone rows above no longer
  holds. From 0.5, milestone rows and the headline slip will be counted in working days, the same
  unit as phases, and the snapshot records it in `slip_unit`. A snapshot without that key was
  posted with calendar days for those two figures and is labeled so.
- `variance_reason` is `not_in_baseline` when the baseline has no row for the phase or a row
  without a finish.
- Every post captures phases, whatever any link will show. The snapshot is taken once and links are
  made later.

`live_diff` does not compare phases. `current_values` does not build them.

**A3. The seal.** The digest covers the whole snapshot, so phases are inside it with no change to
`record_sha256`. Stored rows are never re-digested or back-filled. A snapshot without the `phases`
key stays valid and means "taken before phases were captured". Readers test for the **key**, not
the version number.

**A4. The opt-in.** `ShareLink.show_phases = BooleanField(default=False, db_default=False)`. The
database default lets a pod on the previous image keep inserting links during a rolling upgrade.
The create serializer accepts `show_phases` (default false) and normalizes it to false on every
other `content_kind`, as it does for `show_risks`. `mint_share_link` takes it as a keyword defaulting
to false, so the seed importer and the demo command publish nothing new. There is no update route
for a link: turning phases on means making a new link.

**A5. The public payload.** Built from an explicit key list, like `_public_forecast` (#5304):

| Situation | `show_phases` | `phases` |
|---|---|---|
| The link did not opt in | `false` | `null` |
| Opted in, the update predates capture | `true` | `{"state": "not_captured", "truncated": false, "items": []}` |
| Opted in, the plan had no phases | `true` | `{"state": "captured", "truncated": false, "items": []}` |
| Opted in, phases exist | `true` | `{"state": "captured", "truncated": bool, "items": [...]}` |

An item is closed and typed: `name`, `cpm_start`, `cpm_finish`, `baseline_start`,
`baseline_finish`, `variance_days`, `variance_reason`. It carries no id, no short id, no
`*_at_day_start`, no task count, no percent, no owner and no cost. The baseline's **name** is not
published: it is free text written for the team. The page calls the baseline "the commitment", as it
already does. OpenAPI declares `PublicStatusUpdatePhases` and `PublicStatusUpdatePhase` with enums for
`state` and `variance_reason`, and help text for the sign and unit.

**A6. The PDF.** The PDF is a member's download and has no share link, so the opt-in is a request
parameter: `GET .../status-updates/{id}/pdf/?phases=true`, default false, anything but
`true`/`false` a 400. The printed-facts flag joins the PDF cache key and `LAYOUT_VERSION` becomes 2.
With the flag off the page is drawn exactly as today. The header's project-summary export
(`/summary/pdf/`) does not take the parameter and prints no phases.

**A7. Agents.** `snapshot.phases[]` is a Schedule-area read. Its baseline fields (`baseline_start`,
`baseline_finish`, `baseline_finish_at_day_start`, `variance_days`, `variance_reason`) join
`_STATUS_BASELINE_STRIPS` through a `STATUS_PHASE_BASELINE_FIELDS` tuple in `agent_scope.py`, so an
agent with `baselines=none` does not read them. Minting a link still refuses every API token.

### Part B: comparing baselines (#5609)

**B1. Endpoint.** `GET /api/v1/projects/{project_pk}/baselines/{baseline_pk}/compare/{to_baseline_pk}/`

- `baseline_pk` is the reference ("from") and `to_baseline_pk` the other side ("to").
- It is a sibling of the variance read, not a parameter on it. The variance read's fields are named
  `current_*`, it runs a CPM pass for `cause`, and it carries the `cpm_on_read` throttle. None of
  that applies to two frozen snapshots.
- Permissions mirror `BaselineVarianceView`: `IsAuthenticated`, `IsProjectMember`,
  `IsProjectNotArchived`, `McpScope.PATH`, `agent_area = "baselines"`. Both baselines are looked up
  **within the project** and not deleted.
- No CPM pass, so no `mcp_compute_heavy` and the default user throttle.
- Marked experimental with `EXPERIMENTAL_EXTENSIONS`, like the variance read.

**B2. Response.**

```
{ "count", "next", "previous",
  "results": [{
    "task_id", "task_qualified_id", "task_name", "is_milestone", "is_summary",
    "presence": "both" | "only_in_from" | "only_in_to",
    "from_start", "from_finish", "to_start", "to_finish",
    "start_delta_working_days", "finish_delta_working_days" }],
  "from_baseline": { "id", "name", "created_at", "is_active", "has_cpm_dates",
                     "calendar_matches_capture" },
  "to_baseline":   { ...same },
  "calendar": { "calendars": [{ "id", "name" }], "working_days" },
  "min_days", "only_in_from", "only_in_to",
  "summary": { "tasks_compared", "tasks_moved", "tasks_finishing_later",
               "tasks_finishing_earlier", "finish_slip_working_days_total", "top_slip",
               "project_finish": { "from_finish", "to_finish", "delta_working_days" } },
  "definitions": { ... }, "as_of" }
```

The OpenAPI description states each of these:

- **Sign.** Signed working days, positive when the date is later in `to` than in `from`. Swapping
  the two ids negates every delta.
- **Calendar.** Both sides are counted on the project's composed calendar **as it is now**, the
  calendar the variance read uses. A baseline froze its week mask and calendar id (ADR-0845) but not
  its holidays, so no complete captured calendar exists to count on. A later calendar edit can
  therefore change a delta between two snapshots whose dates are fixed. `calendar_matches_capture`
  compares the captured id and week mask with the project's own calendar row, the one capture
  records: false when either differs, null when none was recorded. It cannot see an edited holiday or
  a changed calendar layer, and the help text says so. `calendars: []` means the Monday to
  Friday default.
- **Scope of the summary.** Every row, on every page. Summary tasks are left out of the counts, so
  one slip is counted once. `finish_slip_working_days_total` adds only the tasks that finish later.
- **Moved.** Start or finish moved by at least `max(min_days, 1)` working days. `min_days`
  (default 1) filters `presence: "both"` rows only. `0` lists every shared task.
- **One-sided tasks.** Listed whatever `min_days` is, with the missing side's dates and both deltas
  null, and never counted as moved. `only_in_from` and `only_in_to` hold their totals.
- **Ordering.** Fixed: largest finish slip first, pulled-in tasks after unmoved ones, then rows
  with no comparable finish; ties by start delta, name and id. 50 rows a page.
- **Errors.** `400` when both ids are the same baseline (`code: "same_baseline"`) or `min_days` is
  not a whole number of 0 or more. `403` for a non-member or an agent without Baselines read. `404`
  for a project, baseline or page that does not exist, including a deleted baseline and one that
  belongs to another project; the body does not say which.

**B3. What a snapshot cannot say.** `BaselineTask` stores dates and a name, not the hierarchy or the
links.

- `task_name` is the name frozen in `to`, else in `from`.
- `is_summary` and `is_milestone` are read from the task row today, a soft-deleted row included. A
  purged task reads as a leaf, and as a milestone when its frozen `duration` is 0. A task that became
  a summary after both captures is therefore left out of the counts. `is_summary` is on the row so a
  reader can reconcile the totals.
- There is no `cause`. The links that drove either set of dates were not captured, and inventing a
  cause from today's links would be wrong. The endpoint and tool descriptions say this and point to
  `list_baseline_decisions` for why the plan was re-baselined.

**B4. Implementation.** A new `baseline_comparison.py` reuses the delta, memoized count and
baseline-finish helpers of `baseline_variance.py`, renamed without the leading underscore rather than
copied. Working time stays in `trueppm_scheduler`. Summary finishes on both sides go through
`baselines_summaries_at_day_start([from, to])`. The query count is constant in the number of tasks,
and a test pins it. The definitions are new `METRIC_DEFINITIONS` keys (ADR-1314), so the
metric-vocabulary page gains the same sentences.

**B5. MCP.** `get_baseline_comparison(project_id, from_baseline_id, to_baseline_id, min_days=1,
page=1)`, read-only, returned as the server sends it, with the page links replaced by `page` and
`truncated` as in `get_baseline_variance`.

**B6. Drawing a non-active baseline.** This is a view choice and writes nothing on the server. The
Schedule reads `?baseline=<id>` from its URL. Without the parameter the active baseline is drawn, as
today. Health, the commitment, the task drawer and the variance chips keep reading the active
baseline.

The choice lives in the URL and not in `localStorage`. It survives a reload and can be sent to a
colleague, and it ends when the person leaves the Schedule. A stored choice would come back weeks
later and be read as the commitment, and on a shared login it would belong to someone else (web
rule 431).

## UX specification

### Object and lens map

| Object | Scope | Edition | Lens |
|---|---|---|---|
| Baseline | project | OSS | Sarah: pick two, see what moved. Any member: draw one on the Gantt |
| Baseline comparison | ordered pair of baselines | OSS | Sarah: page. Theo: REST and MCP |
| Phase, frozen | status update | OSS | Janet and external readers: share page. Members: PDF |

### U1. Comparison page

Route `/projects/:projectId/baselines/compare?from=<id>&to=<id>`, one component in both shells,
composed from the page kit (`PageFrame`, `PageTitle`, `DataTable`, `NotComputable`). It is a page and
not a dialog: the table is long, and a comparison is something people link to. It adds no navigation
item (rule 436).

Entry points: a **Compare baselines** button in the baseline manager (Schedule, Actions,
Baselines…) and a link in Project settings, Baselines. Both appear only with two or more baselines
and open the two newest, older as `from`.

```
Compare baselines
From [Baseline 1 · Mar 3      v]  To [Baseline 2 · active · Jun 9  v]  [Swap]
+-----------------+------------------+-------------------+----------------------+
| Tasks moved     | Total finish slip| Project finish    | Added / removed      |
| 14 of 86        | 41 working days  | Sep 4 -> Sep 18   | 3 / 1                |
|                 |                  | +10 working days  |                      |
+-----------------+------------------+-------------------+----------------------+
Working days on: Standard + Site holidays. + is later in Baseline 2.
[ ] Include tasks that did not move

Task            Start: From   To      Move   Finish: From   To       Move
PLAT-T-10 Pour   Mar 9    Mar 16     +5d     Mar 20      Mar 30     +6d later
PLAT-T-31 Punch  not in Baseline 1   Jul 1   ...
[Show 50 more]                    [Show Baseline 1 on the Gantt]
```

- Both pickers are native `<select>` elements with visible labels. An option reads name, capture
  date and "active". The baseline chosen on one side is disabled on the other. **Swap** exchanges
  them. Both parameters are written in one `setSearchParams` updater (rule 310).
- Missing, unknown or equal ids fall back to the two newest baselines with `replace: true`.
- Every delta prints a sign and a word ("+6d later", "−2d earlier", "0d"), never color alone. The
  Move columns are right-aligned and tabular.
- "Include tasks that did not move" sends `min_days=0`. All figures come from the response; the page
  computes none.
- **Show N on the Gantt** links to the Schedule with `?baseline=<from id>`. It is not rendered below
  `md`, where no ghost bars are drawn.
- `calendar_matches_capture: false` on either side adds the line "The working calendar changed after
  {name} was captured, so these counts use today's calendar."

Below `md` the tiles stack two by two, the pickers stack full width at 44px, and the table becomes a
list. Each item has the task name and id, "Finish Mar 20 → Mar 30", and "+6d later". There is no
horizontal scroll.

| State | Rendering |
|---|---|
| Loading | Table skeleton at the real row height; the pickers stay usable |
| Baseline list or comparison failed | `QueryErrorState`, "Couldn't load the comparison.", Retry |
| Fewer than two baselines | Empty state: "Capture a second baseline to compare." Link to the Schedule |
| Nothing moved, none one-sided | "No task moved between these baselines." Tiles stay |
| `has_cpm_dates: false` on a side | Project-finish tile is `NotComputable`: "{name} was captured before dates were computed" |
| Baseline deleted meanwhile (404) | Refetch the list, fall back to the two newest, say so in a `role="status"` line |
| Offline | Cached result with the shell's offline marker; no result cached: the error state |

### U2. The drawn baseline on the Schedule

- **Choosing.** Each row in the baseline manager gets **Show on Gantt**, for every member. On the
  drawn row it reads **Shown on Gantt** with `aria-pressed="true"`. It closes the manager and returns
  focus to the control that opened it. It is a quiet button, placed apart from **Set active**, and it
  never triggers the activation confirm. Choosing the active baseline removes the parameter.
- **Naming it.** While a non-active baseline is drawn, a chip stays at the bottom right of the canvas:
  **Showing Baseline 1 · health uses Baseline 2**, or **· no active baseline**. Its button, "Show
  active baseline", removes the parameter; with no active baseline it reads "Hide baseline". The
  legend entry becomes **Baseline 1 (not active)** and the Display menu item **Baseline bars:
  Baseline 1**. With the active baseline drawn, chip and labels stay as they are today.
- **Choosing turns the bars on.** Picking a baseline in the manager or following the comparison
  page's link (both, including the same baseline again), or first arriving in a browser tab by a
  shared `?baseline=` URL, switches a saved "Baseline bars: off" back on. A reload or Back does
  not, so the toggle stays off once used.
- **Placement.** The chip has its own container at the bottom right of the canvas, so it never
  covers the date tiers; it truncates (full text in `title`), adds no chrome row, and the v1 floating
  legend sits above it.
- **Turning bars off** hides chip, legend entry and bars together (rule 460). The parameter stays,
  so turning them back on restores the choice.
- The Display toggle's gate changes from "has an active baseline" to "has a baseline to draw", so a
  draft whose baselines are all inactive can still draw one.
- `ScheduleView` and `CanvasScheduleTimeline` read one hook, `useDrawnBaseline`, which replaces both
  `useActiveBaselineDates` calls. Two resolvers could name one baseline and draw another.
- An unknown or deleted id draws the active baseline, removes the parameter, and shows one toast:
  "That baseline no longer exists. Showing the active baseline." While the detail loads, nothing is
  drawn and the chip reads "Loading Baseline 1…". On error it reads "Couldn't load Baseline 1" with
  Retry; it never falls back to the active bars under the other name.
- The canvas whisker labels on summary rows and milestones stay shown-day (calendar) distances, as
  they are for the active baseline. The docs say the comparison page counts working days.
- Phones draw no ghost bars, so the row action, chip and menu item are absent there.

### U3. Phases on the share page

A section **Phases** inside `SnapshotPanel`, after the commitment line and before Milestones.

```
Desktop (>= 768px)
Phases                                  solid = plan · outline = commitment
Design       [======]--                 Mar 3 – Apr 18    +5d late
Build            [===========]          Apr 21 – Jul 30   On commitment
             Mar 3, 2027                       Sep 18, 2027

Phone
Design                         +5d late
[======]--
Mar 3 – Apr 18 · commitment Mar 3 – Apr 11
```

- A `<ul>`; each `<li>` holds the name, plan dates, commitment dates and slip as text. The bar track
  is `aria-hidden`. A screen reader and a forced-colors user lose nothing.
- One date axis for all rows, from the earliest to the latest date drawn on either span, labeled at
  both ends. The live bar is filled `p1-text-2`; the commitment is a hollow `p1-text-2` outline
  behind it and taller, the halo of rule 460. Both are theme tokens, so dark mode follows the
  reader. Implementation measures both at 3:1 or more against the surface in both themes (WCAG
  1.4.11). Fill against outline carries the difference, not hue.
- Slip text is "+5d late", "−2d early" or "On commitment", with "working days" stated once in the
  caption. A null variance prints its reason: "No commitment set", "Not in the commitment", "No
  computed finish". A phase with no dates keeps its row and draws no bar.
- Names wrap; they are never truncated here. A minimum bar width of 4px keeps a one-day phase
  visible.
- `not_captured`: "This update was posted before phases were recorded." `captured` and empty: "The
  plan had no phases when this update was posted." Not opted in: no heading and no text.
  `truncated`: "Only the first 50 phases were recorded."
- No links and no new request (rule 472). Nothing in the section is focusable.

### U4. Opting in

- `ShareLinkPanel` gets a third checkbox, **Show phases**, unchecked. When checked, the panel lists
  exactly what will be published: "The page will show 4 phases with their dates and slip against the
  commitment: Design, Build, Test, Launch." The names come from that update's own snapshot. This is
  the only review step before the names are public.
- When the update has no captured phases the checkbox is replaced by "Phases were not recorded with
  this update. Post a new update to share them." With an empty list: "This update has no phases."
- The project's share-link list shows "Phases" beside a link's other reveals, if it lists them.
- Above the PDF buttons, a separate **Show phases in PDF** checkbox, also unchecked. Its
  not-recorded line ends "Post a new update to include them." It is component state only and is not
  shared with the link form.

### U5. PDF placement and row budget

The section goes between "Since the last update" and Milestones, full width: a heading line with the
key, then one 13pt line per phase with name (28% of the width, ellipsized), bar track (40%), finish
(16%) and slip (16%), then a 12pt axis line with the first and last date. The live bar is a filled
5pt bar and the commitment a 9pt outline, so it reads on a black-and-white printer. Dates and slip
are always text.

`MAX_PHASE_ROWS = 6`. Six rows cost 125pt: 22 heading, 78 rows, 12 axis, 13 for "+N more phases".
Free space was measured with `_layout` at every list's maximum and two-line footer definitions:

| Narrative | Letter | A4 |
|---|---|---|
| none | 211pt | 250pt |
| 600 characters, one paragraph | 146pt | 185pt |
| 600 characters, six paragraphs | 114pt | 152pt |

So six phases fit beside every full list except in the last Letter case, where one milestone row
gives way.

`LIST_ROWS` gains a leading phase count. The narrative is still never cut. Milestones give way first,
then decisions and risks, as today, and phases last (6 to 0), because someone asked for them on this
download. At zero rows the section is one line, "4 phases in TruePPM". The one-page tests run every
existing worst-case narrative again with 50 phases on both sizes, and assert that the flag-off bytes
are unchanged. Unknown glyphs in a name print as `?`, as elsewhere on the page.

## Threat model

Assets: phase names (confidential until opted in), phase dates and slip (confidential until opted
in), baseline names and task names in a comparison (internal, project members), the update's seal.

```
anonymous reader --[token, throttle, uniform 404]--> share view --> frozen snapshot --> allowlist
member / agent ----[session or mcp:read, project role, area]--> compare read --> two baselines
project Admin -----[session only]--> mint link (show_phases)
```

| # | STRIDE | Threat | Mitigation |
|---|---|---|---|
| T1 | I | A work item's name is published as a phase, because a childless root row or a row with only epics under it passes a looser test | A1's predicate; tests for a root leaf, a root with only BACKLOG, EPIC, recurring or subtask children, and a level-2 summary |
| T2 | I | A leaf that later gained a child carries its old, sensitive name into the snapshot for good | The mint panel lists the exact names (U4). A posted snapshot is immutable: the remedy is to rename, post a new update and share that one |
| T3 | I | Links already in inboxes start showing phases | Column default false, links have no update route, and their bound snapshots have no phases. Test: a pre-existing link's payload gains only `show_phases: false, phases: null` |
| T4 | I | Slip and baseline spans tell a vendor how much room each phase has | Default off; the checkbox text names dates and slip. Accepted once opted in |
| T5 | I | A link that hides milestone dates still bounds them, because a phase often ends on a milestone | Accepted and documented beside both settings. The flags are independent and both are the Admin's choice |
| T6 | I | A baseline's free-text name leaks to an anonymous reader | Not in the payload; a test asserts the exact key set of an item |
| T7 | I | An agent denied Baselines reads baseline dates through the snapshot | A7's strips; a test on both the list and detail reads |
| T8 | I | A PDF drawn with phases is served from cache to someone who did not ask for them | The flag is in the cache key |
| T9 | T | Phases are altered in the database after posting | Inside the digest; the share returns the uniform 404 and the PDF a 409. No re-seal and no back-fill |
| T10 | I, E | A comparison reads a baseline of a project the caller cannot see, through the second id | Both ids are resolved within the path's project; test with a foreign id on each side, for a session and a token |
| T11 | D | Large snapshots or comparisons | 50 phases; existing post throttles and 30-second share cache. The comparison is linear in tasks, paged, and runs no CPM |
| T12 | R | Who published the phases | The link row keeps creator, time and `show_phases` |

Spoofing is unchanged: no new credential or token type. Top risks, in order: T1, T2, T7. SOC 2: CC6.1
(T1, T3, T6, T7, T10), CC6.7 (T2, T4, T5), CC7.2 (T9, T12), A1.1 (T11).

Security invariants: rule 2 (share links) is touched but gains no surface, since minting still goes
through `mint_share_link` and serving through `_serve_public_share`. Rules 1, 3 and 4 are not
touched. There is no WebSocket event: neither feature changes anything another client renders.

## AI review

Verdict: **gaps found, closed in this design.**

| Check | Verdict | Change made |
|---|---|---|
| 1 API-first / MCP | PASS | Every figure on the comparison page is a server field, and an MCP tool reads it |
| 2 Provenance | GAP, closed | Two frozen snapshots have no derivation path. The response carries both baselines, the calendar, `calendar_matches_capture`, `definitions` and `as_of`, and says that no cause exists |
| 3 Write safety | PASS | No new write an agent can reach; minting a link stays session-only |
| 4 Decision memory | PASS (deliberate non-goal) | Reasons between two baselines are #5624; the tool points to `list_baseline_decisions` |
| 5 AI boundary | GAP, closed | Phase baseline fields had to join the agent strips (A7). No Enterprise counterpart is created |

## Enterprise check

Verdict: **OSS**, 0 findings. `the-oss-enterprise-line.md` puts side-by-side comparison of
**scenarios** in Enterprise. Baselines are records of what one project committed to, not alternative
futures, so comparing two of them tells you what is true. Two limits keep it there: both baselines
belong to one project, and the page offers no action that adopts either side. A status share of one
project is the existing OSS share surface. Comparing baselines across programs, and retained or signed
evidence of either, would be Enterprise.

## Alternatives considered

| Option | Why not |
|---|---|
| `?against=<baseline>` on the variance read | One schema would mean two things by `current_*`, and a cheap read would inherit a CPM pass and its throttle |
| Compare on the calendar each baseline captured | Holidays were not captured, and two sides counted on two calendars do not subtract |
| Leave one-sided tasks as counts only, like the variance read | A reader sees "3 added" and cannot find out which |
| Comparison inside the baseline manager dialog | 560px wide, and it has no URL |
| Remember the drawn baseline per user | It returns later and is taken for the commitment (rule 431) |
| `GET /tasks/?baseline=` to redraw the Schedule | It would also change the drawer and variance chips, which must keep reading the active baseline |
| All summary rows, or level 2 when there is one root | Deeper rows are closer to work items, and a level that depends on the plan's shape is hard to review before publishing |
| Always print phases in the PDF, as milestones are | A PDF leaves the workspace as easily as a link, and the maintainer asked for the opt-in |
| Back-fill phases into old snapshots | It would break or launder the seal, and the plan of that day no longer exists |

## Consequences

- A PM can answer "what did v2 change" without touching the active baseline, and an agent can too.
- A plan with everything under one root row shows a single phase bar.
- A comparison can change after a calendar edit. The response and page say when the calendar differs.
- Each stored snapshot grows by up to 50 small rows.
- The Schedule gains a second source for ghost bars. The single hook in U2 keeps name and bars in step.

## Implementation notes

- P3M layer: Programs and Projects. Repo: OSS. Packages: api, web, mcp, website docs. Not scheduler,
  mobile or Helm.
- Migration: one additive `AddField` with `db_default` on `projects_sharelink`.
- API changes: one new GET; `show_phases` on share-link create and read; `show_phases` and `phases`
  on the public status share; `?phases=` on the update PDF; two snapshot keys.
- Freeze guards: `FROZEN_MCP_TOOLS`, the role-route matrix, `api:schema-drift` and
  `test_openapi_sdk_names.py`. No new kind of public surface.

### Durable Execution

1. Broker-down behavior: N/A, no asynchronous work. Capture happens inside the post's transaction.
2. Drain task: N/A, nothing is dispatched.
3. Orphan window: N/A, no outbox row.
4. Service layer: `build_snapshot` and `mint_share_link` (existing); new `baseline_comparison.py`.
5. API response on best-effort dispatch: N/A, every response is synchronous.
6. Outbox cleanup: N/A.
7. Idempotency: both reads are safe. Posting an update and minting a link keep their current rules.
8. Dead-letter / failure handling: a failure while capturing phases rolls back the whole post, as for
   every other snapshot section.

### On Acceptance

- [x] Issues naming this ADR written before it: 0. The number was reserved for this branch.
- [ ] #5609 and #5610 re-read against the settled decision at MR time.
