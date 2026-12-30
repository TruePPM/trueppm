"""Kill tests for the ``derive.py`` mutants the #4146 nightly still reported alive.

Two halves, deliberately kept apart:

* **Networks** scheduled through the public :func:`derive_value`. Each one is the
  smallest project found that separates a surviving mutant from the real code,
  and each assertion names every candidate term (kind, source, imposed date,
  slack, binding flag) — a value-only check is what let these survive, because
  the right date is routinely reachable by the wrong term.
* **Helpers called directly**, for branches no scheduled network reaches: the
  milestone late-window floor in ``_derive_backward``, the negative-slack branch
  of ``_inverse_link_constraint``, the ``target=None`` fallback of
  ``_flag_binding``, and the guards that refuse an unscheduled task. The engine
  floors a milestone's late instant at its early instant and bounds every live
  successor's early window by the milestone's own forward edge, so a successor
  bound below the early instant never occurs in a real result (~12,000 random
  networks and a sweep of cross-calendar and weekend-actual cases produced none).
  The derivation carries those branches anyway, mirroring the engine's
  ``max(min(bounds), early)``; this file pins what they emit, in the same
  style as ``test_derive_hardening.py``'s pullback tests.

Mutants judged equivalent — no input distinguishes them — are listed at the end
of this docstring, so the next reader of a mutation report does not re-derive
them:

* ``_cal_for`` default ``calendar`` → ``None``: ``_resolve_task_calendars`` maps
  every task id, so the default is never read (killed directly here anyway).
* ``_derive_scheduled_start`` ``is_binding=False`` omitted: ``False`` is the
  field default.
* ``_pred_forward_contribution`` ``key = ""`` / ``keys is not None or key is not
  None``: keys are read only when the target is a milestone, and then every link
  sets a real key.
* ``_derive_forward`` ``if ctxs or True``, ``zip(strict=...)``: ``any([])`` is
  ``False``, and ``_milestone_context`` builds one context per predecessor.
* ``_derive_forward`` / ``_derive_backward`` ``early_finish`` ↔ ``early_start``
  and ``late_start`` ↔ ``late_finish`` inside the milestone branch: a
  milestone's two dates are one instant.
* ``_derive_backward_finish_fallback`` ``want_start=None``: falsy, same as
  ``False``.
* ``_backward_successor_terms`` / ``_derive_free_float`` passing ``None`` as the
  dependency type to ``refs``: no ``refs`` implementation reads it.
* ``_prefloor_late_window`` ``<`` → ``<=``: at equality the LS-pullback branch
  recomputes ``min(finish_from_start(start_from_finish(lf)), lf)``, which is
  ``lf`` on the working-day ``lf`` every backward term is snapped to.
* ``_late_window_floor_binding`` ``(value is None and early is None) or value !=
  early``: equal to the original for every combination of ``None``.
* ``_inverse_link_constraint`` ``latest < early`` → ``<=``: at equality both
  branches count zero working days.
* ``_derive_free_float``'s three ``assert`` ``and`` → ``or`` mutants: the callee
  ``_inverse_link_constraint`` re-asserts the same four dates.
* ``_milestone_context`` ``own_instants = ""``: falsy, so ``_derive_total_float``
  falls back exactly as for ``None``. ``own is not None or task.id in
  late_instants``: ``late_instants`` only holds milestones ``instants`` holds, and
  no completed milestone reached the branch in the random search.
* ``derive_value`` ``Quantity(Quantity.X)``: returns the member.
  ``result.project_finish`` → ``None``: ``_backward_successor_terms`` reads it only
  when ``finish_instant`` is falsy, and ``_milestone_context`` always supplies one.
  ``next(..., )`` without a default: every derivation branch flags a binding.
* ``_ScheduleIndex`` ``has_instants`` always true: the replay is keyed
  on the whole project since #4157, so the mutant only adds it to a project with
  no milestone — where ``engine._finish_instant`` over no instants is
  ``project_finish + 1``, the seed the original computes directly. Before #4157
  the replay was keyed on the target's neighbors, and this mutant was the one
  that exposed a terminal milestone's finish instant going unseen
  (``test_milestone_instant``'s #4157 tests now pin that defect).

Judged equivalent for the #5571 survivors:

* ``_derive_free_float`` ``detached`` ``and`` → ``or``: it is read only for a
  recorded start, where a ``milestone`` task is work with nothing remaining, so
  ``_reads_instant`` is already false for every start-fixed link.
* ``_derive_scheduled_start`` ``percent_complete or 1.0``: a falsy percent returned
  earlier. ``_derive_total_float`` ``is_binding=False`` omitted: the field default.
* ``_forward_floor_contribs`` ``include_project_start=False`` default: the one
  caller always passes it.
* ``_ScheduleIndex.describes`` ``zip(strict=...)``: both tuples come from ``_held``.
* ``_ScheduleIndex._milestone_maps`` with no instants: a falsy ``finish_instant``
  is replaced by the same ``project_finish + 1`` seed, and ``successors`` is read
  only for a milestone with a late instant, of which there are none.
* ``_ScheduleIndex._held`` ``if project.tasks or True``: differs only for a project
  emptied after :func:`schedule`, which ``derive_value`` leaves undefined.
* ``_derive_scheduled_start`` ``full_days > 0`` → ``>= 0``: at ``full_days == 0``
  the added branch elapses no days and ``engine._compute_scheduled_start`` (whose
  own guard is still ``> 0``) makes the same ``_start_from_finish(early_finish, 0,
  cal)`` call the line above it made.
* ``_milestone_context`` ``late_refs`` ``_reads_instant(task, None)``: differs only
  for a detached-start task on an SS or SF link, and ``_derive_backward`` drops
  those successors before ``late_refs`` sees them.
* ``_milestone_context`` ``early_refs`` ``_reads_instant(...) or True`` /
  ``_reads_instant(task, None)``: same pair, and ``_derive_free_float`` skips an SS
  or SF link from a detached-start task before calling ``early_refs``.
* ``_milestone_context`` the ``instants.get(p.id)`` default of
  ``link_instants.get`` dropped or replaced: ``engine._forward_pass`` writes a link
  instant for every instant it writes, and nothing else writes either map, so the
  default is never returned.
"""

from __future__ import annotations

import dataclasses
from datetime import date, timedelta

import pytest

