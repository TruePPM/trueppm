"""``monte_carlo()`` against an independent network-level reference (#5267).

Every other network-level Monte Carlo test compares the engine with itself or
checks a property any sampler with the right support satisfies. This module
compares it with :mod:`tests.oracle.reference_monte_carlo`, which samples the same
documented per-task streams one scalar draw at a time and schedules each run one
task at a time, so the comparison is exact: run for run, task for task, and
percentile for percentile. It also holds checks that need no reference at all: the
1/sqrt(n) convergence of P50/P80, and two networks whose finish distribution has a
closed form or a tight CLT bound.
"""

from __future__ import annotations

import ast
import math
from datetime import date, timedelta
from math import comb
from pathlib import Path

import numpy as np
import pytest
from hypothesis import given
from hypothesis import strategies as st

from tests import test_cpm_oracle as _oracle
from tests.oracle import reference_monte_carlo as ref_mc
from tests.oracle.reference_cpm import (
    MON_TO_FRI,
    RefCalendar,
    RefLink,
    RefProgress,
    RefProject,
    reference_schedule,
)
from tests.oracle.reference_monte_carlo import (
    RefEstimate,
    RefMonteCarloProject,
    reference_monte_carlo,
)
from trueppm_scheduler import Project, monte_carlo

ORACLE_DIR = Path(__file__).parent / "oracle"
#: Runs per generated network: enough for P95 to interpolate between distinct runs.
RUNS = 64


# ---------------------------------------------------------------------------
# Building the engine's input from the reference's
# ---------------------------------------------------------------------------


def to_engine(project: RefMonteCarloProject) -> Project:
    engine = _oracle.to_engine_project(project.network)
    for task in engine.tasks:
        est = project.estimates.get(task.id)
        if est is not None:
            task.optimistic_duration = timedelta(days=est.optimistic)
            task.most_likely_duration = timedelta(days=est.most_likely)
            task.pessimistic_duration = timedelta(days=est.pessimistic)
    return engine


@st.composite
def mc_projects(draw: st.DrawFn, max_tasks: int = 6) -> RefMonteCarloProject:
    """The CPM oracle's network generator, inside the subset this reference models.

    Same shape as :func:`tests.test_cpm_oracle.ref_projects` — a random DAG over
    its calendar generator, lags from -4 to 6 calendar days — restricted to tasks
    with work (the reference's refusals), plus a three-point
    estimate on some tasks. An estimate may sit wholly or partly below the task's
    ``duration``, so the floor (#3765) is exercised too. Some tasks carry an SNET
    from a few days before the project start to two weeks after it, so a pin that is
    no floor, one on a non-working day and one that outruns its links are all drawn.
    """
    n = draw(st.integers(1, max_tasks))
    durations = {f"T{i}": draw(st.integers(1, 6)) for i in range(n)}
    links = []
    for j in range(n):
        for i in range(j):
            if draw(st.integers(0, 2)) == 0:
                links.append(
                    RefLink(
                        pred=f"T{i}",
                        succ=f"T{j}",
                        kind=draw(st.sampled_from(("FS", "SS", "FF", "SF"))),
                        lag=draw(st.integers(-4, 6)),
                    )
                )
    estimates: dict[str, RefEstimate] = {}
    for tid in durations:
        if draw(st.booleans()):
            o = draw(st.integers(0, 6))
            m = draw(st.integers(o, o + 4))
            p = draw(st.integers(m, m + 8))
            estimates[tid] = RefEstimate(o, m, p)
    start = _oracle._EPOCH + timedelta(days=draw(st.integers(0, 9)))
    planned_start = {
        tid: start + timedelta(days=draw(st.integers(-3, 14)))
        for tid in durations
        if draw(st.integers(0, 3)) == 0
    }
    network = RefProject(
        start=start,
        durations=durations,
        links=tuple(links),
        calendar=draw(_oracle.ref_calendars()),
        planned_start=planned_start,
    )
    return RefMonteCarloProject(network=network, estimates=estimates)


