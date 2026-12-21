"""Distributional oracle for `_sample_pert` and Monte Carlo's finish percentiles (#3546).

The existing Monte Carlo suite (`test_engine.py`) is thorough on everything *except*
whether the sampler actually draws from the distribution it claims to: percentile
wiring, strict ordering, seed reproducibility, topological order-independence, caps,
and sensitivity ranking are all covered, but every one of those tests would stay
green if `_sample_pert` silently drew from the wrong distribution (a triangular
instead of a PERT-beta, a mis-derived alpha/beta, an inverted kappa) — because they
either compare the sampler's output to itself (a snapshot) or assert relative /
ordering properties that hold under any sampler with the right support.

This module is a *closed-form* oracle: every assertion here is against a formula
derived independently of `_sample_pert`, not against a previous run's output. It
would fail on a wrong-but-stable sampler, which is exactly what the existing tests
cannot do.

**The specification is ADR-1245** (`docs/adr/1245-pert-sampler-moment-fit-convention.md`):
a Beta on [o, p] fitted by method of moments to the classic PERT mean and standard
deviation (Malcolm et al. 1959), which is deliberately *not* the lambda=4 Beta-PERT.
The expected values below come from that published formula. The engine's
`_sample_pert` implements the same formula:

    mu    = (o + 4*m + p) / 6          # PERT mean, kappa=4 weighting on the mode
    sigma = (p - o) / 6                # PERT standard deviation
    mu_norm  = (mu - o) / (p - o)      # mean normalized onto [0, 1]
    var_norm = sigma**2 / (p - o)**2   # variance normalized onto [0, 1]
    kappa  = mu_norm*(1 - mu_norm)/var_norm - 1
    alpha  = mu_norm * kappa
    beta   = (1 - mu_norm) * kappa
    sample = o + Beta(alpha, beta) * (p - o)

This is the standard **method-of-moments** Beta fit — `kappa` here is not the
textbook PERT shape constant (the classical formula fixes `alpha + beta = 6` for
every task); it is solved so that `Beta(alpha, beta)` has mean `mu_norm` and
variance `var_norm` *exactly*, algebraically, by the defining identities
`mean = alpha/(alpha+beta)` and `var = alpha*beta / ((alpha+beta)**2*(alpha+beta+1))`.
That means the sampler's target mean and variance are exact closed forms, not
approximations — `((p-o)/6)**2` **is** the correct target variance for this
kappa parameterization (it is only an approximation for the classical fixed-kappa=6
PERT-beta, which this code does not use). A moment check here is therefore a real
oracle, not a tolerance-padded guess.

No `scipy` dependency is introduced (the scheduler package does not depend on it —
see `pyproject.toml`): the end-to-end quantile check below derives alpha/beta with
the same formula and gets a high-precision quantile estimate from numpy's own
`Generator.beta` primitive at a sample size ~200x larger than the run count under
test, rather than through `_sample_pert`, in place of `scipy.stats.beta.ppf`.

All three tests run in well under a second combined (measured); the ~30s budget in
the issue is not a constraint here.
"""

from __future__ import annotations

import math
from datetime import date, timedelta

import numpy as np
import numpy.typing as npt
import pytest

from trueppm_scheduler import (
    Calendar,
    Dependency,
    DependencyType,
    Project,
    Task,
    monte_carlo,
    schedule,
)
from trueppm_scheduler.engine import _sample_pert

# ---------------------------------------------------------------------------
# Closed-form helpers — independent of `_sample_pert`, mirroring only the
# formula documented in the module docstring above.
# ---------------------------------------------------------------------------


def _pert_alpha_beta(o: float, m: float, p: float) -> tuple[float, float, float, float]:
    """Derive the specified target mean/variance and fitted Beta(alpha, beta).

    The spec is ADR-1245: mean `(o + 4m + p) / 6` and standard deviation `(p - o) / 6`
    (the classic PERT moments, Malcolm et al. 1959), fitted by method of moments. This
    helper implements that spec. It also matches `_sample_pert`'s derivation line for
    line, including the `mu_norm` clip, which is a no-op for every case exercised in
    this module (none of the (o, m, p) triples below push the normalized mean near 0
    or 1). Kept as a
    separate implementation, not a call into `_sample_pert`, so the oracle cannot be
    made to agree with a bug by construction.

    Returns:
        `(mu, sigma2, alpha, beta)` — the target PERT mean and variance (in the
        original [o, p] units) and the fitted Beta shape parameters.
    """
    mu = (o + 4.0 * m + p) / 6.0
    sigma = (p - o) / 6.0
    sigma2 = sigma**2
    range_ = p - o
    mu_norm = (mu - o) / range_
    var_norm = sigma2 / (range_**2)
    kappa = mu_norm * (1.0 - mu_norm) / var_norm - 1.0
    alpha = mu_norm * kappa
    beta = (1.0 - mu_norm) * kappa
    return mu, sigma2, alpha, beta