from trueppm_scheduler import (
    Calendar,
    ContributionKind,
    Dependency,
    DependencyType,
    InvalidScheduleInput,
    Project,
    Quantity,
    Task,
    UnknownTaskError,
    derive_value,
    schedule,
)
from trueppm_scheduler.derive import (
    DerivationContribution,
    _backward_successor_terms,
    _cal_for,
    _derive_backward,
    _derive_backward_finish_fallback,
    _derive_backward_start_fallback,
    _derive_forward,
    _derive_free_float,
    _derive_scheduled_start,
    _derive_total_float,
    _flag_binding,
    _inverse_link_constraint,
    _late_dates,
    _late_window_floor_binding,
    _LinkContext,
    _milestone_context,
    _pred_forward_contribution,
    _ScheduleIndex,
)

MON = date(2026, 1, 5)
FOUR = Calendar(working_days=0b0001111)  # Mon-Thu
SIX = Calendar(working_days=0b0111111)  # Mon-Sat


def _task(tid: str, days: int, **kwargs: object) -> Task:
    t = Task(id=tid, name=tid, duration=timedelta(days=days))
    for key, value in kwargs.items():
        setattr(t, key, value)
    return t


def _dep(
    pred: str, succ: str, dep_type: DependencyType = DependencyType.FS, lag: int = 0
) -> Dependency:
    return Dependency(
        predecessor_id=pred, successor_id=succ, dep_type=dep_type, lag=timedelta(days=lag)
    )


def _project(tasks: list[Task], deps: list[Dependency], **kwargs: object) -> Project:
    return Project(
        id="p",
        name="p",
        start_date=MON,
        tasks=tasks,
        dependencies=deps,
        **kwargs,  # type: ignore[arg-type]
    )


Row = tuple[str, str | None, str | None, int | None, bool]


def _rows(project: Project, task_id: str, q: Quantity) -> tuple[object, list[Row]]:
    """``(value, [(kind, source, imposed, slack, is_binding), ...])`` for one cell.

    Also asserts the derived value is the engine's own and that exactly one term
    binds, so no row table can encode a value the engine does not report.
    """
    result = schedule(project)
    d = derive_value(project, task_id, q, result)
    engine = next(t for t in result.tasks if t.id == task_id)
    if q in (Quantity.TOTAL_FLOAT, Quantity.FREE_FLOAT):
        assert d.value == getattr(engine, q.value).days
    elif q is not Quantity.SCHEDULED_START:
        assert d.value == getattr(engine, q.value).isoformat()
    if q is not Quantity.TOTAL_FLOAT:  # total float cites both ends as binding
        assert [c for c in d.contributions if c.is_binding] == [d.binding]
    return d.value, [
        (
            c.kind,
            c.source_task_id,
            c.imposed_date.isoformat() if c.imposed_date else None,
            c.slack_days,
            c.is_binding,
        )
        for c in d.contributions
    ]


# ---------------------------------------------------------------------------
# Networks through the public API
# ---------------------------------------------------------------------------


def test_a_floor_beats_a_finish_anchored_link_proposing_the_same_midnight() -> None:
    # FF from A (finishing Wed) proposes the end of Wednesday — Thursday's midnight
    # read end-of-day. The SNET floor proposes the start of Thursday: the same
    # midnight, and a start-of-day reading outranks it, so the floor binds and the
    # milestone shows on Thursday. Pins the FF key as (finish + 1, end-of-day) and
    # a floor's key as (day, start-of-day).
    project = _project(
        [_task("A", 3), _task("M", 0, planned_start=date(2026, 1, 8))],
        [_dep("A", "M", DependencyType.FF)],
    )
    for q in (Quantity.EARLY_START, Quantity.EARLY_FINISH):
        assert _rows(project, "M", q) == (
            "2026-01-08",
            [
                ("project_start", None, "2026-01-05", None, False),
                ("planned_start_snet", None, "2026-01-08", None, True),
                ("predecessor_ff", "A", "2026-01-07", None, False),
            ],
        )


def test_a_finish_anchored_link_outranks_a_start_link_one_midnight_earlier() -> None:
    # SF from A (starting Mon) with a positive lag counts from A's start instant,
    # Monday's midnight (#4333); +1 lag → Tuesday's midnight, read as the end of
    # Monday (#4272: the raw instant, never snapped).
    # The FS link from milestone M1 proposes Monday's midnight, the start of Monday.
    # Both display Monday; only the instant comparison picks SF. The SF link binds,
    # so the project-start floor is waived and is not a candidate at all (#4220).
    project = _project(
        [_task("A", 5), _task("M1", 0), _task("M2", 0)],
        [_dep("A", "M2", DependencyType.SF, 1), _dep("M1", "M2")],
    )
    for q in (Quantity.EARLY_START, Quantity.EARLY_FINISH):
        assert _rows(project, "M2", q) == (
            "2026-01-05",
            [
                ("predecessor_fs", "M1", "2026-01-05", None, False),
                ("predecessor_sf", "A", "2026-01-05", None, True),
            ],
        )


def test_a_milestone_predecessor_passes_on_its_own_start_of_day_reading() -> None:
    # M1 sits at the start of Monday (held by the project-start floor). An FS link
    # out of it reads the way M1 is shown — start of day — not the end-of-day
    # reading FS from ordinary work takes, so M2 shows on Monday, not Friday. The
    # floor ties on the instant; the tie goes to the real link.
    project = _project([_task("M1", 0), _task("M2", 0)], [_dep("M1", "M2")])
    for q in (Quantity.EARLY_START, Quantity.EARLY_FINISH):
        assert _rows(project, "M2", q) == (
            "2026-01-05",
            [
                ("project_start", None, "2026-01-05", None, False),
                ("predecessor_fs", "M1", "2026-01-05", None, True),
            ],
        )


def test_milestone_total_float_is_measured_between_instants() -> None:
    # A Sunday data date puts the milestone's early instant on Sunday while it is
    # shown Monday. The project's finish instant is Saturday midnight, but M reads
    # as start of day, so at Saturday midnight it would be shown Monday and move
    # the finish: its own float stops at Friday midnight (#4183). Sunday to Friday
    # midnight is 4 working days, and the derivation must cite the engine's value.
    project = _project([_task("M", 0), _task("A", 5)], [], status_date=date(2026, 1, 11))
    assert _rows(project, "M", Quantity.TOTAL_FLOAT) == (
        4,
        [
            ("early_start", None, "2026-01-12", 4, True),
            ("late_start", None, "2026-01-16", None, False),
        ],
    )
    assert _rows(project, "M", Quantity.FREE_FLOAT) == (
        4,
        [("total_float", None, None, 4, True)],
    )


