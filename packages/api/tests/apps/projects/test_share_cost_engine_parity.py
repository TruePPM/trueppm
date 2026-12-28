"""The public-cost verdict against what ``monte_carlo(cost=...)`` really prices (#4810).

A P80 cost on a share page is the run's actual cost plus the remaining labor the engine
simulated. The verdict that lets it out (``_run_cost_is_publishable``) is decided from
the run's inputs, before the run, so it is only as good as its picture of the days the
engine will price. Every test here asks the engine itself: one simulated run priced for
one person at a time, which is that person's remaining labor in that run.

No database: the verdict takes the engine's own tasks and the assignment rows.
"""

from __future__ import annotations

import datetime
import random
from collections import Counter, defaultdict
from decimal import Decimal
from typing import Any

import pytest
from trueppm_scheduler import (
    CostAssignment,
    CostModel,
    DeliveryMode,
    Dependency,
    Project,
    monte_carlo,
)
from trueppm_scheduler import Task as SchedTask

from trueppm_api.apps.projects.cost import (
    PUBLIC_COST_MAX_TOP_SHARE,
    PUBLIC_COST_MAX_TOP_TWO_SHARE,
    PUBLIC_COST_MIN_PEOPLE,
    CostLine,
    ProjectCost,
    _priced_day_bounds,
    _remaining_labor_bounds,
    _run_cost_is_publishable,
)

HOURS = 8.0
START = datetime.date(2026, 1, 5)  # a Monday
#: Float slack for comparing the engine's float cost with the verdict's Decimal one.
SLACK = 1e-6

Row = tuple[str, str, Decimal, Decimal | None, int]


def _task(tid: str, days: int, **over: Any) -> SchedTask:
    return SchedTask(id=tid, name=tid, duration=datetime.timedelta(days=days), **over)


def _est(low: int, likely: int, high: int) -> dict[str, datetime.timedelta]:
    return {
        "optimistic_duration": datetime.timedelta(days=low),
        "most_likely_duration": datetime.timedelta(days=likely),
        "pessimistic_duration": datetime.timedelta(days=high),
    }


def _project(tasks: list[SchedTask], **over: Any) -> Project:
    return Project(id="p", name="p", start_date=START, tasks=tasks, dependencies=[], **over)


def _spread_cost() -> ProjectCost:
    """Logged labor spread evenly over three people, so only the remaining work decides."""
    cost = ProjectCost(project_id="p", budget=None, percent_complete=None)
    cost.lines = [CostLine(None, i, "", 60, Decimal(100)) for i in range(3)]
    return cost


def _one_each(tasks: list[SchedTask], owners: list[int] | None = None) -> list[Row]:
    """One full-time assignee per task on one rate; ``owners`` names each task's person."""
    owners = list(range(len(tasks))) if owners is None else owners
    return [
        (t.id, f"r{i}", Decimal(1), Decimal(100), uid)
        for i, (t, uid) in enumerate(zip(tasks, owners, strict=True))
    ]


def _engine_price(project: Project, assignments: list[CostAssignment], seed: int) -> float:
    """The remaining labor the engine prices for ``assignments`` in the one run of ``seed``.

    With a single run every percentile is that run's cost, and with no actual cost it is
    the remaining labor alone. A task's draws depend on the seed and its id only, so the
    same seed prices the same schedule whoever is in the cost model.
    """
    result = monte_carlo(
        project,
        runs=1,
        seed=seed,
        cost=CostModel(assignments=assignments, hours_per_day=HOURS),
    )
    assert result.cost is not None and result.cost.computable
    priced = result.cost.p80
    assert priced is not None and priced == result.cost.p50 == result.cost.p95
    return priced


def _engine_labor(project: Project, rows: list[Row], seed: int) -> dict[int, float]:
    """Each person's remaining labor in one engine run, checked to add up to its total."""
    mine: dict[int, list[CostAssignment]] = defaultdict(list)
    for tid, rid, units, rate, uid in rows:
        assert rate is not None
        mine[uid].append(
            CostAssignment(task_id=tid, resource_id=rid, rate=float(rate), units=float(units))
        )
    labor = {uid: _engine_price(project, own, seed) for uid, own in mine.items()}
    everyone = [a for own in mine.values() for a in own]
    total = _engine_price(project, everyone, seed) if everyone else 0.0
    assert total == pytest.approx(sum(labor.values()), rel=1e-9, abs=SLACK)
    return labor


