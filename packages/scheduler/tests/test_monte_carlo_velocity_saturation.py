"""The velocity sprint horizon reaches the slow tail, and a hard cap is reported (#2469).

The shared-capacity horizon is sized from the history's spread, so a lumpy team's
slow runs are sampled rather than clamped. Only a hard cap (``MAX_VELOCITY_SPRINTS``
or the project span) can still end a run before it burns down; such a run's
duration is a lower bound, and ``MonteCarloResult.velocity_saturated_runs`` counts
it so a caller can mark P80/P95 as lower bounds.
"""

from __future__ import annotations

from datetime import date, timedelta

import numpy as np

from trueppm_scheduler import (
    MAX_VELOCITY_SPRINTS,
    DeliveryMode,
    MonteCarloResult,
    Project,
    Task,
    monte_carlo,
)
from trueppm_scheduler.engine import _sample_velocity_durations
from trueppm_scheduler.engine.montecarlo.sampling import (
    _velocity_capacity_horizon,
    _velocity_tail_sprints,
)


def _scrum_project(
    samples: list[float], points: float, sprint_length_days: int = 10, **task_kw: object
) -> Project:
    return Project(
        id="v",
        name="v",
        start_date=date(2026, 1, 5),
        tasks=[
            Task(
                id="story",
                name="story",
                duration=timedelta(days=1),
                delivery_mode=DeliveryMode.SCRUM,
                story_points=points,
                **task_kw,  # type: ignore[arg-type]
            )
        ],
        velocity_samples=samples,
        sprint_length_days=sprint_length_days,
    )


# One 100-point sprint in a hundred: a 100-point story needs one hit. The old fixed
# horizon, ceil(100 / 1) * 4 + 10 = 410 sprints, left ~0.99**410 = 1.6% of runs
# un-burned-down and clamped there.
_LUMPY = [100.0] + [0.0] * 99
_OLD_LUMPY_HORIZON = 410


def test_high_variance_velocity_samples_past_the_old_horizon() -> None:
    result = monte_carlo(_scrum_project(_LUMPY, 100.0), runs=2_000, seed=2469)
    assert not result.velocity_tail_truncated
    assert result.velocity_saturated_runs == 0
    # The default calendar works five days a week, so 410 ten-day sprints end 820
    # weeks out. Runs past that used to be pinned to it; now they are sampled.
    old_end = date(2026, 1, 5) + timedelta(weeks=2 * _OLD_LUMPY_HORIZON)
    beyond = sum(1 for d in result.distribution if d > old_end)
    assert 10 <= beyond <= 80
    assert len(set(d for d in result.distribution if d > old_end)) > 1


def test_lumpy_horizon_is_sized_from_the_spread() -> None:
    project = _scrum_project(_LUMPY, 100.0)
    horizon = _velocity_capacity_horizon(project, {"story": 100.0}, 0)
    # 0.99**horizon is the share of runs that never hit the one 100-point sprint.
    assert horizon > _OLD_LUMPY_HORIZON
    assert 0.99**horizon < 1e-6
    assert horizon <= MAX_VELOCITY_SPRINTS


def test_steady_history_keeps_the_fixed_horizon() -> None:
    # A low-variance team already burns down well inside ceil(40 / 10) * 4 + 10 = 26
    # sprints, so the tail bound does not raise it and seeded results do not move.
    project = _scrum_project([8.0, 10.0, 12.0], 40.0)
    assert _velocity_tail_sprints(40.0, np.array([8.0, 10.0, 12.0])) < 26
    assert _velocity_capacity_horizon(project, {"story": 40.0}, 0) == 26


def test_overflowing_spread_takes_the_cap() -> None:
    assert _velocity_tail_sprints(1.0, np.array([1e300, 0.0, 1e300])) == MAX_VELOCITY_SPRINTS


def test_hard_cap_still_reports_a_truncated_tail() -> None:
    # One 1000-point sprint in a thousand needs ~29,500 sprints to burn down in all
    # but 1e-6 of runs; at 80-day sprints the project span allows 366,000 // 80 =
    # 4,575, and 0.999**4575 = 1% of runs still run out of capacity.
    project = _scrum_project([1000.0] + [0.0] * 999, 1000.0, sprint_length_days=80)
    assert _velocity_capacity_horizon(project, {"story": 1000.0}, 0) == 4_575
    result = monte_carlo(project, runs=2_000, seed=2469)
    assert result.velocity_tail_truncated
    assert 5 <= result.velocity_saturated_runs <= 60
    assert result.to_dict()["velocity_saturated_runs"] == result.velocity_saturated_runs


def test_steady_velocity_reports_no_truncation() -> None:
    result = monte_carlo(_scrum_project([8.0, 10.0, 12.0], 40.0), runs=2_000, seed=2469)
    assert not result.velocity_tail_truncated
    assert result.velocity_saturated_runs == 0


def test_no_velocity_path_reports_zero() -> None:
    project = Project(
        id="w",
        name="w",
        start_date=date(2026, 1, 5),
        tasks=[Task(id="a", name="a", duration=timedelta(days=4))],
    )
    result = monte_carlo(project, runs=50, seed=1)
    assert result.velocity_saturated_runs == 0
    assert result.to_dict()["velocity_saturated_runs"] == 0


def test_completed_velocity_task_does_not_count() -> None:
    project = _scrum_project(
        _LUMPY,
        100.0,
        percent_complete=100.0,
        actual_start=date(2026, 1, 5),
        actual_finish=date(2026, 1, 9),
    )
    assert monte_carlo(project, runs=2_000, seed=2469).velocity_saturated_runs == 0


def test_sampler_marks_exactly_the_clamped_runs() -> None:
    saturated = np.zeros(2_000, dtype=bool)
    out = _sample_velocity_durations(100.0, _LUMPY, 1, 2_000, np.random.default_rng(7), saturated)
    assert out is not None
    horizon = 410
    # Every flagged run is at the horizon, and the flag does not move the draw.
    assert saturated.any()
    assert (out[saturated] == horizon).all()
    again = _sample_velocity_durations(100.0, _LUMPY, 1, 2_000, np.random.default_rng(7))
    assert again is not None
    assert np.array_equal(out, again)


def test_result_constructor_defaults_saturation_to_zero() -> None:
    r = MonteCarloResult(
        project_id="p", runs=1, p50=date(2026, 1, 5), p80=date(2026, 1, 5), p95=date(2026, 1, 5)
    )
    assert r.velocity_saturated_runs == 0
    assert not r.velocity_tail_truncated