def _beta_skew(alpha: float, beta: float) -> float:
    """Analytical (population) skewness of Beta(alpha, beta).

    Standard closed form: `2*(beta-alpha)*sqrt(alpha+beta+1) / ((alpha+beta+2)*sqrt(alpha*beta))`.
    A linear rescaling `o + X*(p-o)` with `p > o` does not change skewness (skewness
    is scale- and shift-invariant), so this is directly comparable to the empirical
    skew of `_sample_pert`'s (already rescaled) output.
    """
    return (2.0 * (beta - alpha) * math.sqrt(alpha + beta + 1.0)) / (
        (alpha + beta + 2.0) * math.sqrt(alpha * beta)
    )


def _reference_pert_quantiles(
    o: float,
    m: float,
    p: float,
    quantiles: list[float],
    *,
    ref_runs: int,
    seed: int,
) -> npt.NDArray[np.float64]:
    """High-precision estimate of the analytical PERT-beta quantiles.

    Not `scipy.stats.beta.ppf` (no scipy dependency here) — alpha/beta are derived
    independently via `_pert_alpha_beta` (never through `_sample_pert`) and fed
    straight to numpy's own `Generator.beta`, which is the library primitive the
    engine itself relies on, at `ref_runs` far larger than the run count under test.
    Measured: two independent seeds at `ref_runs=2_000_000` agree to within ~0.05%,
    about 40x tighter than the 2% tolerance this module asserts against it, so this
    stands in for the true analytical quantile at the precision this module needs.
    """
    _, _, alpha, beta = _pert_alpha_beta(o, m, p)
    rng = np.random.default_rng(seed)
    raw = rng.beta(alpha, beta, size=ref_runs)
    scaled = o + raw * (p - o)
    return np.percentile(scaled, quantiles)


# ---------------------------------------------------------------------------
# 1. Moment check directly on `_sample_pert`
# ---------------------------------------------------------------------------


def test_pert_alpha_beta_never_below_two_thirds_for_ordered_triples() -> None:
    """Alpha and beta are >= 2/3 for every ordered triple, so `_sample_pert` needs
    no mu_norm clip or non-positive-parameter fallback (they were unreachable)."""
    rng = np.random.default_rng(4730)
    for _ in range(2_000):
        o, m, p = sorted(float(x) for x in rng.uniform(0.0, 500.0, size=3))
        if p - o < 1e-9:
            continue
        _, _, alpha, beta = _pert_alpha_beta(o, m, p)
        assert alpha >= 2.0 / 3.0 - 1e-9
        assert beta >= 2.0 / 3.0 - 1e-9
    # Extremes: mode at either end.
    for o, m, p in [(0.0, 0.0, 10.0), (0.0, 10.0, 10.0)]:
        _, _, alpha, beta = _pert_alpha_beta(o, m, p)
        assert min(alpha, beta) >= 2.0 / 3.0 - 1e-9


def test_sample_pert_mean_and_variance_match_pert_closed_form() -> None:
    """`_sample_pert`'s empirical mean/variance must match the PERT closed forms.

    Because `alpha`/`beta` are solved by method of moments (see module docstring),
    the *theoretical* mean and variance of `Beta(alpha, beta)` equal `mu_norm` and
    `var_norm` exactly — so the empirical mean/variance of 200k draws should land
    within a small fraction of a percent of the closed-form `mu` and `sigma2`.
    A mis-derived formula (e.g. `(o + 3*m + p) / 5`, a dropped `- 1` on `kappa`, or
    swapped `alpha`/`beta` feeding the wrong first moment) would blow well past this
    tolerance; a correct sampler's Monte Carlo noise at this sample size does not
    (measured max over 10 seeds: ~0.3% mean, ~0.6% variance — this asserts at 1%/2%
    for headroom while still failing on a real derivation bug).
    """
    o, m, p = 20.0, 40.0, 100.0
    mu, sigma2, _, _ = _pert_alpha_beta(o, m, p)

    rng = np.random.default_rng(0)
    samples = _sample_pert(o, m, p, 200_000, rng)

    mean_reldiff = abs(float(samples.mean()) - mu) / mu
    var_reldiff = abs(float(samples.var()) - sigma2) / sigma2

    assert mean_reldiff < 0.01, (
        f"empirical mean {samples.mean():.4f} vs closed-form {mu:.4f} "
        f"(reldiff {mean_reldiff:.4%}) — sampler mean diverges from (o+4m+p)/6"
    )
    assert var_reldiff < 0.02, (
        f"empirical variance {samples.var():.4f} vs closed-form {sigma2:.4f} "
        f"(reldiff {var_reldiff:.4%}) — sampler variance diverges from ((p-o)/6)**2"
    )


