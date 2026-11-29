"""A velocity what-if shares its random draws with the current forecast (#4910).

The shared-capacity horizon (ADR-1412) is sized from the backlog's story points, so a
what-if that moves the points moves the horizon. Each run's per-sprint velocity draws
must not move with it: if they do, the perturbed and current forecasts stop sharing
random numbers run by run, and a seeded pull-in can land a band later than current
even though the two distributions are ordered.
"""

from __future__ import annotations

import random
from datetime import date, timedelta

import numpy as np
import pytest

from trueppm_scheduler import Calendar, DeliveryMode, Dependency, Project, Task, monte_carlo
from trueppm_scheduler.engine.montecarlo.capacity import _VelocityCapacity
from trueppm_scheduler.engine.montecarlo.sampling import perturb_task_duration

START = date(2026, 1, 5)  # a Monday


def _project(
    points: float, pct: float, velocity: list[float], sprint: int, dur: int = 1
) -> Project:
    story = Task(
        id="t",
        name="t",
        duration=timedelta(days=dur),
        percent_complete=pct,
        delivery_mode=DeliveryMode.SCRUM,
        story_points=points,
    )
    return Project(
        id="p",
        name="p",
        start_date=START,
        calendar=Calendar(),
        tasks=[story],
        velocity_samples=velocity,
        sprint_length_days=sprint,
    )


def _bands(project: Project, seed: int) -> tuple[date, date, date]:
    r = monte_carlo(project, runs=1000, seed=seed)
    return (r.p50, r.p80, r.p95)


def _bands_n(project: Project, seed: int) -> tuple[date, date, date]:
    r = monte_carlo(project, runs=400, seed=seed)
    return (r.p50, r.p80, r.p95)


def _capacity(sprints: int, runs: int) -> np.ndarray:
    cap = _VelocityCapacity(
        observations=np.asarray([0.0, 5.0, 30.0, 7.0]),
        sprints=sprints,
        block_seeds=np.random.default_rng(3).integers(0, 2**62, size=-(-runs // 64)),
        saturated=np.zeros(runs, dtype=bool),
        sprint_days=2.0,
        origin=0.0,
        points={},
        floor_days={},
        proj_ords=np.zeros(0, dtype=np.int64),
        own_ords={},
    )
    draws = cap.rows(0, runs).draws
    assert draws is not None
    return draws


@pytest.mark.parametrize("runs", [1, 63, 64, 65, 300])
def test_a_longer_horizon_extends_each_runs_draws_without_changing_them(runs: int) -> None:
    short, long = _capacity(17, runs), _capacity(250, runs)
    assert np.array_equal(short, long[:, :17])


def test_issue_repro_pull_in_does_not_land_p80_later() -> None:
    """The #4910 repro: 60 points at 66%, velocity [0, 0, 30], 2-day sprints."""
    current = _project(60, 66, [0, 0, 30], 2)
    pulled = perturb_task_duration(current, "t", -2)
    for now, then in zip(_bands(current, 663096), _bands(pulled, 663096), strict=True):
        assert then <= now


def _sweep_project(rnd: random.Random) -> Project:
    """1-3 tasks: velocity-sampled stories, PERT tasks, and sometimes an FS chain."""
    n = rnd.randint(1, 3)
    tasks = []
    for i in range(n):
        if i == 0 or rnd.random() < 0.6:
            extra: dict[str, object] = {
                "delivery_mode": DeliveryMode.SCRUM,
                "story_points": float(rnd.randint(1, 60)),
            }
        elif rnd.random() < 0.7:
            d = rnd.randint(2, 8)
            extra = {
                "optimistic_duration": timedelta(days=max(1, d - 1)),
                "most_likely_duration": timedelta(days=d),
                "pessimistic_duration": timedelta(days=d + rnd.randint(1, 6)),
            }
        else:
            extra = {}
        tasks.append(
            Task(
                id=f"t{i}",
                name=f"t{i}",
                duration=timedelta(days=rnd.randint(1, 6)),
                percent_complete=float(rnd.choice([0, 0, 33, 66])),
                **extra,  # type: ignore[arg-type]
            )
        )
    deps = []
    if rnd.random() < 0.5:
        deps = [Dependency(predecessor_id=f"t{i}", successor_id=f"t{i + 1}") for i in range(n - 1)]
    velocity = [float(rnd.choice([0, 0, 3, 5, 10, 20, 30])) for _ in range(rnd.randint(1, 5))]
    if not any(velocity):
        velocity.append(10.0)
    return Project(
        id="p",
        name="p",
        start_date=START,
        calendar=Calendar(),
        tasks=tasks,
        dependencies=deps,
        velocity_samples=velocity,
        sprint_length_days=rnd.randint(1, 10),
    )


def test_seeded_pull_in_bands_are_ordered_over_random_projects() -> None:
    """A bigger pull-in is never later than a smaller one, seeded, over random projects.

    Random velocity histories and sprint lengths, 1-3 tasks, some in an FS chain, some
    with PERT estimates on tasks the what-if leaves alone. Before the fix this found
    later-than-previous bands in a few percent of cases.
    """
    rnd = random.Random(4910)
    for case in range(60):
        project = _sweep_project(rnd)
        seed = rnd.randint(0, 10**6)
        target = rnd.choice([t.id for t in project.tasks if t.story_points])
        previous = _bands_n(project, seed)
        for delta in range(1, 5):
            now = _bands_n(perturb_task_duration(project, target, -delta), seed)
            for earlier, later in zip(now, previous, strict=True):
                assert earlier <= later, (case, delta, seed, project.velocity_samples)
            previous = now
