"""CPM forward pass: early dates, floors and pinned placements."""

from __future__ import annotations

from collections.abc import (
    Callable,
)
from datetime import (
    date,
    timedelta,
)

from trueppm_scheduler.engine.calendar_math import (
    _effective_duration_days,
    _elapsed_working_days,
    _finish_from_start,
    _is_complete,
    _next_working_day,
    _prev_working_day,
    _safe_offset,
    _start_from_finish,
)
from trueppm_scheduler.engine.digraph import (
    _DiGraph,
)
from trueppm_scheduler.engine.milestones import (
    _ONE_DAY,
    _START_ANCHORED,
    _closed_milestone_link,
    _earliest_equivalent_midnight,
    _edge_anchor,
    _edge_bound,
    _Instant,
    _link_start,
    _place_milestone,
    _reads_instant,
    _start_reading,
)
from trueppm_scheduler.models import (
    Calendar,
    Dependency,
    DependencyType,
    Task,
)

# ---------------------------------------------------------------------------
# CPM: forward and backward passes
# ---------------------------------------------------------------------------


def _forward_pass(
    task_map: dict[str, Task],
    topo_order: list[str],
    g: _DiGraph,
    project_start: date,
    calendar: Calendar,
    status_date: date | None = None,
    task_calendars: dict[str, Calendar] | None = None,
    link_instants: dict[str, _Instant] | None = None,
) -> dict[str, _Instant]:
    """Compute early_start and early_finish for every task (in-place).

    Progress-aware (ADR-0132): a completed task (``actual_finish`` set, or
    ``percent_complete >= 100``) is pinned by :func:`_pinned_placement` and removed
    from network logic (ADR-0136, #4343); an in-progress task
    contributes only its remaining duration; and when ``status_date`` (the data
    date) is given, remaining/not-started work is floored at it — future work is
    never scheduled in the past. An in-progress task's ``actual_start``, when
    recorded, is an additional early-start floor (ADR-0132 §2, #2621): work
    already underway stays where it actually started, even past the data date
    or a predecessor's constraint. With no actuals and no status date the
    result is byte-identical to a pure planning pass.

    Per-task calendars (ADR-0120 D3): when ``task_calendars`` is supplied, the task
    being computed (the successor of every incoming edge) uses its own calendar for
    *all* of its arithmetic — duration expansion **and** the working-day snap of
    every predecessor constraint, since lag lands on the successor's calendar and
    the successor *is* the node here. ``task_calendars=None`` (or any task absent
    from it) falls back to ``calendar``, making the single-calendar path identical.

    Zero-duration tasks scheduled through the network are placed as instants
    (#4079, see the module docstring). Returns ``{task_id: (instant,
    start_display)}`` for each of them (:data:`_Instant`), which the backward pass,
    float computation and Monte Carlo's completed-task constraints read to invert
    and extend the same rule. A completed task with work is absent: it is ordinary
    work to its successors. A completed milestone is present, with or without
    actuals: it stays an instant (:func:`_pinned_milestone_instant`, #4343), on the
    edge of its day its sign-off pin names when actuals are recorded (#4433,
    :func:`_live_milestone_edge`, #5017).

    ``link_instants``, when given, is filled with the instant each of those
    milestones' successors measure from (:func:`_place_milestone`'s ``link``). It
    differs from the shown instant only for a milestone held up by the project-start
    floor alone (#4225).
    """
    floors: dict[int, tuple[date, date, date | None]] = {}
    instants: dict[str, _Instant] = {}
    links: dict[str, _Instant] = {} if link_instants is None else link_instants
    # The hand-back each closed milestone read, returned unchanged (#5089).
    handed: dict[str, _Instant] = {}

    def cal_for(tid: str) -> Calendar:
        return calendar if task_calendars is None else task_calendars.get(tid, calendar)

    for node_id in topo_order:
        task = task_map[node_id]
        # The node being computed is the successor of all its incoming edges, so a
        # single calendar — its own — governs both its duration and the snap of
        # every predecessor constraint (lag is consumed on the successor's
        # calendar). With no per-task calendars this is always ``calendar``.
        cal = calendar if task_calendars is None else task_calendars.get(node_id, calendar)
        start_base, start, data_floor = _calendar_floors(cal, project_start, status_date, floors)
        # Only a milestone can sit at the end of its day (#4079, #4433);
        # reset first so an input carrying a previous run's value cannot leak.
        task.milestone_at_day_end = False
        # A leaf is never a rolled-up summary; the same leak, the same reset.
        task.summary_at_day_end = None

        # Only a data date that floors live work caps completed work (#4635, #5184).
        cap_date = status_date if data_floor is not None else None
        pinned = _pinned_placement(task, cal, start_base, cap_date)
        if pinned is not None:
            task.early_start, task.early_finish = pinned
            if task.duration.days == 0:
                # A completed milestone stays an instant (#4343, #4433). With actuals
                # recorded, the sign-off pin is authoritative (ADR-0136, #5017): its
                # edge is read from the milestone alone — the end of the recorded day
                # only when the caller's previous run showed it at the end of that
                # very day (``live_day_end_on``), the start of it otherwise. No
                # predecessor is read, completed or open, so a correction to closed
                # work, a later actual finish or a lag edit on a completed link
                # cannot move a signed-off gate's successors.
                recorded = task.actual_finish or task.actual_start
                live_start = recorded is None or _live_milestone_edge(
                    node_id, task_map, g, cal, links, cal_for, recorded
                )
                instants[node_id], links[node_id] = _pinned_milestone_instant(
                    task, cal, pinned[0], live_start, start_base
                )
                if recorded is not None and live_start:
                    # The midnight it linked from live, not the recorded day's (#4690).
                    links[node_id] = _closed_milestone_link(
                        node_id,
                        task_map,
                        g,
                        cal,
                        links,
                        cal_for,
                        recorded,
                        None if _sf_linked(node_id, g) else start_base,
                        task.live_link_on,
                        task.live_link_at_day_end,
                    )
                    if task.live_link_on is not None:
                        handed[node_id] = task.live_link_on, not task.live_link_at_day_end
                task.milestone_at_day_end = not instants[node_id][1]
            task.scheduled_start = _compute_scheduled_start(task, cal)
            continue

        sf_linked = _sf_linked(node_id, g)
        duration_days, es_constraints = _early_start_floors(
            task,
            cal,
            start,
            data_floor,
            start_base=start_base,
            sf_linked=sf_linked,
            snet_verbatim=sf_linked,
        )

        if duration_days == 0:
            # Every floor but the project start's — the list an SF-linked task gets —
            # binds the instant successors measure from; the project start only
            # bounds where the milestone is shown (#4225, see _place_milestone).
            # A data date at or before the start is not in it, nor is such an SNET
            # unless the milestone is SF-linked (#4635, _early_start_floors).
            _, hard_floors = _early_start_floors(
                task,
                cal,
                start,
                data_floor,
                start_base=start_base,
                sf_linked=True,
                snet_verbatim=sf_linked,
            )
            instant, day, links[node_id] = _place_milestone(
                node_id,
                task_map,
                g,
                cal,
                hard_floors,
                links,
                cal_for,
                None if sf_linked else start_base,
            )
            task.early_start = task.early_finish = day
            instants[node_id] = instant
            # ``start_display`` False = shown at the end of ``day`` (follows work).
            task.milestone_at_day_end = not instant[1]
            task.scheduled_start = _compute_scheduled_start(task, cal)
            continue

        pred_es, ef_constraints = _forward_edge_constraints(
            node_id, task_map, g, cal, links, cal_for
        )
        es_constraints.extend(pred_es)

        if not es_constraints:
            # An SF-linked task with no FS/SS link and no data date, SNET or actual
            # start (#4218): its finish links place it, and nothing floors the start
            # they back-solve. ``_sf_linked`` guarantees ef_constraints here.
            min_ef = max(ef_constraints)
            task.early_start = _start_from_finish(min_ef, duration_days, cal)
            task.early_finish = max(
                _finish_from_start(task.early_start, duration_days, cal), min_ef
            )
            task.scheduled_start = _compute_scheduled_start(task, cal)
            continue

        # ES = latest of all ES constraints.
        task.early_start = max(es_constraints)
        task.early_finish = _finish_from_start(task.early_start, duration_days, cal)

        # Apply EF constraints (from FF/SF dependencies).
        if ef_constraints:
            min_ef = max(ef_constraints)
            if min_ef > task.early_finish:
                task.early_finish = min_ef
                # Pull ES back to match: task must start early enough to hit EF.
                back_start = _start_from_finish(task.early_finish, duration_days, cal)
                # ES cannot go below its own constraints.
                task.early_start = max(back_start, max(es_constraints))
                # Recompute EF from the (possibly adjusted) ES.
                task.early_finish = max(
                    _finish_from_start(task.early_start, duration_days, cal),
                    min_ef,
                )

        task.scheduled_start = _compute_scheduled_start(task, cal)

    # The midnight each milestone's successors measure from, for a caller to hand
    # back as ``live_link_on`` once the milestone is signed off (#5089), and the edge
    # it is read on, handed back as ``live_link_at_day_end``: a zero-lag link into
    # another milestone passes that edge on, and the midnight does not imply it.
    # A closed milestone that read a hand-back returns it as given, not clamped:
    # the clamp is applied where it is read, so a clamp forced by an input that is
    # later reverted (a project start moved off the recorded day and back) does not
    # outlive it. Written after the loop so an input value never leaks, and only on
    # a zero-duration milestone.
    for node_id in topo_order:
        task = task_map[node_id]
        link = links.get(node_id) if task.duration.days == 0 else None
        link = handed.get(node_id, link)
        task.milestone_link_on = None if link is None else link[0]
        task.milestone_link_at_day_end = link is not None and not link[1]

    return instants


