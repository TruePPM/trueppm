"""Zero-duration milestones as instants (#4079); see the :mod:`~trueppm_scheduler.engine` notes."""

from __future__ import annotations

from collections.abc import (
    Callable,
    Iterable,
)
from dataclasses import (
    dataclass,
    field,
    replace,
)
from datetime import (
    date,
    timedelta,
)

from trueppm_scheduler.engine.calendar_math import (
    _advance_calendar_days,
    _is_complete,
    _next_working_day,
    _prev_working_day,
    _safe_offset,
    _scan_for_working_day,
)
from trueppm_scheduler.engine.digraph import (
    _DiGraph,
)
from trueppm_scheduler.models import (
    Calendar,
    Dependency,
    DependencyType,
    Task,
)

# ---------------------------------------------------------------------------
# Zero-duration milestones as instants (#4079) — see the module docstring
# ---------------------------------------------------------------------------

_ONE_DAY = timedelta(days=1)


_START_ANCHORED = (DependencyType.FS, DependencyType.SS)
"""Dependency types whose successor constraint bounds the successor's *start*."""


_FROM_PREDECESSOR_FINISH = (DependencyType.FS, DependencyType.FF)
"""Dependency types measured from the predecessor's *finish*, not its start."""


_Instant = tuple[date, bool]
"""A milestone's position: ``(instant, start_display)``.

``instant`` is the midnight the milestone sits on — the end of one day is the
start of the next — and is the only thing links measure from. ``start_display``
only chooses how it is shown: at the start of the instant's own day (a milestone
held by a floor or an SS link from work) or at the end of the previous working
day (a milestone that follows work, when that day is a working day — see
:func:`_start_reading`).
"""


def _edge_anchor(
    dep_type: DependencyType,
    start: date,
    finish: date,
    instant: date | None,
    pred_cal: Calendar,
    lag: timedelta = timedelta(0),
) -> date:
    """The raw date a predecessor's constraint on its successor is measured from.

    Every forward constraint is ``_next_working_day(anchor + lag)`` on the
    successor's calendar; only the anchor depends on the dependency type and on
    whether the predecessor is a milestone. For ordinary work (``instant`` is
    ``None``) FS measures from the day after the inclusive finish, SS from the
    start, FF from the finish, and SF from the last working day *before* the start
    (from ``start - 1`` with a positive lag, #4333). Callers pass the start an SS/SF
    link measures from (:func:`_link_start`): a started task's recorded
    ``actual_start``, never its data-date-floored remaining window (#4523).

    Work dates are read in working time on ``pred_cal`` before anchoring (#4631,
    #4702): a non-working ``finish`` (a weekend ``actual_finish``) is the end of
    the last working day before it, and a non-working ``start`` (a weekend
    ``actual_start``) the start of the next working day. The end of Sunday and
    the end of Friday are one working-time position, so recording the same work
    finished on either day gives every link type the same successor at every lag
    -- the reading #4332 already gives float and #4273 a start-of-Monday
    milestone. Anchoring on the verbatim day put an FF successor of a Saturday
    finish on Monday and let an FS or SS lag count from the weekend.

    A milestone is one instant, so its start and its finish are the same point:
    FS and SS measure from the instant itself, SF from the last working day
    before it (from ``instant - 1`` with a positive lag). This is what lets a
    milestone sit on its driving predecessor's finish without delaying anything
    behind it.

    FF out of a milestone (#4273) is a finish link measured from the instant
    itself, the same point FS measures from. With no lag there is no date to snap,
    so the successor only has to reach the instant in working time — the last
    working day before it. A positive lag counts forward from the day the instant
    closes, ``instant - 1``, which is a non-working day when the instant opens a
    working day after a weekend, and the result snaps forward like any lagged FF
    (#2534). Anchoring a positive lag on the last working day as well (the
    pre-#4273 rule) let a weekend absorb it: ``M`` at the start of Monday
    ``-FF+2d->`` finished its successor on Monday, where the same lag from ``M``'s
    instant reaches Tuesday.

    A lead counts back from the zero-lag anchor, the last working day before the
    instant, so the successor's finish is monotone in the lag: ``M`` at the start
    of Monday ``-FF-1d->`` finishes it Thursday, a day before zero lag's Friday.
    Counting a lead from ``instant - 1`` instead put a weekend between the lead and
    the working day it should reach — ``-1d`` landed on Saturday and snapped
    forward to Monday, *later* than zero lag. Links *into* a milestone do not come
    through here (:func:`_milestone_proposal`).

    SF (#4145) is the finish-anchored rule applied to the predecessor's *start*
    instant, which is why the two branches agree: MS Project and P6 finish an SF
    successor at the start of its predecessor's start day, so its last working day
    is the day before — exactly where a zero-duration milestone standing at that
    same midnight puts it. Anchoring on the start day itself (the pre-#4145
    behavior) scheduled the successor one working day later than either.

    That makes SF the FF-out-of-a-milestone rule above, whether the predecessor is
    work or a milestone, and it takes the same positive-lag branch (#4333): a lag
    counts forward from the day the start instant closes, ``start - 1``, not from
    the last working day before it. A predecessor starting on Monday anchors on
    Sunday, so ``-SF+2d->`` finishes its successor on Tuesday, as MS Project does;
    pre-snapping to Friday (the pre-#4333 rule) put the lag on Sunday, snapped it
    forward to Monday, and let the weekend absorb it. Zero lag and leads keep the
    last working day before the start, so the finish stays monotone in the lag.
    """
    if instant is None:
        # A recorded day the predecessor's calendar does not work is read at its
        # working-time position (#4631, #4702): a finish on Saturday or Sunday is
        # the close of Friday, a start on one is the opening of Monday. Every
        # other input already sits on a working day, so this only touches
        # verbatim non-working actuals.
        finish = _prev_working_day(finish, pred_cal)
        start = _next_working_day(start, pred_cal)
        if dep_type == DependencyType.FS:
            return _safe_offset(finish, _ONE_DAY)
        if dep_type == DependencyType.FF:
            return finish
        if dep_type == DependencyType.SS:
            return start
        # SF: the predecessor's start instant is the midnight its start day opens
        # on, so fall through to the finish-anchored rule below with that instant.
        instant = start
    if dep_type in _START_ANCHORED:
        return instant
    if lag > timedelta(0) or dep_type == DependencyType.FF:
        # FF out of a milestone, or SF from anything with a positive lag (#4273,
        # #4333). An FF's zero-lag or lead anchor is the day the instant closes,
        # unsnapped: the instant is the predecessor's finish on every calendar, and
        # the successor's own calendar reads it (:func:`_edge_bound`, #4639).
        return _safe_offset(instant, -_ONE_DAY)
    return _prev_working_day(_safe_offset(instant, -_ONE_DAY), pred_cal)


def _edge_bound(dep_type: DependencyType, anchor: date, lag: timedelta, succ_cal: Calendar) -> date:
    """The successor's earliest start (FS/SS) or finish (FF/SF) day one link allows.

    ``anchor`` is :func:`_edge_anchor`'s date, read on the predecessor's calendar;
    everything after it is on the successor's calendar, ``succ_cal`` (ADR-1574,
    #4639). A lag counts calendar days from the anchor and the result snaps
    forward to the successor's next working day (#2534).

    An FF/SF link with no lag has no date to snap: the successor's finish only has
    to reach the anchor in working time on its own calendar, which the last of its
    working days at or before the anchor day does. A lead counts back from that
    zero-lag finish, so the finish stays monotone in the lag. When both tasks share
    a calendar the anchor is already one of its working days and both readings
    are ``next_wd(anchor + lag)``. Across calendars, snapping a predecessor's
    Saturday finish forward on a Monday-to-Friday successor's calendar put the
    successor's finish on Monday, a working day after the Friday close that is the
    same working-time position on its own week.
    """
    if dep_type not in _START_ANCHORED and lag <= timedelta(0):
        anchor = _prev_working_day(anchor, succ_cal)
    return _advance_calendar_days(anchor, lag, succ_cal)


