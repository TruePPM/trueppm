# ADR-1500: The allocation booking lives on the roster row, and one function judges it

## Status

Accepted (2026-11-25), #4806. Amended 2026-12-21 (#5146): decision 9 gives agent tokens a
read. Amended 2026-12-24 (#5327, #330): decisions 10 to 12 add a roster read and judge a
task assignment. Amended 2027-01-01 (#5669): decision 8 is replaced by decisions 13 to 16,
which count bookings in People load and the hire what-if. Amended 2027-01-01 (#3463):
decisions 17 to 20 judge and save one allocation on several assignments.

2027-01-01: the "workshop mode" that #330 asked for was not built; no decision here provides it.

## Context

The Pass 3 design checks an allocation before it is saved and assumes
`ProjectResource.share_pct` per week with `Resource.max_units` as the ceiling.
`share_pct` did not exist. `ProjectResource` carried a capacity override
(`units_override`), an advisory engagement window and `availability_percent`
(ADR-0190), none of which is a booking. Load was counted only from
`TaskResource.units`.

## Decision

1. A booking is `share_pct` over an inclusive `share_start`..`share_end` window on
   `ProjectResource`. One booking per person per project. `availability_percent`
   is not reused (it defaults to 100, so every roster row would read as fully
   booked), and neither is the engagement window (`engaged_to` marks a contractor).
2. `POST /api/v1/allocations/` is the only write. `?dry_run=1` returns the same
   verdict and writes nothing. `ProjectResourceSerializer` exposes the fields
   read-only.
3. Per day, a project draws the larger of its booked share and its assigned task
   units, so tasks consume a booking instead of stacking on it. Weekly load is the
   busiest day plus time off, judged against `max_units`, over only the days of the
   week inside the proposed window. A week **breaks** when the proposal leaves it
   over the ceiling *and* higher than it is today (with this project's stored
   booking in place); only a breaking week refuses a save. Lowering a booking, or
   booking into a week already over without raising its busiest day, is never
   refused. Draft projects are not counted and archived ones are, as on
   `/me/people-load/` (ADR-1314).
4. Accept-with-reason is stored on the same row (`overage_reason`,
   `overage_week`, `overage_accepted_by`, `overage_accepted_at`). It describes the
   current booking; a save that leaves no week over, or a removal, clears it, and
   a save that breaks nothing while a week stays over keeps it. It is not a
   history log. No load figure is stored: its readers are every Resource Manager on
   the project, who need not see the projects the figure was built from.
5. A save locks the `Resource` row and recomputes under the lock.
6. Both dry run and save need Scheduler or above on the target project. Accepting
   needs no higher role. Agent (read-only MCP) tokens are refused on this route.
7. Visibility mirrors `/me/people-load/` (ADR-1314) and the ADR-0104 `capacity`
   signal. The person must be on the live roster of a live, non-draft project where
   the caller is Scheduler or above; otherwise the request gets the same `400` as
   an unknown resource. A project's load is shown as a number only where the
   caller is Scheduler or above *and* the project's `capacity` signal reaches the
   caller's role band; this includes the target project's own task units. All other
   load counts in full toward `fits`, `over` and `breaks`, but it is never
   displayed as a number: it is one unnamed `other_work` line with a null `pct`, and every figure
   it is part of (the week's `load_pct`, `peak_pct`, each resolution's
   `peak_pct`) is null with reason `withheld`, in the 200, the 409 body and the
   notification alike (see Consequences for what the verdict
   itself implies). The proposal's own share is always shown. A project that
   passes the role gate but not the signal gate still lets its Resource Manager
   book; its team's policy withholds the figures, not the booking.
8. **Superseded 2027-01-01 (#5669) by decisions 13 to 16.** Bookings count only in this check and the reads of decisions 10 and 11. People load, utilization and capacity read
   `TaskResource.units` and are unchanged, so a booking with no task behind it
   does not appear there. The `allocation.load_pct` definition says so.
9. An agent reads the verdict at `GET /api/v1/projects/{id}/allocation-check/` (#5146).
   It is a separate route, not a dry-run-only allowance on the POST: the POST saves
   unless a query parameter says otherwise, so an allowance there would make one
   parsed flag the boundary between a read scope and a write. The GET has no code
   that writes a booking and takes no `accept_overage`. Both routes authorize and
   judge through one function, so their verdicts cannot differ. An agent also needs
   the Resources area, and a project closed to agents (ADR-0678) is neither
   schedulable nor readable for it. Load on such a project is counted and withheld
   (decision 7) rather than dropped: dropping it would tell an agent a booking fits
   when a person is told it does not. The per-token compute rate limit applies, which
   slows inference by repeated checks and does not prevent it.
10. A roster is read at `GET /api/v1/projects/{id}/roster-load/` (#5327). No existing
    read covers it: `/project-resources/` has the booking and no load;
    `/projects/{id}/utilization/` and `/resource-allocation/` read task units and not
    bookings (decision 14) and see one project; `/me/people-load/` counts bookings
    (decision 13) but averages a week; the
    check answers for one proposal. Each week is measured by the function the verdict
    uses, over two load queries for the whole roster. A row reports one week, the one
    furthest over its ceiling, so its peak, ceiling and over flag cannot disagree.
    - Any member may read it, because the booking is already on the roster they read.
      Load, ceiling and over flag follow decision 7: Scheduler or above here, and the
      person on a live, non-draft roster the caller schedules. Otherwise they are null
      with reason `withheld`. ADR-0963's floor, assignment authority, is the same one.
    - When hidden load is part of any week, the peak is withheld, and the week shown is
      the first one over or else the busiest by readable load. Choosing it by full load
      would say when the hidden work peaks, which no single verdict states.
    - Agent tokens are refused. They have the check of decision 9.
11. A task assignment is judged at `GET /api/v1/projects/{id}/assignment-check/` (#330)
    by the same function. The proposal is the assigned units over the task's scheduled
    days from today on, in place of the person's stored units on that task. It takes the
    role that may assign and decision 7 whole. A person outside decision 7 is not judged
    and the answer says so, identically for an unknown id: load is not disclosed to
    whoever can name a person, even though the assignment itself is allowed. Agent tokens cannot use
    this check today: the route does not opt in to them.
12. An assignment is held against the ceiling only when the write asks for it, by sending
    `accept_overage`. `false` refuses a breaking save with the booking's 409; `true` needs
    a reason, and the week and reason go on the task's activity entry. Left out, ADR-0028
    stands: imports, inline owners and existing clients warn and save. The recorded
    overage is dropped from the activity feed below Scheduler, as the roster entry's is.
    No load figure is stored.

13. **People load and the hire what-if count bookings** (#5669), by decision 3's per-day
    rule: each project draws the larger of its booked share and its assigned task units,
    never the sum. Both sides call one function, `utilization.project_draw`. The task side
    keeps what People load already counted: the full-time estimate for a bare assignee
    (ADR-1552) and completed tasks. Scope is unchanged (ADR-1314): only projects where the
    reader is Scheduler or above and the `capacity` signal reaches their band are read, so
    a booking on any other project adds no row, name or number, and is not hinted at.
    The same read feeds the Overview's over-allocated count, the program overview's, and
    the two dry runs (`schedule what-if`, the link dry run), which now count bookings too.
    Below Scheduler a dry run still gives a count over this project alone; its bookings
    are already on the roster every member reads.
14. **Project utilization, team utilization and sprint capacity do not count bookings.**
    They keep task units and say so beside the figure and in their definitions. So do the
    surfaces on the same engine: the allocation timeline, program resource contention, the
    My Work `signals.utilization` figure and the weekly over-allocation digest, and the
    places that only warn or flag from task units: the board card's capacity figure and
    assignee chip, the task's over-allocated chip, the Overview's over-allocation attention
    items, the warning after an assignment is saved, and the sprint activation warnings. The reason is that these
    figures say how much *work* is assigned on a project or committed to a sprint, and
    counting a reservation would move them with no change in the work.
    *Alternative, not taken:* count the booking here as well, which would make one person
    read the same on every screen. It would raise utilization on projects whose plan did
    not change and could put a sprint over capacity with no committed task. Counting later
    is additive; removing it would not be.
15. **The week average stays, and a week the check calls over is marked.** The check
    judges a week by its busiest day (decision 3); the People grid divides the week's days
    by the days available. Both answer a real question, so the percentage does not change.
    Each cell carries `busiest_day_over`, the check's own verdict (`_week_load`) on the
    projects the reader may see. It is read over the whole week and over each booking's own
    days, on each calendar the projects that draw on the person would use, because those are
    the readings a Team tab can give. The grid's task side is a superset of the check's, so
    a week the check calls over on visible load is always marked; a week marked because of
    an estimate or a completed task may still pass the check. A week over only because of
    hidden load is not marked: the grid says how many projects it leaves out, and a mark
    would disclose the load. In the what-if's "after" grid the value is null for a week
    the hire takes work from, because the model moves work by the week and not by the day.
    *Alternatives, not taken:* showing the busiest day as the percentage (one busy Monday
    would read as a full week, and the what-if's arithmetic needs the average); changing
    the check to an average (it would let a booking through that breaks a day).
16. **Words.** "Booked" and "booking" mean the saved share on the Team tab, on both
    screens. The People page's figure is "load", made of "days counted". The wire names
    `booked_days` and `booked` keep their spelling and are defined as days of load.

### Interface for decisions 13 to 16

- **Booking mark.** A dotted line along the bottom of a cell where a booking adds load no
  task covers (`includes_booking`). It takes no width, so it fits the 13-week grid beside
  ▲ and ≈. The accessible name says "all from a booking" (`booking_only`) or "part from a
  booking".
- **Busiest-day mark.** △ before the percentage, where ▲ sits on an over-allocated cell.
  The two never appear together: ▲ already says the week is over. The cell keeps the color
  of its percentage. The accessible name says "over capacity on its busiest day".
- Each mark is explained by a sentence under the grid, shown only when a cell carries it.
- **Week panel.** The booking is the first row of its project: "Booked at 60%", its dates,
  and the days it adds. With no task it reads "no task behind it yet"; used up, "the tasks
  below use it up, so it adds nothing". A project with only a booking is listed. Under the
  figure, a △ week says why it is marked.
- **Empty, error, loading.** Unchanged states; the empty copy says "No load in this range".
- **Phone.** The same marks; the panel is the existing bottom sheet.

### Gates for decisions 13 to 16

- **enterprise-check:** OSS. One reader's own projects, no portfolio scope, no upsell.
- **ai-review:** every new fact is a server field with a definition; the web derives none.
  Read-only. People load stays closed to `mcp:read` tokens, and the definitions that agents
  do read (utilization, the allocation check) say what they count.
- **threat-model:** n/a. No reader sees load on a project they could not already read.

17. **One allocation is set on several of a person's assignments at
    `POST /api/v1/resources/{id}/assignments/units/`** (#3463), with the dry run of
    decision 2. It saves every selected row or none. *Alternative, not taken:* saving row
    by row and reporting each. The check answers for the selection, so a partial save
    would leave a load no answer described, and a raise could land without the cut that
    made room for it. One request takes at most 50 rows.
18. **The selection is judged whole.** Each raised assignment is judged over its own
    task's days by the function of decision 3, with every other selected row at its new
    units after the change and its stored units before it. Two raises that each fit alone
    are refused together; a raise covered by a cut in the same save is not. Lowered rows
    are not judged: a day the selection raises always has a raised row on it. The answer
    is one entry per project, with the verdict of the week that breaks first there.
    `resolutions` is null, because units have no dates to move. Judging one row at a time
    from the browser would miss both cases.
19. **Each breaking project needs its own reason**, sent as `accept_overages`. The reason
    goes on the activity of that project's raised tasks, where only that project's readers
    see it. This route always judges: it has no older clients to keep working, unlike
    decision 12. Rows that cannot be judged are saved and named, as there.
20. **The write needs what the single edit needs, on every project selected**: Scheduler or
    above, not archived. An id outside the caller's projects gets the same `400` as one
    that does not exist. A caller who may change none of the person's assignments gets a
    `403` before the body is read, whatever they send. Workspace Admin opens the cross-project list (ADR-0499) and grants
    no write, so the list says per row whether the caller may change it (`can_edit_units`).
    Agent tokens are refused. Each project gets one board event, naming only its own rows.

### Interface for decisions 17 to 20

- **Where.** The Assignments section of a person's Directory card, in an edit mode entered
  by **Edit allocations**. The list stays a reading list until then, and selecting a row
  moves nothing on the page.
- **Rows.** A checkbox on each row the caller may change; none on the others, with one line
  saying why. Its target is 44px on a phone or a touch screen.
- **Check.** Runs when the selection and number settle. A status line says what was found;
  a break opens the verdict panel used everywhere else (a sheet on a phone), one project at
  a time, and focus moves to the next project's name after each reason.
- **States.** Nothing selected, checking, clear, already at that allocation, not checked and
  why, over the ceiling, check failed (held, with a retry), save failed (held), saved.
- **No total, score or color** of the person's load: the figures are the verdict's own.

### Gates for decisions 17 to 20

- **enterprise-check:** OSS. One person's own assignments on projects the caller already
  staffs. No rollup across programs, no score.
- **ai-review:** the per-row permission and the per-project verdict are server fields; the
  refusal is structured; the reason is kept where the single edit keeps it. Agents keep the
  read of decision 9.
- **threat-model:** n/a. No reader or writer gains a project they could not already write.

## Consequences

- The ceiling is enforced on bookings, and on the task assignments that ask for it
  (decision 12). Any other assignment warns and saves (ADR-0028); a booking check sees
  that load afterwards.
- The first assignment of someone new to every roster the caller schedules gets no
  warning, because decision 7 keeps their load closed until they are rostered.
- Tasks with no scheduled dates are not counted, as on the heat map.
- Load the caller cannot see is never displayed as a number, and the ceiling is
  still enforced against it. It is not private from the caller: because the check
  answers fits or does not fit, that load can be inferred from repeated checks.
  This is accepted.
- A second, differently shared window on one project needs a booking table (#741).