def _sf_linked(node_id: str, g: _DiGraph) -> bool:
    """Whether ``node_id`` has at least one incoming SF link (#4218, #4220).

    Such a task is not floored at the project start (see "An SF-linked task may
    start before the project start" in the module docstring): its floor is
    ``min(project start, SF placement)``, which never binds. It reads the graph the
    pass schedules — the same edge set :mod:`trueppm_scheduler.derive` explains
    from — and the Monte Carlo pass, the
    derivation and the Rust engine (``forward.rs::sf_linked``) apply the same test.
    """
    return any(g[p][node_id]["dep"].dep_type == DependencyType.SF for p in g.predecessors(node_id))


def _early_start_floors(
    task: Task,
    cal: Calendar,
    start: date,
    data_floor: date | None = None,
    *,
    start_base: date,
    sf_linked: bool = False,
    snet_verbatim: bool = False,
) -> tuple[int, list[date]]:
    """Return ``(duration_days, es_constraints)``: the duration to schedule and the ES lower bounds.

    The bounds cover the project-start / data-date floor, an in-progress task's
    ``actual_start``, and ``planned_start`` (SNET). Predecessor-driven bounds are
    added by the caller.

    An SNET at or before ``start_base`` (the project-start floor) is left out, like a
    data date there (:func:`_calendar_floors`), unless ``snet_verbatim``: raised to
    the project start it is the project-start floor, which ``start`` already carries
    and which a milestone's link instant deliberately does not take (#4225). Left in,
    it pulled that instant, and every lag measured from it, *earlier* than no SNET at
    all (#4635). ``snet_verbatim`` is the SF-linked task's case: it takes no
    project-start floor, so an SNET can only hold it later than its SF placement,
    never earlier, and the UI's "snap to project start" / "move project start" /
    "start at the earliest" commits write exactly such an SNET (the API pulls the
    project start back to it, #867). Dropping it there made each of those commits a
    no-op that ratcheted the project start earlier. ``actual_start`` is never
    dropped: a recorded fact may precede the plan.

    ``sf_linked`` (:func:`_sf_linked`) drops the project-start floor and keeps only the
    data date (``data_floor``, ``None`` when no status date is set), so the list
    may come back empty (#4218). For a task with an SF link the project-start floor
    is ``min(project start, SF placement)``, which its SF link already enforces, so
    leaving it out is that rule (#4220). Why the two floors part here: the project start
    is where the plan *nominally* opens, and an SF link is the one dependency that
    can legitimately require work before an early predecessor — MS Project moves
    such a successor ahead of the project start rather than dropping its link. The
    data date is not a planning choice: remaining work cannot be forecast into the
    past, so an SF anchor behind it means the successor is late, and it stays on
    the data date like any other unfinished work.

    Only reached for a task that is not complete: every completed task is pinned by
    :func:`_pinned_placement` before the forward pass asks for its floors (#4343).
    """
    # In-progress work contributes only what is left, laid forward from the
    # data date; not-started work uses its full estimate.
    duration_days = _effective_duration_days(task)
    es_floor = data_floor if sf_linked else start
    es_constraints: list[date] = [] if es_floor is None else [es_floor]
    if task.actual_start is not None:
        # ADR-0132 §2 / #2621: work already underway is floored at where
        # it actually started, not just at the data date or predecessor
        # constraints — actuals are truth and are never smoothed back
        # to an earlier network slot. Unsnapped, unlike planned_start:
        # a recorded actual can legitimately land on a non-working day
        # (e.g. logged over a weekend) and is not renegotiated.
        es_constraints.append(task.actual_start)

    # planned_start (SNET) is an additional ES lower-bound: the task may
    # not start before this date regardless of network logic.
    if task.planned_start is not None:
        snet = (
            _next_working_day(task.planned_start, cal)
            if snet_verbatim
            else _floor_above_start(task.planned_start, cal, start_base)
        )
        if snet is not None:
            es_constraints.append(snet)
    return duration_days, es_constraints


