"""Tests for the program rollup-KPI consumer (#713, ADR-0088).

Covers:
- RBAC: any program member can GET the rollup; non-members 404; anon 401.
- Empty program → project_count 0, program_health "unknown", zero/None KPIs.
- Only enabled KPIs appear; cost KPIs are cost_restricted for a program Member
  (ADR-1324 — their computation is covered in test_cost.py). Provenance
  (definitions, as_of, rule-119 reasons, p80_completion) is covered in
  test_program_rollup_provenance.py.
- Count/score KPIs (critical_tasks, at_risk_tasks, risk_score) roll up as
  program totals regardless of policy.
- Health/variance KPIs honor the policy: worst vs average reduce differently.
- weighted_by_budget with no budgets falls back to average and flags
  policy_available: false; a caller below the cost floor sees
  policy_unavailable_reason: cost_restricted (ADR-1324 §7).
"""

from __future__ import annotations

import datetime
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.test import override_settings
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.access.services import create_program
from trueppm_api.apps.projects.models import (
    AggregationPolicy,
    Baseline,
    BaselineTask,
    Calendar,
    Methodology,
    Program,
    Project,
    ProjectLifecycle,
    Risk,
    RiskStatus,
    RollupKpi,
    Task,
    TaskStatus,
    TaskType,
)
from trueppm_api.apps.projects.program_rollup import compute_program_rollup

User = get_user_model()

TODAY = datetime.date.today()


# ---------------------------------------------------------------------------
# Fixtures + helpers
# ---------------------------------------------------------------------------


@pytest.fixture
def owner(db: object) -> object:
    return User.objects.create_user(username="owner", password="pw")


@pytest.fixture
def member(db: object) -> object:
    return User.objects.create_user(username="member", password="pw")


@pytest.fixture
def stranger(db: object) -> object:
    return User.objects.create_user(username="stranger", password="pw")


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Standard")


@pytest.fixture
def program(owner: object, member: object) -> Program:
    program = create_program(
        name="Phase 2", description="", methodology=Methodology.HYBRID, created_by=owner
    )
    ProgramMembership.objects.create(program=program, user=member, role=Role.MEMBER)
    return program


def _client(user: object) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _url(program: Program) -> str:
    return f"/api/v1/programs/{program.pk}/rollup/"


def _configure(program: Program, kpis: list[str], policy: str) -> None:
    program.rollup_enabled_kpis = kpis
    program.rollup_aggregation_policy = policy
    program.save(update_fields=["rollup_enabled_kpis", "rollup_aggregation_policy"])


def _project(program: Program, calendar: Calendar, name: str) -> Project:
    return Project.objects.create(
        name=name, start_date=datetime.date(2026, 1, 1), calendar=calendar, program=program
    )


def _task(project: Project, **kwargs: object) -> Task:
    defaults: dict[str, object] = {"name": "T", "duration": 1}
    defaults.update(kwargs)
    return Task.objects.create(project=project, **defaults)


def _baseline(project: Project, finishes: dict[Task, datetime.date]) -> Baseline:
    """Active baseline snapshotting the given {task: baseline_finish} dates."""
    baseline = Baseline.objects.create(
        project=project, name="B1", is_active=True, has_cpm_dates=True
    )
    for task, finish in finishes.items():
        BaselineTask.objects.create(
            baseline=baseline, task_id=task.pk, task_name=task.name, finish=finish, duration=1
        )
    return baseline


def _risk(project: Project, probability: int, impact: int, status: str = RiskStatus.OPEN) -> Risk:
    return Risk.objects.create(
        project=project, title="R", probability=probability, impact=impact, status=status
    )


# ---------------------------------------------------------------------------
# RBAC
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_member_can_read_rollup(member: object, program: Program) -> None:
    resp = _client(member).get(_url(program))
    assert resp.status_code == 200
    assert "kpis" in resp.data
    assert "program_health" in resp.data


@pytest.mark.django_db
def test_non_member_gets_404(stranger: object, program: Program) -> None:
    assert _client(stranger).get(_url(program)).status_code == 404


