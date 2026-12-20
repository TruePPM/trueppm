"""A signed-off milestone's link instant is handed back, not re-read (#5089).

A milestone closed at the start of its recorded day links from one of the midnights
that are the same working-time point as that day's start: the day itself and the
non-working run before it. Which one decides where a calendar-day lag out of it
lands. Without a hand-back the engine re-reads it from the milestone's completed
predecessors (#4690), so editing a completed predecessor's lag or recorded finish
moves the milestone's lagged successors. With the ``live_link_on`` hand-back (the
previous run's ``milestone_link_on``) nothing but the pin and the hand-back decides.

Every date below is worked by hand on a Monday-to-Friday calendar, project start
Mon 2026-03-02, network ``A (1d) -FS+lag-> M (0d) -FS+2d-> B (1d)``:

- live, lag 0: ``A`` ends at the close of Fri 03-06, so ``M`` is the end of Friday
  and links from Sat 03-07 00:00. ``B`` = Sat + 2 calendar days = Mon 03-09.
- live, lag 1: ``M`` is Sat 03-07 + 1 day = Sun 03-08 00:00, shown at the start of
  Mon 03-09, and links from Sunday. ``B`` = Sun + 2 = Tue 03-10.
- ``M`` closed on Mon 03-09: the midnights equivalent to its start are Sat 03-07,
  Sun 03-08 and Mon 03-09.
"""

from __future__ import annotations

import copy
import itertools
from datetime import date, timedelta

import pytest

from trueppm_scheduler import Calendar, Dependency, DependencyType, Project, Task, schedule

START = date(2026, 3, 2)
FRI = date(2026, 3, 6)
SAT = date(2026, 3, 7)
SUN = date(2026, 3, 8)
MON = date(2026, 3, 9)
TUE = date(2026, 3, 10)
WED = date(2026, 3, 11)


def _run(
    lag: int,
    *,
    a_finish: date = FRI,
    closed: date | None = MON,
    live_link_on: date | None = None,
) -> dict[str, Task]:
    a = Task(
        id="A",
        name="A",
        duration=timedelta(days=1),
        percent_complete=100.0,
        actual_start=a_finish,
        actual_finish=a_finish,
    )
    m = Task(id="M", name="M", duration=timedelta(0), live_link_on=live_link_on)
    if closed is not None:
        m.percent_complete = 100.0
        m.actual_start = m.actual_finish = closed
    b = Task(id="B", name="B", duration=timedelta(days=1))
    project = Project(
        id="p",
        name="p",
        start_date=START,
        tasks=[a, m, b],
        dependencies=[
            Dependency(
                predecessor_id="A",
                successor_id="M",
                dep_type=DependencyType.FS,
                lag=timedelta(days=lag),
            ),
            Dependency(
                predecessor_id="M",
                successor_id="B",
                dep_type=DependencyType.FS,
                lag=timedelta(days=2),
            ),
        ],
        calendar=Calendar(),
    )
    return {t.id: t for t in schedule(project).tasks}


def test_without_a_hand_back_a_lag_edit_still_moves_the_successor() -> None:
    """The issue's repro: the #4690 reading re-reads the completed predecessor."""
    assert _run(0)["B"].early_start == MON
    assert _run(1)["B"].early_start == TUE


@pytest.mark.parametrize(("live_lag", "b_live"), [(0, MON), (1, TUE)])
def test_signed_off_on_the_shown_day_keeps_the_live_successors(live_lag: int, b_live: date) -> None:
    """#4690 with the hand-back: closing on the shown day moves nothing."""
    live = _run(live_lag, closed=None)
    assert live["B"].early_start == b_live
    handed = live["M"].milestone_link_on
    assert handed == (SAT if live_lag == 0 else SUN)
    closed = _run(live_lag, live_link_on=handed)
    assert closed["B"].early_start == b_live
    # The closed run returns what it was given, so the next run is the same.
    assert closed["M"].milestone_link_on == handed
    assert not closed["M"].milestone_at_day_end


@pytest.mark.parametrize("handed", [SAT, SUN])
@pytest.mark.parametrize("lag", [0, 1, 2, -1])
@pytest.mark.parametrize("a_finish", [date(2026, 3, 4), date(2026, 3, 5), FRI])
def test_completed_predecessor_edits_do_not_move_the_successor(
    handed: date, lag: int, a_finish: date
) -> None:
    """Acceptance: a lag or recorded-finish edit on a completed predecessor is inert."""
    b = _run(lag, a_finish=a_finish, live_link_on=handed)["B"]
    assert b.early_start == (MON if handed == SAT else TUE)


