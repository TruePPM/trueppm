"""A slow, obvious network-level Monte Carlo reference — a test oracle (#5267).

``tests/oracle/reference_cpm.py`` checks the deterministic pass and
``test_monte_carlo_distribution_oracle.py`` checks the PERT sampler in closed form.
Neither checks how ``monte_carlo()`` turns one run's sampled durations into that
run's finish, or how it reads P50/P80/P95 and ``distribution`` off the runs. This
module does, from the documented conventions (the Scheduler Conventions page,
"Monte Carlo" table), one run and one task at a time.

It imports nothing from ``trueppm_scheduler``. Its only shared dependency with the
engine is numpy's ``PCG64`` generator and ``Generator.beta``, and only so that a
seeded comparison can be exact run for run: the documented per-task stream
(Scheduler Conventions, "Each task draws from its own random stream", #5020) is a
numpy stream, so reproducing it needs numpy. Every draw is a scalar call; nothing
here is vectorized.

The stream recipe itself (the root drawn with ``integers(0, int64 max)``, the
16-byte big-endian blake2b digest, ``SeedSequence([root, key])``) is copied from
``engine/montecarlo/sampling.py`` / ADR-0711, not derived independently, so that
seeded parity can be exact. A defect in how a task's stream is keyed is therefore
invisible to this reference; the recipe's correctness rests on the distribution
oracle (#3546) and the order-independence tests.

Rules modeled
-------------
* **Streams (#5020).** The seeded generator ``PCG64(seed)`` gives one root value,
  ``integers(0, 2**63 - 1)``. Each task's stream is ``PCG64(SeedSequence([root,
  key]))`` with ``key`` the big-endian integer of the 16-byte blake2b digest of its
  id. Only a task with all three estimates and ``pessimistic > optimistic`` draws.
* **Sampler (ADR-1245).** A Beta on ``[O, P]`` fitted by method of moments to the
  PERT mean ``(O + 4M + P) / 6`` and standard deviation ``(P - O) / 6``; ``O == P``
  is the constant ``M``. Each run draws once, in run order.
* **Floor (#3765).** Every sampled duration is floored at the task's ``duration``.
* **Continuous time (#4697).** A run is scheduled on working-time *positions*:
  position ``x`` is ``floor(x)`` working days after the project start's first
  working day plus the fraction ``x - floor(x)`` of the next one. A task starts at
  the latest bound its links set (never before position 0, the project-start
  floor) and finishes ``duration`` positions later.
* **Links (#4697).** A whole-day anchor is the deterministic CPM anchor, so its
  bound is read off :func:`reference_cpm.link_need` and snapped to a working-day
  start exactly as the CPM reference does: a run with no spread reproduces the
  CPM finish. A fractional anchor carries its fraction: the calendar-day lag is
  added to the day the anchor falls in, and when that landing day is a working day
  the bound is the same fraction into it. When it is not, the successor starts
  when its next working day begins, with no fraction.
* **SNET (#1068, #4635).** A ``planned_start`` floors the task's start at the
  opening of the first working day on or after it, whatever its links allow, and,
  for a task with no SF link, is never read as a floor before the project start.
  It is a whole-day position, so it carries no fraction into the run.
* **FF and SF (#4697, #4218).** The link bounds the successor's finish, which
  back-solves its start. For a whole anchor the bound is the CPM reference's
  :func:`reference_cpm.finish_meeting`; a fractional anchor (a finish for FF, a
  start for SF) takes the whole bound of the day it falls in plus its fraction,
  without the landing test FS and SS links get. That is ADR-1245's approximation:
  an FF bound only moves within its snapped day, while an SF bound whose lagged
  point lands in non-working time can read up to a day late, never early. A task
  with an SF link has no project-start floor, so it may start before position 0.
* **Finish reading (#4697).** A run's finish is the latest task finish, shown on
  the day its work ends in: day ``ceil(x) - 1`` (0-based), so work ending 0.3 into a
  Monday finishes on Monday.
* **Percentiles (#826, #4204).** Linear interpolation between the two nearest
  ranks of the sorted working-time finishes, over all runs; a reading between two
  whole-day positions is shown on the later day, ``ceil(k) - 1``.

A position within ``1e-9`` of a whole number is read as that whole number, the
tolerance below which a float sum is noise rather than work.

Not modeled, and refused by :func:`check_modeled` rather than answered, each for a
named reason (#5333):

* zero-duration tasks (milestones), and with them per-milestone percentiles, the
  half-day round-away rule for a sampled zero-duration task (#4698) and the
  start-of-day percentile reading (#4204). Reason: a milestone is an instant, not a
  position, and it carries the working time it lies short of its day's close into
  its successors as a deficit read off a day edge; positions cannot express that
  edge, so modeling it means a second, instant-based clock beside this one;
* progress and a data date. Reason: the Monte Carlo pass layers its own rules on
  the CPM reference's progress model (only remaining work is sampled, complete work
  is pinned in date space from verbatim actuals, an SS or SF reader takes the
  verbatim actual start, the data date caps finishes, #4539, #5043), and modeling
  them is a larger extension than this module's position clock; the CPM reference
  already checks the deterministic half;
* per-task calendars. Reason: each calendar has its own positions, and a fractional
  anchor crossing calendars carries its fraction only when it lands on a working day
  of the successor's calendar; that needs a ruler per calendar and a cross-ruler
  landing rule this module does not state independently;
* velocity and throughput sampling and shared team capacity (ADR-1412). Reason: a
  different sampler (points claimed against a run's sprint capacity, not a PERT
  duration), with no input on ``RefProject``; it is checked by its own tests.

Those are the documented rules a fuller reference has to add (#5333); until then the
property draws only networks this module answers. Out of scope by the issue:
correlated durations (#4137) and the Rust engine, which has no Monte Carlo.
"""

