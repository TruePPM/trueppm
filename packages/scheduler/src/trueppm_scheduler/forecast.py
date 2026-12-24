"""Bootstrap delivery forecasts for velocity and throughput teams.

Given a team's per-period pace history (story points per sprint, or items per week)
and a remaining backlog, estimate when the backlog completes at P50/P80/P95, so an
embedder never re-implements engine math.

The velocity forecast is not a second sampler. :func:`forecast_velocity_delivery`
runs :func:`trueppm_scheduler.monte_carlo` on a one-story project, so it uses the
engine's shared-capacity velocity model (ADR-1412: one per-sprint velocity vector per
run, fractional sprints) and returns the same percentile dates ``monte_carlo()``
returns for the same backlog, history, sprint length and seed (#5185). The throughput
forecast has no Monte Carlo counterpart; it bootstraps weeks-to-completion here.

Seeded runs are reproducible only on the same numpy and scheduler versions.
"""

from __future__ import annotations

import math
import numbers
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from decimal import Decimal
from typing import Any, NamedTuple

import numpy as np

from trueppm_scheduler.engine import (
    _MAX_RUNS_ABSOLUTE,
    MAX_VELOCITY_SPRINTS,
    InvalidScheduleInput,
    _velocity_mean,
    monte_carlo,
)
from trueppm_scheduler.models import Calendar, DeliveryMode, Project, Task, _short_repr

#: Largest ``runs`` the forecast helpers accept: the cap :func:`monte_carlo` applies.
MAX_FORECAST_RUNS = _MAX_RUNS_ABSOLUTE

#: Longest sprint, in calendar days, :func:`forecast_velocity_delivery` and
#: :func:`velocity_band_dates` accept. A sprint is weeks long; this admits a year.
MAX_SPRINT_LENGTH_DAYS = 366

# Longest pace history or sample list accepted, and the largest single value in one.
# Both exist so a hostile list cannot make the bootstrap allocate without bound.
_MAX_HISTORY_LEN = 100_000
_MAX_VALUE = 1e12

# Cells (runs x horizon) per bootstrap draw block: drawing whole-row blocks consumes
# the seeded stream exactly as one full ``(runs, horizon)`` matrix would, while peak
# memory stays ~20 MB at any horizon.
_BOOTSTRAP_CHUNK_CELLS = 2_500_000

# Every weekday a working day: the forecast paces sprints in calendar days.
_SEVEN_DAY_WEEK = 0x7F

__all__ = [
    "DeliveryForecast",
    "duration_percentiles",
    "forecast_throughput_delivery",
    "forecast_velocity_delivery",
    "velocity_band_dates",
]


def _number(value: object, name: str) -> float:
    """``value`` as a float, if it is a real number in ``[0, 1e12]`` (bool and NaN refused).

    Real covers ``int``, ``float``, ``Fraction`` and numpy scalars; ``Decimal`` is not
    registered as ``numbers.Real`` and is named separately.

    Compared rather than converted first, so a 400-digit int is refused instead of
    raising ``OverflowError`` from ``float()`` (#5466).
    """
    if isinstance(value, bool) or not isinstance(value, (numbers.Real, Decimal)):
        raise InvalidScheduleInput(f"{name} must be a number, got {_short_repr(value)}.")
    # Ordering a Decimal NaN raises InvalidOperation, so it is refused before comparing.
    number: Any = value
    if (isinstance(value, Decimal) and value.is_nan()) or not 0 <= number <= _MAX_VALUE:
        raise InvalidScheduleInput(
            f"{name} must be a finite number between 0 and {_MAX_VALUE:g}, "
            f"got {_short_repr(value)}."
        )
    return float(value)


def _number_list(values: object, name: str, *, allow_none: bool = False) -> list[float | None]:
    """A bounded list of :func:`_number` values (``None`` kept when ``allow_none``).

    A 1-D numpy array is read as its ``tolist()``. Datetime and timedelta arrays are not:
    at nanosecond resolution ``tolist()`` turns them into plain ints.
    """
    if isinstance(values, np.ndarray) and values.ndim == 1 and values.dtype.kind not in "mM":
        if values.size > _MAX_HISTORY_LEN:  # before ``tolist()`` copies it
            raise InvalidScheduleInput(
                f"{name} holds {values.size} values; the maximum is {_MAX_HISTORY_LEN}."
            )
        values = values.tolist()
    if not isinstance(values, (list, tuple)):
        raise InvalidScheduleInput(f"{name} must be a list of numbers, got {_short_repr(values)}.")
    if len(values) > _MAX_HISTORY_LEN:
        raise InvalidScheduleInput(
            f"{name} holds {len(values)} values; the maximum is {_MAX_HISTORY_LEN}."
        )
    return [
        None if (v is None and allow_none) else _number(v, f"{name}[{i}]")
        for i, v in enumerate(values)
    ]