def test_a_milestone_successors_sf_reference_is_the_raw_day_its_instant_closes() -> None:
    # M runs on a Mon-Thu calendar and its late instant is Saturday midnight 01-10,
    # held there by ``M -FS+2-> B``. An SF link into M proposes a raw instant
    # (#4272), so the finish reference A's late start inverts against is the day
    # that instant closes — Friday — not the last working day before it on M's
    # calendar (Thursday). Snapping it to Thursday, as the engine did before #4272,
    # cited A's late start a day early.
    #
    # The instant sits a week before the Friday 01-16 finish, so the end-of-day
    # read cap (#4344, #4431) cannot bind: at the finish it would legitimately move
    # the reference back to Thursday and hide the #4272 snap behind it.
    project = _project(
        [_task("A", 1, calendar_id="four"), _task("M", 0, calendar_id="four"), _task("B", 5)],
        [_dep("A", "M", DependencyType.SF, 4), _dep("M", "B", DependencyType.FS, 2)],
        calendars={"four": FOUR},
    )
    assert _rows(project, "A", Quantity.LATE_START) == (
        "2026-01-06",
        [
            ("project_finish", None, "2026-01-15", None, False),
            ("successor_sf", "M", "2026-01-06", None, True),
        ],
    )
    assert _rows(project, "A", Quantity.LATE_FINISH) == (
        "2026-01-06",
        [
            ("project_finish", None, "2026-01-15", None, False),
            ("successor_sf", "M", "2026-01-06", None, False),
            ("duration_from_late_start", "M", "2026-01-06", 1, True),
        ],
    )


def test_a_milestone_successors_early_references_use_its_own_calendar() -> None:
    # The free-float twin of the test above: M (Mon-Sat calendar) sits at Sunday's
    # midnight, so its finish reference is Saturday on its own calendar, Friday on
    # the default one.
    project = _project(
        [_task("A", 1), _task("M", 0, calendar_id="six"), _task("L", 5)],
        [_dep("A", "M", DependencyType.SF, 1)],
        status_date=date(2026, 1, 11),
        calendars={"six": SIX},
    )
    assert _rows(project, "A", Quantity.FREE_FLOAT) == (
        0,
        [("successor_free_slack", "M", "2026-01-12", 0, True)],
    )


def test_a_non_driving_ff_term_does_not_bind_the_finish() -> None:
    # The FF link imposes Monday; B's own duration carries it to Friday. The finish
    # is the duration expansion, and the FF term must stay unflagged.
    project = _project([_task("A", 1), _task("B", 5)], [_dep("A", "B", DependencyType.FF)])
    assert _rows(project, "B", Quantity.EARLY_FINISH) == (
        "2026-01-09",
        [
            ("project_start", None, "2026-01-05", None, False),
            ("predecessor_ff", "A", "2026-01-05", None, False),
            ("duration_from_early_start", None, "2026-01-09", 5, True),
        ],
    )


def test_a_completed_successor_listed_first_does_not_hide_the_live_ones() -> None:
    # X is done and comes first in the dependency list; it is skipped, and the scan
    # must carry on to B rather than stop at it.
    project = _project(
        [_task("A", 2), _task("X", 1, percent_complete=100.0), _task("B", 2)],
        [_dep("A", "X"), _dep("A", "B")],
    )
    assert _rows(project, "A", Quantity.LATE_FINISH) == (
        "2026-01-06",
        [
            ("project_finish", None, "2026-01-08", None, False),
            ("successor_fs", "B", "2026-01-06", None, True),
        ],
    )
    assert _rows(project, "A", Quantity.FREE_FLOAT) == (
        0,
        [("successor_free_slack", "B", "2026-01-06", 0, True)],
    )


def test_an_ss_link_out_of_a_started_task_is_not_a_late_date_term() -> None:
    # A started on a Saturday (kept verbatim) and finishes Monday. Until #4523 the SS
    # link to B pulled A's late start to Friday, below its early start, and the
    # engine floored both late dates to the early window. The link now measures from
    # the recorded start, which A's remaining work cannot move, so it bounds neither
    # late date and is not a term: A's late dates come from the project finish.
    project = _project(
        [_task("A", 1, actual_start=date(2026, 1, 10), percent_complete=50.0), _task("B", 3)],
        [_dep("A", "B", DependencyType.SS, 4)],
    )
    assert _rows(project, "A", Quantity.LATE_START) == (
        "2026-01-20",
        [
            ("project_finish", None, "2026-01-20", None, False),
            ("duration_from_late_finish", None, "2026-01-20", 1, True),
        ],
    )
    assert _rows(project, "A", Quantity.LATE_FINISH) == (
        "2026-01-20",
        [("project_finish", None, "2026-01-20", None, True)],
    )
    # Nor does it limit A's free float. B is measured from the start of Monday,
    # the working-time reading of the Saturday start (#4702): Mon + 4 = Fri.
    assert _rows(project, "A", Quantity.FREE_FLOAT) == (6, [("total_float", None, None, 6, True)])
    assert _rows(project, "B", Quantity.EARLY_START) == (
        "2026-01-16",
        [
            ("project_start", None, "2026-01-05", None, False),
            ("predecessor_ss", "A", "2026-01-16", None, True),
        ],
    )


def test_the_late_window_floor_cites_each_side_at_its_own_early_date() -> None:
    # Called directly: #4523 removed the one route a scheduled network had to this
    # floor for work (an SS pullback out of an in-progress task; the seeded search in
    # test_started_link_anchor.py hit it on 6 of 2,000 networks before and none
    # after). A's early window is Saturday..Monday and an
    # SS term pulls its pre-floor late start to Friday, so both sides are floored and
    # each must cite its own early date — Saturday for the start, Monday for the finish.
    a = _task("A", 1, actual_start=date(2026, 1, 10), percent_complete=50.0)
    a.early_start = a.late_start = date(2026, 1, 10)
    a.early_finish = a.late_finish = date(2026, 1, 12)
    lf = [DerivationContribution(kind="project_finish", imposed_date=date(2026, 1, 16))]
    ls = [DerivationContribution(kind="successor_ss", imposed_date=date(2026, 1, 9))]
    cal = Calendar(working_days=0b0011111)
    start = _late_window_floor_binding(a, lf, ls, cal, want_start=True)
    finish = _late_window_floor_binding(a, lf, ls, cal, want_start=False)
    assert start is not None and start.kind == "late_window_floor"
    assert start.imposed_date == date(2026, 1, 10)
    assert finish is not None and finish.kind == "late_window_floor"
    assert finish.imposed_date == date(2026, 1, 12)
    assert start.is_binding is True and finish.is_binding is True
    # No candidate term reproduces either date, so each side's fallback is the floor.
    assert _derive_backward_start_fallback(a, lf, ls, cal) == [start]
    assert _derive_backward_finish_fallback(a, lf, ls, cal) == [finish]