from __future__ import annotations

import hashlib
import math
from dataclasses import dataclass, field
from datetime import date, timedelta

import numpy as np

from tests.oracle.reference_cpm import (
    ONE_DAY,
    RefCalendar,
    RefLink,
    RefProject,
    finish_meeting,
    first_working_on_or_after,
    incoming,
    link_need,
    topological_order,
    working_days_between,
)

#: A position this close to a whole number is that whole number.
WHOLE_TOLERANCE = 1e-9
#: The percentiles ``monte_carlo()`` reports.
PERCENTILES = (50, 80, 95)


@dataclass(frozen=True)
class RefEstimate:
    """A three-point estimate in working days."""

    optimistic: int
    most_likely: int
    pessimistic: int


@dataclass(frozen=True)
class RefMonteCarloProject:
    """A :class:`RefProject` plus the three-point estimates some of its tasks carry."""

    network: RefProject
    estimates: dict[str, RefEstimate] = field(default_factory=dict)


@dataclass
class RefRun:
    """One run: each task's sampled duration, start and finish position."""

    durations: dict[str, float]
    start: dict[str, float]
    finish: dict[str, float]
    finish_day: dict[str, date]
    project_finish: float
    project_finish_day: date


@dataclass
class RefMonteCarloResult:
    runs: list[RefRun]
    distribution: list[date]
    percentiles: dict[int, date]


# ---------------------------------------------------------------------------
# Refusals
# ---------------------------------------------------------------------------


def check_modeled(project: RefMonteCarloProject) -> None:
    """Refuse the inputs this oracle does not model rather than answer them wrongly."""
    net = project.network
    if any(n == 0 for n in net.durations.values()):
        raise NotImplementedError(
            "reference Monte Carlo: zero-duration tasks are not modeled (a milestone's "
            "day-edge deficit is not a position)"
        )
    if net.progress or net.status_date:
        raise NotImplementedError(
            "reference Monte Carlo: progress and a data date are not modeled (no "
            "position-clock rule for pinned actuals)"
        )
    if net.task_calendar:
        raise NotImplementedError(
            "reference Monte Carlo: per-task calendars are not modeled (no cross-calendar "
            "landing rule)"
        )


# ---------------------------------------------------------------------------
# Sampling — the documented streams, one scalar draw at a time
# ---------------------------------------------------------------------------


def stream_root(seed: int) -> int:
    """The one value every task stream is keyed on, drawn from the seeded generator."""
    seeded = np.random.Generator(np.random.PCG64(seed))
    return int(seeded.integers(0, 2**63 - 1, dtype=np.int64))