def mismatches(project: RefMonteCarloProject, seed: int, runs: int = RUNS) -> list[str]:
    """Every way ``monte_carlo()`` disagrees with the reference on one seeded project."""
    got = monte_carlo(to_engine(project), runs=runs, seed=seed, return_samples=True)
    want = reference_monte_carlo(project, runs, seed)
    assert got.samples is not None
    ids = got.samples.task_ids
    assert set(ids) == set(want.runs[0].durations), "engine dropped or added a task"
    out: list[str] = []
    for i, run in enumerate(want.runs):
        for j, tid in enumerate(ids):
            drawn = float(got.samples.durations[i, j])
            if not math.isclose(drawn, run.durations[tid], rel_tol=1e-6):
                out.append(f"run {i} {tid}: drew {drawn}, reference {run.durations[tid]}")
            finish = date.fromordinal(int(got.samples.early_finish[i, j]))
            if finish != run.finish_day[tid]:
                out.append(f"run {i} {tid}: finished {finish}, reference {run.finish_day[tid]}")
    if got.distribution != want.distribution:
        out.append(f"distribution {got.distribution} != reference {want.distribution}")
    for q, day in want.percentiles.items():
        pct = got.percentiles[q]
        if (pct.date, pct.at_day_start) != (day, False):
            out.append(f"P{q} {pct.date} (start={pct.at_day_start}) != reference {day}")
    return out


# ---------------------------------------------------------------------------
# The reference is independent, and agrees with the CPM reference
# ---------------------------------------------------------------------------


def _imported_modules(path: Path) -> set[str]:
    tree = ast.parse(path.read_text())
    names: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            names.add(node.module)
    return names


@pytest.mark.parametrize("module", ["reference_monte_carlo.py", "reference_cpm.py"])
def test_the_reference_shares_no_code_with_the_engine(module: str) -> None:
    imported = _imported_modules(ORACLE_DIR / module)
    assert not {m for m in imported if m.split(".")[0] == "trueppm_scheduler"}, imported


@pytest.mark.fuzz
@given(project=mc_projects())
def test_a_run_with_no_spread_reproduces_the_cpm_reference(project: RefMonteCarloProject) -> None:
    """The continuous pass's whole-day skeleton is the CPM reference's (#4697)."""
    fixed = RefMonteCarloProject(network=project.network)
    run = reference_monte_carlo(fixed, runs=1, seed=0).runs[0]
    cpm = reference_schedule(project.network)
    assert run.finish_day == {t: r.early_finish for t, r in cpm.tasks.items()}


# ---------------------------------------------------------------------------
# The engine agrees with the reference, run for run
# ---------------------------------------------------------------------------


@pytest.mark.fuzz
@given(project=mc_projects(), seed=st.integers(0, 2**32 - 1))
def test_monte_carlo_matches_the_reference_run_for_run(
    project: RefMonteCarloProject, seed: int
) -> None:
    assert mismatches(project, seed) == []


#: A fixed network for the pinned cases: an SS lag and an FS lag on a weekend.
PINNED = RefMonteCarloProject(
    network=RefProject(
        start=date(2026, 1, 5),
        durations={"a": 3, "b": 2, "c": 4},
        links=(RefLink("a", "b", "SS", 2), RefLink("a", "c", "FS", 1), RefLink("b", "c", "FS", 0)),
        calendar=RefCalendar(MON_TO_FRI),
    ),
    estimates={"a": RefEstimate(2, 4, 9), "b": RefEstimate(1, 3, 8), "c": RefEstimate(3, 4, 12)},
)


def test_the_pinned_network_matches_the_reference() -> None:
    assert mismatches(PINNED, seed=5267, runs=400) == []


#: :data:`PINNED` with an SNET on a Saturday that outruns ``c``'s links in most runs.
PINNED_SNET = RefMonteCarloProject(
    network=RefProject(
        start=PINNED.network.start,
        durations=PINNED.network.durations,
        links=PINNED.network.links,
        calendar=PINNED.network.calendar,
        planned_start={"c": date(2026, 1, 17)},
    ),
    estimates=PINNED.estimates,
)


def test_an_snet_network_matches_the_reference() -> None:
    assert mismatches(PINNED_SNET, seed=5333, runs=400) == []


def test_ignoring_an_snet_fails_the_comparison(monkeypatch: pytest.MonkeyPatch) -> None:
    """Negative control: a reference that drops the SNET floor is caught (#5333)."""
    monkeypatch.setattr(ref_mc, "snet_floor", lambda ruler, planned_start, sf_linked=False: 0.0)
    found = mismatches(PINNED_SNET, seed=5333, runs=400)
    assert any("distribution" in m for m in found)


#: FF and SF links out of sampled work: ``b`` finishes a day after ``a``, ``c`` is
#: SF-led far enough that it starts before the project start, and ``d`` follows
#: ``b`` with a sampled duration so a finish bound's carried fraction reaches a shown day.
PINNED_FF_SF = RefMonteCarloProject(
    network=RefProject(
        start=date(2026, 1, 5),
        durations={"a": 3, "b": 2, "c": 2, "d": 2},
        links=(
            RefLink("a", "b", "FF", 1),
            RefLink("a", "c", "SF", -6),
            RefLink("b", "d", "FS", 0),
        ),
        calendar=RefCalendar(MON_TO_FRI),
    ),
    estimates={
        "a": RefEstimate(2, 4, 9),
        "b": RefEstimate(1, 2, 3),
        "c": RefEstimate(1, 2, 5),
        "d": RefEstimate(1, 2, 6),
    },
)