def test_ss_from_a_status_dated_recorded_start_cites_the_actual() -> None:
    # #4523: A started 01-05 and the data date is 01-07, so A's early start (01-07)
    # and its recorded start differ — the case that tells the two anchors apart. B's
    # SS term must cite 01-05 + 10 = 01-15 as binding; from the early start it would
    # be 01-17 → 01-19 and not bind. The link sets no late date on A (its start is
    # history), so A's late dates cite only the project finish.
    project = _project(
        [_task("A", 20, actual_start=date(2026, 1, 5), percent_complete=20.0), _task("B", 30)],
        [_dep("A", "B", DependencyType.SS, 10)],
        status_date=date(2026, 1, 7),
    )
    assert _rows(project, "B", Quantity.EARLY_START) == (
        "2026-01-15",
        [
            ("project_start", None, "2026-01-05", None, False),
            ("data_date", None, "2026-01-07", None, False),
            ("predecessor_ss", "A", "2026-01-15", None, True),
        ],
    )
    assert _rows(project, "A", Quantity.LATE_FINISH) == (
        "2026-02-25",
        [("project_finish", None, "2026-02-25", None, True)],
    )
    # A milestone successor reads the same anchor through the milestone proposal.
    to_milestone = _project(
        [_task("A", 20, actual_start=date(2026, 1, 5), percent_complete=20.0), _task("M", 0)],
        [_dep("A", "M", DependencyType.SS, 10)],
        status_date=date(2026, 1, 7),
    )
    assert _rows(to_milestone, "M", Quantity.EARLY_START) == (
        "2026-01-15",
        [
            ("project_start", None, "2026-01-05", None, False),
            ("data_date", None, "2026-01-07", None, False),
            ("predecessor_ss", "A", "2026-01-15", None, True),
        ],
    )


def test_ss_from_percent_only_progress_cites_the_early_start_and_keeps_its_late_bound() -> None:
    # #5182: A is 20d at 50% with no actual_start at a Mon 01-12 data date. Its bar
    # starts 10 working days earlier (12-29), but the link measures from its
    # remaining work: B's SS term cites 01-12 + 16 = Wed 01-28, and B's 30 days end
    # Tue 03-10. Backward, the same link bounds A: the latest start B admits,
    # 01-28 - 16 = 01-12, binds A's late start; A's 10 remaining days end 01-23.
    project = _project(
        [_task("A", 20, percent_complete=50.0), _task("B", 30)],
        [_dep("A", "B", DependencyType.SS, 16)],
        status_date=date(2026, 1, 12),
    )
    assert _rows(project, "B", Quantity.EARLY_START) == (
        "2026-01-28",
        [
            ("project_start", None, "2026-01-05", None, False),
            ("data_date", None, "2026-01-12", None, False),
            ("predecessor_ss", "A", "2026-01-28", None, True),
        ],
    )
    assert _rows(project, "A", Quantity.LATE_START) == (
        "2026-01-12",
        [
            ("project_finish", None, "2026-03-10", None, False),
            ("successor_ss", "B", "2026-01-12", None, True),
        ],
    )
    assert _rows(project, "A", Quantity.LATE_FINISH) == (
        "2026-01-23",
        [
            ("project_finish", None, "2026-03-10", None, False),
            ("successor_ss", "B", "2026-01-12", None, False),
            ("duration_from_late_start", "B", "2026-01-23", 10, True),
        ],
    )


def test_free_slack_from_percent_only_progress_is_measured_from_the_early_start() -> None:
    # #5182: as above, but B is held at Mon 02-02 by its SNET. The latest start of A
    # that leaves B there is prev_wd(02-02 - 16 = Sat 01-17) = Fri 01-16, four
    # working days after A's early start (01-12).
    project = _project(
        [_task("A", 20, percent_complete=50.0), _task("B", 30, planned_start=date(2026, 2, 2))],
        [_dep("A", "B", DependencyType.SS, 16)],
        status_date=date(2026, 1, 12),
    )
    assert _rows(project, "A", Quantity.FREE_FLOAT) == (
        4,
        [("successor_free_slack", "B", "2026-01-16", 4, True)],
    )


def test_sf_free_slack_from_percent_only_progress_is_measured_from_the_early_start() -> None:
    # #5182, the SF half of the above: B (3 days) is held at Wed 01-28 by its SNET and
    # finishes Fri 01-30. A positive SF lag anchors on the day before A's start, so
    # the latest anchor is 01-30 - 16 = 01-14 and the latest start Thu 01-15, three
    # working days after A's early start (01-12). The link also bounds A's late
    # start there, so total float is 3 as well.
    project = _project(
        [_task("A", 20, percent_complete=50.0), _task("B", 3, planned_start=date(2026, 1, 28))],
        [_dep("A", "B", DependencyType.SF, 16)],
        status_date=date(2026, 1, 12),
    )
    assert _rows(project, "A", Quantity.FREE_FLOAT) == (
        3,
        [("successor_free_slack", "B", "2026-01-15", 3, True)],
    )


def test_scheduled_start_of_barely_started_and_actual_started_work() -> None:
    # 0.5% complete is in progress: the span start is the full-duration back-off,
    # not early_start, and the early_finish it was computed from is cited unbound.
    # With a recorded actual start, the actual itself is cited.
    project = _project(
        [
            _task("A", 4, percent_complete=0.5),
            _task("B", 4, percent_complete=50.0, actual_start=date(2026, 1, 2)),
        ],
        [],
    )
    assert _rows(project, "A", Quantity.SCHEDULED_START) == (
        "2026-01-05",
        [
            ("early_finish", None, "2026-01-08", None, False),
            ("full_duration_backoff", None, "2026-01-05", 4, True),
        ],
    )
    a = derive_value(project, "A", Quantity.SCHEDULED_START)
    assert a.contributions[0].is_binding is False
    assert _rows(project, "B", Quantity.SCHEDULED_START) == (
        "2026-01-02",
        [("actual_start", None, "2026-01-02", None, True)],
    )