@pytest.mark.parametrize(
    ("handed", "link", "b_start"),
    [
        (date(2026, 3, 5), SAT, MON),  # below the equivalent run: its earliest midnight
        (SAT, SAT, MON),
        (SUN, SUN, TUE),
        (MON, MON, WED),
        (TUE, MON, WED),  # after the recorded day: the recorded day's start
    ],
)
def test_a_hand_back_is_clamped_into_the_recorded_day(
    handed: date, link: date, b_start: date
) -> None:
    """The successor reads the clamped midnight ``link``; the hand-back is returned as given.

    The clamp is read-time only, so a clamp forced by an input that is later reverted
    does not outlive it (see the project-start round trip below).
    """
    out = _run(0, live_link_on=handed)
    assert out["B"].early_start == b_start
    assert out["M"].milestone_link_on == handed
    del link  # the midnight B is measured from; B's date above is its witness


# ``P0 (0d) -FF{lag}-> M (0d) -SF+0-> B (1d)``, M closed at the start of Mon 03-02,
# the project start. P0 is a milestone closed at the start of its recorded day, so
# its link is Mon 03-02 00:00 (or Tue 03-03 00:00 when its finish is recorded a day
# later); FF-3 puts M's live link instant at Fri 02-27 00:00, a working day's
# midnight, legal only because the recorded day is the project start (#4225). SF+0
# finishes B at that instant: B (1d) runs Thu 02-26. Lag -2 or P0 on Tue 03-03 gives
# Sat 02-28 00:00 and B Fri 02-27.
PS_MON = date(2026, 3, 2)
PS_EARLIER = date(2026, 2, 23)


def _run_project_start_day(
    *,
    start: date = PS_MON,
    lag: int = -3,
    p0_finish: date = PS_MON,
    closed: bool = True,
    live_link_on: date | None = None,
) -> dict[str, Task]:
    p0 = Task(
        id="P0",
        name="P0",
        duration=timedelta(0),
        percent_complete=100.0,
        actual_start=p0_finish,
        actual_finish=p0_finish,
    )
    m = Task(id="M", name="M", duration=timedelta(0), live_link_on=live_link_on)
    if closed:
        m.percent_complete = 100.0
        m.actual_start = m.actual_finish = PS_MON
    b = Task(id="B", name="B", duration=timedelta(days=1))
    project = Project(
        id="p",
        name="p",
        start_date=start,
        tasks=[p0, m, b],
        dependencies=[
            Dependency(
                predecessor_id="P0",
                successor_id="M",
                dep_type=DependencyType.FF,
                lag=timedelta(days=lag),
            ),
            Dependency(
                predecessor_id="M", successor_id="B", dep_type=DependencyType.SF, lag=timedelta(0)
            ),
        ],
        calendar=Calendar(),
    )
    return {t.id: t for t in schedule(project).tasks}


@pytest.mark.parametrize("lag", [-3, -2])
@pytest.mark.parametrize("p0_finish", [PS_MON, date(2026, 3, 3)])
def test_project_start_day_sf_successor_is_held_by_the_hand_back(lag: int, p0_finish: date) -> None:
    """The project-start-day branch: no lower clamp, and predecessor edits are inert.

    Signed off on the shown day with the live Fri 02-27 midnight handed back, B stays
    on Thu 02-26 whatever P0's lag or recorded finish becomes. Without the hand-back
    (``test_milestone_instant.py``'s residual case) lag -2 or a Tue finish moved B.
    """
    live = _run_project_start_day(closed=False)
    assert live["M"].milestone_link_on == date(2026, 2, 27)
    assert live["B"].early_start == date(2026, 2, 26)
    out = _run_project_start_day(lag=lag, p0_finish=p0_finish, live_link_on=date(2026, 2, 27))
    assert out["B"].early_start == date(2026, 2, 26)
    assert out["M"].milestone_link_on == date(2026, 2, 27)