def task_stream(root: int, task_id: str) -> np.random.Generator:
    """The stream ``task_id`` draws from: ``(root, blake2b(task id))``."""
    digest = hashlib.blake2b(task_id.encode("utf-8"), digest_size=16).digest()
    return np.random.Generator(
        np.random.PCG64(np.random.SeedSequence([root, int.from_bytes(digest, "big")]))
    )


def beta_parameters(est: RefEstimate) -> tuple[float, float]:
    """Method-of-moments Beta shape on ``[O, P]`` for the PERT mean and sigma."""
    o, m, p = float(est.optimistic), float(est.most_likely), float(est.pessimistic)
    mean = (o + 4.0 * m + p) / 6.0
    sigma = (p - o) / 6.0
    width = p - o
    mean_unit = (mean - o) / width
    var_unit = sigma**2 / width**2
    common = mean_unit * (1.0 - mean_unit) / var_unit - 1.0
    return mean_unit * common, (1.0 - mean_unit) * common


def sample_durations(project: RefMonteCarloProject, runs: int, seed: int) -> list[dict[str, float]]:
    """Each run's duration for each task, floored at the task's ``duration``."""
    root = stream_root(seed)
    out: list[dict[str, float]] = [{} for _ in range(runs)]
    for tid, n in project.network.durations.items():
        est = project.estimates.get(tid)
        draws_from: np.random.Generator | None = None
        if est is not None and est.pessimistic - est.optimistic >= WHOLE_TOLERANCE:
            draws_from = task_stream(root, tid)
            a, b = beta_parameters(est)
        for run in out:
            if est is None:
                value = float(n)
            elif draws_from is None:
                value = float(est.most_likely)
            else:
                unit = float(draws_from.beta(a, b))
                value = est.optimistic + unit * (est.pessimistic - est.optimistic)
            run[tid] = max(value, float(n))
    return out


# ---------------------------------------------------------------------------
# Positions — walking the calendar one day at a time
# ---------------------------------------------------------------------------


class _Ruler:
    """Working-time positions on one calendar, origin at the project's first working day."""

    def __init__(self, start: date, cal: RefCalendar) -> None:
        self.cal = cal
        self.origin = first_working_on_or_after(start, cal)

    def index(self, day: date) -> int:
        """Signed working-day index of working day ``day``."""
        return working_days_between(self.origin, day, self.cal)

    def day(self, index: int) -> date:
        """The working day at ``index`` (``index >= 0``)."""
        day = self.origin
        left = index
        while True:
            if self.cal.is_working(day):
                if left == 0:
                    return day
                left -= 1
            day += ONE_DAY

    def instant(self, position: int) -> date:
        """The midnight opening the working day at whole ``position``, any sign."""
        if position >= 0:
            return self.day(position)
        day, left = self.origin, -position
        while left:
            day -= ONE_DAY
            left -= self.cal.is_working(day)
        return day


def _whole(x: float) -> int | None:
    nearest = round(x)
    return int(nearest) if abs(x - nearest) < WHOLE_TOLERANCE else None


def day_ended_in(position: float) -> int:
    """0-based index of the working day work ending at ``position`` ends in."""
    return math.ceil(position - WHOLE_TOLERANCE) - 1


def _fractional_bound(ruler: _Ruler, day_index: int, fraction: float, lag: int) -> float:
    """A fractional anchor ``fraction`` into working day ``day_index``, lagged."""
    landing = ruler.instant(day_index) + timedelta(days=lag)
    if ruler.cal.is_working(landing):
        return ruler.index(landing) + fraction
    return float(ruler.index(first_working_on_or_after(landing, ruler.cal)))


def _start_cell(position: float) -> int:
    """0-based index of the working day work starting at ``position`` starts in."""
    return math.floor(position + WHOLE_TOLERANCE)


def _whole_span(kind: str, ruler: _Ruler, cell: int) -> tuple[date, date]:
    """The span of a predecessor whose start (SS/SF) or finish (FS/FF) is whole ``cell``."""
    instant = ruler.instant(cell)
    if kind in ("SS", "SF"):
        return instant, instant + ONE_DAY
    return instant - ONE_DAY, instant