def _floor_above_start(floor: date, cal: Calendar, start_base: date) -> date | None:
    """An SNET ``floor`` snapped to ``cal``, or ``None`` at or before the start.

    Raised to the project-start floor ``start_base``, a bound at or before it *is* that
    floor, so it is dropped: every task that takes the project-start floor already has
    it, and the places that leave it out must not get it back through it (#4635). An
    SNET is dropped for the instant a milestone's successors measure from (#4225) and
    a completed milestone's link, and kept verbatim on an SF-linked task, where it can
    only hold the task later (:func:`_early_start_floors`). Compared after snapping.
    The data date does not use this test (:func:`_data_date_floor`, #5184). One
    definition for both passes and the Rust engine (``forward.rs::floor_above_start``).
    """
    snapped = _next_working_day(floor, cal)
    return snapped if snapped > start_base else None


def _data_date_floor(status_date: date | None, project_start: date, cal: Calendar) -> date | None:
    """The data date snapped to ``cal``, or ``None`` when it floors nothing.

    A data date floors live work when it falls *after* the project start, compared as
    calendar dates before any snapping, and then it holds every live task — an
    SF-linked one (#4218) and a milestone's link instant (#4225) included — on or
    after its next working day on the task's own calendar (#5184): remaining work
    cannot be forecast into the past. That holds when the day it snaps to is the
    project-start floor's own day too, which happens when the days between the start
    and the data date are not working days on the task's calendar. Comparing after
    snapping, as :func:`_floor_above_start` does for an SNET, dropped it there and let
    an SF-linked task start before the data date and a completed task with no actuals
    finish after it.

    A data date on or before the project start is no floor at all (#4635): the API
    passes today as the data date when none is set, so for a future-start project it
    would otherwise pull SF-linked work and milestones' link instants to before the
    plan opens. A status date on the project start is therefore the same as none,
    and so is one on the weekend before a Monday start. One definition for both
    passes, the derivation and the Rust engine (``forward.rs::data_date_floor``).
    """
    if status_date is None or status_date <= project_start:
        return None
    return _next_working_day(status_date, cal)