@pytest.mark.django_db
def test_anonymous_gets_401(program: Program) -> None:
    assert APIClient().get(_url(program)).status_code == 401


# ---------------------------------------------------------------------------
# Empty program + envelope
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_empty_program_is_unknown_with_zero_kpis(member: object, program: Program) -> None:
    _configure(
        program,
        [
            RollupKpi.SCHEDULE_HEALTH.value,
            RollupKpi.CRITICAL_TASKS.value,
            RollupKpi.BASELINE_VARIANCE.value,
        ],
        AggregationPolicy.WORST.value,
    )
    data = _client(member).get(_url(program)).data
    assert data["project_count"] == 0
    assert data["program_health"] == "unknown"
    assert data["program_health_reason"] == "no_projects"
    assert data["kpis"]["schedule_health"] == {
        "available": True,
        "value": "unknown",
        "reason": "no_projects",
    }
    assert data["kpis"]["critical_tasks"] == {"available": True, "value": 0}
    # Variance with no baselines is built-but-no-data → value None, with a reason.
    assert data["kpis"]["baseline_variance"]["available"] is True
    assert data["kpis"]["baseline_variance"]["value"] is None
    assert data["kpis"]["baseline_variance"]["reason"] == "no_projects"


@pytest.mark.django_db
def test_only_enabled_kpis_appear(member: object, program: Program) -> None:
    _configure(program, [RollupKpi.CRITICAL_TASKS.value], AggregationPolicy.WORST.value)
    data = _client(member).get(_url(program)).data
    assert list(data["kpis"].keys()) == ["critical_tasks"]


@pytest.mark.django_db
def test_restricted_kpis_are_unavailable_and_p80_is_null_with_reason(
    member: object, program: Program
) -> None:
    _configure(
        program,
        [
            RollupKpi.COST_VARIANCE.value,
            RollupKpi.BUDGET_UTILIZATION.value,
            RollupKpi.P80_COMPLETION.value,
        ],
        AggregationPolicy.WORST.value,
    )
    kpis = _client(member).get(_url(program)).data["kpis"]
    # A program Member never receives a cost value (ADR-1324 §4).
    assert kpis["cost_variance"] == {"available": False, "reason": "cost_restricted"}
    assert kpis["budget_utilization"] == {"available": False, "reason": "cost_restricted"}
    # No longer deferred (#4779): computed, and null with a reason on an empty program.
    assert kpis["p80_completion"]["available"] is True
    assert kpis["p80_completion"]["value"] is None
    assert kpis["p80_completion"]["reason"] == "no_projects"


# ---------------------------------------------------------------------------
# Count / score KPIs — program totals, policy-independent
# ---------------------------------------------------------------------------


@pytest.mark.django_db
@pytest.mark.parametrize("policy", [AggregationPolicy.WORST.value, AggregationPolicy.AVERAGE.value])
def test_counts_and_risk_sum_across_projects(
    member: object, program: Program, calendar: Calendar, policy: str
) -> None:
    a = _project(program, calendar, "A")
    b = _project(program, calendar, "B")
    # critical: 2 in A, 1 in B = 3 program total (COMPLETE ones excluded).
    _task(a, is_critical=True)
    _task(a, is_critical=True)
    _task(a, is_critical=True, status=TaskStatus.COMPLETE)  # excluded
    _task(b, is_critical=True)
    # at_risk: float <= 5 and not complete — 1 in A, 1 in B = 2.
    _task(a, total_float=3)
    _task(b, total_float=0)
    _task(a, total_float=20)  # not at risk
    # risk_score: A 12+4=16, B 25, resolved excluded = 41.
    _risk(a, 3, 4)
    _risk(a, 2, 2)
    _risk(b, 5, 5)
    _risk(b, 9, 9, status=RiskStatus.RESOLVED)  # excluded
    _risk(b, 5, 4).soft_delete()  # excluded (#5149)

    _configure(
        program,
        [
            RollupKpi.CRITICAL_TASKS.value,
            RollupKpi.AT_RISK_TASKS.value,
            RollupKpi.RISK_SCORE.value,
        ],
        policy,
    )
    kpis = _client(member).get(_url(program)).data["kpis"]
    assert kpis["critical_tasks"]["value"] == 3
    assert kpis["at_risk_tasks"]["value"] == 2
    assert kpis["risk_score"]["value"] == 41