def link_bound(link: RefLink, ruler: _Ruler, start: float, finish: float) -> float:
    """The earliest start position an FS/SS ``link`` allows its successor in one run."""
    anchor = finish if link.kind == "FS" else start
    whole = _whole(anchor)
    if whole is not None:
        # Whole-day anchor: the deterministic CPM link, read off the CPM reference.
        need = link_need(link, _whole_span(link.kind, ruler, whole), ruler.cal)
        return float(ruler.index(first_working_on_or_after(need, ruler.cal)))
    day = day_ended_in(anchor) if link.kind == "FS" else math.floor(anchor)
    return _fractional_bound(ruler, day, anchor - day, link.lag)


def finish_bound(link: RefLink, ruler: _Ruler, start: float, finish: float) -> float:
    """The earliest finish position an FF/SF ``link`` allows its successor in one run.

    The deterministic finish the link sets for a whole anchor on the day the run's
    anchor falls in, moved by the anchor's fraction: a finish bound can only move
    within the day it snapped to, so the fraction is carried whatever day it lands
    on (#4697).
    """
    if link.kind == "FF":
        anchor = finish
        cell = day_ended_in(finish) + 1  # the whole finish that closes the same day
    else:
        anchor = start
        cell = _start_cell(start)
    need = link_need(link, _whole_span(link.kind, ruler, cell), ruler.cal)
    whole_finish = ruler.index(finish_meeting(link, need, ruler.cal) - ONE_DAY) + 1
    return anchor + (whole_finish - cell)


def snet_floor(ruler: _Ruler, planned_start: date | None, sf_linked: bool = False) -> float:
    """The start position an SNET and the project start allow together.

    The opening of the SNET's first working day. A task with no SF link also has
    the project-start floor, position 0, so a pin before it is no floor (#4635). A
    task with an SF link has no project-start floor (#4218, #4220): its SNET is read
    wherever it falls, before the project start included, and with no SNET nothing
    floors it at all.
    """
    if planned_start is None:
        return -math.inf if sf_linked else 0.0
    pin = float(ruler.index(first_working_on_or_after(planned_start, ruler.cal)))
    return pin if sf_linked else max(0.0, pin)


def schedule_run(project: RefMonteCarloProject, durations: dict[str, float]) -> RefRun:
    """Schedule one run's sampled durations, one task at a time in topological order."""
    net = project.network
    ruler = _Ruler(net.start, net.calendar)
    start: dict[str, float] = {}
    finish: dict[str, float] = {}
    for tid in topological_order(net):
        links = incoming(net, tid)
        sf_linked = any(link.kind == "SF" for link in links)
        # The project-start floor, raised by the task's SNET (#1068).
        bound = snet_floor(ruler, net.planned_start.get(tid), sf_linked)
        finish_floor = -math.inf
        for link in links:
            at = (link, ruler, start[link.pred], finish[link.pred])
            if link.kind in ("FS", "SS"):
                bound = max(bound, link_bound(*at))
            else:
                finish_floor = max(finish_floor, finish_bound(*at))
        # An FF/SF finish bound back-solves the start; nothing else moves it earlier.
        start[tid] = max(bound, finish_floor - durations[tid])
        finish[tid] = start[tid] + durations[tid]
    project_finish = max(finish.values())
    return RefRun(
        durations=durations,
        start=start,
        finish=finish,
        finish_day={t: ruler.instant(day_ended_in(x)) for t, x in finish.items()},
        project_finish=project_finish,
        project_finish_day=ruler.day(day_ended_in(project_finish)),
    )


def interpolated_percentile(sorted_values: list[float], q: int) -> float:
    """Linear interpolation between the two nearest ranks (numpy's default method)."""
    h = (len(sorted_values) - 1) * q / 100
    lo = math.floor(h)
    hi = min(lo + 1, len(sorted_values) - 1)
    return sorted_values[lo] + (h - lo) * (sorted_values[hi] - sorted_values[lo])


def reference_monte_carlo(
    project: RefMonteCarloProject, runs: int, seed: int
) -> RefMonteCarloResult:
    """Every run, the sorted finish distribution and P50/P80/P95, from first principles."""
    check_modeled(project)
    ruler = _Ruler(project.network.start, project.network.calendar)
    simulated = [schedule_run(project, d) for d in sample_durations(project, runs, seed)]
    positions = sorted(r.project_finish for r in simulated)
    return RefMonteCarloResult(
        runs=simulated,
        distribution=sorted(r.project_finish_day for r in simulated),
        percentiles={
            q: ruler.day(day_ended_in(interpolated_percentile(positions, q))) for q in PERCENTILES
        },
    )