def _calendar_floors(
    cal: Calendar,
    project_start: date,
    status_date: date | None,
    cache: dict[int, tuple[date, date, date | None]],
) -> tuple[date, date, date | None]:
    """The project-start floor and the data-date floor for ``cal``, memoized (#1824).

    Both floors snap to the task's *own* calendar — a task can never begin on its own
    non-working day. With one project calendar every task resolves the same value the
    pre-ADR-0120 pass hoisted out of the loop, so the result is byte-identical.

    Memoized because both are identical for every task sharing a calendar, and
    re-snapping per task made the forward pass O(tasks · scan_depth): a valid calendar
    whose exceptions blanket a ~36k-day gap after the start (one working day just past
    it, so validation's reachability probe passes) turned even a few hundred tasks into
    a multi-second spin — every task repeating the same 36k-day walk. Keyed by object
    identity: Calendar holds a mutable exceptions list and isn't hashable, and the
    resolved objects are stable here.

    Returns ``(start_base, start, data_floor)`` — the project-start floor, that floor
    raised to the data date when one is set, and the data-date floor on its own
    (``None`` without a status date). A status date on or before the project start
    is ``None`` too (:func:`_data_date_floor`, #4635); otherwise it is what an
    SF-linked task, which the project start does not floor, is held at (#4218), and
    what binds a milestone's link instant (#4225) — even when it snaps to the
    project-start floor's own day (#5184).
    """
    key = id(cal)
    cached = cache.get(key)
    if cached is not None:
        return cached

    start_base = _next_working_day(project_start, cal)
    start = start_base
    data_floor: date | None = None
    if status_date is not None:
        # The data date floors all not-yet-finished work: nothing remaining can be
        # scheduled before "as of now".
        data_floor = _data_date_floor(status_date, project_start, cal)
        if data_floor is not None:
            start = data_floor
    cache[key] = (start_base, start, data_floor)
    return start_base, start, data_floor