# ---------------------------------------------------------------------------
# Helpers called directly
# ---------------------------------------------------------------------------


def _scheduled(tid: str, start: date, finish: date, **kwargs: object) -> Task:
    return _task(tid, (finish - start).days + 1, early_start=start, early_finish=finish, **kwargs)


def test_milestone_late_bound_below_the_early_instant_cites_the_floor() -> None:
    # The successor's late start (Thu) bounds M's instant below its early instant
    # (Mon), so the engine's max(min(bounds), early) floors it and the floor binds.
    m = _task(
        "M",
        0,
        early_start=date(2026, 1, 12),
        early_finish=date(2026, 1, 12),
        late_start=date(2026, 1, 12),
        late_finish=date(2026, 1, 12),
    )
    s = _task("S", 1, late_start=date(2026, 1, 8), late_finish=date(2026, 1, 8))
    for want_start in (True, False):
        value, contribs = _derive_backward(
            m,
            [(s, DependencyType.FS, timedelta(0))],
            Calendar(),
            date(2026, 1, 16),
            want_start=want_start,
            milestone_day=lambda d: d,
            finish_instant=date(2026, 1, 17),
            early_instant=date(2026, 1, 12),
        )
        assert value == "2026-01-12"
        assert [c.to_dict() for c in contribs][-1] == DerivationContribution(
            kind="late_window_floor", imposed_date=date(2026, 1, 12), is_binding=True
        ).to_dict()
        assert [c.kind for c in contribs if c.is_binding] == ["late_window_floor"]


def test_milestone_branch_needs_both_the_day_function_and_the_early_instant() -> None:
    # Without an early instant there is nothing to floor at: the ordinary
    # fallback runs instead of comparing the bounds against None.
    s = _task("S", 1, late_start=date(2026, 1, 8), late_finish=date(2026, 1, 8))
    t = _task("T", 1, late_start=date(2026, 1, 7), late_finish=date(2026, 1, 7))
    value, contribs = _derive_backward(
        t,
        [(s, DependencyType.FS, timedelta(0))],
        Calendar(),
        date(2026, 1, 16),
        want_start=False,
        milestone_day=lambda d: d,
        finish_instant=date(2026, 1, 17),
    )
    assert value == "2026-01-07"
    assert "late_window_floor" not in [c.kind for c in contribs]
    assert sum(c.is_binding for c in contribs) == 1


def test_unscheduled_milestone_derives_a_null_value() -> None:
    # Both milestone branches, like every other branch, return None for a task with
    # no CPM dates rather than raising from None.isoformat().
    blank = _task("M", 0)
    pred = _scheduled("P", MON, MON)
    value, contribs = _derive_forward(
        blank,
        [(pred, DependencyType.FS, timedelta(0))],
        Calendar(),
        MON,
        None,
        want_finish=False,
        links=[_LinkContext(to_milestone=True)],
    )
    assert value is None
    assert sum(c.is_binding for c in contribs) == 1
    value, _ = _derive_backward(
        blank,
        [],
        Calendar(),
        date(2026, 1, 16),
        want_start=True,
        milestone_day=lambda d: d,
        finish_instant=date(2026, 1, 17),
        early_instant=date(2026, 1, 12),
    )
    assert value is None


def test_milestone_free_slack_below_the_early_instant_is_negative() -> None:
    # The successor starts Thu; M's early instant is the following Mon. The slip is
    # counted backward from Thu to Mon: two working days (Thu, Fri) short.
    m = _scheduled("M", date(2026, 1, 12), date(2026, 1, 12))
    s = _scheduled("S", date(2026, 1, 8), date(2026, 1, 9))
    latest, slack = _inverse_link_constraint(
        m,
        s,
        DependencyType.FS,
        timedelta(0),
        Calendar(),
        milestone=(date(2026, 1, 12), lambda d: d),
    )
    assert (latest, slack) == (date(2026, 1, 8), -2)


def test_flag_binding_without_a_target_flags_the_tightest_term() -> None:
    terms = [
        DerivationContribution(kind="a", imposed_date=date(2026, 1, 9)),
        DerivationContribution(kind="b", imposed_date=None),
        DerivationContribution(kind="c", imposed_date=date(2026, 1, 6)),
    ]
    chosen = _flag_binding(terms, None)
    assert chosen is terms[2]
    assert [c.is_binding for c in terms] == [False, False, True]


def test_late_window_floor_needs_the_value_to_sit_on_the_early_date() -> None:
    # The pre-floor replay lands below early, but the reported late start is not
    # the early start — so the floor did not produce it and must not be cited.
    task = _task(
        "T",
        2,
        early_start=date(2026, 1, 12),
        early_finish=date(2026, 1, 13),
        late_start=date(2026, 1, 14),
        late_finish=date(2026, 1, 15),
    )
    lf = [DerivationContribution(kind="project_finish", imposed_date=date(2026, 1, 6))]
    assert _late_window_floor_binding(task, lf, [], Calendar(), want_start=True) is None


def test_backward_seed_without_a_finish_instant_is_the_finish_day_itself() -> None:
    lf, ls = _backward_successor_terms([], Calendar(), date(2026, 1, 8))
    assert [c.imposed_date for c in lf] == [date(2026, 1, 8)]
    assert ls == []


def test_backward_seed_widens_a_start_of_day_finish_instant() -> None:
    # #4174: a scheduled network never separates this from the pre-#4174 mutant
    # (a real successor's own term always ties or beats the anchor before the
    # widening is visible in `imposed_date`, since `_late_display` independently
    # re-derives the shown day from either instant) — so `bounds_out`, the raw
    # value `_backward_successor_terms` hands the caller for its own "tightest
    # term" comparison, is the only place a regression to the raw instant shows.
    cal = Calendar()
    bounds: dict[int, date] = {}
    # Sunday midnight reads as the start of Monday (`project_finish` on or after
    # it) — the seed widens to Monday, the next working day.
    lf, _ = _backward_successor_terms(
        [], cal, date(2026, 1, 12), finish_instant=date(2026, 1, 11), bounds_out=bounds
    )
    assert bounds[id(lf[0])] == date(2026, 1, 12)
    # Saturday midnight reads as the end of Friday (`project_finish` before it) —
    # the seed stays at the raw instant.
    bounds.clear()
    lf, _ = _backward_successor_terms(
        [], cal, date(2026, 1, 9), finish_instant=date(2026, 1, 10), bounds_out=bounds
    )
    assert bounds[id(lf[0])] == date(2026, 1, 10)


