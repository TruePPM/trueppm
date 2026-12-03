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
            Dependency("A", "M", dep_type=DependencyType.FS, lag=timedelta(days=lag)),
            Dependency("M", "B", dep_type=DependencyType.FS, lag=timedelta(days=2)),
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
    out = _run(0, live_link_on=handed)
    assert out["M"].milestone_link_on == link
    assert out["B"].early_start == b_start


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