def _finish_link_latest_anchor(target: date, lag: timedelta, succ_cal: Calendar) -> date:
    """Latest anchor day an FF/SF link with no lag or a lead may measure from.

    The inverse of :func:`_edge_bound`'s finish-side, non-positive-lag branch:
    the largest ``A`` with ``next_wd(prev_wd(A) + lag) <= target`` on the
    successor's calendar (#4639). That holds exactly when ``prev_wd(A)`` is at or
    before ``Q = prev_wd(target) - lag``, so ``A`` may run up to the day before
    the first working day after ``Q``. The caller turns it into the predecessor's
    latest finish or start on its own calendar.
    """
    last = _safe_offset(_prev_working_day(target, succ_cal), -lag)
    return _safe_offset(_next_working_day(_safe_offset(last, _ONE_DAY), succ_cal), -_ONE_DAY)


def _start_is_recorded(task: Task) -> bool:
    """Whether ``task`` is live work whose start is a recorded fact (#4523).

    True for a task with work that is not complete and carries an
    ``actual_start``. Its ``early_start`` is the start of its *remaining* work
    (ADR-0132), floored at the data date and at its other floors, so it moves with
    every status update; the start itself happened on ``actual_start`` and does
    not. A completed task is pinned at its actuals already (ADR-0136) and a
    milestone is placed as an instant, so neither needs the distinction.
    """
    return task.actual_start is not None and task.duration.days > 0 and not _is_complete(task)


def _detached_link_start(task: Task) -> bool:
    """Whether ``task`` is placed as an instant but its SS/SF links measure elsewhere.

    True for open work with no remaining work (``Task.zero_remaining``, ADR-1474,
    #4819) whose start is recorded (:func:`_start_is_recorded`). The task is placed
    as an instant, like a milestone, and its FS/FF links measure from that instant;
    its SS and SF links measure from :func:`_link_start`, exactly as they did while
    it had work left. Measuring them from the instant instead moved a successor
    *behind* the recorded start, so pulling more work out of the task finished the
    project later. With no recorded start the start is the instant, and nothing
    differs from a milestone: a start inferred from progress alone is not one a
    link measures from (:func:`_link_start`, #5182).
    """
    return _start_is_recorded(task) and task.zero_remaining


def _reads_instant(task: Task, dep_type: DependencyType) -> bool:
    """Whether a ``dep_type`` link out of ``task`` measures from its instant, when it has one.

    False only for an SS or SF link out of a :func:`_detached_link_start` task, which
    is measured like a link out of work, from :func:`_link_start` (ADR-1474).
    """
    return dep_type not in (DependencyType.SS, DependencyType.SF) or not (
        _detached_link_start(task)
    )


def _link_start(task: Task) -> date:
    """The start an SS or SF link out of ``task`` measures from (ADR-0132 §2a, #4523).

    The recorded ``actual_start`` of a started task (:func:`_start_is_recorded`),
    at any ``percent_complete`` — at 0% its bar (``scheduled_start``) still starts
    at ``early_start``, so this is not always the bar start; otherwise
    ``early_start``. Measuring a recorded start from the remaining-work window
    instead re-added the link's lag from the data date on every status update:
    ``A`` started 03-02 ``-SS+10d-> B`` put ``B`` on 03-16 at a 03-04 data date and
    two days later at a 03-06 one, with nothing else changed. ``early_start`` is
    never before the recorded start for a live task, so they agree whenever
    nothing but the start holds the task.

    Progress with no recorded start measures from ``early_start`` too, not from
    its derived span start (``scheduled_start``, the full duration backed off the
    forecast finish, ADR-0752) (#5182). That span start is an inference, not a
    fact: it sits the elapsed working days (:func:`_elapsed_working_days`) before the
    remaining work, so at a fixed percentage a *longer* task reads an *earlier*
    start, and an SS or SF successor keyed on it — and with it the project finish
    — moved earlier as the task grew (a 2-day task at 50% finished the project
    03-18, a 4-day one 03-17). No anchor that credits those inferred days can be
    monotone in duration, because the credit itself grows with it. The bar still
    shows the derived span; record ``actual_start`` to have the link measure from
    when the work began.
    """
    assert task.early_start is not None
    if _start_is_recorded(task):
        assert task.actual_start is not None
        return task.actual_start
    return task.early_start


def _start_fixed_link(task: Task, dep: Dependency) -> bool:
    """Whether ``dep`` out of ``task`` measures from a recorded start (#4523).

    Such a link cannot be moved by ``task``'s remaining work slipping, so it
    imposes no late-date bound on ``task`` and gives it no free-float limit; it is
    still the driving edge of a successor it holds. A link out of progress with no
    recorded start is not one: it measures from ``early_start`` (#5182), which
    slips with the remaining work, so it keeps its bound.
    """
    return dep.dep_type in (DependencyType.SS, DependencyType.SF) and _start_is_recorded(task)


def _milestone_link(dep: Dependency) -> Dependency:
    """``dep`` as a zero-duration successor sees it: FF is FS (#4272, #4273).

    A milestone's start and finish are one instant, so a link that bounds its
    finish and one that bounds its start bound the same point. FF and FS also
    anchor on the same point of the predecessor — its finish instant, or a
    milestone predecessor's own instant (:func:`_edge_anchor`) — so into a
    milestone they are the same link, and every pass treats them as one. SF keeps
    its own anchor (the close of the working day before the predecessor's start).
    """
    if dep.dep_type == DependencyType.FF:
        return replace(dep, dep_type=DependencyType.FS)
    return dep


def _milestone_proposal(
    dep_type: DependencyType,
    lag: timedelta,
    start: date,
    finish: date,
    pred_instant: _Instant | None,
    pred_cal: Calendar,
    cal: Calendar,
) -> _Instant:
    """The ``(instant, start_display)`` one incoming link proposes to a milestone.

    The proposal is the link's anchor *instant* plus the lag, never snapped: a
    milestone occupies no working day, so there is nothing for a lag to land on
    but the instant itself (#4272). FS/SS — and FF, which into a milestone is FS
    (:func:`_milestone_link`) — propose ``anchor + lag``; SF proposes the midnight
    closing its anchor day, plus the lag. This is what makes ``A -FF+1d-> M`` and
    ``A -FS+1d-> M`` land ``M`` on the same instant. Before #4272 an FF/SF link
    proposed the end of the first working day on or after ``anchor + lag``, as if
    the milestone had a finish day to snap, so a lag across a weekend put ``M`` a
    working day after its FS equivalent and moved everything behind it.

    The reading is the FS/SS-from-work one — end of day, start of day after SS —
    except at zero lag out of a milestone, where the proposal is the very midnight
    the predecessor occupies and carries its reading over (#4079); an instant just
    after non-working time always reads as start of day (:func:`_start_reading`,
    #4173). ``cal`` is the milestone's own calendar.
    """
    if dep_type == DependencyType.FF:
        dep_type = DependencyType.FS  # one link into a milestone (_milestone_link)
    instant = None if pred_instant is None else pred_instant[0]
    anchor = _edge_anchor(dep_type, start, finish, instant, pred_cal, lag)
    if dep_type == DependencyType.SF:
        # The close of the anchor day: the working day before the start, or with a
        # positive lag the day the start instant closes, so the proposal is the
        # start instant plus the lag (#4333).
        raw = _safe_offset(_safe_offset(anchor, _ONE_DAY), lag)
        return raw, _start_reading(raw, False, cal)
    raw = _safe_offset(anchor, lag)
    if pred_instant is not None and lag == timedelta(0):
        # Same midnight as the predecessor milestone (#4079): its own reading
        # carries over verbatim.
        base_display = pred_instant[1]
    else:
        # Ordinary work, or a milestone predecessor reached through a nonzero lag:
        # a different midnight than the predecessor's own instant, so its reading
        # is computed fresh rather than inherited (#4079 fuzz regression) —
        # inheriting it would let a display quirk of the predecessor's instant
        # (the Sunday/Monday snap, #4173) leak into an instant it has nothing to
        # do with.
        base_display = dep_type == DependencyType.SS
    return raw, _start_reading(raw, base_display, cal)