def test_free_float_without_early_references_reads_successor_early_dates() -> None:
    a = _scheduled("A", MON, date(2026, 1, 6))
    b = _scheduled("B", date(2026, 1, 9), date(2026, 1, 9))
    ff, contribs = _derive_free_float(a, [(b, DependencyType.FS, timedelta(0))], Calendar(), 5)
    assert ff == 2
    assert [(c.imposed_date, c.slack_days, c.is_binding) for c in contribs] == [
        (date(2026, 1, 8), 2, True)
    ]


def test_cal_for_falls_back_to_the_pass_calendar_for_an_unmapped_task() -> None:
    cal = Calendar()
    assert _cal_for("x", cal, {}) is cal
    assert _cal_for("x", cal, {"x": FOUR}) is FOUR


def _half(tid: str, **dates: date) -> Task:
    return _task(tid, 1, **dates)


_D = date(2026, 1, 6)


@pytest.mark.parametrize(
    "call",
    [
        pytest.param(lambda: _late_dates(_half("S", late_start=_D)), id="late_dates"),
        pytest.param(
            lambda: _pred_forward_contribution(
                _half("P", early_finish=_D), DependencyType.FS, timedelta(0), Calendar()
            ),
            id="pred_forward_contribution",
        ),
        pytest.param(
            lambda: _derive_scheduled_start(_half("T", early_start=_D), Calendar()),
            id="derive_scheduled_start",
        ),
        pytest.param(
            lambda: _derive_total_float(_half("T", early_start=_D), Calendar()),
            id="derive_total_float",
        ),
        pytest.param(
            lambda: _inverse_link_constraint(
                _half("T", early_finish=_D),
                _half("S", early_start=_D, early_finish=_D),
                DependencyType.FS,
                timedelta(0),
                Calendar(),
            ),
            id="inverse_link_constraint_task",
        ),
        pytest.param(
            lambda: _inverse_link_constraint(
                _half("T", early_start=_D, early_finish=_D),
                _half("S", early_start=_D),
                DependencyType.FS,
                timedelta(0),
                Calendar(),
            ),
            id="inverse_link_constraint_successor",
        ),
    ],
)
def test_unscheduled_inputs_are_refused_not_half_derived(call: object) -> None:
    # Each helper requires *both* dates of the pair it reads; one of the two is
    # enough for most branches to run, so a weakened guard would derive from half
    # a schedule instead of refusing it.
    with pytest.raises(InvalidScheduleInput, match="in the supplied result"):
        call()  # type: ignore[operator]


def test_milestone_context_early_refs_refuse_an_unscheduled_successor() -> None:
    project = _project([_task("A", 1)], [])
    result = schedule(project)
    task = result.tasks[0]
    index = _ScheduleIndex.build(project, result)
    mctx = _milestone_context(project, result, task, [], Calendar(), index)
    with pytest.raises(InvalidScheduleInput, match="in the supplied result"):
        mctx.early_refs(_half("S", early_finish=_D), DependencyType.FS, timedelta(0))


# ---------------------------------------------------------------------------
# Networks for the #5571 survivors (found by differential search, then reduced)
# ---------------------------------------------------------------------------

_CALENDARS = {"four": FOUR, "six": SIX}


def _day(n: int) -> date:
    return date(2026, 1, n)


def test_an_sf_late_bound_is_inverted_on_the_link_calendar() -> None:
    project = _project(
        [_task("t0", 5, calendar_id="six"), _task("t1", 5)],
        [_dep("t0", "t1", DependencyType.SF)],
        calendars=_CALENDARS,
    )
    assert _rows(project, "t0", Quantity.LATE_START)[1][1] == (
        "successor_sf",
        "t1",
        "2026-01-12",
        None,
        False,
    )
    assert _rows(project, "t0", Quantity.FREE_FLOAT) == (
        0,
        [("successor_free_slack", "t1", "2026-01-05", 0, True)],
    )


def test_a_completed_started_task_without_a_data_date_term_is_laid_forward() -> None:
    project = _project(
        [
            _task("t0", 0, calendar_id="four", planned_start=_day(9)),
            _task(
                "t1",
                2,
                calendar_id="four",
                planned_start=_day(11),
                actual_start=_day(2),
                percent_complete=100.0,
            ),
        ],
        [_dep("t0", "t1", DependencyType.SF)],
        calendars=_CALENDARS,
        status_date=_day(7),
    )
    assert _rows(project, "t1", Quantity.EARLY_START) == (
        "2026-01-02",
        [
            ("actual_start", None, "2026-01-02", None, True),
            ("duration_from_early_start", None, "2026-01-06", 2, False),
        ],
    )


def test_a_link_from_a_recorded_start_does_not_stop_the_later_links() -> None:
    project = _project(
        [
            _task("t0", 3, actual_start=_day(10), percent_complete=90),
            _task("t1", 1),
            _task("t2", 5, actual_start=_day(12), percent_complete=90, zero_remaining=True),
        ],
        [_dep("t0", "t1", DependencyType.SF, 2), _dep("t0", "t2", DependencyType.FF, 4)],
    )
    assert _rows(project, "t0", Quantity.FREE_FLOAT) == (
        0,
        [("successor_free_slack", "t2", "2026-01-12", 0, True)],
    )


def test_free_slack_reads_each_successor_on_the_calendar_of_its_link() -> None:
    project = _project(
        [
            _task("t0", 0, calendar_id="six", planned_start=_day(8)),
            _task("t1", 1, calendar_id="four", percent_complete=50, zero_remaining=True),
        ],
        [_dep("t0", "t1", DependencyType.SF, -1)],
        calendars=_CALENDARS,
        status_date=_day(15),
    )
    assert _rows(project, "t0", Quantity.FREE_FLOAT)[1][0] == (
        "successor_free_slack",
        "t1",
        "2026-01-15",
        1,
        False,
    )


