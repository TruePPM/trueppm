"""Assertions the engine/calendar_math.py mutation run found missing (#2468).

``_nth_working_day`` only sizes Monte Carlo's working-day index, so an answer that
is too far out costs memory and nothing else, and no behavioral test noticed when
its search was corrupted. Its docstring promises equality with the day walks on
every input they complete; these tests hold it to that, in both directions and at
both ends of the representable date range. ``_safe_fromordinal`` had no test of
its own boundaries.
"""

from __future__ import annotations

import random
from datetime import date, timedelta

import pytest

from trueppm_scheduler import Calendar, DateRange, InvalidScheduleInput, Task
from trueppm_scheduler.engine import calendar_math
from trueppm_scheduler.engine.calendar_math import (
    _effective_duration_days,
    _elapsed_working_days,
    _finish_from_start,
    _mask_table,
    _nth_working_day,
    _safe_fromordinal,
    _safe_offset,
    _snap_to_working_day,
    _start_from_finish,
)
from trueppm_scheduler.engine.limits import MAX_CALENDAR_SCAN_DAYS

_ONE = timedelta(days=1)
_BASE = date(2026, 1, 1)
_RANGE_MESSAGE = "pushed a date past the representable date range"


def _walk(cal: Calendar, anchor: date, n: int, *, forward: bool) -> date:
    """The n-th working day counting from ``anchor`` itself, one day at a time."""
    if n <= 0:
        return anchor
    step = _ONE if forward else -_ONE
    cur = anchor
    counted = cal.is_working_day(cur)
    while counted < n:
        cur += step
        counted += cal.is_working_day(cur)
    return cur


def _random_calendar(rng: random.Random) -> Calendar:
    mask = rng.randint(1, 127)
    exceptions = []
    for _ in range(rng.randint(0, 6)):
        lo = _BASE + timedelta(days=rng.randint(-200, 200))
        exceptions.append(DateRange(start=lo, end=lo + timedelta(days=rng.randint(0, 20))))
    return Calendar(working_days=mask, exceptions=exceptions)


@pytest.mark.parametrize("seed", range(150))
@pytest.mark.parametrize("forward", [True, False])
def test_nth_working_day_matches_the_day_walk(seed: int, forward: bool) -> None:
    rng = random.Random(seed)
    cal = _random_calendar(rng)
    anchor = _BASE + timedelta(days=rng.randint(-150, 150))
    # Past 1, 2, 4, ... so the exponential phase runs several rounds before the
    # binary search narrows it.
    n = rng.choice([rng.randint(-1, 3), rng.randint(4, 40), rng.randint(41, 300)])
    assert _nth_working_day(anchor, n, cal, forward=forward) == _walk(
        cal, anchor, n, forward=forward
    )


@pytest.mark.parametrize("forward", [True, False])
def test_nth_working_day_counts_the_anchor_itself(forward: bool) -> None:
    cal = Calendar()  # Monday to Friday
    monday = date(2026, 1, 5)
    assert _nth_working_day(monday, 1, cal, forward=forward) == monday
    saturday = date(2026, 1, 10)
    expected = date(2026, 1, 12) if forward else date(2026, 1, 9)
    assert _nth_working_day(saturday, 1, cal, forward=forward) == expected


def test_nth_working_day_reaches_the_last_representable_day() -> None:
    every_day = Calendar(working_days=127)
    anchor = date.max - timedelta(days=9)
    assert _nth_working_day(anchor, 10, every_day, forward=True) == date.max
    assert _nth_working_day(anchor, 4, every_day, forward=True) == anchor + timedelta(days=3)


def test_nth_working_day_reaches_the_first_representable_day() -> None:
    every_day = Calendar(working_days=127)
    anchor = date.min + timedelta(days=9)
    assert _nth_working_day(anchor, 10, every_day, forward=False) == date.min
    assert _nth_working_day(anchor, 4, every_day, forward=False) == anchor - timedelta(days=3)


@pytest.mark.parametrize("forward", [True, False])
def test_nth_working_day_past_the_range_raises_the_documented_error(forward: bool) -> None:
    every_day = Calendar(working_days=127)
    anchor = date.max - timedelta(days=9) if forward else date.min + timedelta(days=9)
    with pytest.raises(InvalidScheduleInput, match=_RANGE_MESSAGE):
        _nth_working_day(anchor, 11, every_day, forward=forward)


def test_safe_fromordinal_accepts_both_ends_of_the_range() -> None:
    assert _safe_fromordinal(date.min.toordinal()) == date.min
    assert _safe_fromordinal(date.max.toordinal()) == date.max
    assert _safe_fromordinal(_BASE.toordinal()) == _BASE