def _instant_day(instant: date, start_display: bool, cal: Calendar) -> date:
    """The day an instant is shown on.

    A start-of-day reading is shown on the first working day at or after the
    instant (the start of Monday for Saturday midnight); an end-of-day reading on
    the last working day before it (the end of Friday).
    """
    if start_display:
        return _next_working_day(instant, cal)
    return _prev_working_day(_safe_offset(instant, -_ONE_DAY), cal)


def _start_reading(instant: date, start_display: bool, cal: Calendar) -> bool:
    """Whether an instant proposed by a start-anchored link reads as a day start.

    An end-of-day reading names the end of the working day before the instant,
    which only exists when that day *is* a working day. A lag that lands the
    instant just after non-working time (Sunday or Monday midnight, after a
    weekend) sits in non-working time, and it is shown the way MS Project snaps an
    elapsed lag there: at the start of the next working day (#4173).

    This is what keeps the shown day monotone in the instant. Sunday and Monday
    midnight are the same working-time position; read at the end of the previous
    working day, the later midnight was shown on Friday while the earlier one, read
    at the start of the next, was shown on Monday — so a *longer* predecessor moved
    a milestone, and with it ``project_finish``, a working day *earlier*, and
    Monte Carlo reported P50 before the deterministic finish.
    """
    return start_display or not cal.is_working_day(_safe_offset(instant, -_ONE_DAY))


def _milestone_refs(instant: date) -> tuple[date, date]:
    """``(start_ref, finish_ref)`` a milestone successor offers its predecessors.

    The backward pass and free float invert each forward constraint as
    ``anchor + lag <= ref``, against a successor's start for FS/SS links and its
    inclusive finish for SF ones (FF into a milestone is FS, :func:`_milestone_link`).
    A link into a milestone proposes the raw instant ``anchor + lag`` (FS/SS) or
    ``anchor + 1 + lag`` (SF, whose anchor is an inclusive day), so the references
    are the instant itself and the day it closes — *unsnapped*, because the
    proposal is never snapped either (#4272). Snapping the finish reference back to
    a working day inverted the pre-#4272 rule, which snapped the proposal forward.
    """
    return instant, _safe_offset(instant, -_ONE_DAY)


def _milestone_free_instants(
    topo_order: list[str],
    g: _DiGraph,
    task_map: dict[str, Task],
    instants: dict[str, _Instant],
    cal_for: Callable[[str], Calendar],
    link_instants: dict[str, _Instant] | None = None,
) -> dict[str, date]:
    """The latest instant each milestone may reach without moving anything (#4180).

    Free float asks how far a predecessor can slip before a successor moves, and a
    milestone's early position is its shown day plus its reading, not the raw
    instant. A start-of-day reading is shown on ``next_wd(instant)``, and every
    midnight from the instant up to that one lies in the same stretch of
    non-working time, with the same shown day and reading. So
    ``A(4d) -FS+2d-> M`` (Sunday midnight, shown Monday) lets ``A`` slip one day to
    Monday midnight without moving ``M``: one day of free float, not zero.

    An end-of-day reading stays at the raw instant: ``A -FS+1d-> M`` puts ``M`` at
    Saturday midnight shown Friday, and the next midnight is shown Monday (#4173).
    This is the free-float twin of :func:`_milestone_finish_bound`.

    The raw instant is still what the milestone's own links measure from, and a
    calendar-day lag carries it downstream (``M -FS+1d-> N`` proposes Monday
    midnight from Sunday, Tuesday midnight from Monday). So the stretch is also
    capped by every live successor link, inverted with :func:`_milestone_latest`
    against that successor's early references — its own free instant when it is
    a milestone, which is why this runs in reverse topological order. Moving the
    instant anywhere up to the result moves nothing downstream.

    A milestone held up by the project-start floor alone (#4225) is shown at the
    floor but measured from by its successors at its earlier link instant
    (``link_instants``, :func:`_place_milestone`). Its stretch runs from that link
    instant — the one a predecessor's slip moves — up to the same shown-day bound
    and successor caps, so its predecessors see the slack the direct link gives them.

    A successor that is itself a milestone is reached through the same reading-tie
    bound :func:`_free_float_days` applies to ordinary work (:func:`_free_start_ref`,
    #4183) — not just :func:`_milestone_latest` against its raw free instant
    (#4329). Without it, this bound can overstate how far *this* milestone's own
    instant may travel: pushing it up to that successor's raw free instant can flip
    the successor's reading from the end-of-day instant another, unrelated,
    predecessor already occupies to a start-of-day one at the very same raw
    instant — and a start-of-day proposal always outranks an end-of-day one at a
    tie (:func:`_place_milestone`), so the successor's *shown day* moves even
    though its raw free instant, taken alone, did not. Capping at the tie-adjusted
    reference keeps this milestone's own stretch inside the range that leaves every
    live successor's shown position — not just its raw instant — untouched.
    """
    links = link_instants or {}
    free: dict[str, date] = {}
    for node_id in reversed(topo_order):
        early = instants.get(node_id)
        if early is None:
            continue
        instant, start_display = early
        own_link = links.get(node_id, early)
        link = own_link[0]
        cal = cal_for(node_id)
        if not start_display:
            free[node_id] = instant
            continue
        bound = _next_working_day(instant, cal)
        for succ_id in g.successors(node_id):
            succ = task_map[succ_id]
            if _is_complete(succ):
                continue
            dep: Dependency = g[node_id][succ_id]["dep"]
            succ_free = free.get(succ_id)
            if not _reads_instant(task_map[node_id], dep.dep_type):
                # Measured from the recorded start of work with nothing left
                # (ADR-1474), which no slip of the instant moves (#4523, #5182).
                continue
            if succ_free is None:
                assert succ.early_start is not None and succ.early_finish is not None
                # The same working-day snap _free_float_days reads a work successor
                # at (#4332): a live task's verbatim non-working actual_start is the
                # working-time position of the next working day, so capping from the
                # raw date ends this milestone's stretch early (#4345).
                refs = (_next_working_day(succ.early_start, cal_for(succ_id)), succ.early_finish)
            else:
                dep = _milestone_link(dep)
                succ_cal = cal_for(succ_id)
                raw_refs = _milestone_refs(succ_free)
                succ_instant = instants.get(succ_id)
                assert succ_instant is not None
                start_ref = _free_start_ref(
                    (succ_free, succ_instant[1]), dep.dep_type, dep.lag, own_link, succ_cal
                )
                refs = (start_ref, raw_refs[1])
            bound = min(
                bound,
                _milestone_latest(
                    dep.dep_type,
                    dep.lag,
                    *refs,
                    cal,
                    None if succ_free is not None else cal_for(succ_id),
                ),
            )
        free[node_id] = max(link, bound)
    return free


def _milestone_latest(
    dep_type: DependencyType,
    lag: timedelta,
    start_ref: date,
    finish_ref: date,
    node_cal: Calendar,
    succ_cal: Calendar | None,
) -> date:
    """Latest instant a milestone may sit on and still honor one successor link.

    The inverse of :func:`_edge_anchor` for a milestone predecessor: the largest
    instant ``X`` whose forward bound does not pass the successor's reference. A
    start-anchored link measures from ``X`` itself; a finish-anchored one from
    ``prev_wd(X - 1)``, which stays at or before ``W`` for every ``X`` up to the
    first working day after ``W``.

    An FF or SF with a positive lag measures from ``X - 1`` itself (#4273, #4333),
    so its inverse is the raw ``W + 1 - lag``; a lead measures from
    ``prev_wd(X - 1)`` like zero lag and inverts through the finish-anchored
    branch. FF reaches this only from a successor with work: into a milestone it is
    FS (:func:`_milestone_link`), and the caller converts it.

    With no lag or a lead into work, the successor's calendar ``succ_cal`` reads
    the anchor (:func:`_finish_link_latest_anchor`, #4639). An FF anchors on the
    raw ``X - 1``, so ``X`` may sit one day past the latest anchor; an SF anchors
    on ``prev_wd(X - 1)`` on this milestone's calendar, so ``X`` may sit on the
    first working day past it. ``succ_cal`` is ``None`` for a milestone
    successor, which takes the proposed instant unsnapped
    (:func:`_milestone_proposal`), so no calendar but this one reads it.
    """
    if dep_type in _START_ANCHORED:
        return _safe_offset(start_ref, -lag)
    if lag > timedelta(0):
        return _safe_offset(finish_ref, _ONE_DAY - lag)
    if succ_cal is None:
        last = _prev_working_day(_safe_offset(finish_ref, -lag), node_cal)
        return _scan_for_working_day(last, node_cal, forward=True)
    latest = _safe_offset(_finish_link_latest_anchor(finish_ref, lag, succ_cal), _ONE_DAY)
    if dep_type == DependencyType.FF:
        return latest
    return _next_working_day(latest, node_cal)