def test_free_float_inverts_a_link_on_the_predecessors_own_calendar() -> None:
    project = _project(
        [
            _task("t0", 5, calendar_id="six", planned_start=_day(4)),
            _task("t1", 5, calendar_id="six", planned_start=_day(12)),
        ],
        [_dep("t0", "t1", DependencyType.FF)],
        calendars=_CALENDARS,
    )
    assert _rows(project, "t0", Quantity.FREE_FLOAT) == (
        6,
        [("successor_free_slack", "t1", "2026-01-16", 6, True)],
    )


@pytest.mark.parametrize(
    ("project", "days", "start"),
    [
        # One day, all of it elapsed rounds to none left to back off.
        (
            _project(
                [
                    _task(
                        "t0",
                        1,
                        calendar_id="four",
                        planned_start=date(2026, 1, 16),
                        percent_complete=99,
                        zero_remaining=True,
                    )
                ],
                [],
                calendars=_CALENDARS,
            ),
            0,
            "2026-01-19",
        ),
        (
            _project(
                [_task("t0", 3, percent_complete=99, zero_remaining=True)],
                [],
                status_date=date(2026, 1, 13),
            ),
            2,
            "2026-01-09",
        ),
    ],
)
def test_a_span_with_no_remaining_work_counts_its_elapsed_days(
    project: Project, days: int, start: str
) -> None:
    d = derive_value(project, "t0", Quantity.SCHEDULED_START)
    assert d.value == start
    assert d.binding is not None
    assert d.binding.slack_days == days


def test_an_ss_link_into_a_milestone_is_inverted_from_the_milestones_instant() -> None:
    project = _project(
        [
            _task("t0", 0, calendar_id="six"),
            _task("t1", 1, calendar_id="six", planned_start=_day(10)),
        ],
        [_dep("t0", "t1", DependencyType.SS, -3)],
        calendars=_CALENDARS,
        status_date=_day(6),
    )
    assert _rows(project, "t0", Quantity.FREE_FLOAT)[1][0] == (
        "successor_free_slack",
        "t1",
        "2026-01-10",
        6,
        False,
    )


def test_milestone_total_float_stops_where_its_inheritors_would_move_the_finish() -> None:
    project = _project(
        [
            _task("t0", 1, calendar_id="four", percent_complete=100.0),
            _task("t1", 0, calendar_id="six"),
            _task("t2", 0, actual_start=_day(11), percent_complete=90),
            _task("t3", 0, actual_start=_day(3), percent_complete=25),
        ],
        [
            _dep("t0", "t1", DependencyType.FF, 4),
            _dep("t0", "t3", DependencyType.SF, -1),
            _dep("t1", "t2", DependencyType.FF),
        ],
        calendars=_CALENDARS,
    )
    assert _rows(project, "t1", Quantity.TOTAL_FLOAT) == (
        0,
        [
            ("early_start", None, "2026-01-09", 0, True),
            ("late_start", None, "2026-01-09", None, False),
        ],
    )


def test_a_milestone_reads_its_predecessors_instant_across_a_weekend() -> None:
    project = _project(
        [
            _task("t0", 3, actual_start=_day(3), percent_complete=50, zero_remaining=True),
            _task("t1", 2, percent_complete=10, zero_remaining=True),
            _task("t2", 0),
        ],
        [_dep("t0", "t1", DependencyType.FF, -1), _dep("t0", "t2", DependencyType.SS, -1)],
    )
    assert _rows(project, "t2", Quantity.EARLY_START)[1][1] == (
        "predecessor_ss",
        "t0",
        "2026-01-05",
        None,
        False,
    )


def test_an_ss_predecessor_of_a_milestone_is_not_itself_read_as_one() -> None:
    project = _project(
        [_task("t0", 5, calendar_id="four"), _task("t1", 0)],
        [_dep("t0", "t1", DependencyType.SS)],
        calendars=_CALENDARS,
    )
    assert _rows(project, "t0", Quantity.LATE_START)[1][1] == (
        "successor_ss",
        "t1",
        "2026-01-12",
        None,
        False,
    )


def test_a_link_measured_from_a_start_does_not_feed_the_finish_instant() -> None:
    project = _project(
        [
            _task("t0", 1, actual_start=_day(6), percent_complete=90, zero_remaining=True),
            _task("t1", 0, calendar_id="four", percent_complete=10),
            _task("t2", 3, calendar_id="six"),
            _task("t3", 0, calendar_id="four"),
        ],
        [
            _dep("t0", "t1", DependencyType.SF, 2),
            _dep("t0", "t3", DependencyType.SS),
            _dep("t1", "t2", DependencyType.FF, 2),
        ],
        calendars=_CALENDARS,
    )
    assert _rows(project, "t0", Quantity.LATE_START) == (
        "2026-01-09",
        [("project_finish", None, "2026-01-09", None, True)],
    )


def test_a_result_that_is_not_one_is_refused_by_type() -> None:
    project = _project([_task("A", 1)], [])
    with pytest.raises(InvalidScheduleInput) as info:
        derive_value(project, "A", Quantity.EARLY_START, "soon")  # type: ignore[arg-type]
    assert str(info.value) == "result must be a ScheduleResult or None (got str)."


@pytest.mark.parametrize("quantity", [7, "slack"])
def test_an_unknown_quantity_lists_the_allowed_ones(quantity: object) -> None:
    project = _project([_task("A", 1)], [])
    with pytest.raises(InvalidScheduleInput) as info:
        derive_value(project, "A", quantity)  # type: ignore[arg-type]
    assert str(info.value) == (
        "quantity must be one of early_start, early_finish, late_start, late_finish, "
        f"total_float, free_float, scheduled_start (got {quantity!r})."
    )


def test_a_link_to_a_row_the_result_lacks_names_both_tasks() -> None:
    project = _project([_task("A", 1), _task("B", 1)], [_dep("A", "B")])
    result = schedule(project)
    result.tasks = [t for t in result.tasks if t.id != "A"]
    with pytest.raises(UnknownTaskError) as info:
        derive_value(project, "B", Quantity.EARLY_START, result)
    assert str(info.value) == (
        "Dependency of task 'B' references task 'A', which is not in the supplied result."
    )


# The index kept on a result (#5571): it is rebuilt when a container's last element
# is replaced, and an empty project is refused rather than indexed out of range.


def test_replacing_the_last_task_is_seen_by_the_kept_index() -> None:
    project = _project([_task("A", 6), _task("B", 1)], [], calendars=_CALENDARS)
    result = schedule(project)
    assert derive_value(project, "B", Quantity.TOTAL_FLOAT, result).value == 5
    project.tasks[-1] = _task("B", 1, calendar_id="six")
    assert derive_value(project, "B", Quantity.TOTAL_FLOAT, result).value == 6