# ---------------------------------------------------------------------------
# Health KPI — policy-governed
# ---------------------------------------------------------------------------


def _make_critical_project(program: Program, calendar: Calendar, name: str) -> Project:
    """A project whose SPI proxy is 0.0 → schedule_health 'critical'.

    4 tasks due-by-today per baseline, none complete → SPI 0.
    """
    p = _project(program, calendar, name)
    tasks = [_task(p, early_finish=TODAY) for _ in range(4)]
    _baseline(p, {t: TODAY for t in tasks})
    return p


def _make_on_track_project(program: Program, calendar: Calendar, name: str) -> Project:
    """A project whose SPI proxy is 1.0 → schedule_health 'on_track'.

    2 tasks due-by-today per baseline, both complete → SPI 1.0.
    """
    p = _project(program, calendar, name)
    tasks = [
        _task(p, early_finish=TODAY, status=TaskStatus.COMPLETE, actual_finish=TODAY)
        for _ in range(2)
    ]
    _baseline(p, {t: TODAY for t in tasks})
    return p


@pytest.mark.django_db
def test_schedule_health_worst_takes_the_critical_project(
    member: object, program: Program, calendar: Calendar
) -> None:
    _make_critical_project(program, calendar, "A")
    _make_on_track_project(program, calendar, "B")
    _configure(program, [RollupKpi.SCHEDULE_HEALTH.value], AggregationPolicy.WORST.value)
    data = _client(member).get(_url(program)).data
    assert data["kpis"]["schedule_health"]["value"] == "critical"
    assert data["program_health"] == "critical"


@pytest.mark.django_db
def test_schedule_health_average_blends_to_at_risk(
    member: object, program: Program, calendar: Calendar
) -> None:
    _make_critical_project(program, calendar, "A")  # ordinal 0
    _make_on_track_project(program, calendar, "B")  # ordinal 2
    _configure(program, [RollupKpi.SCHEDULE_HEALTH.value], AggregationPolicy.AVERAGE.value)
    data = _client(member).get(_url(program)).data
    # round((0 + 2) / 2) = 1 → at_risk
    assert data["kpis"]["schedule_health"]["value"] == "at_risk"


# ---------------------------------------------------------------------------
# Program-total KPIs — phase exclusion (#4276, sibling of #4250)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_critical_and_at_risk_totals_exclude_phase_rows(
    member: object, program: Program, calendar: Calendar
) -> None:
    """A phase row must not inflate critical_tasks/at_risk_tasks program totals.

    Same bug class as #4250: a phase's `is_critical`/`total_float` are rollups
    of its children (`scheduling.services._rollup_one_summary`, ADR-0024/
    ADR-0293), not facts about the phase row itself, so `_critical_task_total`/
    `_at_risk_task_total` must exclude it the same way `task_is_phase_expr()`
    excludes it everywhere else.
    """
    a = _project(program, calendar, "A")
    Task.objects.create(
        project=a,
        name="Phase",
        wbs_path="1",
        duration=5,
        is_critical=True,
        total_float=0,
        status=TaskStatus.IN_PROGRESS,
    )
    Task.objects.create(
        project=a,
        name="Phase child",
        wbs_path="1.1",
        duration=5,
        is_critical=True,
        total_float=0,
        status=TaskStatus.IN_PROGRESS,
    )

    _configure(
        program,
        [RollupKpi.CRITICAL_TASKS.value, RollupKpi.AT_RISK_TASKS.value],
        AggregationPolicy.WORST.value,
    )
    kpis = _client(member).get(_url(program)).data["kpis"]
    # One real leaf child only — the phase row would otherwise double it.
    assert kpis["critical_tasks"]["value"] == 1
    assert kpis["at_risk_tasks"]["value"] == 1