def _sf_latest_start(
    succ_finish: date, lag: timedelta, node_cal: Calendar, succ_cal: Calendar | None
) -> date:
    """Latest start day an ordinary task may take without moving an SF successor's finish.

    The inverse of :func:`_edge_anchor`'s SF anchor for ordinary work (#4145). The
    forward bound is measured from ``prev_wd(start - 1)``, so inverting
    ``next_wd(anchor + lag) <= W`` gives the largest allowed anchor
    ``A = prev_wd(W - lag)`` — and the largest *start day* whose anchor is still at
    or before ``A`` is the first working day after ``A``, since any later start day
    would drag the anchor past it.

    This is deliberately the same expression as :func:`_milestone_latest`'s
    finish-anchored branch: a start instant and a milestone instant invert
    identically, which is the consistency #4145 restored.

    A positive lag measures from ``start - 1`` itself (#4333), so the forward bound
    is ``next_wd(start - 1 + lag) <= W``, which holds exactly when
    ``start <= W + 1 - lag``; the latest start is the last working day at or
    before that — :func:`_milestone_latest`'s positive-lag branch, snapped to a day
    this task can start on.

    With no lag or a lead the successor's calendar reads the anchor
    (:func:`_finish_link_latest_anchor`, #4639); this task's own calendar then
    picks the first day it can start on past it. ``succ_cal`` is ``None`` for a
    milestone successor, whose proposal no other calendar snaps.
    """
    if lag > timedelta(0):
        return _prev_working_day(_safe_offset(succ_finish, _ONE_DAY - lag), node_cal)
    if succ_cal is None:
        last = _prev_working_day(_safe_offset(succ_finish, -lag), node_cal)
        return _scan_for_working_day(last, node_cal, forward=True)
    latest = _finish_link_latest_anchor(succ_finish, lag, succ_cal)
    return _next_working_day(_safe_offset(latest, _ONE_DAY), node_cal)


def _milestone_finish_bound(finish_instant: date, project_finish: date) -> date:
    """Latest instant anything may end at without moving the project finish (#4174, #4436).

    When the finish instant already reads as start of day — ``project_finish`` is
    on or after it, e.g. ``A(4d) -FS+2d-> M`` placing ``M`` at Sunday midnight,
    shown Monday — every midnight up to the one that *opens* ``project_finish``
    shows the same finish, so a milestone at any of them, or work closing at any
    of them, does not move it. Seeding at the raw instant told that milestone
    Monday midnight was a slip, which gave ``A`` zero float and put it on the
    critical path.

    The bound is ``project_finish`` itself, the day the finishing milestone is
    shown on, and is therefore independent of the calendar of the task it bounds.
    Widening on the *bounded* task's own calendar (``next_wd(finish_instant)``,
    the #4174 form) was wrong both ways when calendars differ (#4436): a task on a
    wider week stopped short of the shown finish day — a seven-day milestone at
    Saturday midnight beside a Monday-to-Friday finisher shown Monday — and one on
    a narrower week reached past it, to a midnight shown after ``project_finish``.

    Work reads the same bound: its late finish is the last working day, on its own
    calendar, that closes at or before it (:func:`_collect_backward_constraints`).

    When the instant reads as end of day instead (``project_finish`` before it —
    ``A -FS+1d-> M`` at Saturday midnight, shown Friday), the raw instant is the
    bound: under #4173's display rule Sunday midnight is shown Monday, so landing
    there *does* move the finish and the predecessor has no float to give.

    The shown day stays capped at ``project_finish`` by :func:`_late_display`, and
    a start-of-day reading by :func:`_start_read_cap`.
    """
    if project_finish >= finish_instant:
        return project_finish
    return finish_instant


def _start_read_cap(
    instant: date, start_display: bool, cal: Calendar, project_finish: date
) -> date:
    """Latest instant up to ``instant`` that a given reading shows by ``project_finish`` (#4183).

    A milestone's late instant is the latest midnight its successors and the
    finish seed admit, but the day it is *shown* on also depends on its reading
    (:func:`_start_reading`). When the project ends at the end of a day (``W``
    finishing Friday: finish instant Saturday midnight, ``project_finish``
    Friday), a milestone at Saturday midnight read as end of day is shown Friday,
    but read as start of day it is shown Monday and moves ``project_finish``. So a
    start-of-day reading is capped at the last working day ``D`` on or before
    ``project_finish``, the latest midnight it still shows by then. With a
    start-of-day finish (``project_finish`` on or after the instant, #4174) the
    cap never binds.

    An end-of-day reading reaches the cap too, when the instant sits just after
    non-working time and so reads as a day start (:func:`_start_reading`) — e.g.
    ``project_finish`` a Sunday (a weekend ``actual_finish``) and the instant the
    Monday midnight after it. Its latest admissible instant is ``D + 1``, the
    midnight that *closes* ``D``: ``D`` is a working day, so that midnight reads as
    end of day and is shown on ``D``. Capping it at ``D`` cost every FS/SS
    predecessor, and the milestone's own float, one working day, and reported a
    task with one day of float as critical (#4344). A start-of-day reading keeps
    ``D``: at ``D + 1`` it is shown on the next working day, past the finish.
    """
    if not _start_reading(instant, start_display, cal):
        return instant
    if _next_working_day(instant, cal) <= project_finish:
        return instant
    last_day = _prev_working_day(project_finish, cal)
    if start_display:
        return last_day
    # Here ``instant > last_day + 1``: at ``last_day + 1`` the end-of-day reading
    # holds (``last_day`` works), so the first branch would have returned.
    return _safe_offset(last_day, _ONE_DAY)


@dataclass(frozen=True)
class _Inheritors:
    """What a milestone's zero-lag inheritors need of a start-of-day cap (#4526).

    The milestones that take a milestone's reading at zero lag
    (:func:`_inherits_reading`), transitively, summarized by what
    :func:`_start_read_cap_on` tests rather than listed path by path. Built by
    :func:`_inheriting_paths` against one ``project_finish``.

    Why one date and one flag are enough. Every inheritor sits on the same
    midnight ``x``. Along a chain the reading only ever turns *on*:
    :func:`_start_reading` keeps a start-of-day reading and adds one where ``x``
    follows non-working time on that inheritor's own calendar. An inheritor ``v``
    on calendar ``c`` read as start of day is shown on ``next_wd(x, c)``, which is
    after ``project_finish`` exactly when ``x > L(c)``, ``L(c)`` the last working
    day of ``c`` on or before ``project_finish``. So ``x`` moves the finish exactly
    when some inheritor ``v`` with ``x > L(v)`` is reached with a start-of-day
    reading, i.e. when

    * the capped milestone's own reading at ``x`` is start of day and ``x > floor``
      (``floor`` the least ``L`` over every inheritor), or
    * some inheritor ``u`` has ``x`` after non-working time on its calendar and
      ``x > m(u)``, ``m(u)`` the least ``L`` over ``u`` and every inheritor
      reached through it.

    At or before ``floor`` neither holds. From ``floor + 2`` to
    ``project_finish + 1``, the latest a late instant can be
    (:func:`_milestone_finish_bound`), the second always holds: the inheritor whose
    ``L`` *is* ``floor`` works no day after it up to ``project_finish``, so ``x``
    follows non-working time on its calendar. Only ``floor + 1`` is left to decide,
    and there the second test reduces to an inheritor with ``m(u) == floor`` that
    does not work on ``floor``. That is ``floor_closed``. Both fields combine from
    the direct inheritors' own, and ``direct`` only refers to those, so a pass keeps
    one entry per link however many calendars or milestones lie downstream.

    ``direct`` serves the one caller that asks about a later instant:
    :mod:`trueppm_scheduler.derive` shows the date each successor link would impose,
    binding or not, and that can lie past the finish. Every ``m(u)`` is then behind
    ``x``, so the second test needs each inheritor's calendar
    (:func:`_inheritor_calendars`).
    """

    project_finish: date
    floor: date | None
    """Least ``L(c)`` over every inheritor; ``None`` when there are none."""
    floor_closed: bool = False
    """Some inheritor with ``m(u) == floor`` does not work on ``floor`` itself."""
    direct: tuple[tuple[Calendar, _Inheritors], ...] = field(default=(), repr=False, compare=False)
    """Each direct inheritor's calendar and its own summary, shared, never copied."""