def test_replacing_the_last_result_row_is_seen_by_the_kept_index() -> None:
    project = _project([_task("A", 6), _task("B", 1)], [])
    result = schedule(project)
    assert derive_value(project, "B", Quantity.TOTAL_FLOAT, result).value == 5
    result.tasks[-1] = dataclasses.replace(result.tasks[-1], late_start=_day(6))
    assert derive_value(project, "B", Quantity.TOTAL_FLOAT, result).value == 1


def test_a_result_with_no_rows_is_an_unknown_task() -> None:
    project = _project([_task("A", 1)], [])
    result = schedule(project)
    result.tasks = []
    with pytest.raises(UnknownTaskError, match="Task 'A' is not in the project"):
        derive_value(project, "A", Quantity.TOTAL_FLOAT, result)


def test_a_completed_task_finishing_on_the_data_date_is_not_capped_by_it() -> None:
    project = _project([_task("A", 3, percent_complete=100.0)], [], status_date=date(2026, 1, 7))
    assert _rows(project, "A", Quantity.EARLY_FINISH) == (
        "2026-01-07",
        [
            ("project_start", None, "2026-01-05", None, False),
            ("duration_from_early_start", None, "2026-01-07", 3, True),
        ],
    )


def test_a_milestone_successors_late_start_carries_what_it_passes_on() -> None:
    project = _project(
        [
            _task("t0", 0),
            _task("t1", 0, calendar_id="four"),
            _task("t2", 0, calendar_id="six"),
            _task("t3", 0, calendar_id="four", actual_start=_day(10), percent_complete=50),
        ],
        [
            _dep("t0", "t1", DependencyType.SF),
            _dep("t0", "t2", DependencyType.SF),
            _dep("t0", "t3"),
            _dep("t1", "t2", DependencyType.FF, -1),
            _dep("t2", "t3", DependencyType.FF),
        ],
        calendars=_CALENDARS,
    )
    assert _rows(project, "t1", Quantity.LATE_START) == (
        "2026-01-08",
        [
            ("project_finish", None, "2026-01-08", None, False),
            ("successor_ff", "t2", "2026-01-08", None, True),
        ],
    )


def test_a_recorded_start_link_does_not_hide_the_milestone_links_after_it() -> None:
    project = _project(
        [
            _task("t0", 0, calendar_id="four", planned_start=_day(9)),
            _task("t1", 5, actual_start=_day(16), percent_complete=25, zero_remaining=True),
            _task("t2", 0, calendar_id="six", actual_start=_day(9), percent_complete=90),
            _task("t3", 5, calendar_id="six", percent_complete=99),
            _task("t4", 0, calendar_id="four", planned_start=_day(15)),
        ],
        [
            _dep("t0", "t3", DependencyType.SS),
            _dep("t1", "t2", DependencyType.SF),
            _dep("t1", "t3", DependencyType.SF, -1),
            _dep("t2", "t3", DependencyType.SS),
            _dep("t2", "t4", DependencyType.SS),
        ],
        calendars=_CALENDARS,
    )
    assert _rows(project, "t2", Quantity.LATE_START)[1][0] == (
        "project_finish",
        None,
        "2026-01-15",
        None,
        False,
    )


def test_a_milestones_total_float_is_measured_between_its_instants(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # A (1d) -> M, beside a 3d tail: M is shown at the end of Monday with a late
    # date of Wednesday, but engine._compute_floats measures between the instants,
    # the midnights opening Tuesday and Thursday (#4079). derive_value must hand
    # total float those, not the two displayed dates. The working-day count is the
    # same either way here (no network searched made it differ), so the pair itself
    # is what is asserted.
    project = _project([_task("A", 1), _task("M", 0), _task("B", 3)], [_dep("A", "M")])
    result = schedule(project)
    seen: list[tuple[date, date] | None] = []

    def spy(
        task: Task,
        cal: Calendar,
        instants: tuple[date, date] | None = None,
        deadline_days: int | None = None,
    ) -> tuple[int, list[DerivationContribution]]:
        seen.append(instants)
        return _derive_total_float(task, cal, instants, deadline_days)

    monkeypatch.setattr("trueppm_scheduler.derive._derive_total_float", spy)
    milestone = next(t for t in result.tasks if t.id == "M")
    assert (milestone.early_start, milestone.late_start) == (MON, date(2026, 1, 7))
    assert derive_value(project, "M", Quantity.TOTAL_FLOAT, result).value == 2
    assert seen == [(date(2026, 1, 6), date(2026, 1, 8))]


@pytest.mark.parametrize(
    ("lag", "imposed", "added", "late_day", "binding"),
    [
        # At -2 the raw bound is Saturday the 17th, snapped to Monday.
        (-2, date(2026, 1, 19), 2, 14, ContributionKind.DURATION_FROM_LATE_FINISH),
        (-1, date(2026, 1, 16), 0, 14, ContributionKind.DURATION_FROM_LATE_FINISH),
        (0, date(2026, 1, 15), 0, 14, ContributionKind.DURATION_FROM_LATE_FINISH),
        (1, date(2026, 1, 14), 0, 14, ContributionKind.SUCCESSOR_SF),
        (2, date(2026, 1, 13), 0, 13, ContributionKind.SUCCESSOR_SF),
    ],
)
def test_an_sf_term_counts_only_the_days_the_calendar_added(
    lag: int, imposed: date, added: int, late_day: int, binding: ContributionKind
) -> None:
    # A (1d) -SF-> B (5d), beside an 8d tail. The link's own extra day (#4145) is
    # part of the raw bound, so it is not reported as a calendar snap (#5571). The
    # late dates and the binding term stay the engine's.
    project = _project(
        [_task("a", 1), _task("b", 5), _task("c", 8)],
        [_dep("a", "b", DependencyType.SF, lag)],
    )
    result = schedule(project)
    derivation = derive_value(project, "a", Quantity.LATE_START, result)
    term = next(c for c in derivation.contributions if c.source_task_id == "b")
    assert (term.imposed_date, term.calendar_days_added) == (imposed, added)
    late = next(t for t in result.tasks if t.id == "a")
    day = date(2026, 1, late_day)
    assert (late.late_start, late.late_finish, derivation.value) == (day, day, day.isoformat())
    assert derivation.binding is not None
    assert derivation.binding.kind == binding