def _compute_scheduled_start(task: Task, cal: Calendar) -> date:
    """The task's span start (ADR-0752), as distinct from ``early_start``.

    ``early_start``/``early_finish`` mean the *remaining-work window* for an
    in-progress task (ADR-0132) — what the task's own remaining duration and its
    finish-side (FS/FF) links are laid from, but not the task's span, and not what
    its start-side (SS/SF) links measure from (:func:`_link_start`, ADR-0132 §2a).
    ``scheduled_start`` is the span start, per this table:

    - Not started (``percent_complete <= 0``): ``early_start`` — the windows
      coincide, nothing has been consumed yet.
    - Complete (:func:`_is_complete`): ``early_start`` — ADR-0136 already pins
      a completed task at its full duration, so the remaining window *is* the
      span.
    - In progress, ``actual_start`` recorded: ``actual_start`` — the span
      began when work actually began, however long ago that was. The span may
      then exceed ``duration`` (a task running long); that divergence is the
      whole point of the field (ADR-0752 §2).
    - In progress, no ``actual_start``: the full duration backed off from
      ``early_finish`` (which is unaffected by this — remaining work still
      ends when the task ends), calendar-aware via :func:`_start_from_finish`.

    Must be called after ``task.early_start``/``task.early_finish`` are set
    for this task (i.e. from within :func:`_forward_pass`, after the early
    window is resolved for both the pinned and network-scheduled branches).
    """
    assert task.early_start is not None and task.early_finish is not None
    if _is_complete(task):
        return task.early_start
    pct = task.percent_complete or 0.0
    if pct <= 0:
        return task.early_start
    if task.actual_start is not None:
        return task.actual_start
    full_days = task.duration.days
    if task.zero_remaining and full_days > 0:
        # No remaining work (ADR-1474): the elapsed days end at the instant the task
        # is placed on, the close of its day when it follows work and the close of
        # the working day before it when it is held at the start of its day.
        last = (
            task.early_finish
            if task.milestone_at_day_end
            else _prev_working_day(task.early_start - timedelta(days=1), cal)
        )
        elapsed = _elapsed_working_days(full_days, pct)
        return _start_from_finish(last, elapsed, cal) if elapsed > 0 else task.early_start
    return _start_from_finish(task.early_finish, full_days, cal)