def test_moving_the_project_start_away_and_back_restores_the_successor() -> None:
    """Editing and reverting the project start leaves a signed-off gate's successor put.

    Moved to Mon 02-23, the recorded day is no longer the project start, so the
    hand-back is clamped up to Sat 02-28 00:00 and B moves to Fri 02-27 — the same
    answer the engine gives with no hand-back. Moved back, the hand-back is read
    unclamped again and B returns to Thu 02-26. When the clamped midnight was written
    back as the next hand-back, B stayed on Fri 02-27 for good after the round trip.
    """
    handed = _run_project_start_day(closed=False)["M"].milestone_link_on
    signed = _run_project_start_day(live_link_on=handed)
    assert signed["B"].early_start == date(2026, 2, 26)
    moved = _run_project_start_day(start=PS_EARLIER, live_link_on=signed["M"].milestone_link_on)
    assert moved["B"].early_start == date(2026, 2, 27)
    back = _run_project_start_day(live_link_on=moved["M"].milestone_link_on)
    assert back["B"].early_start == date(2026, 2, 26)
    assert back["M"].milestone_link_on == handed


def test_a_hand_back_is_ignored_on_an_open_milestone() -> None:
    assert _run(1, closed=None, live_link_on=SAT)["B"].early_start == TUE


def test_milestone_link_on_is_none_off_a_milestone() -> None:
    out = _run(0, closed=None)
    assert out["A"].milestone_link_on is None
    assert out["B"].milestone_link_on is None
    # End of Friday reads as Saturday's midnight.
    assert out["M"].milestone_at_day_end
    assert out["M"].milestone_link_on == SAT


def test_the_pair_round_trips_through_to_dict() -> None:
    t = Task(id="M", name="M", duration=timedelta(0), live_link_on=SUN)
    t.milestone_link_on = SAT
    back = Task.from_dict(t.to_dict())
    assert (back.live_link_on, back.milestone_link_on) == (SUN, SAT)
    # Unset, neither key is emitted, so an input_hash from before #5089 is unchanged.
    plain = Task(id="M", name="M", duration=timedelta(0)).to_dict()
    assert "live_link_on" not in plain and "milestone_link_on" not in plain


def _run_closed_ahead_of_open_work(live_link_on: date | None) -> dict[str, Task]:
    """``A`` (2d, 50% done, started Thu 03-05) -FS-> ``M`` -FS+2d-> ``B`` (1d).

    ``M`` is closed on Mon 03-09 while ``A`` is still open.
    """
    a = Task(
        id="A",
        name="A",
        duration=timedelta(days=2),
        percent_complete=50.0,
        actual_start=date(2026, 3, 5),
    )
    m = Task(
        id="M",
        name="M",
        duration=timedelta(0),
        percent_complete=100.0,
        actual_start=MON,
        actual_finish=MON,
        live_link_on=live_link_on,
    )
    b = Task(id="B", name="B", duration=timedelta(days=1))
    project = Project(
        id="p",
        name="p",
        start_date=START,
        tasks=[a, m, b],
        dependencies=[
            Dependency(predecessor_id="A", successor_id="M", dep_type=DependencyType.FS),
            Dependency(
                predecessor_id="M",
                successor_id="B",
                dep_type=DependencyType.FS,
                lag=timedelta(days=2),
            ),
        ],
        calendar=Calendar(),
    )
    return {t.id: t for t in schedule(project).tasks}


def test_closed_ahead_of_open_work_without_a_hand_back_links_from_its_day() -> None:
    """#4740's residual still holds for a caller that hands nothing back.

    While ``A`` is open, ``M`` links from the start of its recorded day, Mon 03-09
    00:00, so ``B`` = Mon + 2 calendar days = Wed 03-11.
    """
    assert _run_closed_ahead_of_open_work(None)["B"].early_start == WED


def test_closed_ahead_of_open_work_keeps_its_live_link_with_a_hand_back() -> None:
    """With the hand-back, ``M`` keeps its live link although ``A`` is open.

    Sat 03-07 00:00 + 2 calendar days = Mon 03-09, two working days earlier than
    the no-hand-back answer (Wed 03-11).
    """
    assert _run_closed_ahead_of_open_work(SAT)["B"].early_start == MON


_SWEEP_CALENDARS = {
    "five-day": Calendar(),
    "four-day": Calendar(working_days=0b0001111),  # Monday..Thursday
    "seven-day": Calendar(working_days=0b1111111),
}