@pytest.mark.parametrize(
    ("o", "m", "p", "seed"),
    [
        pytest.param(2.0, 5.0, 8.0, 11, id="symmetric-engine-tighter"),
        pytest.param(5.0, 5.0, 20.0, 12, id="mode-at-optimistic-engine-wider"),
    ],
)
def test_sample_pert_spread_is_classic_pert_not_lambda4(
    o: float, m: float, p: float, seed: int
) -> None:
    """The sampled std is the classic PERT `(p - o) / 6`, not the λ=4 Beta-PERT std.

    Both expected values are written from the published closed forms (ADR-1245), not
    from `_pert_alpha_beta` or the engine: classic PERT std = `(p - o) / 6` (Malcolm et
    al. 1959); λ=4 Beta-PERT variance = `(mu - o)(p - mu) / 7` (Vose 2008). The two
    conventions share the mean, so a mean check cannot tell them apart. This test
    can. The triples are the ones where the two standard deviations differ by 12-18%,
    far outside the 2% sampling tolerance. The first assertion proves the case can
    discriminate, so the test is not vacuous. On (1, 2, 10) the two differ by only 3%,
    so that triple is not used here.
    """
    mu = (o + 4.0 * m + p) / 6.0
    classic_sd = (p - o) / 6.0
    lambda4_sd = math.sqrt((mu - o) * (p - mu) / 7.0)
    tolerance = 0.02

    assert abs(classic_sd - lambda4_sd) / classic_sd > 5 * tolerance, (
        "fixture cannot discriminate the two conventions — pick a triple where they differ"
    )

    rng = np.random.default_rng(seed)
    empirical_sd = float(_sample_pert(o, m, p, 200_000, rng).std())

    assert abs(empirical_sd - classic_sd) / classic_sd < tolerance, (
        f"sampled std {empirical_sd:.4f} is not the classic PERT std {classic_sd:.4f} "
        f"(λ=4 Beta-PERT would give {lambda4_sd:.4f}). The sampler convention is "
        "ADR-1245. Changing it moves every seeded percentile and is a semantics change "
        "that needs a superseding ADR, not an update to this test."
    )


# ---------------------------------------------------------------------------
# 2. Shape (skew) check across asymmetry
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("o", "m", "p", "seed"),
    [
        pytest.param(0.0, 5.0, 20.0, 1, id="right-skewed-mode-near-optimistic"),
        pytest.param(0.0, 10.0, 20.0, 2, id="symmetric-mode-centered"),
        pytest.param(0.0, 15.0, 20.0, 3, id="left-skewed-mode-near-pessimistic"),
    ],
)
def test_sample_pert_skew_matches_closed_form_across_asymmetry(
    o: float, m: float, p: float, seed: int
) -> None:
    """Skewness sign and magnitude must match the analytical Beta(alpha, beta) skew.

    A moment check alone (test above) can hold the mean and variance and still get
    the shape wrong — a mis-derived alpha/beta that happens to preserve the first two
    moments (or a bug that only shows up off-center, e.g. an alpha/beta swap that is
    invisible in the symmetric case) would pass the mean/variance test above and fail
    here instead. The symmetric case pins skew to exactly 0 (alpha == beta == 4);
    the two asymmetric cases are mirror images of each other, so a sign error (e.g.
    swapped alpha/beta) flips one of them the wrong way past this tolerance.
    """
    _, _, alpha, beta = _pert_alpha_beta(o, m, p)
    closed_skew = _beta_skew(alpha, beta)

    rng = np.random.default_rng(seed)
    samples = _sample_pert(o, m, p, 200_000, rng)
    mean = samples.mean()
    std = samples.std()
    empirical_skew = float(np.mean(((samples - mean) / std) ** 3))

    assert abs(empirical_skew - closed_skew) < 0.02, (
        f"empirical skew {empirical_skew:.4f} vs closed-form {closed_skew:.4f} "
        f"for alpha={alpha:.4f}, beta={beta:.4f}"
    )