def _inheritor_calendars(inheritors: _Inheritors) -> list[Calendar]:
    """The distinct calendar objects among every inheritor, direct or not."""
    calendars: dict[int, Calendar] = {}
    seen = {id(inheritors)}
    stack = [inheritors]
    while stack:
        for cal, summary in stack.pop().direct:
            calendars[id(cal)] = cal
            if id(summary) not in seen:
                seen.add(id(summary))
                stack.append(summary)
    return list(calendars.values())


def _start_read_cap_on(
    instant: date,
    start_display: bool,
    cal: Calendar,
    inheritors: _Inheritors | None,
    project_finish: date,
) -> date:
    """:func:`_start_read_cap` on ``cal``, held on every inheriting milestone too (#4526).

    ``inheritors`` summarizes the zero-lag milestone successors of the capped
    milestone and those reached through them (:class:`_Inheritors`). Every one
    sits on the same midnight, shown with the reading the one before it is shown
    with, overridden to start of day when that midnight follows non-working time
    on its *own* calendar (:func:`_start_reading`) — so ``W -FS-> M0 -FS-> M``
    with ``M0`` on a Monday-to-Thursday week puts both at the start of a day from
    Saturday midnight on, and ``M`` is then shown on the next day *its* calendar
    works.

    The midnights that keep every one of them shown by ``project_finish`` are an
    initial run of the line (each shown day is monotone in the instant), and it ends
    at ``floor`` or the midnight after it (:class:`_Inheritors`), so the cap is read
    off directly. Only an instant past ``project_finish + 1``, which the backward pass
    never has, is stepped back a day at a time, to the latest one that follows a
    working day on every calendar involved.
    """
    capped = _start_read_cap(instant, start_display, cal, project_finish)
    if inheritors is None or inheritors.floor is None:
        return capped
    if inheritors.project_finish != project_finish:
        raise ValueError("inheritors were summarized against another project_finish")
    floor = inheritors.floor
    if capped <= floor:
        return capped
    if (capped - project_finish).days > 1:
        calendars = _inheritor_calendars(inheritors)
        while (capped - project_finish).days > 1:
            if not _start_reading(capped, start_display, cal) and not any(
                _start_reading(capped, False, c) for c in calendars
            ):
                return capped
            capped = _safe_offset(capped, -_ONE_DAY)
    # ``floor_closed`` is retained for safety; no ``schedule()`` test can distinguish
    # it. Every inheritor it stands for is itself capped on the link into it
    # (:func:`_link_start_ref` with the end-of-day reading and its own summary), and a
    # zero-lag link carries that bound up to this milestone's late instant, so
    # ``instant`` already sits at or before every midnight the flag would refuse. That
    # holds only while every inheritor is capped on its own link; the flag makes this
    # function exact on its own.
    after_floor = _safe_offset(floor, _ONE_DAY)
    if inheritors.floor_closed or _start_reading(after_floor, start_display, cal):
        return floor
    return after_floor


def _inherits_reading(dep: Dependency) -> bool:
    """Does a milestone successor take its predecessor milestone's reading over ``dep``?

    At zero lag a start-anchored link proposes the very midnight the predecessor
    occupies, shown the way the predecessor is (:func:`_place_milestone`); FF into a
    milestone is FS (:func:`_milestone_link`).
    """
    link = _milestone_link(dep)
    return link.dep_type in _START_ANCHORED and link.lag == timedelta(0)


def _inheriting_paths(
    node_id: str,
    successors: Callable[[str], Iterable[tuple[str, Dependency]]],
    live_milestones: Callable[[str], bool],
    cal_for: Callable[[str], Calendar],
    memo: dict[str, _Inheritors],
    project_finish: date,
) -> _Inheritors:
    """The :class:`_Inheritors` of ``node_id`` against ``project_finish``.

    A milestone at instant ``X`` puts each zero-lag milestone successor on ``X``
    with the reading it is shown with (:func:`_inherits_reading`), and so on down
    the chain, so a start-of-day cap on ``node_id`` must hold on each of them too
    (#4526, :func:`_start_read_cap_on`).

    Each node's summary is built from its direct inheritors' summaries, never by
    listing paths: a kid ``k`` contributes ``m(k) = min(L(k), k.floor)`` to the
    ``floor``, and, where ``m(k)`` is the least, whether ``k`` itself or an inheritor
    behind the same floor does not work on it. ``memo`` is shared across calls, so
    over a pass every live milestone is summarized once, for ``O(V + E)`` calendar
    lookups in all. Iterative, so a long milestone chain cannot exhaust the recursion
    limit.
    """
    last_day: dict[int, date] = {}

    def last_working(c: Calendar) -> date:
        key = id(c)
        if key not in last_day:
            last_day[key] = _prev_working_day(project_finish, c)
        return last_day[key]

    stack: list[tuple[str, bool]] = [(node_id, False)]
    while stack:
        current, expanded = stack.pop()
        if current in memo:
            continue
        kids = [
            succ_id
            for succ_id, dep in successors(current)
            if live_milestones(succ_id) and _inherits_reading(dep)
        ]
        if not expanded:
            stack.append((current, True))
            stack.extend((k, False) for k in kids if k not in memo)
            continue
        floor: date | None = None
        floor_closed = False
        for kid in kids:
            summary = memo[kid]
            kid_cal = cal_for(kid)
            m = last_working(kid_cal)
            if summary.floor is not None:
                m = min(m, summary.floor)
            if floor is not None and m > floor:
                continue
            closed = not kid_cal.is_working_day(m) or (summary.floor == m and summary.floor_closed)
            floor_closed = closed or (floor_closed and m == floor)
            floor = m
        direct = tuple((cal_for(kid), memo[kid]) for kid in kids)
        memo[current] = _Inheritors(project_finish, floor, floor_closed, direct)
    result = memo[node_id]
    if result.project_finish != project_finish:
        raise ValueError("inheritors were summarized against another project_finish")
    return result


def _link_start_ref(
    start_ref: date,
    dep_type: DependencyType,
    lag: timedelta,
    pred_is_milestone: bool,
    succ_cal: Calendar,
    project_finish: date,
    inheritors: _Inheritors | None = None,
) -> date:
    """The milestone ``start_ref`` one FS/SS link into it may use (#4183).

    The reading is the one this link would give the milestone
    (:func:`_place_milestone`): start of day after SS from work, end of day after
    FS from work. Measured against the raw late instant, ``X(2d) -SS+3-> M`` beside
    ``W(5d)`` reported two days of float when a two-day slip lands ``M`` on Saturday
    midnight, shown Monday.

    The cap is per link, not on the milestone's late instant itself: an FS
    predecessor of the same milestone really can slip it to Saturday midnight, where
    it is shown Friday, so capping the shared instant would understate its float.

    A zero-lag link from a milestone carries that milestone's reading over, and the
    backward pass computes each milestone's late instant for the end-of-day reading
    (the uncapped one). The start-of-day bound follows from it by the same cap —
    the cap is a ``min``, so it commutes with the ``min`` over successor links — and
    is applied where it is read: :func:`_float_late_instant` for the milestone's own
    float, and this function for an SS or work predecessor reaching it.

    ``inheritors`` are the milestones that take the successor's reading over a
    zero-lag link, transitively (:func:`_inheriting_paths`). They sit on the same
    midnight with that reading, and each is shown on its *own* calendar, so the
    cap holds on every one of them, not only on ``succ_cal`` (#4526):
    ``W -SS-> M1 -FS-> M2`` with ``M2`` on a Monday-to-Thursday week lets ``M1``
    reach the start of Friday on its own calendar, but ``M2`` there is shown
    Monday and moves the finish.
    """
    if dep_type not in _START_ANCHORED:
        return start_ref
    inherits = pred_is_milestone and lag == timedelta(0)
    base_display = dep_type == DependencyType.SS and not inherits
    return _start_read_cap_on(start_ref, base_display, succ_cal, inheritors, project_finish)