def _closed_ahead_sweep_failures(
    cal: Calendar, start: date, a_started: bool, recorded: str, live_link_on: bool = True
) -> list[str]:
    """Every in/out link type and lag, ``M`` closed on its shown day with ``A`` open.

    ``A (3d, open) -in-> M (0d) -out-> B (1d)``, plus ``M -FS-> C (1d)`` so an
    unlagged successor is compared beside the lagged one. The hand-back is what the
    API persists from the live run: ``live_link_on`` = its ``milestone_link_on``, and
    ``live_day_end_on`` = the shown day when it showed ``M`` at the end of it.
    ``live_link_on=False`` withholds the link hand-back (the negative control).
    """
    failures: list[str] = []
    types = list(DependencyType)
    for in_type, out_type, lag_in, lag_out in itertools.product(
        types, types, (-6, -3, -1, 0, 1, 2, 3), (-2, 0, 1, 2)
    ):
        a = Task(id="A", name="A", duration=timedelta(days=3))
        if a_started:
            a.percent_complete = 50.0
            a.actual_start = start

        deps = [
            Dependency(
                predecessor_id="A", successor_id="M", dep_type=in_type, lag=timedelta(days=lag_in)
            ),
            Dependency(
                predecessor_id="M", successor_id="B", dep_type=out_type, lag=timedelta(days=lag_out)
            ),
            Dependency(predecessor_id="M", successor_id="C", dep_type=DependencyType.FS),
        ]

        def run(
            m: Task, a: Task = a, deps: list[Dependency] = deps
        ) -> tuple[dict[str, Task], date | None]:
            project = Project(
                id="p",
                name="p",
                start_date=start,
                tasks=[
                    copy.copy(a),
                    m,
                    Task(id="B", name="B", duration=timedelta(days=1)),
                    Task(id="C", name="C", duration=timedelta(days=1)),
                ],
                dependencies=deps,
                calendar=cal,
            )
            result = schedule(project)
            return {t.id: t for t in result.tasks}, result.project_finish

        live, live_finish = run(Task(id="M", name="M", duration=timedelta(0)))
        shown = live["M"].early_start
        assert shown is not None
        closed = Task(
            id="M",
            name="M",
            duration=timedelta(0),
            percent_complete=100.0,
            actual_start=None if recorded == "finish-only" else shown,
            actual_finish=shown,
            live_day_end_on=shown if live["M"].milestone_at_day_end else None,
            live_link_on=live["M"].milestone_link_on if live_link_on else None,
        )
        after, after_finish = run(closed)
        moved = [
            tid
            for tid in ("A", "M", "B", "C")
            if (after[tid].early_start, after[tid].early_finish, after[tid].milestone_at_day_end)
            != (live[tid].early_start, live[tid].early_finish, live[tid].milestone_at_day_end)
        ]
        if moved or after_finish != live_finish:
            failures.append(f"{in_type.name}{lag_in:+} {out_type.name}{lag_out:+}: {moved}")
    return failures


@pytest.mark.parametrize("cal_name", sorted(_SWEEP_CALENDARS))
@pytest.mark.parametrize("start", [date(2026, 8, 3), date(2026, 8, 5), date(2026, 8, 8)])
@pytest.mark.parametrize("a_started", [False, True], ids=["a-unstarted", "a-in-progress"])
@pytest.mark.parametrize("recorded", ["start-and-finish", "finish-only"])
def test_closing_ahead_of_open_work_moves_nothing_on_every_link_shape(
    cal_name: str, start: date, a_started: bool, recorded: str
) -> None:
    """#4740 across the class: FS/SS/SF/FF in and out, leads and lags, three calendars.

    Project starts on a Monday, a Wednesday and a Saturday (a non-working start on
    the five- and four-day calendars, so a milestone floored at it is in play), with
    ``A`` unstarted or in progress, and ``M`` recorded with both actuals or only an
    ``actual_finish``. Closing ``M`` on the day the live run showed it, with the
    hand-back the API persists, moves no task and not the project finish.
    """
    failures = _closed_ahead_sweep_failures(_SWEEP_CALENDARS[cal_name], start, a_started, recorded)
    assert failures == []


def test_the_sweep_sees_the_residual_without_a_hand_back() -> None:
    """Negative control: the sweep itself fails when no ``live_link_on`` is handed back.

    A green sweep is therefore the hand-back's doing, not a comparison that cannot fail.
    """
    failures = [
        failure
        for cal in _SWEEP_CALENDARS.values()
        for start in (date(2026, 8, 3), date(2026, 8, 5), date(2026, 8, 8))
        for a_started in (False, True)
        for recorded in ("start-and-finish", "finish-only")
        for failure in _closed_ahead_sweep_failures(
            cal, start, a_started, recorded, live_link_on=False
        )
    ]
    assert failures
    # The #4740 shape itself still differs run to run without the hand-back.
    assert _run_closed_ahead_of_open_work(None)["B"].early_start != (
        _run_closed_ahead_of_open_work(SAT)["B"].early_start
    )
