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

from trueppm_scheduler import Calendar, DateRange, InvalidScheduleInput
from trueppm_scheduler.engine.calendar_math import _nth_working_day, _safe_fromordinal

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