def _link_finish_ref(
    late: date, dep_type: DependencyType, succ_cal: Calendar, project_finish: date
) -> date:
    """The milestone ``finish_ref`` one SF link into it may use (#4431).

    The SF twin of :func:`_link_start_ref`. An SF proposal into a milestone is read
    like FS from work — end of day, or start of day just after non-working time
    (:func:`_milestone_proposal`) — so the latest instant it may propose is
    :func:`_start_read_cap` of the late instant for the end-of-day reading, and the
    reference is the day *that* instant closes (:func:`_milestone_refs`). Inverting
    against the uncapped instant gave an SF predecessor one working day of float
    that, used, showed the milestone past ``project_finish``. Every other type
    inverts against the start reference, so its finish reference is left raw.
    """
    if dep_type != DependencyType.SF:
        return _milestone_refs(late)[1]
    return _milestone_refs(_start_read_cap(late, False, succ_cal, project_finish))[1]


def _float_late_instant(
    late: date,
    early: _Instant,
    cal: Calendar,
    project_finish: date,
    inheritors: _Inheritors | None = None,
) -> date:
    """The late instant a milestone's *own* total float is measured to (#4183).

    This *defines* a milestone's own total float: slipping the milestone keeps the
    reading that places it early, so its float stops where that reading would show
    it past ``project_finish`` — the same cap :func:`_link_start_ref` applies to a
    predecessor reaching it with that reading. Predecessors still read the uncapped
    instant (:func:`_late_refs`).

    Why this definition: in the tie case (a start-of-day milestone whose late
    instant is an end-of-day finish instant) it makes ``total_float`` the
    working-day span between the milestone's shown ``early_start`` and its shown
    ``late_start``, the rule the scheduler conventions page states for every task.
    :func:`_late_display` already capped the *shown* late start at
    ``project_finish``; measuring float to the raw instant reported ``M`` with
    early start 01-08, late start 01-09 and total float 2 in the #4183 repro. It is
    **not** needed for insertion invariance: ``A -FS-> M -FS-> B`` scheduling as
    ``A -FS-> B`` asserts nothing about ``M``'s own float and holds either way.

    It is a semantic choice with collateral effects beyond the reported tie: a
    lone start-of-day milestone held by a floor, or one reached by ``X -SF-> M``,
    also reports one day less float when its late instant is the end-of-day finish
    instant, and can now be ``is_critical`` / on ``critical_path`` where it was not.

    The cap alone is not what makes float the shown-day span everywhere: it only
    reaches a late instant past the last working day of ``project_finish``. The
    remaining class, a start-of-day milestone whose late instant is a Saturday or
    Sunday midnight before the finish, was shown late on the Friday before it while
    its float ran through that Friday; :func:`_late_display` now shows it on the
    Monday, so ``total_float`` equals the shown span for every milestone (#4528,
    asserted by ``tests/test_total_float_shown_span.py``).

    ``inheritors`` carry the cap onto every milestone that takes this one's
    reading at zero lag, as :func:`_link_start_ref` does (#4526).
    """
    capped = _start_read_cap_on(late, early[1], cal, inheritors, project_finish)
    return max(capped, early[0])


def _free_start_ref(
    succ_early: _Instant,
    dep_type: DependencyType,
    lag: timedelta,
    own: _Instant | None,
    succ_cal: Calendar,
) -> date:
    """The start reference an FS/SS link's free float may run to in a milestone (#4183).

    The free-float face of the same midnight tie. An end-of-day milestone at
    instant ``I`` (``A -FS-> M``, shown the end of Friday for Saturday midnight)
    changes its shown day without its instant moving when a start-of-day proposal
    reaches ``I``: two proposals at one midnight resolve to the start-of-day
    reading (:func:`_place_milestone`), so ``M`` flips to the start of Monday. Its
    ``early_start`` moves, and so does the reading any zero-lag milestone after it
    inherits. Inverting such a link against ``I`` itself counted that flip as free.

    So when this link would read ``I`` as start of day, computed exactly as
    :func:`_place_milestone` reads it (SS from work, a lagged SS from a milestone,
    or a zero-lag link carrying a start-of-day predecessor milestone's reading),
    the latest proposal that leaves ``M`` alone is one day before ``I``. An FS link
    from work, or any link into a milestone already read as start of day, keeps
    ``I``: a tie there changes nothing. The slipping predecessor milestone keeps
    its early reading, as :func:`_float_late_instant` assumes for total float.
    """
    instant, start_display = succ_early
    if start_display or dep_type not in _START_ANCHORED:
        return instant
    if own is not None and lag == timedelta(0):
        base_display = own[1]
    else:
        base_display = dep_type == DependencyType.SS
    if not _start_reading(instant, base_display, succ_cal):
        return instant
    return _safe_offset(instant, -_ONE_DAY)


def _late_display(
    late_instant: date, task: Task, early: _Instant, cal: Calendar, project_finish: date
) -> date:
    """The day a milestone's late instant is shown on.

    A late instant at the same working-time position as the early one is zero
    float and is shown on the early day — this also keeps a milestone floored at a
    non-working actual (a Saturday ``actual_start``) a single point. Otherwise the
    milestone is shown the way it is shown early, except that a start-of-day
    reading is never shown past the project finish: the latest instant is often
    the end of the finish day, which is shown as that day.

    A start-of-day reading is shown on the first working day at or after the
    instant, exactly as :func:`_instant_day` shows an early one. A late instant on
    a non-working midnight (Saturday 00:00, reached through a calendar-day lag or
    a data date) was shown on the Friday before it, while ``total_float`` runs to
    the midnight itself, so the milestone reported one working day more float than
    the span between its shown early and late starts (#4528). Saturday 00:00 and
    Monday 00:00 are one working-time position, and a milestone pinned to that
    Monday links from Saturday midnight (the floor rule, #4690), so showing it on
    Monday names a date it can really be moved to without moving the finish.
    """
    assert task.early_start is not None
    if _next_working_day(late_instant, cal) == _next_working_day(early[0], cal):
        return task.early_start
    if early[1]:
        shown = _next_working_day(late_instant, cal)
        if shown <= project_finish:
            return shown
    return _prev_working_day(_safe_offset(late_instant, -_ONE_DAY), cal)


def _finish_instant(task_map: dict[str, Task], instants: dict[str, _Instant]) -> date:
    """The instant the project ends: the latest task finish, milestones as instants.

    ``project_finish`` is a *day* — the latest ``early_finish`` — and a milestone at
    the start of that day ends the project at its start, not its end. Seeding late
    dates at the end of the finish day would give the work before it a day of
    float it does not have.
    """
    latest: date | None = None
    for tid, t in task_map.items():
        assert t.early_finish is not None
        own = instants.get(tid)
        end = _safe_offset(t.early_finish, _ONE_DAY) if own is None else own[0]
        latest = end if latest is None or end > latest else latest
    assert latest is not None
    return latest


