"""Monte Carlo reads a live task's non-working ``actual_start`` verbatim (#4175).

``schedule()`` keeps a recorded ``actual_start`` verbatim even on a weekend
(ADR-0132 §2); ``monte_carlo()``'s working-day index cannot hold that date and
snapped it to the next working day. For a task with remaining work the snap is
invisible at the finish (#3963), but two readers see the raw date:

* a **live zero-duration milestone**, whose instant *is* the actual (Sunday 00:00),
* an **SS successor**, which measures its lag from the predecessor's start —
  and an SF successor with a positive lag, which measures it from the day before
  that start (#4333).

A calendar-day lag from Monday instead of Sunday re-lands across a weekend, so a
fully deterministic project finished 2-3 working days after its CPM finish — past
the "at most one working day" bound ``monte_carlo()``'s docstring stated. Found by
the 2026-09-27 scheduler pre-release audit; a residual of #2833 / #2461 / #3963.

Every known-answer case below fails on the pre-#4175 engine with the MC date shown
in its docstring, and the property test mismatched on 34 of 3,000 generated
projects there (0 after).
"""

from __future__ import annotations

import random
from datetime import date, timedelta

import pytest

from trueppm_scheduler import (
    Calendar,
    DateRange,
    Dependency,
    DependencyType,
    Project,
    Task,
    engine,
    monte_carlo,
    schedule,
)

# 2026-03-02 is a Monday; 03-07/03-08 and 03-14/03-15 are weekends.
START = date(2026, 3, 2)
WEEKDAYS = 0b0011111
SIX_DAY = 0b0111111


def _project(tasks: list[Task], deps: list[Dependency], **kw: object) -> Project:
    calendar = kw.pop("calendar", Calendar(working_days=WEEKDAYS))
    return Project(
        id="p",
        name="p",
        start_date=START,
        tasks=tasks,
        dependencies=deps,
        calendar=calendar,
        **kw,  # type: ignore[arg-type]
    )


def _assert_mc_matches_cpm(project: Project) -> date:
    """The deterministic-equality contract: every percentile equals the CPM finish."""
    cpm = schedule(project).project_finish
    mc = monte_carlo(project, runs=8, seed=3)
    assert mc.p50 == mc.p80 == mc.p95 == cpm, (
        f"CPM finish {cpm} vs MC p50/p80/p95 {mc.p50}/{mc.p80}/{mc.p95}"
    )
    return cpm


def _ms(tid: str, **kw: object) -> Task:
    return Task(id=tid, name=tid, duration=timedelta(0), **kw)  # type: ignore[arg-type]


def _work(tid: str, days: int, **kw: object) -> Task:
    return Task(id=tid, name=tid, duration=timedelta(days=days), **kw)  # type: ignore[arg-type]


def _dep(p: str, s: str, kind: DependencyType, lag: int = 0) -> Dependency:
    return Dependency(predecessor_id=p, successor_id=s, dep_type=kind, lag=timedelta(days=lag))


# ---------------------------------------------------------------------------
# Known answers
# ---------------------------------------------------------------------------


def test_weekend_milestone_actual_then_fs_lag_chain_matches_cpm() -> None:
    """The issue's shape: a Sunday milestone actual, then an FS+3 chain.

    M is recorded on Sun 03-08 with nothing before it, so it links from Sat 03-07
    00:00, the earliest midnight that is the start of Monday in working time
    (#4883, #5094): FS+3 starts A on Tue 03-10, 8 days end Thu 03-19, and FS+3
    from the day after puts B on Mon 03-23. Measured from the snapped Monday, A
    started Thu and B landed on Fri 03-27.
    """
    project = _project(
        [_ms("M", actual_start=date(2026, 3, 8)), _work("A", 8), _work("B", 1)],
        [_dep("M", "A", DependencyType.FS, 3), _dep("A", "B", DependencyType.FS, 3)],
    )
    assert _assert_mc_matches_cpm(project) == date(2026, 3, 23)


def test_ss_lag_from_work_started_on_a_weekend_matches_cpm() -> None:
    """SS+3 from work whose recorded start is Sat 03-14 measures from Monday (#4702).

    The Saturday start is read in working time, the start of Mon 03-16, so
    Mon + 3 = Thu 03-19 and X's six days end Thu 03-26 in both MC and CPM.
    """
    project = _project(
        [
            _work("W", 7, percent_complete=10.0, actual_start=date(2026, 3, 14)),
            _work("X", 6),
        ],
        [_dep("W", "X", DependencyType.SS, 3)],
    )
    assert _assert_mc_matches_cpm(project) == date(2026, 3, 26)