def _plain_date(value: object, name: str) -> date:
    """``value`` if it is a plain ``date``; a ``datetime`` carries a time the forecast drops."""
    if not isinstance(value, date) or isinstance(value, datetime):
        raise InvalidScheduleInput(f"{name} must be a date, got {_short_repr(value)}.")
    return value


def _integer(value: object, name: str) -> int:
    """``value`` as an ``int``, accepting numpy integers and refusing ``bool``."""
    if isinstance(value, bool) or not isinstance(value, numbers.Integral):
        raise InvalidScheduleInput(f"{name} must be an integer, got {_short_repr(value)}.")
    return int(value)


def _runs_and_seed(runs: object, seed: object) -> tuple[int, int]:
    """Refuse ``runs`` outside ``1..MAX_FORECAST_RUNS`` and a negative or non-int ``seed``."""
    runs = _integer(runs, "runs")
    if not 1 <= runs <= MAX_FORECAST_RUNS:
        raise InvalidScheduleInput(
            f"runs must be between 1 and {MAX_FORECAST_RUNS}, got {_short_repr(runs)}."
        )
    if isinstance(seed, bool) or not isinstance(seed, numbers.Integral) or seed < 0:
        raise InvalidScheduleInput(f"seed must be a non-negative integer, got {_short_repr(seed)}.")
    return runs, int(seed)


def _offset(day: date, days: int) -> date:
    """``day`` plus ``days``, refusing a result past the representable ``date`` range."""
    try:
        return day + timedelta(days=days)
    except OverflowError as err:
        raise InvalidScheduleInput(
            f"a forecast date falls past the last representable date (from {day.isoformat()})."
        ) from err


class PeriodCounts(NamedTuple):
    """Periods-to-completion per run, and how many runs the horizon clamped."""

    counts: Any
    saturated_runs: int


@dataclass(frozen=True, kw_only=True)
class DeliveryForecast:
    """P50/P80/P95 delivery forecast from a bootstrap of pace history.

    Attributes:
        p50_periods: Median periods (sprints or weeks) to completion, rounded up.
        p80_periods: 80th-percentile periods to completion, rounded up.
        p50_date: Projected completion date at the median.
        p80_date: Projected completion date at the 80th percentile.
        p95_date: Projected completion date at the 95th percentile.
        horizon_saturated: True when any simulated run hit the bootstrap horizon, in
            which case the upper percentiles are lower bounds.
    """

    p50_periods: int
    p80_periods: int
    p50_date: date
    p80_date: date
    p95_date: date
    horizon_saturated: bool


def bootstrap_horizon(target: float, mean: float) -> int:
    """Per-run period horizon of a bootstrap burn-down (#2645).

    About 4x the mean-pace period count plus a floor, capped at
    :data:`trueppm_scheduler.MAX_VELOCITY_SPRINTS`. A run that has not burned down by
    the horizon is clamped to it and reported as saturated.
    """
    # Denormal history can underflow the mean to 0 or overflow the ratio to inf; both
    # are past the cap, and neither survives ``int()``.
    ratio = target / mean if mean > 0 else math.inf
    if ratio >= MAX_VELOCITY_SPRINTS:
        return MAX_VELOCITY_SPRINTS
    return min(math.ceil(ratio) * 4 + 10, MAX_VELOCITY_SPRINTS)