def _pinned_placement(
    task: Task, cal: Calendar, start_base: date, status_date: date | None = None
) -> tuple[date, date] | None:
    """Early window for a completed task, which is pinned out of network logic.

    A completed task (``actual_finish`` set, or ``percent_complete >= 100``) is laid
    out at its FULL duration so the bar keeps its shape (ADR-0136). Whatever actuals
    exist anchor the span; a missing endpoint is derived from full duration. Actuals
    are truth, so a pinned task leaves network logic entirely — it may even sit before
    a predecessor, surfacing out-of-sequence reality rather than smoothing it away.

    A completed task with **no** actuals at all is pinned too (#4343): its full
    duration is laid out from ``start_base`` — the project start snapped to the
    task's calendar, never the data date, because completed work is historical —
    raised to its ``planned_start`` (SNET) when one is set. Predecessors do not move
    it. That is the position the backward pass, free float, Monte Carlo and the
    derivation already assumed (they all treat a completed task as out of the
    network); placing it through the network here instead made the two halves of the
    engine disagree about the same task, inflating its predecessors' float and
    dropping them off the critical path.

    That span is capped at the data date (#4539): when ``status_date`` is set and the
    span would finish after it, the task is laid back to finish on the data date (the
    working day before it when the data date is not a working day). Work that is
    complete finished by the data date. Without the cap, recording *no* actuals could
    slip the task and its successors further than recording an ``actual_finish`` on
    the data date, the latest one the user could truthfully record. The cap only
    ever moves the task earlier, and the SNET yields to it, because a completed task
    cannot still be waiting to start. The full duration is kept (ADR-0136), so a span
    longer than the time between the project start and the data date starts before
    the project start, as one laid back from a recorded ``actual_finish`` does. The
    caller passes ``status_date`` only when it floors live work
    (:func:`_data_date_floor`): a data date on or before the project start caps
    nothing, as it floors nothing (#4635), and one after it caps even when it snaps to
    the project-start floor's own day (#5184).

    A task that records an ``actual_start`` but no ``actual_finish`` is capped the
    same way, for the same reason, except that its start stays on the
    recorded ``actual_start``: only the finish moves back, to where an
    ``actual_finish`` on the data date would put it, so the span is shorter than the
    full duration. Laying the full duration back from the cap instead would move a
    recorded start, and actuals are truth. When no working day lies between the
    recorded start and the data date (a Saturday start read on the Sunday), the
    finish is the recorded start's own day: that is the same working-time point as
    the working day before it, and a finish never precedes its start. Only an
    ``actual_start`` after the data date itself (a data date older than the recorded
    progress) is not capped, because then nothing says the work is done by then.

    Returns ``None`` — "schedule this one through the network" — only when the task
    is not complete.
    """
    if not _is_complete(task):
        return None

    full_days = task.duration.days
    if task.actual_finish is not None and full_days == 0:
        # A milestone is an instant, and with split actuals that instant is the
        # ``actual_finish`` day — a milestone is reached when its work finishes
        # (#4433), and that is the day its successors link from
        # (:func:`_pinned_milestone_instant`). Showing ``early_start`` (and so
        # ``scheduled_start`` and ``late_start``) on ``actual_start`` instead put
        # the milestone on one day and linked it from another (#4458).
        return task.actual_finish, task.actual_finish
    if task.actual_finish is not None:
        # Finish is known; start is the recorded actual, else a full duration back
        # from the finish (the actual_finish drives FS successors, the resolved
        # start drives SS/SF successors).
        start = (
            task.actual_start
            if task.actual_start is not None
            else _start_from_finish(task.actual_finish, full_days, cal)
        )
        return start, task.actual_finish
    if task.actual_start is not None:
        # Start is known (e.g. a REVIEW task: done, awaiting sign-off); lay the full
        # duration forward from it, but never past the data date.
        finish = _finish_from_start(task.actual_start, full_days, cal)
        cap = _completed_finish_cap(finish, status_date, cal)
        # Tested against the data date, not the cap: the cap is snapped back to a
        # working day, so it can precede a start the data date has already reached.
        if cap is not None and status_date is not None and task.actual_start <= status_date:
            finish = max(cap, task.actual_start)
        return task.actual_start, finish
    # No actuals: the un-floored project start, or the SNET when it is later.
    start = start_base
    if task.planned_start is not None:
        start = max(start, _next_working_day(task.planned_start, cal))
    finish = _finish_from_start(start, full_days, cal)
    cap = _completed_finish_cap(finish, status_date, cal)
    if cap is not None:
        finish = cap
        start = _start_from_finish(finish, full_days, cal)
    return start, finish