def _within_limits(labor: dict[int, float]) -> bool:
    """Whether one run's remaining labor keeps the three published limits."""
    amounts = sorted((a for a in labor.values() if a > SLACK), reverse=True)
    total = sum(amounts)
    if not amounts:
        return True  # nothing left to divide
    return (
        len(amounts) >= PUBLIC_COST_MIN_PEOPLE
        and amounts[0] <= float(PUBLIC_COST_MAX_TOP_SHARE) * total + SLACK
        and sum(amounts[:2]) <= float(PUBLIC_COST_MAX_TOP_TWO_SHARE) * total + SLACK
    )


def _verdict(tasks: list[SchedTask], rows: list[Row], *, uses_velocity: bool = False) -> bool:
    return _run_cost_is_publishable(_spread_cost(), tasks, rows, uses_velocity=uses_velocity)


# --- The days one task is priced for -------------------------------------------------


@pytest.mark.parametrize(
    ("days", "percent"),
    [
        (1, 90.0),  # no whole day elapsed: the engine still prices the full day
        (1, 99.5),
        (10, 55.0),  # 5.5 days done counts as 5
        (10, 50.0),
        (375, 18.4),  # 18.4 is stored a hair below itself; the engine reads it as typed
        (9, 11.11111111111111),  # 1 of 9 days, cut at 17 digits
        (40, 33.33333333333333),
        (3, 99.99999999999),
        (7, 0.0001),
        (0, 50.0),  # a milestone has nothing to price
        (10, 0.0),
    ],
)
def test_planned_work_is_priced_for_the_days_the_engine_prices(days: int, percent: float) -> None:
    task = _task("a", days, percent_complete=percent)
    low, high = _priced_day_bounds(task)
    priced = _engine_price(
        _project([task]), [CostAssignment(task_id="a", resource_id="r", rate=1.0)], 0
    )
    assert low == high
    assert priced == pytest.approx(low * HOURS, abs=SLACK)


@pytest.mark.parametrize(
    ("days", "estimate", "percent", "expected"),
    [
        (200, (8, 10, 12), 0.0, (200, 200)),  # estimates below the plan price the plan
        (10, (8, 10, 12), 0.0, (10, 12)),
        (10, (12, 15, 30), 0.0, (12, 30)),
        (10, (8, 10, 12), 50.0, (5, 7)),
        (0, (2, 3, 5), 0.0, (2, 5)),  # an estimated milestone is priced as work
    ],
)
def test_estimated_work_is_bounded_by_the_floored_draw(
    days: int, estimate: tuple[int, int, int], percent: float, expected: tuple[int, int]
) -> None:
    task = _task("a", days, percent_complete=percent, **_est(*estimate))
    assert _priced_day_bounds(task) == expected
    low, high = expected
    assignment = [CostAssignment(task_id="a", resource_id="r", rate=1.0)]
    for seed in range(40):
        priced = _engine_price(_project([task]), assignment, seed)
        assert low * HOURS - SLACK <= priced <= high * HOURS + SLACK


# --- The two reproduced leaks, each beside the plan that may be published ----------------


def test_an_estimate_below_the_plan_does_not_hide_the_plan() -> None:
    """Estimates of 8/10/12 on a 200-day task: the engine prices 200 days, not 12."""
    others = [_task("b", 10), _task("c", 10)]
    heavy = [_task("a", 200, **_est(8, 10, 12)), *others]
    rows = _one_each(heavy)
    labor = _engine_labor(_project(heavy), rows, 0)
    assert labor[0] == pytest.approx(200 * HOURS * 100)
    assert not _within_limits(labor)  # 91% of what remains is one person's
    assert _verdict(heavy, rows) is False

    even = [_task("a", 10, **_est(8, 10, 12)), *others]
    assert all(_within_limits(_engine_labor(_project(even), rows, s)) for s in range(40))
    assert _verdict(even, rows) is True


def test_nearly_finished_one_day_tasks_are_still_priced_in_full() -> None:
    """Twenty 1-day tasks at 90%: 2 days by the fraction, 20 by the engine's whole days."""
    others = [_task("b", 2), _task("c", 2)]

    def plan(count: int) -> tuple[list[SchedTask], list[Row]]:
        tasks = [_task(f"a{i}", 1, percent_complete=90.0) for i in range(count)] + others
        return tasks, _one_each(tasks, [0] * count + [1, 2])

    tasks, rows = plan(20)
    labor = _engine_labor(_project(tasks), rows, 0)
    assert labor[0] == pytest.approx(20 * HOURS * 100)
    assert not _within_limits(labor)  # 83%
    assert _verdict(tasks, rows) is False

    tasks, rows = plan(2)
    assert _within_limits(_engine_labor(_project(tasks), rows, 0))
    assert _verdict(tasks, rows) is True