@pytest.mark.parametrize(
    ("child", "expected"),
    [
        # A drawer subtask: the CPM rolled it into the leaf, which is counted.
        ({"is_subtask": True, "is_critical": True, "total_float": 0}, 1),
        # An epic or recurring child never reaches the CPM: the parent is a leaf.
        ({"type": TaskType.EPIC}, 1),
        ({"is_recurring": True}, 1),
    ],
    ids=["subtask-child", "epic-child", "recurring-child"],
)
@pytest.mark.django_db
def test_critical_and_at_risk_totals_follow_the_cpm_rollup_set(
    member: object,
    program: Program,
    calendar: Calendar,
    child: dict[str, object],
    expected: int,
) -> None:
    """The totals count each CPM chain once, in both directions (#4277).

    The status-rollup phase test dropped a task whose only children were epics or
    recurring rows (an undercount), and counted a drawer subtask beside the leaf
    its criticality was rolled into (a double count).
    """
    a = _project(program, calendar, "A")
    Task.objects.create(
        project=a,
        name="Leaf",
        wbs_path="1",
        duration=5,
        is_critical=True,
        total_float=0,
        status=TaskStatus.IN_PROGRESS,
    )
    Task.objects.create(
        project=a,
        name="Child",
        wbs_path="1.1",
        duration=1,
        status=TaskStatus.IN_PROGRESS,
        **child,
    )
    _configure(
        program,
        [RollupKpi.CRITICAL_TASKS.value, RollupKpi.AT_RISK_TASKS.value],
        AggregationPolicy.WORST.value,
    )
    kpis = _client(member).get(_url(program)).data["kpis"]
    assert kpis["critical_tasks"]["value"] == expected
    assert kpis["at_risk_tasks"]["value"] == expected


@pytest.mark.django_db
def test_top_contributing_project_tie_break_excludes_phase_rows(
    member: object, program: Program, calendar: Calendar
) -> None:
    """The worst-project tie-break's critical_counts must not double-count a
    phase on top of the leaf whose `is_critical` it rolled up (#4276).

    Both projects land in the same health band (critical, SPI 0 via
    :func:`_make_critical_project`). Project "AAA" has ONE real critical leaf
    wrapped in a phase; project "BBB" has TWO separate critical leaf tasks.
    Unfixed, the phase inflates "AAA"'s count to a tie (2 vs 2), and the
    tie-break's ascending-name fallback then picks "AAA" — the wrong project,
    since it has the smaller base of real critical work.
    """
    from trueppm_api.apps.projects.program_rollup import top_contributing_project

    a = _make_critical_project(program, calendar, "AAA")
    Task.objects.create(
        project=a,
        name="Phase",
        wbs_path="1",
        duration=5,
        is_critical=True,
        status=TaskStatus.IN_PROGRESS,
    )
    Task.objects.create(
        project=a,
        name="Phase child",
        wbs_path="1.1",
        duration=5,
        is_critical=True,
        status=TaskStatus.IN_PROGRESS,
    )

    b = _make_critical_project(program, calendar, "BBB")
    Task.objects.create(
        project=b,
        name="Leaf 1",
        wbs_path="1",
        duration=5,
        is_critical=True,
        status=TaskStatus.IN_PROGRESS,
    )
    Task.objects.create(
        project=b,
        name="Leaf 2",
        wbs_path="2",
        duration=5,
        is_critical=True,
        status=TaskStatus.IN_PROGRESS,
    )

    for row in (a, b):
        ProjectMembership.objects.create(project=row, user=member, role=Role.VIEWER)
    worst = top_contributing_project(program, member)
    assert worst is not None
    assert worst["name"] == "BBB"