def _completed_finish_cap(finish: date, status_date: date | None, cal: Calendar) -> date | None:
    """The finish a completed task is laid back to, or ``None`` when it needs none.

    Complete work finished by the data date, so a pinned span finishing after
    ``status_date`` ends on it instead (the working day before it when the data date
    is not a working day). ``status_date`` is the data date only when it floors live
    work (:func:`_data_date_floor`, #4635, #5184), ``None`` otherwise. Shared by both
    :func:`_pinned_placement` branches that derive a finish rather than read one.
    """
    if status_date is None or finish <= status_date:
        return None
    return _prev_working_day(status_date, cal)


def _live_milestone_edge(
    node_id: str,
    task_map: dict[str, Task],
    g: _DiGraph,
    cal: Calendar,
    links: dict[str, _Instant],
    cal_for: Callable[[str], Calendar],
    recorded: date,
) -> bool:
    """Whether a closed milestone sits at the *start* of its recorded day (#4433, #5017).

    The sign-off pin is authoritative (ADR-0136): a milestone closed with actuals
    on ``recorded`` sits at the start of that day unless the caller's previous run
    showed it at the end of that very day (:attr:`Task.live_day_end_on` equal to
    ``recorded``). That hand-back is what "preserve the live edge" means once the
    milestone is closed: a milestone placed live by work finishing that day, and
    closed on it, keeps the end of the day, so closing it does not pull its
    successors into the day the work was still finishing (#4433, #4525).

    No predecessor is read, completed or open. Reading completed predecessors'
    proposals (#4525, capped at the recorded day by #4703) made the edge a function
    of where a predecessor's link placed the milestone, and that is not monotone:
    a predecessor whose ``actual_finish`` was the recorded day put the milestone at
    the end of it, one recorded a day later was dropped under the cap, so recording
    a *later* finish moved the milestone's successors a working day *earlier*, and
    raising the lag of an unrelated completed link flipped the edge with no date
    change (#5017). The pin is a fact about the milestone alone, so nothing about
    its predecessors — a correction to closed work, a deleted link, a lag edit,
    open work's forecast — flips the edge. The edge is the pin; a calendar-day lag
    out of a milestone closed at the start of its day can still count from an
    earlier equivalent midnight read from completed predecessors
    (:func:`_closed_milestone_link`, #4690), so a completed predecessor's change can
    move lagged successors in the same direction as the change (a later finish or a
    longer lag later, an earlier finish or a shorter lag earlier) — an exception the
    owner accepted;
    a pin-only link instant is #5089. The cost is that a caller that does not hand
    ``live_day_end_on`` back always gets the start of the recorded day.

    The predecessor-graph arguments are unused; the signature is kept because the
    name is part of the 0.4 ``trueppm_scheduler.engine`` import surface (#4550).
    """
    del g, cal, links, cal_for
    return task_map[node_id].live_day_end_on != recorded