def bootstrap_periods_to_completion(
    observations: Any, target: float, n: int, rng: Any, *, rtol: float
) -> PeriodCounts:
    """Bootstrap periods needed to burn down ``target`` from per-period ``observations``.

    For each of ``n`` runs, draw observations with replacement and count the periods
    until the running total reaches ``target * rtol``; a run that never reaches it by
    :func:`bootstrap_horizon` counts as the horizon and is reported in
    ``saturated_runs``, because its count is a lower bound rather than an estimate
    (#2469). ``observations`` must have a positive mean.
    """
    horizon = bootstrap_horizon(target, float(observations.mean()))
    counts = np.empty(n, dtype=np.int64)
    saturated = 0
    chunk_rows = max(1, _BOOTSTRAP_CHUNK_CELLS // horizon)
    for lo in range(0, n, chunk_rows):
        rows = min(chunk_rows, n - lo)
        draws = rng.choice(observations, size=(rows, horizon), replace=True)
        reached = np.cumsum(draws, axis=1) >= target * rtol
        burned_down = reached.any(axis=1)
        counts[lo : lo + rows] = np.where(burned_down, reached.argmax(axis=1) + 1, horizon)
        saturated += int(np.count_nonzero(~burned_down))
    return PeriodCounts(counts.astype(np.float64), saturated)


def sample_throughput_period_counts(
    weekly_throughput: list[int],
    remaining_count: float,
    n: int,
    rng: Any,
) -> PeriodCounts | None:
    """Bootstrap weeks-to-completion from a weekly throughput series (ADR-0130 D3).

    Zero-throughput
    weeks are real observations and are bootstrapped, except the *leading* run of zero
    weeks, which is an artifact of a fixed zero-filled calendar window rather than
    evidence of a slow team. Returns ``None`` when every week is zero or
    ``remaining_count`` is non-positive.
    """
    first_active = next((i for i, w in enumerate(weekly_throughput) if w and w > 0), None)
    if remaining_count <= 0 or first_active is None:
        return None
    observations = np.asarray(
        [max(w or 0, 0) for w in weekly_throughput[first_active:]], dtype=float
    )
    return bootstrap_periods_to_completion(observations, remaining_count, n, rng, rtol=1.0)


def _project(counts: Any, today: date, period_days: int) -> tuple[date, date, date]:
    # Pace the continuous percentile (not the rounded period count) onto the calendar
    # so the P80/P95 dates land strictly after P50.
    p50, p80, p95 = (
        _offset(today, round(float(np.percentile(counts, q)) * period_days)) for q in (50, 80, 95)
    )
    return p50, p80, p95


def forecast_velocity_delivery(
    remaining_points: float,
    velocity_samples: list[float],
    *,
    sprint_length_days: int,
    today: date,
    runs: int = 1000,
    seed: int = 0xC0FFEE,
) -> DeliveryForecast | None:
    """Forecast when a points backlog completes, from per-sprint velocity history.

    Runs :func:`trueppm_scheduler.monte_carlo` on a project holding one SCRUM story
    of ``remaining_points`` (a one-day ``duration``, the floor the engine never
    samples below), with the history as ``velocity_samples``, ``sprint_length_days``
    as the sprint length, a seven-day working week (sprints are paced in calendar
    days) and ``today`` as both the start and the data date. The dates are therefore
    ``monte_carlo()``'s own P50/P80/P95 for that project, run for run under the same
    seed (#5185): the forecast cannot drift from the engine's sampler (ADR-1412),
    including its fractional sprints, so a backlog that needs a fifth of a sprint
    finishes a fifth of the way into it.

    ``p50_periods`` / ``p80_periods`` are the sprint, counted from 1 at ``today``,
    that the P50 / P80 date falls in.

    Args:
        remaining_points: Story points still to deliver: a finite number from 0 to 1e12.
        velocity_samples: Completed points of each eligible closed sprint, as a list,
            tuple or 1-D numpy array of at most
            100,000 finite numbers from 0 to 1e12 (``None`` entries are skipped). Zero is
            an observation; exclude ineligible sprints before calling.
        sprint_length_days: Length of a sprint, an integer up to
            :data:`MAX_SPRINT_LENGTH_DAYS` (longer is refused, and below 1 returns
            ``None``), in days of the **seven-day** week this function schedules on, so
            calendar days. ``Project.sprint_length_days`` counts *working* days of the project's
            own calendar: a two-week sprint is ``14`` here and ``10`` there on a
            Monday-to-Friday calendar. The two give the same dates only for a project
            on a seven-day calendar, where ``14`` means the same in both.
        today: Anchor date the projection counts forward from: a plain ``date``, not a
            ``datetime``.
        runs: Number of Monte Carlo runs, 1 to :data:`MAX_FORECAST_RUNS`.
        seed: RNG seed, a non-negative integer; a fixed seed reproduces the same
            forecast.

    Returns:
        A :class:`DeliveryForecast`, or ``None`` when there is no usable velocity
        signal (no observations, all zero, no remaining work, or a sprint shorter
        than a day).

    A backlog so large that the engine refuses its worst-case total span does not
    raise: it returns a forecast with ``horizon_saturated`` True and every date
    clamped to ``MAX_VELOCITY_SPRINTS`` sprints past ``today``, or to ``date.max``
    when that is earlier.

    Raises:
        InvalidScheduleInput: An argument is the wrong type or out of the range stated
            above, or ``today`` is so late that a forecast date passes ``date.max``.
            :class:`~trueppm_scheduler.SchedulerError` for any other input
            :func:`~trueppm_scheduler.monte_carlo` refuses.
    """
    remaining_points = _number(remaining_points, "remaining_points")
    samples = _number_list(velocity_samples, "velocity_samples", allow_none=True)
    sprint_length_days = _integer(sprint_length_days, "sprint_length_days")
    if sprint_length_days > MAX_SPRINT_LENGTH_DAYS:
        raise InvalidScheduleInput(
            f"sprint_length_days must be at most {MAX_SPRINT_LENGTH_DAYS}, "
            f"got {_short_repr(sprint_length_days)}."
        )
    _plain_date(today, "today")
    runs, seed = _runs_and_seed(runs, seed)
    if remaining_points <= 0 or sprint_length_days < 1:
        return None
    story = Task(
        id="backlog",
        name="backlog",
        duration=timedelta(days=1),
        delivery_mode=DeliveryMode.SCRUM,
        story_points=float(remaining_points),
    )
    project = Project(
        id="velocity-forecast",
        name="velocity-forecast",
        start_date=today,
        status_date=today,
        tasks=[story],
        calendar=Calendar(working_days=_SEVEN_DAY_WEEK),
        velocity_samples=samples,  # type: ignore[arg-type]  # None entries are skipped by the engine
        sprint_length_days=sprint_length_days,
    )
    if _velocity_mean(project) is None:
        return None
    try:
        result = monte_carlo(project, runs=runs, seed=seed)
    except InvalidScheduleInput as exc:
        # The engine refuses a worst-case span past its cap before it clamps the
        # sprint horizon to MAX_VELOCITY_SPRINTS. For a backlog this large that is
        # saturation, which this function has always reported rather than raised.
        # In this fallback every percentile (P50 included) is the horizon cap, not an
        # estimate: no simulation ran, so read it as "beyond the horizon".
        if not str(exc).startswith("Total project span"):
            raise
        try:
            horizon = today + timedelta(days=MAX_VELOCITY_SPRINTS * sprint_length_days)
        except OverflowError:
            horizon = date.max
        return DeliveryForecast(
            p50_periods=MAX_VELOCITY_SPRINTS,
            p80_periods=MAX_VELOCITY_SPRINTS,
            p50_date=horizon,
            p80_date=horizon,
            p95_date=horizon,
            horizon_saturated=True,
        )

    def sprint_of(day: date) -> int:
        return -(-((day - today).days + 1) // sprint_length_days)

    return DeliveryForecast(
        p50_periods=sprint_of(result.p50),
        p80_periods=sprint_of(result.p80),
        p50_date=result.p50,
        p80_date=result.p80,
        p95_date=result.p95,
        horizon_saturated=result.velocity_saturated_runs > 0,
    )


def forecast_throughput_delivery(
    weekly_throughput: list[int],
    remaining_count: float,
    *,
    today: date,
    runs: int = 1000,
    seed: int = 0xF10C0DE,
) -> DeliveryForecast | None:
    """Forecast when an item backlog completes, from a weekly throughput series.

    Args:
        weekly_throughput: Completed items per week, oldest first, zero-filled across
            the window, as a list, tuple or 1-D numpy array of at most 100,000 finite
            numbers from 0 to 1e12 (``None`` counts as zero). Leading zero weeks are
            ignored; interior and trailing zeros are real stalls.
        remaining_count: Items still to deliver: a finite number from 0 to 1e12.
        today: Anchor date the projection counts forward from: a plain ``date``, not a
            ``datetime``.
        runs: Number of bootstrap simulations, 1 to :data:`MAX_FORECAST_RUNS`.
        seed: RNG seed, a non-negative integer; a fixed seed reproduces the same
            forecast.

    Returns:
        A :class:`DeliveryForecast` whose periods are weeks, or ``None`` when there is
        no usable throughput signal.

    Raises:
        InvalidScheduleInput: An argument is the wrong type or out of the range stated
            above, or a forecast date would pass ``date.max``.
    """
    history = _number_list(weekly_throughput, "weekly_throughput", allow_none=True)
    remaining_count = _number(remaining_count, "remaining_count")
    _plain_date(today, "today")
    runs, seed = _runs_and_seed(runs, seed)
    sampled = sample_throughput_period_counts(
        history,  # type: ignore[arg-type]
        remaining_count,
        runs,
        np.random.default_rng(seed),
    )
    if sampled is None:
        return None
    counts = sampled.counts
    p50_date, p80_date, p95_date = _project(counts, today, 7)
    return DeliveryForecast(
        p50_periods=int(np.ceil(float(np.percentile(counts, 50)))),
        p80_periods=int(np.ceil(float(np.percentile(counts, 80)))),
        p50_date=p50_date,
        p80_date=p80_date,
        p95_date=p95_date,
        horizon_saturated=sampled.saturated_runs > 0,
    )


def duration_percentiles(values: list[float]) -> dict[str, int | None]:
    """P50/P80/P95 of a sample in whole units, or all-``None`` for an empty sample.

    Args:
        values: Observed durations (for example cycle times in days): at most 100,000
            finite numbers from 0 to 1e12.

    Returns:
        ``{"p50": ..., "p80": ..., "p95": ...}`` with each value rounded to an int.

    Raises:
        InvalidScheduleInput: ``values`` is not a list of numbers in that range.
    """
    checked = _number_list(values, "values")
    if not checked:
        return {"p50": None, "p80": None, "p95": None}
    arr = np.asarray(checked, dtype=float)
    return {
        "p50": round(float(np.percentile(arr, 50))),
        "p80": round(float(np.percentile(arr, 80))),
        "p95": round(float(np.percentile(arr, 95))),
    }


def velocity_band_dates(
    *,
    cpm_finish: date | None,
    remaining: int,
    sprint_days: int,
    velocity_low: int | None,
    avg: float | None,
) -> tuple[date | None, date | None, date | None, bool]:
    """Coarse velocity-band P50/P80/P95 finish dates (ADR-0106 section E1.1).

    The 1-sigma slow-pace penalty re-paces the remaining committed work from the
    team's average to its slow-tail velocity:
    ``penalty = remaining * (sprint_days/velocity_low - sprint_days/avg)``. P80 takes
    0.6 of it, P95 the whole tail. Below the two-closed-sprint floor (no band) or with
    no remaining work the spread collapses to ``cpm_finish``. The penalty is added to
    ``cpm_finish`` as calendar days, and P50 is always ``cpm_finish``.

    Args:
        cpm_finish: The deterministic finish the band is laid around, a plain ``date``,
            or ``None`` when there is none (every returned date is then ``None``).
        remaining: Story points still to deliver, a finite number from 0 to 1e12.
        sprint_days: Days a sprint spans, 1 to :data:`MAX_SPRINT_LENGTH_DAYS`, in the
            same calendar days the penalty is added in.
        velocity_low: The slow-tail velocity, in points per sprint (about one standard
            deviation below the mean); from 0 to ``avg`` when both are given. ``None``
            or ``0`` means there is no band: fewer than two closed sprints, so the
            spread collapses.
        avg: The team's average velocity in points per sprint, from 0 to 1e12, or
            ``None`` when unknown (no band).

    Returns:
        ``(p50, p80, p95, usable)`` where ``usable`` is True only when a real band was
        applied. Monotonic by construction: ``p50 <= p80 <= p95``. A penalty that would
        pass ``date.max`` is clamped to it.

    Raises:
        InvalidScheduleInput: An argument is the wrong type or outside the range above.
    """
    if cpm_finish is not None:
        _plain_date(cpm_finish, "cpm_finish")
    remaining_work = _number(remaining, "remaining")
    sprint_days = _integer(sprint_days, "sprint_days")
    if not 1 <= sprint_days <= MAX_SPRINT_LENGTH_DAYS:
        raise InvalidScheduleInput(
            f"sprint_days must be between 1 and {MAX_SPRINT_LENGTH_DAYS}, "
            f"got {_short_repr(sprint_days)}."
        )
    low = None if velocity_low is None else _number(velocity_low, "velocity_low")
    mean = None if avg is None else _number(avg, "avg")
    if low is not None and mean is not None and low > mean:
        raise InvalidScheduleInput(
            f"velocity_low ({low:g}) must not exceed avg ({mean:g}): a slow tail above "
            "the average is not a band."
        )
    p50 = p80 = p95 = cpm_finish
    if low and mean and cpm_finish is not None and remaining_work > 0:
        penalty = remaining_work * (sprint_days / low - sprint_days / mean)
        if not math.isfinite(penalty):
            # A denormal velocity overflows ``sprint_days / low``: the tail is past
            # any calendar, unless there is no slow tail at all.
            penalty = math.inf if low < mean else 0.0
        # Clamped, not refused: the band is a spread around a finish that exists, and
        # the last representable date is the honest "beyond the calendar".
        penalty_days = round(min(max(penalty, 0.0), (date.max - cpm_finish).days))
        p80 = cpm_finish + timedelta(days=round(penalty_days * 0.6))
        p95 = cpm_finish + timedelta(days=penalty_days)
        return p50, p80, p95, True
    return p50, p80, p95, False