# ---------------------------------------------------------------------------
# 3. End-to-end convergence through the full monte_carlo() pipeline
# ---------------------------------------------------------------------------


def test_monte_carlo_single_task_percentiles_converge_to_beta_quantiles() -> None:
    """For a single-task project, P50/P80/P95 must converge to the analytical
    PERT-beta quantiles of that task's own duration distribution, within 2% at
    10,000 runs — the criterion `.claude/skills/test-strategy/SKILL.md` states for
    Monte Carlo statistical tests and which no existing test asserts.

    Two setup choices remove sources of nonlinearity that have nothing to do with
    the sampler, so a real discrepancy in `_sample_pert` cannot hide behind them:

    - ``duration`` is set equal to ``optimistic_duration``. `_floor_sampled_at_duration`
      clamps every sampled draw to at least the task's deterministic `duration`
      (documented at that function: "the optimistic tail below duration is
      truncated") — with `duration == optimistic`, every draw is already `>= opt`
      by construction, so the floor is a verified no-op rather than a second,
      undocumented transform sitting between the sampler and the assertion.
    - The calendar is 7-day-working (`Calendar(working_days=0b1111111)`), so the
      working-day offset the engine samples in is calendar days 1:1 with no
      weekend-skipping — the only remaining transform between a sample and a date
      is `_offset_to_date`'s day reading (`ceil(offset) - 1`, #4697), which the
      (o, m, p) scale below (~120-200 day quantiles) keeps under 1% of any
      quantile's magnitude, inside the 2% budget.

    With those controlled, `completion_offsets` for this project *is* the raw
    `_sample_pert` output (verified empirically against a direct call using the
    same seeded `Generator` while writing this test), so this is a true end-to-end
    check of the sampler through percentile computation and date conversion, not
    just of `_sample_pert` in isolation.
    """
    o, m, p = 50.0, 100.0, 300.0
    start = date(2026, 3, 2)
    calendar = Calendar(working_days=0b1111111)  # every day working — no weekend skew
    single_task = Task(
        id="A",
        name="A",
        duration=timedelta(days=int(o)),
        optimistic_duration=timedelta(days=o),
        most_likely_duration=timedelta(days=m),
        pessimistic_duration=timedelta(days=p),
    )
    project = Project(
        id="p",
        name="Single-task PERT project",
        start_date=start,
        tasks=[single_task],
        dependencies=[],
        calendar=calendar,
    )

    result = monte_carlo(project, runs=10_000, seed=42)

    def offset_of(d: date) -> int:
        # Inverse of `_offset_to_date`'s `wd_index[ceil(offset) - 1]` under an
        # all-working calendar anchored at `start`.
        return (d - start).days + 1

    engine_offsets = np.array(
        [offset_of(result.p50), offset_of(result.p80), offset_of(result.p95)], dtype=np.float64
    )
    reference = _reference_pert_quantiles(
        o, m, p, [50.0, 80.0, 95.0], ref_runs=2_000_000, seed=999_983
    )

    reldiff = np.abs(engine_offsets - reference) / reference
    assert np.all(reldiff < 0.02), (
        f"engine P50/P80/P95 offsets {engine_offsets.tolist()} vs analytical "
        f"reference {reference.tolist()} (reldiff {(reldiff * 100).tolist()}%)"
    )


# ---------------------------------------------------------------------------
# 4. A fractional finish is shown on the day its work ends in (#4697)
# ---------------------------------------------------------------------------
#
# The engine schedules whole days but samples continuous durations. A run whose work
# ends 0.3 of the way into a day finishes ON that day. Reading the offset as the
# nearest day put every fraction under one half on the day before, so P50 and P80
# could sit on the CPM finish although no run finished there. The expected values
# below follow from the sampler's support alone: with O equal to ``duration``, every
# draw exceeds it, so every run's work ends part-way into the day after the CPM
# finish (or later).