def test_work_marked_as_having_none_left_is_weighed_when_it_is_estimated() -> None:
    """The engine still draws such a task from its estimates and prices what exceeds the
    elapsed days, so leaving it out would let it dominate unseen."""
    others = [_task(x, 2) for x in "bcd"]
    done = _task("a", 10, percent_complete=50.0, zero_remaining=True, **_est(20, 30, 40))
    tasks = [done, *others]
    rows = _one_each(tasks)
    labor = _engine_labor(_project(tasks), rows, 0)
    assert labor[0] >= 15 * HOURS * 100 - SLACK
    assert not _within_limits(labor)
    assert _verdict(tasks, rows) is False

    plain = [_task("a", 10, percent_complete=50.0, zero_remaining=True), *others]
    assert _engine_labor(_project(plain), rows, 0)[0] == 0.0
    assert _verdict(plain, rows) is True  # three others, evenly


def test_others_are_weighed_at_their_least_not_their_likeliest() -> None:
    """A run can draw everyone else near their optimistic end, so that is the test."""
    wide = [_task(x, 10, **_est(10, 28, 30)) for x in "bcd"]
    tasks = [_task("a", 28), *wide]
    rows = _one_each(tasks)
    # Likeliest: 28 of 112, a quarter. Least: 28 of 58, just under half: published.
    assert _verdict(tasks, rows) is True
    tasks = [_task("a", 31), *wide]
    # 31 of 115 at the likeliest, but 31 of 61 when the others all come in early.
    assert _verdict(tasks, _one_each(tasks)) is False


def test_an_unrated_person_or_velocity_sized_work_is_never_bounded() -> None:
    tasks = [_task(x, 10) for x in "abc"]
    rows = _one_each(tasks)
    assert _remaining_labor_bounds(tasks, rows, uses_velocity=False) is not None
    unrated = [*rows[:2], ("c", "r2", Decimal(1), None, 2)]
    assert _remaining_labor_bounds(tasks, unrated, uses_velocity=False) is None
    assert _verdict(tasks, unrated) is False

    # A story is claimed from the team's capacity even when it is marked as having no
    # work left, so that flag does not exempt it.
    story = _task("a", 10, delivery_mode=DeliveryMode.SCRUM, story_points=5, zero_remaining=True)
    tasks = [story, *tasks[1:]]
    assert _remaining_labor_bounds(tasks, rows, uses_velocity=True) is None
    assert _verdict(tasks, rows, uses_velocity=True) is False


# --- Many generated plans ---------------------------------------------------------------

_PERCENTS = (
    0.0,
    0.0,
    0.0,
    10.0,
    50.0,
    90.0,
    99.0,
    99.5,
    100.0,
    18.4,
    11.11111111111111,
    33.33333333333333,
    66.66666666666667,
    0.0001,
)
_RATES = (Decimal("118.37"), Decimal("91.11"), Decimal("77.77"), Decimal("100"))


def _generated_task(rng: random.Random, tid: str, *, even: bool, stories: bool) -> SchedTask:
    days = rng.choice((8, 9, 10, 11, 12)) if even else rng.choice((0, 0, 1, 1, 2, 5, 10, 40, 200))
    over: dict[str, Any] = {}
    if rng.random() < 0.5:
        if even:  # a triple near the plan, sometimes wholly below it
            low = max(0, days - rng.randint(0, 6))
            likely = low + rng.randint(0, 4)
            over.update(_est(low, likely, likely + rng.randint(0, 3)))
        else:
            low = rng.randint(0, 50)
            likely = low + rng.randint(0, 20)
            over.update(_est(low, likely, likely + rng.randint(0, 100)))
    if rng.random() < (0.25 if even else 0.5):
        over["percent_complete"] = rng.choice(_PERCENTS)
    if rng.random() < 0.06:
        over["actual_start"] = START
        over["actual_finish"] = START + datetime.timedelta(days=4)
    if rng.random() < (0.04 if even else 0.12):
        over["zero_remaining"] = True
    if rng.random() < (0.5 if stories else 0.08):
        over["delivery_mode"] = DeliveryMode.SCRUM
        over["story_points"] = rng.choice((0, 3, 8))
    return _task(tid, days, **over)