def test_ss_lag_from_weekend_started_work_into_a_milestone_matches_cpm() -> None:
    """The milestone branch reads the start in working time too (#4702)."""
    project = _project(
        [
            _work("W", 7, percent_complete=10.0, actual_start=date(2026, 3, 14)),
            _ms("M"),
            _work("X", 12),
        ],
        [_dep("W", "M", DependencyType.SS, 1), _dep("M", "X", DependencyType.FS)],
    )
    assert _assert_mc_matches_cpm(project) == date(2026, 4, 1)


def test_sf_lag_from_work_started_on_a_weekend_matches_cpm() -> None:
    """A positive SF lag counts from the day before the start (#4333).

    W's recorded start Sat 03-14 reads as the start of Mon 03-16 (#4702), so SF+4
    anchors on Sun 03-15 and finishes X on Thu 03-19; Y's twenty days then run
    Fri 03-20..Thu 04-16, in both MC and CPM.
    """
    project = _project(
        [
            _work("W", 7, percent_complete=10.0, actual_start=date(2026, 3, 14)),
            _work("X", 1),
            _work("Y", 20),
        ],
        [_dep("W", "X", DependencyType.SF, 4), _dep("X", "Y", DependencyType.FS)],
    )
    assert _assert_mc_matches_cpm(project) == date(2026, 4, 16)


def test_sf_lag_from_weekend_started_work_into_a_milestone_matches_cpm() -> None:
    """The milestone branch reads the start in working time for a positive SF lag too.

    Mon 03-16 + 4 = Fri 03-20 00:00, the end of Thursday, so Y starts Fri 03-20.
    """
    project = _project(
        [
            _work("W", 7, percent_complete=10.0, actual_start=date(2026, 3, 14)),
            _ms("M"),
            _work("Y", 20),
        ],
        [_dep("W", "M", DependencyType.SF, 4), _dep("M", "Y", DependencyType.FS)],
    )
    assert _assert_mc_matches_cpm(project) == date(2026, 4, 16)


def test_milestone_on_its_weekend_actual_can_be_the_finish() -> None:
    """A milestone held on Sun 03-15 by its actual finishes the project on Sunday.

    ``schedule()`` shows a floor-held milestone on the floor's own day. The
    working-day index cannot hold Sunday, so MC reported Mon 03-16.
    """
    project = _project([_work("A", 2), _ms("M", actual_start=date(2026, 3, 15))], [])
    assert _assert_mc_matches_cpm(project) == date(2026, 3, 15)


def test_ss_from_weekend_start_pushed_later_by_a_predecessor_reads_the_pushed_start() -> None:
    """The verbatim actual only anchors SS successors in the runs where it binds.

    P finishes Tue 03-17, so W starts Wed 03-18 despite its Sat 03-14 actual, and
    the SS+1 successor measures from Wednesday, not from Saturday.
    """
    project = _project(
        [
            _work("P", 12),
            _work("W", 4, percent_complete=25.0, actual_start=date(2026, 3, 14)),
            _work("X", 3),
        ],
        [_dep("P", "W", DependencyType.FS), _dep("W", "X", DependencyType.SS, 1)],
    )
    _assert_mc_matches_cpm(project)
    assert schedule(project).tasks[1].early_start == date(2026, 3, 18)


def test_uncertain_milestone_only_sometimes_on_its_weekend_actual_rounds_later() -> None:
    """Where only some runs show the milestone on its Sunday, MC rounds forward.

    A's sampled duration sometimes pushes M past its Sun 03-08 floor. The runs
    where it does not are reported on the next working day rather than Sunday —
    the one rounding left, and in the permitted direction: never before CPM.
    """
    project = _project(
        [
            _work(
                "A",
                3,
                optimistic_duration=timedelta(days=3),
                most_likely_duration=timedelta(days=4),
                pessimistic_duration=timedelta(days=10),
            ),
            _ms("M", actual_start=date(2026, 3, 8)),
        ],
        [_dep("A", "M", DependencyType.FS)],
    )
    cpm = schedule(project).project_finish
    assert cpm == date(2026, 3, 8)
    mc = monte_carlo(project, runs=400, seed=7)
    assert cpm <= mc.p50 <= mc.p80 <= mc.p95