_MON_FRI = Calendar(working_days=0b0011111)
_START_4697 = date(2026, 3, 2)  # a Monday


def _task_4697(
    tid: str, days: int, estimate: tuple[int, int, int] | None = None, **kw: object
) -> Task:
    fields: dict[str, object] = {}
    if estimate is not None:
        o, m, p = estimate
        fields = {
            "optimistic_duration": timedelta(days=o),
            "most_likely_duration": timedelta(days=m),
            "pessimistic_duration": timedelta(days=p),
        }
    return Task(id=tid, name=tid, duration=timedelta(days=days), **fields, **kw)  # type: ignore[arg-type]


def _project_4697(tasks: list[Task], deps: list[Dependency], **kw: object) -> Project:
    return Project(
        id="p",
        name="p",
        start_date=_START_4697,
        tasks=tasks,
        dependencies=deps,
        calendar=_MON_FRI,
        **kw,  # type: ignore[arg-type]
    )


def test_a_finish_part_way_into_a_day_is_shown_on_that_day() -> None:
    """The issue's repro: 10 days, estimate (10, 10, 11). CPM is Friday 03-13.

    About 95% of draws fall in (10, 10.5) and none is exactly 10, so every run ends
    on Monday 03-16. Before #4697, P50 and P80 were the CPM Friday.
    """
    project = _project_4697([_task_4697("A", 10, (10, 10, 11))], [])
    cpm = schedule(project).project_finish
    assert cpm == date(2026, 3, 13)
    mc = monte_carlo(project, runs=20_000, seed=1)
    assert min(mc.distribution) == date(2026, 3, 16)
    assert (mc.p50, mc.p80, mc.p95) == (date(2026, 3, 16),) * 3
    assert mc.p50 > cpm


def test_a_chain_of_fractions_adds_up_to_the_day_it_reaches() -> None:
    """Three 5-day tasks at (5, 5, 6): 15+ days of work, so no run ends by CPM's 03-20.

    The mean draw is 5.17, so a run's 15.5 days end part-way into day 16 (Monday 03-23).
    Rounding each draw up instead would put every run on day 18; neither the nearest
    day nor the per-task ceiling is the work the run simulated.
    """
    tasks = [_task_4697(t, 5, (5, 5, 6)) for t in "ABC"]
    deps = [
        Dependency(predecessor_id="A", successor_id="B"),
        Dependency(predecessor_id="B", successor_id="C"),
    ]
    project = _project_4697(tasks, deps)
    cpm = schedule(project).project_finish
    assert cpm == date(2026, 3, 20)
    mc = monte_carlo(project, runs=20_000, seed=1)
    assert min(mc.distribution) > cpm
    assert mc.p50 == date(2026, 3, 23)
    assert max(mc.distribution) <= date(2026, 3, 25)  # 18 days is the most the work can take


@pytest.mark.parametrize("dep_type", list(DependencyType))
@pytest.mark.parametrize("lag", [-2, 0, 1, 3])
def test_zero_variance_still_lands_on_the_cpm_finish(dep_type: DependencyType, lag: int) -> None:
    """A run with no spread has whole offsets, which the day reading leaves where CPM put them."""
    tasks = [_task_4697(t, 5, (5, 5, 5)) for t in "ABC"]
    deps = [
        Dependency(
            predecessor_id="A", successor_id="B", dep_type=dep_type, lag=timedelta(days=lag)
        ),
        Dependency(
            predecessor_id="B", successor_id="C", dep_type=dep_type, lag=timedelta(days=lag)
        ),
    ]
    project = _project_4697(tasks, deps)
    mc = monte_carlo(project, runs=200, seed=1)
    assert (mc.p50, mc.p80, mc.p95) == (schedule(project).project_finish,) * 3


_SIX_DAY = Calendar(working_days=0b0111111)


def _sweep_cell(state: str, dep_type: DependencyType) -> Project:
    """``A`` (10 days, estimate 10/10/11) links to a 3-day ``B``; ``A`` ends the project."""
    a_kw: dict[str, object] = {}
    kw: dict[str, object] = {}
    if state == "started":
        a_kw["actual_start"] = _START_4697
        kw["status_date"] = _START_4697
    elif state == "in_progress":
        a_kw["actual_start"] = _START_4697
        a_kw["percent_complete"] = 30.0
        kw["status_date"] = date(2026, 3, 5)
    elif state == "per_task_calendar":
        kw["calendars"] = {"six": _SIX_DAY}
        a_kw["calendar_id"] = "six"
    a = _task_4697("A", 10, (10, 10, 11), **a_kw)
    b = _task_4697("B", 3)
    return _project_4697(
        [a, b], [Dependency(predecessor_id="A", successor_id="B", dep_type=dep_type)], **kw
    )