def _pinned_milestone_instant(
    task: Task,
    cal: Calendar,
    day: date,
    live_start: bool = True,
    start_base: date | None = None,
) -> tuple[_Instant, _Instant]:
    """``(shown, link)`` for a completed milestone pinned on ``day`` (#4343, #4433).

    Pinning takes the milestone out of the network, but not out of being a
    milestone. With no actuals it is an instant at the start of its pinned day,
    as a live milestone with no links is (#4343). The SNET is a fact about when
    the milestone happens and binds ``link``; the project start only bounds where
    it is shown (#4225). ``day`` is the later of the project start
    (``start_base``) and the SNET (:func:`_pinned_placement`). When the SNET holds
    it there, past the project start, ``link`` is that day's earliest equivalent
    midnight, as :func:`_place_milestone` links a live milestone the floor holds
    with no predecessor (#5094): linking from the day itself made marking an
    SNET-held milestone complete move a calendar-day-lagged successor later (an
    SNET on a Monday is the same working-time point as Saturday 00:00). An SNET at
    or before the project start is no floor (#4635) — linking from before the plan
    opened measured successors' lags from there — so a milestone on the project
    start, or laid back by the data-date cap, links from ``shown``. With no
    ``start_base`` (the pre-#5094 call shape) ``link`` is ``shown``.

    With actuals recorded — the API's normal path, since ``COMPLETE`` stamps
    ``actual_finish`` — the day is the recorded one (``actual_finish``, else
    ``actual_start``), shown and — at the end of the day — linked from alike; at
    the start of the day the caller replaces ``link`` with the live instant
    (:func:`_closed_milestone_link`, #4690). The edge of that day is
    the one the milestone had live (``live_start``, :func:`_live_milestone_edge`).
    A milestone that nothing precedes, or that a floor held, stays at the start of
    its day: laying it out as ordinary work, ending at the end of the day, slipped
    every FS successor a working day the moment the milestone was closed (#4433).
    One placed by work finishing that day stays at the end of it, so closing it
    then does not pull its successors into the day the work was still finishing.

    At the end of the recorded day, ``shown`` and ``link`` differ in their reading
    when that day is non-working on ``cal`` (#4641). Successors read ``link`` the
    way an FS proposal from work is read, so a weekend actual snaps forward to the
    start of the next working day (:func:`_start_reading`). ``shown`` stays at the
    end of the recorded day, because the shown day *is* the recorded day, kept
    verbatim the way completed work's weekend ``actual_finish`` is. Pairing the
    snapped start-of-day reading with the recorded day showed the milestone at the
    start of its day, a day before the instant the backward pass seeds from. That
    gave work finishing later the same day float it did not have: a 1-day task
    reported 5 days of float, and spending all 5 moved the shown finish.
    """
    recorded = task.actual_finish if task.actual_finish is not None else task.actual_start
    if recorded is not None:
        if live_start:
            actual: _Instant = (recorded, True)
            return actual, actual
        raw = _safe_offset(recorded, _ONE_DAY)
        return (raw, False), (raw, _start_reading(raw, False, cal))
    shown: _Instant = (day, True)
    if (
        start_base is not None
        and task.planned_start is not None
        and day > start_base
        and day == _next_working_day(task.planned_start, cal)
    ):
        earliest = _earliest_equivalent_midnight(day, cal)
        if earliest < day:
            return shown, (earliest, True)
    return shown, shown


def _forward_edge_constraints(
    node_id: str,
    task_map: dict[str, Task],
    g: _DiGraph,
    cal: Calendar,
    instants: dict[str, _Instant],
    cal_for: Callable[[str], Calendar],
) -> tuple[list[date], list[date]]:
    """Split a node's incoming edges into early-start and early-finish constraints.

    FS/SS bound when the successor may *start*; FF/SF bound when it may *finish*. All
    snapping uses ``cal`` — the successor's calendar — because lag is consumed on the
    successor's calendar and the successor is the node being computed. Each bound is
    :func:`_edge_bound` (``next_wd(anchor + lag)``, except a zero-lag or lead FF/SF
    link, whose anchor the successor's calendar reads back first:
    ``next_wd(prev_wd_succ(anchor) + lag)``, ADR-1574); :func:`_edge_anchor` supplies
    the anchor, which for a milestone predecessor is the instant its successors
    measure from (``instants`` here is :func:`_forward_pass`'s link map, #4225)
    rather than a day it occupies (#4079).
    """
    es_constraints: list[date] = []
    ef_constraints: list[date] = []

    for pred_id in g.predecessors(node_id):
        pred = task_map[pred_id]
        dep: Dependency = g[pred_id][node_id]["dep"]
        # Predecessors are visited first in topological order, so these are always set.
        assert pred.early_start is not None and pred.early_finish is not None
        anchor = _edge_anchor(
            dep.dep_type,
            _link_start(pred),
            pred.early_finish,
            instants[pred_id][0]
            if pred_id in instants and _reads_instant(pred, dep.dep_type)
            else None,
            cal_for(pred_id),
            dep.lag,
        )
        bound = _edge_bound(dep.dep_type, anchor, dep.lag, cal)
        if dep.dep_type in _START_ANCHORED:
            es_constraints.append(bound)
        else:
            ef_constraints.append(bound)

    return es_constraints, ef_constraints