@pytest.mark.django_db
def test_spi_counts_has_cpm_dates_false_baseline_matches_no_baseline_path(
    program: Program, calendar: Calendar
) -> None:
    """#4242: a has_cpm_dates=False active baseline must not open the EVM path.

    spi_counts_by_project is the single source for both the project overview
    card and this rollup (see its docstring) — pinning it here protects both
    callers in one test. With has_cpm_dates=False excluded from the
    ``active_baseline`` query, the project is treated as having no active
    baseline at all, so its counts must be *identical* to the no-baseline
    (#4238) computation for the same tasks, not merely similar.
    """
    from trueppm_api.apps.projects.program_rollup import spi_counts_by_project

    p = _project(program, calendar, "GTM Readiness")
    done = _task(p, early_finish=TODAY, actual_finish=TODAY, status=TaskStatus.COMPLETE)
    for _ in range(3):
        _task(p, early_finish=TODAY, status=TaskStatus.IN_PROGRESS)

    no_baseline_counts = spi_counts_by_project([p.pk], TODAY)
    assert no_baseline_counts[p.pk] == (4, 1)

    # A pre-CPM baseline with a null-finish snapshot row for the completed task.
    baseline = Baseline.objects.create(
        project=p, name="Pre-CPM", is_active=True, has_cpm_dates=False
    )
    BaselineTask.objects.create(
        baseline=baseline, task_id=done.pk, task_name=done.name, finish=None, duration=1
    )

    with_bad_baseline_counts = spi_counts_by_project([p.pk], TODAY)
    assert with_bad_baseline_counts == no_baseline_counts


@pytest.mark.django_db
def test_spi_counts_has_cpm_dates_true_baseline_still_uses_evm_semantics(
    program: Program, calendar: Calendar
) -> None:
    """A has_cpm_dates=True baseline keeps the narrower EVM denominator (#398).

    Guards the fix from #4242 against overreaching: only has_cpm_dates=False
    baselines fall through, a real one still lets planned_complete (every
    COMPLETE task project-wide) exceed planned (the baseline's due-by-today
    rows) — the EVM semantics SPI > 1.0 depends on.
    """
    from trueppm_api.apps.projects.program_rollup import spi_counts_by_project

    p = _project(program, calendar, "EVM project")
    tasks = [_task(p, status=TaskStatus.COMPLETE) for _ in range(3)]
    # Only 2 of the 3 completions sit in the baseline's planned-by-today window.
    _baseline(p, {tasks[0]: TODAY, tasks[1]: TODAY})

    counts = spi_counts_by_project([p.pk], TODAY)
    assert counts[p.pk] == (2, 3)


@pytest.mark.django_db
def test_drift_counts_exclude_backlog_epic_and_recurring(
    program: Program, calendar: Calendar
) -> None:
    """#3676: ``overdue`` counts committed work only — backlog cards, epics and
    recurring templates carry no schedule and cannot be overdue."""
    from trueppm_api.apps.projects.models import TaskType
    from trueppm_api.apps.projects.program_rollup import drift_counts_by_project

    p = _project(program, calendar, "Drift project")
    yesterday = TODAY - datetime.timedelta(days=1)
    _task(p, name="Real", early_finish=yesterday, status=TaskStatus.IN_PROGRESS)
    _task(p, name="Idea", early_finish=yesterday, status=TaskStatus.BACKLOG)
    _task(p, name="Epic", early_finish=yesterday, type=TaskType.EPIC)
    _task(p, name="Weekly", early_finish=yesterday, is_recurring=True)

    overdue, _at_risk = drift_counts_by_project([p.pk], TODAY)[p.pk]
    assert overdue == 1


@pytest.mark.django_db
def test_committed_task_counts_exclude_epic_and_recurring(
    program: Program, calendar: Calendar
) -> None:
    """#3677: rollup weights use ``Task.committed`` — an epic or recurring template
    must not inflate a project's weight."""
    from trueppm_api.apps.projects.models import TaskType
    from trueppm_api.apps.projects.program_rollup import _committed_task_counts

    p = _project(program, calendar, "Weights")
    _task(p, name="Real")
    before = _committed_task_counts([p.pk])
    _task(p, name="Epic", type=TaskType.EPIC)
    _task(p, name="Weekly", is_recurring=True)
    _task(p, name="Idea", status=TaskStatus.BACKLOG)
    assert before == {p.pk: 1}
    assert _committed_task_counts([p.pk]) == before