def _generated_plan(rng: random.Random) -> tuple[Project, list[Row], bool]:
    """A project, its assignment rows and whether the run is given a velocity history.

    Six in ten plans are ``even``: a handful of people with similar workloads, which is
    what a publishable verdict needs, each then disturbed by progress, estimates and
    extra assignees. The rest are unconstrained.
    """
    even = rng.random() < 0.6
    uses_velocity = rng.random() < 0.15
    people = rng.randint(3, 6)
    count = people * rng.randint(1, 3) if even else rng.randint(1, 10)
    tasks = [_generated_task(rng, f"t{i}", even=even, stories=uses_velocity) for i in range(count)]
    rows: list[Row] = []
    for i, task in enumerate(tasks):
        if even:
            assigned = [(i % people, Decimal(1), rng.choice(_RATES[:3]))]
            if rng.random() < 0.15:  # a helper, part time
                assigned.append((rng.randrange(people), Decimal("0.5"), rng.choice(_RATES)))
            if rng.random() < 0.05:  # someone on a zero rate costs nothing
                assigned.append((people, Decimal(1), Decimal(0)))
        else:
            assigned = [
                (
                    rng.randrange(people),
                    rng.choice(
                        (Decimal(0), Decimal("0.25"), Decimal("0.5"), Decimal(1), Decimal(2))
                    ),
                    rng.choice((Decimal(0), Decimal(50), *_RATES, Decimal(300))),
                )
                for _ in range(rng.randint(0, 3))
            ]
        for n, (uid, units, rate) in enumerate(assigned):
            # One resource per person and rate; the engine never groups by resource.
            rows.append((task.id, f"r{i}-{n}", units, rate, uid))
    if rows and rng.random() < 0.08:  # one assignee has no rate
        at = rng.randrange(len(rows))
        rows[at] = (*rows[at][:3], None, rows[at][4])
    links = [
        Dependency(predecessor_id=f"t{i}", successor_id=f"t{j}")
        for i in range(count)
        for j in range(i + 1, count)
        if rng.random() < 0.15
    ]
    project = Project(
        id="p",
        name="p",
        start_date=START,
        tasks=tasks,
        dependencies=links,
        velocity_samples=[5.0, 8.0, 6.0, 9.0] if uses_velocity else None,
        sprint_length_days=10 if uses_velocity else None,
    )
    return project, rows, uses_velocity


def test_a_published_run_never_draws_a_share_above_the_limits() -> None:
    """Over generated plans: when the verdict is True, no engine run breaks a limit.

    Also checks the picture behind the verdict, for every plan it can bound: each
    person's engine-priced labor lies inside the range the verdict assumed, in every
    run. Work with no estimate has a range of one value, so that half is exact.
    """
    rng = random.Random(4810)
    seen: Counter[str] = Counter()
    for _ in range(600):
        project, rows, uses_velocity = _generated_plan(rng)
        tasks = list(project.tasks)
        verdict = _verdict(tasks, rows, uses_velocity=uses_velocity)
        bounds = _remaining_labor_bounds(tasks, rows, uses_velocity=uses_velocity)
        if bounds is None:
            assert verdict is False
            seen["unbounded"] += 1
            continue
        # No generated plan is one the engine refuses; if that changes this raises, so a
        # plan is never counted as compared without having been priced.
        runs = [_engine_labor(project, rows, seed) for seed in range(6)]
        for labor in runs:
            for uid, amount in labor.items():
                low, high = bounds.get(uid, (Decimal(0), Decimal(0)))
                assert float(low) * HOURS - SLACK <= amount <= float(high) * HOURS + SLACK
            if verdict:
                assert _within_limits(labor), (labor, bounds)
        seen["published" if verdict else "withheld"] += 1
        if any(low == high and high > 0 for low, high in bounds.values()):
            seen["exact"] += 1
        if not verdict and not all(_within_limits(labor) for labor in runs):
            seen["withheld, and a run broke a limit"] += 1
    # The property is only worth its name if both verdicts were compared with the
    # engine often, and if the engine itself broke a limit in plans the verdict caught.
    assert seen["published"] >= 60, seen
    assert seen["withheld"] >= 150, seen
    assert seen["exact"] >= 150, seen
    assert seen["withheld, and a run broke a limit"] >= 100, seen
    assert seen["unbounded"] >= 30, seen