#: A recorded actual start that puts a live milestone's link instant before the
#: project start (#4510): Mon 2025-11-03, four months before START.
_PRE_START = date(2025, 11, 3)


def test_sf_from_a_pre_start_floored_milestone_matches_cpm() -> None:
    """An SF successor of a milestone whose hard floor is pre-start is placed there (#4510).

    M is shown on the project start, but its link instant is the earliest midnight
    equivalent to its Mon 2025-11-03 actual start, Sat 11-01 (#5094), so SF+18
    finishes X on Tue 2025-11-18 and the project finishes on M, Mon
    03-02. The Monte Carlo index was padded from M's links only, so it opened two
    weeks before the start; X's finish fell below it, clamped to offset 0, and its
    twelve days ran to Tue 03-03 — one working day after ``schedule()``.
    """
    project = _project(
        [_ms("M", actual_start=_PRE_START), _work("X", 12)],
        [_dep("M", "X", DependencyType.SF, 18)],
    )
    assert schedule(project).tasks[1].early_finish == date(2025, 11, 18)
    assert _assert_mc_matches_cpm(project) == START


@pytest.mark.parametrize(
    ("milestone_kw", "project_kw"),
    [
        pytest.param({"planned_start": _PRE_START}, {}, id="planned_start"),
        pytest.param({}, {"status_date": _PRE_START}, id="status_date"),
    ],
)
def test_a_pre_start_snet_or_data_date_is_no_floor_in_either_pass(
    milestone_kw: dict[str, object], project_kw: dict[str, object]
) -> None:
    """An SNET or data date before the start does not move M's link instant (#4635).

    Until #4635 these two pinned M's link instant on 2025-11-03 like an actual start
    does, which made a bound *before* the plan move X earlier than no bound at all.
    Now both passes place X exactly as with neither, and still agree.
    """
    bare = _project([_ms("M"), _work("X", 12)], [_dep("M", "X", DependencyType.SF, 18)])
    project = _project(
        [_ms("M", **milestone_kw), _work("X", 12)],
        [_dep("M", "X", DependencyType.SF, 18)],
        **project_kw,
    )
    assert schedule(project).tasks[1].early_finish == schedule(bare).tasks[1].early_finish
    assert _assert_mc_matches_cpm(project) == schedule(bare).project_finish


def test_sf_from_a_milestone_downstream_of_a_pre_start_floor_matches_cpm() -> None:
    """The pre-start link instant carries through an FS hop into a second milestone.

    M's actual start is Mon 2025-11-03, linked from Sat 11-01 (#5094), so N's link
    instant is 11-03 and SF+18 finishes X on Thu 11-20; the pad bound for N reads
    M's bound, so it must include M's floor.
    """
    project = _project(
        [_ms("M", actual_start=_PRE_START), _ms("N"), _work("X", 12)],
        [_dep("M", "N", DependencyType.FS, 2), _dep("N", "X", DependencyType.SF, 18)],
    )
    assert schedule(project).tasks[2].early_finish == date(2025, 11, 20)
    assert _assert_mc_matches_cpm(project) == START


@pytest.mark.parametrize(
    ("lag_mn", "lag_nx", "days", "x_finish"),
    [
        pytest.param(18, 18, 12, date(2025, 12, 8), id="sf18-sf18"),
        # The worst member found on the pre-#4510 engine: MC reported Fri 03-27,
        # nineteen working days after schedule()'s Mon 03-02.
        pytest.param(10, 40, 30, date(2025, 12, 22), id="sf10-sf40"),
    ],
)
def test_sf_from_a_milestone_sf_linked_to_a_pre_start_floor_matches_cpm(
    lag_mn: int, lag_nx: int, days: int, x_finish: date
) -> None:
    """An SF -> SF milestone chain from a pre-start actual start (#4510).

    N is SF-linked, so its own bound is the back-solve from M's; M's was the project
    start, which put N — and X behind it — well inside the index while ``schedule()``
    placed both months before the start. X clamped to the index origin and its full
    duration carried the finish weeks late.
    """
    project = _project(
        [_ms("M", actual_start=_PRE_START), _ms("N"), _work("X", days)],
        [
            _dep("M", "N", DependencyType.SF, lag_mn),
            _dep("N", "X", DependencyType.SF, lag_nx),
        ],
    )
    assert schedule(project).tasks[2].early_finish == x_finish
    assert _assert_mc_matches_cpm(project) == START