@pytest.mark.parametrize("ordinal", [date.min.toordinal() - 1, date.max.toordinal() + 1, 0, -5])
def test_safe_fromordinal_refuses_just_outside_the_range(ordinal: int) -> None:
    with pytest.raises(InvalidScheduleInput) as err:
        _safe_fromordinal(ordinal)
    assert str(err.value) == (
        "The schedule span pushed a date past the representable date range; move "
        "the project start date away from that end of the range or reduce "
        "durations/lags."
    )


# -- Survivors of both complete CI runs (#5377) --------------------------------


def test_one_percent_of_a_long_task_is_elapsed_work() -> None:
    task = Task(id="a", name="a", duration=timedelta(days=200), percent_complete=1.0)
    assert _effective_duration_days(task) == 198


def test_elapsed_days_clamp_a_percent_above_100_to_the_whole_duration() -> None:
    assert _elapsed_working_days(200, 101.0) == 200


_LAYOUT_CASES = [
    (Calendar(), date(2026, 1, 5), 30),
    (Calendar(working_days=4), date(2026, 1, 7), 5),  # one working weekday
    (
        Calendar(exceptions=[DateRange(start=date(2026, 1, 12), end=date(2026, 1, 16))]),
        date(2026, 1, 5),
        30,
    ),
    (Calendar(working_days=127), date.max - timedelta(days=9), 10),
    (
        Calendar(working_days=127, exceptions=[DateRange(start=_BASE, end=_BASE)]),
        date.max - timedelta(days=9),
        10,
    ),
]


@pytest.mark.parametrize(("cal", "start", "duration"), _LAYOUT_CASES)
def test_ordinary_layouts_never_fall_back_to_the_day_walk(
    monkeypatch: pytest.MonkeyPatch, cal: Calendar, start: date, duration: int
) -> None:
    """#1531: the CPM passes lay durations out arithmetically, in both directions.

    The walk gives the same dates, so only this shows that it was not used. Cases
    that end on ``date.max`` or ``date.min`` hold the range guards to the edge.
    """
    finish = _walk(cal, start, duration, forward=True)

    def walk_refused(*args: object, **kwargs: object) -> date:
        raise AssertionError("fell back to the day walk")

    monkeypatch.setattr(calendar_math, "_walk_working_days", walk_refused)
    assert _finish_from_start(start, duration, cal) == finish
    assert _start_from_finish(finish, duration, cal) == start


@pytest.mark.parametrize("exceptions", [[], [DateRange(start=_BASE, end=_BASE)]])
def test_a_layout_ending_on_the_first_date_never_walks(
    monkeypatch: pytest.MonkeyPatch, exceptions: list[DateRange]
) -> None:
    cal = Calendar(working_days=127, exceptions=exceptions)

    def walk_refused(*args: object, **kwargs: object) -> date:
        raise AssertionError("fell back to the day walk")

    monkeypatch.setattr(calendar_math, "_walk_working_days", walk_refused)
    assert _start_from_finish(date.min + timedelta(days=9), 10, cal) == date.min


def test_every_weekday_mask_table_is_correct_and_cached(monkeypatch: pytest.MonkeyPatch) -> None:
    # An empty cache: the suite has usually filled the shared one already, and a
    # filled cache hides the code that builds the table.
    monkeypatch.setattr(calendar_math, "_MASK_TABLES", {})
    for mask in range(128):
        offs = tuple(w for w in range(7) if mask & (1 << w))
        before = tuple(len([o for o in offs if o < w]) for w in range(7))
        table = _mask_table(mask)
        assert table == (len(offs), offs, before)
        assert _mask_table(mask) is table


def test_safe_offset_overflow_message_is_the_documented_one() -> None:
    with pytest.raises(InvalidScheduleInput) as err:
        _safe_offset(date.max, _ONE)
    assert str(err.value) == (
        "The schedule span pushed a date past the representable date range; move "
        "the project start date away from that end of the range or reduce "
        "durations/lags."
    )


def test_snap_budget_message_is_the_documented_one() -> None:
    closed = Calendar(exceptions=[DateRange(start=_BASE, end=_BASE + timedelta(days=20))])
    with pytest.raises(InvalidScheduleInput) as err:
        _snap_to_working_day(_BASE, closed, forward=True, max_scan=5)
    assert str(err.value) == (
        f"Calendar has no working day within {MAX_CALENDAR_SCAN_DAYS} days "
        "of the requested date; check the working_days bitmask and exceptions."
    )


def test_snap_may_land_on_the_last_representable_date() -> None:
    only_last = Calendar(working_days=1 << date.max.weekday())
    assert _snap_to_working_day(date.max - _ONE, only_last, forward=True) == date.max