def test_an_ff_sf_network_matches_the_reference() -> None:
    assert mismatches(PINNED_FF_SF, seed=5333, runs=400) == []


def test_snapping_a_finish_bound_to_its_day_fails_the_comparison(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Negative control: an FF bound that drops its anchor's fraction is caught (#5333)."""
    exact = ref_mc.finish_bound

    def snapped(link: RefLink, ruler: ref_mc._Ruler, start: float, finish: float) -> float:
        return float(math.ceil(exact(link, ruler, start, finish) - ref_mc.WHOLE_TOLERANCE))

    monkeypatch.setattr(ref_mc, "finish_bound", snapped)
    assert any(m.startswith("run") and " d:" in m for m in mismatches(PINNED_FF_SF, 5333, 400))


def test_landing_testing_a_finish_bound_fails_the_comparison(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Negative control: the FS/SS landing test applied to FF/SF is caught (ADR-1245)."""
    exact = ref_mc.finish_bound

    def landing_tested(link: RefLink, ruler: ref_mc._Ruler, start: float, finish: float) -> float:
        anchor = finish if link.kind == "FF" else start
        if ref_mc._whole(anchor) is None and link.lag:
            day = ref_mc.day_ended_in(anchor) if link.kind == "FF" else math.floor(anchor)
            landing = ruler.instant(day) + timedelta(days=link.lag)
            if not ruler.cal.is_working(landing):
                return float(ruler.index(ref_mc.first_working_on_or_after(landing, ruler.cal)))
        return exact(link, ruler, start, finish)

    monkeypatch.setattr(ref_mc, "finish_bound", landing_tested)
    assert any(m.startswith("run") for m in mismatches(PINNED_FF_SF, 5333, 400))


def test_flooring_an_sf_linked_task_at_the_project_start_fails_the_comparison(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Negative control: an SF-linked task given the project-start floor is caught."""
    exact = ref_mc.snet_floor
    monkeypatch.setattr(
        ref_mc,
        "snet_floor",
        lambda ruler, planned_start, sf_linked=False: exact(ruler, planned_start),
    )
    assert any(m.startswith("run") and " c:" in m for m in mismatches(PINNED_FF_SF, 5333, 400))


def test_misreading_a_runs_finish_by_a_day_fails_the_comparison(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Negative control: ``ceil(x)`` in place of ``ceil(x) - 1`` is caught (#5267)."""
    monkeypatch.setattr(ref_mc, "day_ended_in", lambda x: math.ceil(x - ref_mc.WHOLE_TOLERANCE))
    found = mismatches(PINNED, seed=5267, runs=400)
    assert any("distribution" in m for m in found)
    assert any(m.startswith("P50") for m in found)


def test_dropping_a_carried_fraction_fails_the_comparison(monkeypatch: pytest.MonkeyPatch) -> None:
    """Negative control: snapping every fractional anchor to the next day is caught."""

    def next_day(ruler: ref_mc._Ruler, day: int, fraction: float, lag: int) -> float:
        landing = ruler.instant(day + 1) + timedelta(days=lag)
        return float(ruler.index(ref_mc.first_working_on_or_after(landing, ruler.cal)))

    monkeypatch.setattr(ref_mc, "_fractional_bound", next_day)
    assert mismatches(PINNED, seed=5267, runs=400) != []


@pytest.mark.parametrize(
    ("change", "reason"),
    [
        ({"durations": {**PINNED.network.durations, "b": 0}}, "day-edge deficit"),
        ({"status_date": date(2026, 1, 7)}, "for pinned actuals"),
        ({"progress": {"b": RefProgress(percent_complete=50)}}, "for pinned actuals"),
        ({"task_calendar": {"b": "four-day"}}, "landing rule"),
    ],
    ids=["milestone", "data-date", "progress", "per-task-calendar"],
)
def test_each_unmodeled_shape_is_refused_with_its_reason(change: dict, reason: str) -> None:
    """The reference refuses what it does not model, naming why (#5333)."""
    net = PINNED.network
    fields = {
        "start": net.start,
        "durations": net.durations,
        "links": net.links,
        "calendar": net.calendar,
        **change,
    }
    with pytest.raises(NotImplementedError, match=reason):
        reference_monte_carlo(RefMonteCarloProject(RefProject(**fields), PINNED.estimates), 1, 0)


# ---------------------------------------------------------------------------
# Independent of the reference: convergence and analytic cases
# ---------------------------------------------------------------------------

_MONDAY = date(2026, 1, 5)


def _chain(k: int, est: RefEstimate, duration: int) -> Project:
    tasks = {f"t{i:02d}": duration for i in range(k)}
    links = tuple(RefLink(f"t{i - 1:02d}", f"t{i:02d}", "FS", 0) for i in range(1, k))
    network = RefProject(start=_MONDAY, durations=tasks, links=links)
    return to_engine(RefMonteCarloProject(network, dict.fromkeys(tasks, est)))


def _position(day: date) -> int:
    """0-based working-day index of ``day`` on a Monday-to-Friday week from ``_MONDAY``."""
    return int(np.busday_count(_MONDAY, day))


def test_percentile_standard_error_shrinks_as_one_over_root_n() -> None:
    """Sixteen times the runs cuts the spread of P50/P80 across seeds about fourfold.

    Measured as the standard deviation, over 40 seeds, of each percentile's
    working-day position. The ratio's expected value is 4; the shown day quantizes
    each reading to a whole day, which adds a constant variance (~1/12 day^2) to
    both sides and pulls the ratio down, so the accepted band is 2.5 to 6.
    """
    project = _chain(10, RefEstimate(5, 10, 40), 5)
    spread = {}
    for runs in (100, 1600):
        readings = {50: [], 80: []}
        for seed in range(40):
            result = monte_carlo(project, runs=runs, seed=seed)
            for q in readings:
                readings[q].append(_position(result.percentiles[q].date))
        spread[runs] = {q: float(np.std(v, ddof=1)) for q, v in readings.items()}
    for q in (50, 80):
        ratio = spread[100][q] / spread[1600][q]
        assert 2.5 <= ratio <= 6.0, (q, spread)


def _beta44_cdf(x: float) -> float:
    """CDF of Beta(4, 4): the regularized incomplete beta is a polynomial here."""
    return sum(comb(7, j) * x**j * (1 - x) ** (7 - j) for j in range(4, 8))


def _beta44_quantile(q: float) -> float:
    lo, hi = 0.0, 1.0
    for _ in range(80):
        mid = (lo + hi) / 2
        lo, hi = (mid, hi) if _beta44_cdf(mid) < q else (lo, mid)
    return (lo + hi) / 2


#: The symmetric estimate (10, 20, 30): the PERT moment fit is exactly Beta(4, 4)
#: on [10, 30]: mean 1/2 and variance 1/36, so alpha = beta = 0.5 * (0.25 * 36 - 1) = 4.
SYMMETRIC = RefEstimate(10, 20, 30)


def test_the_symmetric_estimate_is_beta_4_4() -> None:
    assert ref_mc.beta_parameters(SYMMETRIC) == pytest.approx((4.0, 4.0))


def _assert_reading_near(day: date, exact: float, tolerance: float) -> None:
    """``day`` is the day work ending within ``tolerance`` of position ``exact`` ends in."""
    d = _position(day)
    assert d - tolerance < exact <= d + 1 + tolerance, (day, d, exact)


def test_a_single_task_finishes_on_its_beta_quantiles() -> None:
    """One task: each percentile is the day the Beta(4, 4) quantile on [10, 30] ends in.

    At 20,000 runs a percentile's sampling error is under 0.1 working day; the
    tolerance is 0.2.
    """
    result = monte_carlo(_chain(1, SYMMETRIC, 10), runs=20_000, seed=5267)
    for q in (50, 80, 95):
        exact = 10 + 20 * _beta44_quantile(q / 100)
        _assert_reading_near(result.percentiles[q].date, exact, 0.2)


def test_a_serial_fs_chain_finishes_on_its_clt_quantiles() -> None:
    """Twelve Beta(4, 4) tasks in an FS chain: the finish is their sum.

    The sum is symmetric about 240, so P50 is 240 exactly; its standard deviation is
    ``sqrt(12) * 20 / 6``. Beta(4, 4) has excess kurtosis -6/11, so the sum's is
    -1/22 and the Cornish-Fisher correction to a normal quantile is under 0.01 day.
    At 20,000 runs the sampling error is under 0.2 day; the tolerance is 0.6.
    """
    result = monte_carlo(_chain(12, SYMMETRIC, 10), runs=20_000, seed=5267)
    sd = math.sqrt(12) * 20 / 6
    for q, z in ((50, 0.0), (80, 0.8416212335729143), (95, 1.6448536269514722)):
        _assert_reading_near(result.percentiles[q].date, 240 + z * sd, 0.6)