def _pad_days(project: Project) -> int:
    """``engine._mc_pre_start_pad_days`` for a single-calendar project."""
    g = engine._build_graph(project)
    topo = engine._topological_order(g)
    task_map = {t.id: t for t in project.tasks}
    return engine._mc_pre_start_pad_days(
        project, task_map, topo, g, {tid: project.calendar for tid in topo}
    )[0]


def test_floored_milestone_without_an_sf_successor_does_not_widen_the_pad() -> None:
    """A pre-start floor widens the index only for a milestone that feeds an SF link.

    M's FS successor is floored at the project start and never reads a cell before
    it, so the unrelated SF pair elsewhere sets the pad on its own — exactly as if M
    carried no actual start at all.
    """

    def build(**m_kw: object) -> Project:
        return _project(
            [_ms("M", **m_kw), _work("A", 3), _work("P", 2), _work("Q", 4)],
            [_dep("M", "A", DependencyType.FS), _dep("P", "Q", DependencyType.SF, 2)],
        )

    floored = build(actual_start=_PRE_START)
    assert _pad_days(floored) == _pad_days(build())
    _assert_mc_matches_cpm(floored)


def test_typo_year_actual_start_does_not_grow_the_index_for_an_unrelated_sf_link() -> None:
    """A 200-task project with one SF link and a milestone dated 1100 keeps a small pad.

    Before the guard above, the milestone's floor alone lowered the index origin by
    nine centuries — ~330k calendar days of cells for every calendar and lag key —
    although nothing reads them. The pad stays the SF pair's own (a few days plus the
    fixed buffer).
    """
    tasks = [_ms("M", actual_start=date(1100, 1, 1))] + [_work(f"T{i}", 2) for i in range(199)]
    deps = [_dep(f"T{i}", f"T{i + 1}", DependencyType.FS) for i in range(197)]
    deps += [_dep("M", "T0", DependencyType.FS), _dep("T197", "T198", DependencyType.SF, 1)]
    project = _project(tasks, deps)
    assert _pad_days(project) <= 30
    _assert_mc_matches_cpm(project)


_DONE_FRI = {"actual_start": date(2026, 2, 25), "actual_finish": date(2026, 2, 27)}
_WED_SUN = {"wedsun": Calendar(working_days=0b1111100)}  # Mon/Tue off


@pytest.mark.parametrize(
    ("tasks", "calendars", "expected"),
    [
        # A: every task is completed work that ended before the project start.
        ([_work("done", 3, **_DONE_FRI)], None, date(2026, 2, 27)),
        # B: completed on a Wed-Sun calendar, finishing Sunday 1 March; its own
        # index begins Wednesday 4 March, two working days after the live task.
        (
            [
                _work(
                    "done",
                    3,
                    actual_start=date(2026, 2, 25),
                    actual_finish=date(2026, 3, 1),
                    calendar_id="wedsun",
                ),
                _work("live", 1),
            ],
            _WED_SUN,
            date(2026, 3, 2),
        ),
        # C: as B, finishing Friday 27 February.
        (
            [_work("done", 3, calendar_id="wedsun", **_DONE_FRI), _work("live", 1)],
            _WED_SUN,
            date(2026, 3, 2),
        ),
        # D (control): the same on the project calendar already agreed.
        ([_work("done", 3, **_DONE_FRI), _work("live", 1)], None, date(2026, 3, 2)),
    ],
    ids=["all-complete", "wedsun-sunday", "wedsun-friday", "project-calendar"],
)
def test_completed_task_finished_before_start_matches_cpm_4430(
    tasks: list[Task], calendars: dict[str, Calendar] | None, expected: date
) -> None:
    """#4430: completed work ending before the index origin never raises the MC finish.

    Its last working day has no cell, and clamping it to offset 0 read it as the end
    of the first indexed day of its own calendar.
    """
    project = _project(tasks, [], calendars=calendars)
    assert _assert_mc_matches_cpm(project) == expected