def _place_milestone(
    node_id: str,
    task_map: dict[str, Task],
    g: _DiGraph,
    cal: Calendar,
    es_floors: list[date],
    links: dict[str, _Instant],
    cal_for: Callable[[str], Calendar],
    start_floor: date | None = None,
    completed_only: bool = False,
) -> tuple[_Instant, date, _Instant]:
    """Place a zero-duration task as an instant: ``(shown, day, link)``.

    ``shown`` is ``(instant, start_display)``, the position the milestone is shown at
    on ``day``; ``link`` is the instant its own successors measure from, read off
    ``links`` for each predecessor milestone in turn.

    Each floor and each incoming link proposes an instant, and the latest wins:

    * floors (project start, data date, SNET, a recorded actual start) propose the
      start of their day, shown on that day;
    * FS/SS links propose ``anchor + lag`` (:func:`_edge_anchor`) — shown at the end
      of the previous working day after FS from work, at the start of the day after
      SS from work, and — only at zero lag, where the proposed instant is the very
      same midnight the predecessor milestone occupies — the way that predecessor is
      shown; a *lagged* link out of a milestone proposes a different midnight and
      falls back to the FS/SS-from-work rule, or the composed lag would inherit a
      display quirk (Sunday/Monday snapping, #4173) that belongs to the
      predecessor's own instant and not to this one (#4079 fuzz regression). Every
      case is subject to the same override: an instant just after non-working time
      is always shown at the start of the next working day (:func:`_start_reading`,
      #4173);
    * FF links propose exactly what FS would (:func:`_milestone_link`), and SF links
      the midnight closing their anchor day plus the lag, read like FS from work —
      raw instants, never snapped to a working day (#4272,
      :func:`_milestone_proposal`).

    Two proposals at the same midnight resolve to the start-of-day reading, so a
    milestone floored at the data date or an SNET day is never shown before it.
    Because the instant is a raw midnight and never rounded, lags compose through a
    milestone exactly as they would without it.

    The **project-start floor** (``start_floor``) only places the milestone where it
    is *shown* (#4225). ``es_floors`` holds the others — data date, SNET, a recorded
    actual start — which are facts about when the milestone can happen, so they bind
    ``link`` as well. A data date at or before the project start is not among them,
    nor is such an SNET unless the milestone is SF-linked (:func:`_floor_above_start`,
    #4635): it is the project-start floor, and binding ``link`` with it measured every
    successor's lag from before the plan opened. The project start is a display
    bound: nothing is shown before the plan opens, but every successor carries that
    same floor itself, so a milestone held at it by the floor alone has nothing to
    add downstream. Measuring
    a successor's lag from the floored instant instead made the milestone a node
    that moved its successor: with ``A`` placed before the project start (an
    SF-linked task, #4218, or a negative lag), ``A -FS(2cd)-> B`` and
    ``A -FS-> M -FS(2cd)-> B`` put ``B`` a working day apart. ``link`` is therefore
    the latest proposal *without* the project-start floor, and ``shown`` with it —
    the same raw-versus-shown split :func:`_start_reading` keeps for a display-only
    snap (#4173). When nothing but the project-start floor proposes, the two are
    the same instant.

    A floor that holds a linked milestone links from the earliest midnight that is
    the same working-time point as the floor, or from the latest link proposal when
    that is later (#4690, #4883, :func:`_equivalent_link`); only ``shown`` takes the
    floor itself. Recording or pinning the day a milestone is already shown on — an
    ``actual_start``, or a ``planned_start`` — is such a floor, and linking from it
    moved every successor with a calendar-day lag: ``A -FS+1d-> M`` puts ``M`` at
    Sunday 00:00, shown at the start of Monday, and a Monday floor measured
    ``M -FS+1d-> B`` from Monday instead, a working day later. Linking from the
    proposal only when it tied the floor (#4690 as first written) made the link
    instant jump *back* from Monday to Saturday as a predecessor slipped into the
    tie, moving successors earlier (#4883); the earliest equivalent midnight is the
    one instant that agrees with every tie and never decreases. A milestone with no
    predecessor links from that earliest midnight too (#5094), unless the floor is
    the project start: linking from the floor itself made adding a predecessor that
    does not hold the milestone move its successors, and pinning the milestone on
    its shown late start (read from an instant such as Saturday 00:00, the start of
    Monday) moved the finish.

    ``completed_only`` limits the links to completed predecessors — the reading a
    closed milestone's link instant is taken from (:func:`_closed_milestone_link`,
    #4690). A closed milestone's day *edge* reads no predecessor at all: the
    sign-off pin decides it (ADR-0136, #5017).
    """
    best: tuple[date, bool, date] | None = None
    pred_best: tuple[date, bool, date] | None = None

    def offer(candidate: tuple[date, bool, date]) -> None:
        nonlocal best
        if best is None or candidate[:2] > best[:2]:
            best = candidate

    for floor in es_floors:
        offer((floor, True, floor))

    for pred_id in g.predecessors(node_id):
        pred = task_map[pred_id]
        if completed_only and not _is_complete(pred):
            continue
        proposal = _link_proposal(pred_id, node_id, task_map, g, cal, links, cal_for)
        offer(proposal)
        if pred_best is None or proposal[:2] > pred_best[:2]:
            pred_best = proposal

    link = best
    held_by = max(es_floors) if es_floors else None
    if pred_best is not None:
        equivalent = _equivalent_link(pred_best, held_by, start_floor, cal)
        if equivalent is not None:
            link = (equivalent[0], equivalent[1], pred_best[2])
    elif held_by is not None and held_by != start_floor:
        # Nothing precedes the milestone, so the floor holds it outright: it links
        # from the floor's earliest equivalent midnight, as a floor holding a
        # predecessor's earlier proposal does (#5094). Linking from the floor itself
        # made a non-binding predecessor change the successors, and pinning the
        # milestone on its shown late start moved the finish.
        earliest = _earliest_equivalent_midnight(held_by, cal)
        if earliest < held_by:
            link = (earliest, True, held_by)
    if start_floor is not None:
        offer((start_floor, True, start_floor))
    # start_floor is given for every task except an SF-linked one (#4218), and that one
    # has at least one SF link, which offers a candidate.
    assert best is not None
    # `resolved` and `link` both still read as `tuple[...] | None` to SonarPython
    # here: `best` is reassigned via `nonlocal` from inside the `offer()` closure,
    # and its dataflow analysis does not carry this assert's narrowing across that
    # closure boundary — rebinding to a fresh name (`resolved`, #4259) did not clear
    # it either, since `link = best` above captured the same unnarrowed type before
    # the assert ever ran. Genuinely non-Optional below: every call path offers at
    # least one candidate (an `es_floors` entry, a predecessor edge, or
    # `start_floor`) before this line, per the docstring and the `assert` itself.
    resolved = best
    shown = (resolved[0], resolved[1])  # NOSONAR
    if link is None:
        return shown, resolved[2], shown  # NOSONAR
    return shown, resolved[2], (link[0], link[1])  # NOSONAR


def _link_proposal(
    pred_id: str,
    node_id: str,
    task_map: dict[str, Task],
    g: _DiGraph,
    cal: Calendar,
    links: dict[str, _Instant],
    cal_for: Callable[[str], Calendar],
) -> tuple[date, bool, date]:
    """``(instant, start_display, day)`` the link from ``pred_id`` proposes for a milestone.

    One link's candidate in :func:`_place_milestone`, read on the milestone's
    calendar ``cal``; ``day`` is the day it is shown on (:func:`_instant_day`).
    """
    pred = task_map[pred_id]
    dep: Dependency = g[pred_id][node_id]["dep"]
    assert pred.early_start is not None and pred.early_finish is not None
    raw, start_display = _milestone_proposal(
        dep.dep_type,
        dep.lag,
        _link_start(pred),
        pred.early_finish,
        links.get(pred_id) if _reads_instant(pred, dep.dep_type) else None,
        cal_for(pred_id),
        cal,
    )
    return raw, start_display, _instant_day(raw, start_display, cal)