@pytest.mark.django_db
def test_milestone_health_critical_when_milestone_overdue(
    member: object, program: Program, calendar: Calendar
) -> None:
    p = _project(program, calendar, "A")
    _task(
        p,
        is_milestone=True,
        early_finish=TODAY - datetime.timedelta(days=3),
        status=TaskStatus.IN_PROGRESS,
    )
    _configure(program, [RollupKpi.MILESTONE_HEALTH.value], AggregationPolicy.WORST.value)
    data = _client(member).get(_url(program)).data
    assert data["kpis"]["milestone_health"]["value"] == "critical"


# ---------------------------------------------------------------------------
# Variance KPI — policy-governed
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_baseline_variance_worst_vs_average(
    member: object, program: Program, calendar: Calendar
) -> None:
    a = _project(program, calendar, "A")
    ta = _task(a, early_finish=TODAY + datetime.timedelta(days=10))
    _baseline(a, {ta: TODAY})  # +10 days drift
    b = _project(program, calendar, "B")
    tb = _task(b, early_finish=TODAY + datetime.timedelta(days=2))
    _baseline(b, {tb: TODAY})  # +2 days drift

    _configure(program, [RollupKpi.BASELINE_VARIANCE.value], AggregationPolicy.WORST.value)
    worst = _client(member).get(_url(program)).data["kpis"]["baseline_variance"]
    assert worst["value"] == 10.0
    assert worst["unit"] == "calendar_days"

    _configure(program, [RollupKpi.BASELINE_VARIANCE.value], AggregationPolicy.AVERAGE.value)
    avg = _client(member).get(_url(program)).data["kpis"]["baseline_variance"]
    assert avg["value"] == 6.0  # (10 + 2) / 2


@pytest.mark.django_db
def test_schedule_variance_from_completed_work(
    member: object, program: Program, calendar: Calendar
) -> None:
    p = _project(program, calendar, "A")
    # Two completed tasks, finished 4 and 6 days after baseline → mean +5.
    t1 = _task(p, status=TaskStatus.COMPLETE, actual_finish=TODAY + datetime.timedelta(days=4))
    t2 = _task(p, status=TaskStatus.COMPLETE, actual_finish=TODAY + datetime.timedelta(days=6))
    _baseline(p, {t1: TODAY, t2: TODAY})
    _configure(program, [RollupKpi.SCHEDULE_VARIANCE.value], AggregationPolicy.AVERAGE.value)
    data = _client(member).get(_url(program)).data
    assert data["kpis"]["schedule_variance"]["value"] == 5.0


@pytest.mark.django_db
def test_variance_kpis_ignore_has_cpm_dates_false_baseline(
    member: object, program: Program, calendar: Calendar
) -> None:
    """#4242: the same has_cpm_dates=True exclusion applies to the variance KPIs.

    baseline_variance and schedule_variance share the "compare against the
    active baseline" shape with the SPI path, and a has_cpm_dates=False
    baseline's mostly-null BaselineTask.finish is not a usable plan for either.
    A project whose only active baseline is has_cpm_dates=False must read as if
    it had no active baseline at all: value None (built-but-no-data), not a
    number computed from an incomplete snapshot.
    """
    p = _project(program, calendar, "A")
    t1 = _task(p, early_finish=TODAY + datetime.timedelta(days=10))
    t2 = _task(p, status=TaskStatus.COMPLETE, actual_finish=TODAY + datetime.timedelta(days=4))
    baseline = Baseline.objects.create(
        project=p, name="Pre-CPM", is_active=True, has_cpm_dates=False
    )
    # One row carries a real date (mostly-null, not entirely-null) — must still
    # be excluded, since has_cpm_dates governs the whole snapshot's reliability.
    BaselineTask.objects.create(
        baseline=baseline, task_id=t1.pk, task_name=t1.name, finish=TODAY, duration=1
    )
    BaselineTask.objects.create(
        baseline=baseline, task_id=t2.pk, task_name=t2.name, finish=TODAY, duration=1
    )

    _configure(
        program,
        [RollupKpi.BASELINE_VARIANCE.value, RollupKpi.SCHEDULE_VARIANCE.value],
        AggregationPolicy.AVERAGE.value,
    )
    data = _client(member).get(_url(program)).data
    assert data["kpis"]["baseline_variance"]["value"] is None
    assert data["kpis"]["schedule_variance"]["value"] is None