def test_completed_task_finished_after_start_but_before_index_origin_4430() -> None:
    """The wider #4430 class: ``actual_finish`` after the start, before the index origin.

    The project starts on Tuesday 13 January on a Monday-only calendar, so its index
    begins Monday 19 January. T0 finished Saturday 17 January, after the start but
    before that origin; T1, on a seven-day calendar, finishes Sunday 18 January.
    Keying the fix on ``actual_finish < start_date`` alone left this open.
    """
    project = Project(
        id="p",
        name="p",
        start_date=date(2026, 1, 13),
        tasks=[
            _work("T0", 1, actual_start=date(2026, 1, 13), actual_finish=date(2026, 1, 17)),
            _work("T1", 6, calendar_id="seven"),
        ],
        calendar=Calendar(working_days=0b0000001),
        calendars={"seven": Calendar(working_days=0b1111111)},
    )
    assert _assert_mc_matches_cpm(project) == date(2026, 1, 18)


# ---------------------------------------------------------------------------
# #5261: every task's own finish, across the non-working-actual class
# ---------------------------------------------------------------------------

#: Sat 2025-11-01, four months before START: non-working on Mon-Fri and Mon-Thu.
_SAT_PRE = date(2025, 11, 1)
#: Sat 2026-03-07, inside the plan.
_SAT_POST = date(2026, 3, 7)
_CALENDARS = {
    "fourday": Calendar(working_days=0b0001111),
    "seven": Calendar(working_days=0b1111111),
}

#: ``(actual_start, actual_finish)`` of the linked task. Completed rows are 100%.
_ACTUALS = {
    "start-sat-pre": (_SAT_PRE, None),
    "start-sat-post": (_SAT_POST, None),
    "start-mon-pre": (date(2025, 11, 3), None),  # control: a working-day actual
    "finish-sat-pre": (date(2025, 10, 27), _SAT_PRE),
    "finish-sun-post": (START, date(2026, 3, 8)),
}


def _assert_every_task_matches_cpm(project: Project) -> None:
    """Each task's sampled early finish and its target P50/P80/P95 are its CPM finish.

    The project-level reading (:func:`_assert_mc_matches_cpm`) cannot see #5261: the
    milestone that disagreed sits months before the start, so the finish is
    elsewhere. Only the per-task readings (``return_samples``, ``targets``) show it.
    """
    expected = {t.id: t.early_finish for t in schedule(project).tasks}
    mc = monte_carlo(project, runs=4, seed=3, return_samples=True, targets=list(expected))
    assert mc.samples is not None and mc.targets is not None
    for col, tid in enumerate(mc.samples.task_ids):
        got = {date.fromordinal(int(x)) for x in mc.samples.early_finish[:, col]}
        assert got == {expected[tid]}, f"samples {tid}: {sorted(got)} != CPM {expected[tid]}"
    for tid, forecast in mc.targets.items():
        assert forecast.p50 == forecast.p80 == forecast.p95 == expected[tid], (
            f"target {tid}: {forecast.p50} != CPM {expected[tid]}"
        )
    assert mc.p50 == mc.p80 == mc.p95 == max(expected.values())


@pytest.mark.parametrize("calendar_id", [None, "fourday", "seven"])
@pytest.mark.parametrize("actuals", list(_ACTUALS), ids=list(_ACTUALS))
@pytest.mark.parametrize("days", [0, 3], ids=["milestone", "3-day"])
@pytest.mark.parametrize("kind", list(DependencyType), ids=lambda k: k.value)
def test_non_working_actual_class_matches_cpm_task_by_task_5261(
    kind: DependencyType, days: int, actuals: str, calendar_id: str | None
) -> None:
    """FS/SS/SF/FF x {0, n days} x non-working {actual_start, actual_finish} x calendar.

    The swept class of #5261 (and #4175, #4696 before it). ``P`` is in progress
    from a pre-start actual start, so a link from it binds before the plan; ``X``
    carries the actual under test, on the project calendar or its own. Each row
    also tries a lead, no lag and a lag, and an FS, SS and SF successor ``Y`` that
    reads ``X``'s instant. On the pre-#5261 engine the SF x milestone x
    ``start-sat-pre`` rows on the Mon-Fri and Mon-Thu calendars failed: an
    SF-linked milestone takes no project-start floor, so its pre-start Saturday
    actual is what ``schedule()`` shows, and Monte Carlo had left every actual on
    or before the start out of its verbatim map and snapped it to the Monday.
    """
    actual_start, actual_finish = _ACTUALS[actuals]
    for lag in (-2, 0, 2):
        for successor in (None, DependencyType.FS, DependencyType.SS, DependencyType.SF):
            x = _work(
                "X",
                days,
                actual_start=actual_start,
                actual_finish=actual_finish,
                percent_complete=100.0 if actual_finish is not None else 0.0,
                calendar_id=calendar_id,
            )
            tasks = [_work("P", 1, actual_start=date(2025, 9, 1)), x]
            deps = [_dep("P", "X", kind, lag)]
            if successor is not None:
                tasks.append(_ms("Y"))
                deps.append(_dep("X", "Y", successor, 1))
            _assert_every_task_matches_cpm(_project(tasks, deps, calendars=_CALENDARS))