def _earliest_equivalent_midnight(floor: date, cal: Calendar) -> date:
    """The earliest midnight that is the same working-time point as ``floor`` (#4883).

    ``floor`` is a start-of-day floor. Every midnight back to the close of the last
    working day before it reaches the start of ``floor`` through non-working time
    only: Saturday 00:00, Sunday 00:00 and the start of Monday on a Monday-to-Friday
    week. The earliest of them is the close of that working day, which is ``floor``
    itself when the day before it is a working day. A floor on a non-working day (a
    weekend ``actual_start``, kept verbatim) is read the same way, back to the start
    of the non-working run that holds it: a Sunday floor's earliest equivalent is
    Saturday 00:00, as a Monday floor's is. Treating a non-working floor as having
    no earlier equivalent made the map from floor to link go backward from Sunday
    to Monday, so recording a milestone's ``actual_start`` a day later moved its
    successors earlier (#4883).
    """
    return _safe_offset(_prev_working_day(_safe_offset(floor, -_ONE_DAY), cal), _ONE_DAY)


def _equivalent_link(
    proposal: tuple[date, bool, date],
    floor: date | None,
    start_floor: date | None,
    cal: Calendar,
) -> _Instant | None:
    """The instant a milestone held by ``floor`` links from, or ``None`` (#4690, #4883).

    ``proposal`` is the latest link proposal ``(instant, start_display, day)`` from
    :func:`_place_milestone`, on the milestone's calendar ``cal``. ``None`` when the
    floor does not hold the link (the proposal is at or after it), or when the floor
    has no earlier equivalent midnight (the day before it is a working day) and the
    link is the floor itself.

    Otherwise the floor and every midnight back to the close of the last working day
    before it are one working-time point, on a working or a non-working floor alike
    (:func:`_earliest_equivalent_midnight`):
    they differ only in the calendar days a lag out of the milestone counts from
    (#2534). The floor holds nothing a link there would not, so the milestone links
    from the latest proposal, raised to that earliest midnight and read as the
    start of a day. A proposal inside the window keeps its own midnight, so pinning
    or recording the day a milestone is already shown on moves nothing (#4690).
    One below the window links from its earliest midnight rather than the floor:
    that is what makes the link instant non-decreasing in the proposal, so a
    slipping predecessor can never move the milestone's successors earlier (#4883).
    The cost is that a successor on a wider calendar, or behind a calendar-day lag,
    can sit in the non-working days before a floored milestone's shown day.

    A proposal held below the project-start floor ``start_floor`` when that is
    ``floor`` keeps its own instant and its own reading: the project-start floor only
    bounds where a milestone is shown (#4225), and every successor carries it itself.
    That includes an end-of-day proposal on the floor's very midnight, which the
    floor outranks only in the reading. Taking the floor's start-of-day reading there
    made recording an ``actual_start`` on the shown day move a successor milestone the
    project start does not hold (an SF-linked one, #4218) from the end of the previous
    working day to the start of this one.
    """
    if floor is None:
        return None
    if start_floor is not None and start_floor == floor and (start_floor, True) > proposal[:2]:
        return proposal[0], proposal[1]
    if proposal[0] >= floor:
        return None
    earliest = _earliest_equivalent_midnight(floor, cal)
    if earliest >= floor:
        return None
    return max(proposal[0], earliest), True


def _closed_milestone_link(
    node_id: str,
    task_map: dict[str, Task],
    g: _DiGraph,
    cal: Calendar,
    links: dict[str, _Instant],
    cal_for: Callable[[str], Calendar],
    recorded: date,
    start_floor: date | None,
    handed_back: date | None = None,
    handed_back_at_day_end: bool = False,
) -> _Instant:
    """The instant a milestone closed at the start of ``recorded`` links from (#4690, #5089).

    With a hand-back (``handed_back``, the ``live_link_on`` the caller's previous
    run returned as ``milestone_link_on``) no predecessor is read (#5089): the
    milestone links from that midnight, clamped into the midnights that are the same
    working-time point as the start of ``recorded`` — the recorded day and the
    non-working run before it (:func:`_earliest_equivalent_midnight`) — so the pin
    and the hand-back alone decide every successor, and a lag edit or a recorded
    finish change on a completed predecessor moves none of them. Signed off on the
    day it was shown, the hand-back is the live midnight and is kept, which is
    #4690's guarantee. Signed off on another day it is clamped: a later sign-off
    links from the earliest equivalent midnight, an earlier one from the start of
    its recorded day. On the project-start day it is not clamped below, since the
    project start only bounds where a milestone is shown (#4225,
    :func:`_equivalent_link`). The clamp is read-time only: the forward pass returns
    the hand-back unchanged as ``milestone_link_on``, so a clamp that a moved
    project start forced is undone when the start moves back, and a signed-off
    milestone's successors stay a function of its pin, the hand-back and the
    current project start alone.

    ``handed_back_at_day_end`` (``live_link_at_day_end``, that run's
    ``milestone_link_at_day_end``) is the edge that midnight was read on. A zero-lag
    link into another milestone passes it on (:func:`_milestone_proposal`), so a
    successor milestone nothing else holds is shown a working day later without it.
    It can only be True live on the project-start day, the one floor that shows a
    milestone at the start of a day while its links keep a proposal read at the end
    of the one before; it cannot be told from the midnight, because an SS link
    proposes the same one as a start. So it is honored there, on an unclamped
    midnight, and anywhere else the sign-off reads as the start it is pinned to.
    Everything below is the reading without a hand-back.

    Closing records the *day* a milestone happened, but its live link instant is a
    raw midnight that can fall before that day's start: ``A -FS+1d-> M`` with ``A``
    finishing on Friday puts ``M`` at Sunday 00:00, shown at the start of Monday
    (#4173). Linking from the recorded Monday instead measured every calendar-day
    lag out of ``M`` from a day later, so marking ``M`` done on the day it was
    shown moved its successors, and the project finish with them.

    The instant is re-read from the facts: the completed predecessors placed with
    the recorded day as a start-of-day floor. When one of them proposes an earlier
    midnight shown on the recorded day (:func:`_equivalent_link`), that is the
    instant the live milestone linked from, and the closed one keeps it. With
    nothing before it, the recorded day is the floor that holds it, and it links
    from that day's earliest equivalent midnight, as it did live (#5094). A
    milestone a later floor held links from the recorded day.

    Open work is not a fact (#4525): reading its forecast would let a slip of it
    move a closed milestone's successors. So while any predecessor is still open
    the milestone links from the start of its recorded day, as it did before #4690,
    and a lag out of it can count from a different midnight than it did live. The
    hand-back above is the fix for that case (#4740); without one there is no fact
    to recover the live midnight from. Linking from the close of the working day
    before instead matched the live instant on some shapes and broke more than it
    fixed.
    ``start_floor`` is the project-start floor, ``None`` for an SF-linked milestone
    (#4218), as :func:`_place_milestone` takes it.

    This does not reopen the sign-off pin (ADR-0136, #5017): the pin decides the
    working-time point — the start of the recorded day — and this only chooses
    which of the midnights that *are* that point (the recorded day's start and the
    non-working run before it, :func:`_earliest_equivalent_midnight`) a calendar-day
    lag counts from. The choice is non-decreasing in every proposal, and a proposal
    shown on a later day than the recorded one can only lose the earlier-midnight
    test below, so it leaves the start of the recorded day: a later actual finish
    on a predecessor never moves a successor earlier.
    """
    if handed_back is not None:
        lowest = (
            handed_back
            if start_floor is not None and recorded == start_floor
            else _earliest_equivalent_midnight(recorded, cal)
        )
        # On the project-start day ``lowest`` is the hand-back, so only the recorded
        # day itself can clamp it.
        at_day_end = (
            handed_back_at_day_end
            and start_floor is not None
            and recorded == start_floor
            and handed_back <= recorded
        )
        return min(max(handed_back, lowest), recorded), not at_day_end
    if any(not _is_complete(task_map[p]) for p in g.predecessors(node_id)):
        return recorded, True
    _, _, link = _place_milestone(
        node_id, task_map, g, cal, [recorded], links, cal_for, start_floor, completed_only=True
    )
    # A link on the recorded midnight keeps its reading: an end-of-day one is the
    # proposal the project start alone outranked (:func:`_equivalent_link`).
    return link if link[0] <= recorded else (recorded, True)