# ---------------------------------------------------------------------------
# weighted_by_budget fallback
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_weighted_by_budget_falls_back_to_average(
    member: object, program: Program, calendar: Calendar
) -> None:
    a = _project(program, calendar, "A")
    ta = _task(a, early_finish=TODAY + datetime.timedelta(days=10))
    _baseline(a, {ta: TODAY})
    b = _project(program, calendar, "B")
    tb = _task(b, early_finish=TODAY + datetime.timedelta(days=2))
    _baseline(b, {tb: TODAY})

    _configure(
        program, [RollupKpi.BASELINE_VARIANCE.value], AggregationPolicy.WEIGHTED_BY_BUDGET.value
    )
    data = _client(member).get(_url(program)).data
    # Policy can't be honored (no budget) → reported as-is but flagged, value
    # computed via the AVERAGE fallback.
    assert data["aggregation_policy"] == AggregationPolicy.WEIGHTED_BY_BUDGET.value
    assert data["policy_available"] is False
    # A program Member is below the cost floor (ADR-1324 §7), so the reason is the
    # non-revealing one — it would read the same if every project had a budget.
    assert data["policy_unavailable_reason"] == "cost_restricted"
    assert data["kpis"]["baseline_variance"]["value"] == 6.0  # average fallback


# ---------------------------------------------------------------------------
# Timezone boundary (#1930)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_schedule_health_day_boundary_follows_configured_timezone(
    program: Program, calendar: Calendar
) -> None:
    """The health-band day boundary follows Django's TIME_ZONE, not the OS clock.

    Regression for #1930: the rollup read ``datetime.date.today()`` (the
    container's OS-clock local date) instead of ``timezone.localdate()`` (the
    configured TIME_ZONE). At an instant that falls on different calendar days in
    two zones, the same data must classify differently — proving the boundary is
    anchored to the configured zone. Under the old code both invocations returned
    the identical OS date and this assertion would fail.
    """
    project = _project(program, calendar, "P1")
    # Due exactly on 2026-06-16; not started, no baseline → uses CPM early_finish.
    _task(project, early_finish=datetime.date(2026, 6, 16), status=TaskStatus.NOT_STARTED)

    # 23:30 on 2026-06-15 UTC is still the 15th in UTC but already the 16th at UTC+14.
    frozen_now = datetime.datetime(2026, 6, 15, 23, 30, tzinfo=datetime.UTC)

    with patch("django.utils.timezone.now", return_value=frozen_now):
        with override_settings(TIME_ZONE="UTC"):
            utc_health = compute_program_rollup(program)["program_health"]
        with override_settings(TIME_ZONE="Pacific/Kiritimati"):
            kiritimati_health = compute_program_rollup(program)["program_health"]

    # UTC today = 06-15: the task is not yet due → no due-by-today work → unknown.
    assert utc_health == "unknown"
    # UTC+14 today = 06-16: the task is due-and-incomplete → SPI 0 → critical.
    assert kiritimati_health == "critical"


# ---------------------------------------------------------------------------
# Risk register (#4246)
# ---------------------------------------------------------------------------


def _register_risk(project: Project, **kwargs: object) -> Risk:
    defaults: dict[str, object] = {"title": "R", "probability": 3, "impact": 3}
    defaults.update(kwargs)
    return Risk.objects.create(project=project, **defaults)