# ---------------------------------------------------------------------------
# Property: deterministic projects with progress simulate to the CPM finish
# ---------------------------------------------------------------------------


def _generate(seed: int, *, mixed_calendars: bool) -> Project:
    """A random deterministic project with live actuals on any weekday.

    Unlike the #2461/#3963 generators in ``test_redteam_20260727.py``, this one
    carves nothing out: zero-duration milestones, every dependency type, and an
    ``actual_start`` on *in-progress* work and milestones drawn over weekends.
    Some projects also close 1-3 weekdays as calendar exceptions and move a live
    ``actual_start`` onto one, since a holiday is non-working time the snap
    reaches the same way a weekend is.
    """
    rng = random.Random(seed)
    n = rng.randint(2, 7)
    tasks: list[Task] = []
    for i in range(n):
        t = _work(f"T{i}", rng.randint(0, 8))
        if mixed_calendars and rng.random() < 0.3:
            t.calendar_id = "six"
        roll = rng.random()
        if roll < 0.25:
            t.percent_complete = 100.0
            finish = START + timedelta(days=rng.randint(0, 15))
            t.actual_finish = finish
            if rng.random() < 0.5:
                t.actual_start = finish - timedelta(days=rng.randint(0, 5))
        elif roll < 0.8:
            t.percent_complete = float(rng.choice([0, 10, 25, 50, 75]))
            t.actual_start = START + timedelta(days=rng.randint(0, 15))
        if rng.random() < 0.2:
            t.planned_start = START + timedelta(days=rng.randint(0, 20))
        tasks.append(t)

    deps: list[Dependency] = []
    seen: set[tuple[int, int]] = set()
    for _ in range(rng.randint(1, 2 * n)):
        i, j = rng.randrange(n), rng.randrange(n)
        if i >= j or (i, j) in seen:
            continue
        seen.add((i, j))
        deps.append(_dep(f"T{i}", f"T{j}", rng.choice(list(DependencyType)), rng.randint(-2, 4)))
    status = START + timedelta(days=rng.randint(0, 10)) if rng.random() < 0.3 else None
    extra: dict[str, object] = {"status_date": status}
    exceptions: list[DateRange] = []
    if rng.random() < 0.4:
        weekdays = [START + timedelta(days=d) for d in range(16)]
        weekdays = [d for d in weekdays if d.weekday() < 5]
        for day in rng.sample(weekdays, rng.randint(1, 3)):
            exceptions.append(DateRange(start=day, end=day))
        live = [t for t in tasks if t.actual_start is not None and t.percent_complete < 100.0]
        if live:
            rng.choice(live).actual_start = rng.choice(exceptions).start
        extra["calendar"] = Calendar(working_days=WEEKDAYS, exceptions=exceptions)
    if mixed_calendars:
        extra["calendars"] = {"six": Calendar(working_days=SIX_DAY, exceptions=exceptions)}
    return _project(tasks, deps, **extra)


@pytest.mark.parametrize("seed", range(150))
def test_deterministic_projects_with_live_actuals_simulate_to_the_cpm_finish(seed: int) -> None:
    """MC P50 (and P80/P95) equals ``schedule().project_finish`` with live actuals."""
    _assert_mc_matches_cpm(_generate(seed, mixed_calendars=False))


@pytest.mark.parametrize("seed", range(100))
def test_mixed_calendar_projects_with_live_actuals_simulate_to_the_cpm_finish(seed: int) -> None:
    """The same contract across per-task calendars, where "non-working" is per task."""
    _assert_mc_matches_cpm(_generate(seed, mixed_calendars=True))