@pytest.mark.parametrize("dep_type", list(DependencyType))
@pytest.mark.parametrize("state", ["live", "started", "in_progress", "per_task_calendar"])
def test_the_class_reports_the_day_the_work_reaches(state: str, dep_type: DependencyType) -> None:
    """The issue's sweep: every cell had P80 == CPM. Every draw exceeds 10, so none can."""
    project = _sweep_cell(state, dep_type)
    cpm = schedule(project).project_finish
    mc = monte_carlo(project, runs=2_000, seed=1)
    assert min(mc.distribution) > cpm
    assert mc.p50 > cpm
    assert mc.p80 > cpm


@pytest.mark.parametrize("calendar_id", [None, "six"])
def test_a_milestone_on_the_path_neither_adds_nor_drops_working_time(
    calendar_id: str | None,
) -> None:
    """``A -> M -> B`` is ``A -> B`` run for run: M sits at A's fractional finish.

    A milestone is placed at a midnight, so after work ending part-way into a day it
    is held at the midnight closing that day, with the remainder of the day as its
    deficit. Without the deficit each milestone rounded its path up to a day
    boundary, a day late per milestone in the worst case; reading it as the nearest
    day instead (before #4697) dropped up to half a day per milestone.
    """
    kw: dict[str, object] = {"calendar_id": calendar_id} if calendar_id else {}
    a = _task_4697("A", 5, (5, 5, 8), **kw)
    b = _task_4697("B", 5, (5, 5, 8), **kw)
    m = _task_4697("M", 0, **kw)
    extra: dict[str, object] = {"calendars": {"six": _SIX_DAY}} if calendar_id else {}
    direct = _project_4697([a, b], [Dependency(predecessor_id="A", successor_id="B")], **extra)
    through = _project_4697(
        [a, m, b],
        [
            Dependency(predecessor_id="A", successor_id="M"),
            Dependency(predecessor_id="M", successor_id="B"),
        ],
        **extra,
    )
    one = monte_carlo(direct, runs=2_000, seed=1)
    two = monte_carlo(through, runs=2_000, seed=1)
    assert one.distribution == two.distribution
    assert (one.p50, one.p80, one.p95) == (two.p50, two.p80, two.p95)


@pytest.mark.parametrize(
    ("dep_type", "anchor", "expected"),
    [
        # FS +1d: work ending 0.3 into Wednesday admits B 0.3 into Thursday.
        (DependencyType.FS, 2.3, 3.3),
        # ...but 0.3 into Friday plus a day is Saturday: B waits for Monday's start.
        (DependencyType.FS, 4.3, 5.0),
        # A whole finish (end of Wednesday) is the deterministic answer: Friday's start.
        (DependencyType.FS, 3.0, 4.0),
        # SS +1d from a start 0.3 into Wednesday / Friday.
        (DependencyType.SS, 2.3, 3.3),
        (DependencyType.SS, 4.3, 5.0),
        (DependencyType.SS, 2.0, 3.0),
        # FF +1d bounds a finish: the fraction only moves it within its snapped day.
        (DependencyType.FF, 2.3, 3.3),
        (DependencyType.FF, 4.3, 5.3),
    ],
)
def test_a_lag_carries_the_fraction_only_into_working_time(
    dep_type: DependencyType, anchor: float, expected: float
) -> None:
    """``_lagged_constraint`` on a Mon-Fri ruler, two weeks from Monday 03-02 (#4697)."""
    from trueppm_scheduler.engine import _build_lag_delta, _lagged_constraint

    days = [_START_4697 + timedelta(days=i) for i in (0, 1, 2, 3, 4, 7, 8, 9, 10, 11)]
    wd = np.array([d.toordinal() for d in days], dtype=np.int64)
    k = np.arange(len(wd), dtype=np.float64)
    delta = _build_lag_delta(dep_type, timedelta(days=1), wd, wd, k, len(wd), len(wd) - 1, 0)
    out = _lagged_constraint(dep_type, delta, np.array([anchor]), 1, wd, wd)
    assert out.tolist() == pytest.approx([expected])
