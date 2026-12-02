"""Each task draws from its own random stream, so unrelated tasks are not coupled.

With one shared stream, a task's draws depended on every task sampled before it:
giving task ``a`` an estimate changed task ``z``'s draws under the same seed, so a
seeded what-if compared two independent samples instead of a paired difference.
"""

from __future__ import annotations

import random
from datetime import date, timedelta

import numpy as np

from trueppm_scheduler import Calendar, Dependency, Project, Task, monte_carlo
from trueppm_scheduler.engine.montecarlo.sampling import (
    _sample_duration_matrix,
    _SampledDurations,
)


def _task(
    tid: str, days: int, opt: int | None = None, ml: int | None = None, pess: int | None = None
) -> Task:
    def d(n: int | None) -> timedelta | None:
        return None if n is None else timedelta(days=n)

    return Task(
        id=tid,
        name=tid,
        duration=timedelta(days=days),
        optimistic_duration=d(opt),
        most_likely_duration=d(ml),
        pessimistic_duration=d(pess),
    )


def _project(tasks: list[Task], deps: list[Dependency] | None = None) -> Project:
    return Project(
        id="p",
        name="p",
        start_date=date(2026, 1, 5),
        calendar=Calendar(working_days=0b0011111),
        tasks=tasks,
        dependencies=deps or [],
    )


def _column(project: Project, tid: str, runs: int = 5, seed: int = 42) -> np.ndarray:
    task_map = {t.id: t for t in project.tasks}
    order = sorted(task_map)
    matrix = _sample_duration_matrix(project, order, task_map, runs, np.random.default_rng(seed))
    return matrix[:, order.index(tid)]


def test_an_estimate_on_one_task_leaves_another_tasks_draws_unchanged() -> None:
    """The issue's reproduction: only ``a`` differs, and ``z``'s draws are bit-identical."""
    without = _project([_task("a", 5), _task("z", 5, 2, 5, 12)])
    with_estimate = _project([_task("a", 5, 3, 5, 9), _task("z", 5, 2, 5, 12)])
    np.testing.assert_array_equal(_column(without, "z"), _column(with_estimate, "z"))
    # The estimate is real: ``a`` itself now varies.
    assert np.ptp(_column(with_estimate, "a")) > 0


def test_adding_or_removing_a_task_leaves_the_others_draws_unchanged() -> None:
    base = [_task("b", 4, 2, 4, 9), _task("z", 5, 2, 5, 12)]
    extra = [_task("a", 3, 1, 3, 7), _task("m", 6, 4, 6, 15), *base]
    for tid in ("b", "z"):
        np.testing.assert_array_equal(
            _column(_project(base), tid, runs=200), _column(_project(extra), tid, runs=200)
        )


def test_replayed_draws_are_unchanged_by_another_tasks_estimate() -> None:
    """The row-block replay keys each column on the same per-task stream as the whole matrix."""
    without = _project([_task("a", 5), _task("z", 5, 2, 5, 12)])
    with_estimate = _project([_task("a", 5, 3, 5, 9), _task("z", 5, 2, 5, 12)])
    columns = []
    for project in (without, with_estimate):
        task_map = {t.id: t for t in project.tasks}
        order = sorted(task_map)
        durations = _SampledDurations(
            project, order, task_map, 50, np.random.default_rng(42), replay=True, keep_rows=50
        )
        block = np.vstack([durations.rows(0, 7), durations.rows(7, 50)])
        columns.append(block[:, order.index("z")])
    np.testing.assert_array_equal(columns[0], columns[1])
    np.testing.assert_array_equal(columns[0], _column(without, "z", runs=50))


def test_a_task_draws_the_same_whatever_its_network() -> None:
    """End to end: a dependency and another task's estimate do not move ``z``'s durations."""
    isolated = _project([_task("a", 5), _task("z", 5, 2, 5, 12)])
    linked = _project(
        [_task("a", 5, 3, 5, 9), _task("z", 5, 2, 5, 12)],
        [Dependency(predecessor_id="a", successor_id="z")],
    )
    draws = []
    for project in (isolated, linked):
        result = monte_carlo(project, runs=300, seed=7, return_samples=True)
        assert result.samples is not None
        draws.append(result.samples.durations[:, result.samples.task_ids.index("z")])
    np.testing.assert_array_equal(draws[0], draws[1])


def test_the_seeded_generator_is_advanced_by_one_draw_whatever_the_project() -> None:
    """Draws taken from the seeded generator after sampling cannot depend on the tasks."""
    states = []
    for tasks in ([_task("a", 5)], [_task("a", 5, 3, 5, 9), _task("z", 5, 2, 5, 12)]):
        project = _project(tasks)
        task_map = {t.id: t for t in project.tasks}
        rng = np.random.default_rng(42)
        _sample_duration_matrix(project, sorted(task_map), task_map, 20, rng)
        states.append(rng.bit_generator.state)
    assert states[0] == states[1]


def test_shuffled_tasks_and_dependencies_give_the_same_result() -> None:
    tasks = [_task(f"t{i:02d}", 2 + i % 4, 1 + i % 3, 3 + i % 4, 9 + i % 5) for i in range(12)]
    deps = [
        Dependency(predecessor_id=f"t{i - 1 - i % 3:02d}", successor_id=f"t{i:02d}")
        for i in range(3, 12)
    ]
    reference = monte_carlo(_project(tasks, deps), runs=400, seed=5020).to_dict()
    shuffler = random.Random(5020)
    for _ in range(5):
        shuffled_tasks, shuffled_deps = tasks[:], deps[:]
        shuffler.shuffle(shuffled_tasks)
        shuffler.shuffle(shuffled_deps)
        project = _project(shuffled_tasks, shuffled_deps)
        assert monte_carlo(project, runs=400, seed=5020).to_dict() == reference