def _open_risks(program: Program, **kwargs: object) -> dict[str, object]:
    return compute_program_rollup(program, **kwargs)["kpis"]["open_risks"]


@pytest.mark.django_db
def test_open_risks_counts_unowned_and_overdue_across_projects(
    owner: object, program: Program, calendar: Calendar
) -> None:
    _configure(program, [RollupKpi.OPEN_RISKS.value], AggregationPolicy.WORST.value)
    a = _project(program, calendar, "A")
    b = _project(program, calendar, "B")
    past = TODAY - datetime.timedelta(days=10)
    future = TODAY + datetime.timedelta(days=10)
    # Overdue: mitigating with a past date.
    _register_risk(a, status=RiskStatus.MITIGATING, mitigation_due_date=past, owner=owner)
    # Not overdue: OPEN with a past date (the register badges MITIGATING only, ADR-0043),
    # and mitigating with a future date. Both unowned.
    _register_risk(a, status=RiskStatus.OPEN, mitigation_due_date=past)
    _register_risk(b, status=RiskStatus.MITIGATING, mitigation_due_date=future)
    # Excluded from every count.
    for status in (RiskStatus.RESOLVED, RiskStatus.ACCEPTED, RiskStatus.CLOSED):
        _register_risk(b, status=status, mitigation_due_date=past)
    _register_risk(b, is_deleted=True)

    assert _open_risks(program) == {
        "available": True,
        "value": 3,
        "unowned_count": 2,
        "overdue_count": 1,
    }


@pytest.mark.django_db
def test_open_risks_is_zero_with_no_projects(program: Program) -> None:
    _configure(program, [RollupKpi.OPEN_RISKS.value], AggregationPolicy.WORST.value)
    assert _open_risks(program) == {
        "available": True,
        "value": 0,
        "unowned_count": 0,
        "overdue_count": 0,
    }


@pytest.mark.django_db
def test_open_risks_skips_drafts_and_excluded_projects(
    program: Program, calendar: Calendar
) -> None:
    _configure(program, [RollupKpi.OPEN_RISKS.value], AggregationPolicy.WORST.value)
    counted = _project(program, calendar, "Counted")
    opted_out = _project(program, calendar, "Opted out")
    draft = _project(program, calendar, "Draft")
    Project.objects.filter(pk=draft.pk).update(lifecycle=ProjectLifecycle.DRAFT)
    for project in (counted, opted_out, draft):
        _register_risk(project)

    assert _open_risks(program)["value"] == 2
    assert _open_risks(program, exclude_project_ids=[opted_out.pk])["value"] == 1


@pytest.mark.django_db
def test_open_risks_is_the_same_aggregate_for_a_partial_member_and_serves_no_row(
    owner: object, member: object, program: Program, calendar: Calendar
) -> None:
    """A member of one project reads the whole program's count, and no risk content."""
    _configure(program, [RollupKpi.OPEN_RISKS.value], AggregationPolicy.WORST.value)
    mine = _project(program, calendar, "Mine")
    theirs = _project(program, calendar, "Theirs")
    ProjectMembership.objects.create(project=mine, user=member, role=Role.MEMBER)
    for project in (mine, theirs):
        ProjectMembership.objects.create(project=project, user=owner, role=Role.OWNER)
    _register_risk(mine)
    secret = _register_risk(
        theirs,
        title="SECRET-TITLE",
        description="SECRET-DESCRIPTION",
        status=RiskStatus.MITIGATING,
        mitigation_due_date=datetime.date(2001, 2, 3),
    )

    partial = _client(member).get(_url(program))
    full = _client(owner).get(_url(program))

    expected = {"available": True, "value": 2, "unowned_count": 2, "overdue_count": 1}
    assert partial.status_code == full.status_code == 200
    assert partial.data["kpis"]["open_risks"] == expected
    assert full.data["kpis"]["open_risks"] == expected
    body = partial.content.decode()
    for leak in ("SECRET-TITLE", "SECRET-DESCRIPTION", "2001-02-03", str(secret.pk)):
        assert leak not in body
