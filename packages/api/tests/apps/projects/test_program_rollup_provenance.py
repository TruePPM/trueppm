"""Metric provenance for the program rollup (ADR-1314 amendment, #4779).

``GET /programs/{id}/rollup/`` owns the program-level figures. These tests pin:

- every payload carries ``as_of`` and a ``definitions`` map (``program_health``
  always, each KPI only while enabled), with the sentences from
  ``METRIC_DEFINITIONS``;
- ``program_health`` stays the SPI ``schedule_health`` rollup (ADR-0088), NOT a
  rollup of the project health band, which reads critical for any project with
  open work on its critical path;
- a configured figure that cannot be computed keeps its value (null / unknown)
  and carries a rule-119 ``reason``;
- ``p80_completion`` is the latest project P80 from the same latest result
  ``monte-carlo/latest/`` serves, dated by its oldest input;
- the read stays gated by program membership and its query count does not grow
  with the number of projects.
"""

from __future__ import annotations

import datetime
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.db import connection
from django.db.models import F
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.access.services import create_program
from trueppm_api.apps.projects.metric_provenance import METRIC_DEFINITIONS
from trueppm_api.apps.projects.models import (
    AggregationPolicy,
    Baseline,
    BaselineTask,
    Calendar,
    Health,
    Methodology,
    Program,
    Project,
    RollupKpi,
    Task,
    TaskStatus,
)
from trueppm_api.apps.projects.program_rollup import (
    ROLLUP_DEFINITION_KEY,
    compute_program_rollup,
    top_contributing_project,
)
from trueppm_api.apps.scheduling.forecast_staleness import MC_ENGINE_EPOCH
from trueppm_api.apps.scheduling.models import MonteCarloRun
from trueppm_api.apps.scheduling.views import mc_latest_cache_key

User = get_user_model()

TODAY = datetime.date.today()
ALL_KPIS = [k.value for k in RollupKpi]


@pytest.fixture(autouse=True)
def _clear_cache() -> Any:
    cache.clear()
    yield
    cache.clear()


@pytest.fixture
def owner(db: object) -> Any:
    return User.objects.create_user(username="owner", password="pw")


@pytest.fixture
def member(db: object) -> Any:
    return User.objects.create_user(username="member", password="pw")


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Standard")


@pytest.fixture
def program(owner: Any, member: Any) -> Program:
    program = create_program(
        name="Phase 2", description="", methodology=Methodology.HYBRID, created_by=owner
    )
    ProgramMembership.objects.create(program=program, user=member, role=Role.MEMBER)
    return program


def _client(user: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _get(user: Any, program: Program) -> dict[str, Any]:
    resp = _client(user).get(f"/api/v1/programs/{program.pk}/rollup/")
    assert resp.status_code == 200
    data: dict[str, Any] = resp.data
    return data


def _configure(program: Program, kpis: list[str], policy: str = "worst") -> None:
    program.rollup_enabled_kpis = kpis
    program.rollup_aggregation_policy = policy
    program.save(update_fields=["rollup_enabled_kpis", "rollup_aggregation_policy"])


def _project(program: Program, calendar: Calendar, name: str, **kwargs: Any) -> Project:
    return Project.objects.create(
        name=name,
        start_date=datetime.date(2026, 1, 1),
        calendar=calendar,
        program=program,
        **kwargs,
    )


def _critical(project: Project) -> Task:
    return Task.objects.create(project=project, name="crit", duration=1, is_critical=True)


def _run(project: Project, p80: datetime.date | None, taken_at: datetime.datetime) -> None:
    run = MonteCarloRun.objects.create(project=project, n_simulations=100, p80=p80)
    MonteCarloRun.objects.filter(pk=run.pk).update(taken_at=taken_at)


# ---------------------------------------------------------------------------
# as_of + definitions
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_carries_as_of_and_a_definition_per_figure(member: Any, program: Program) -> None:
    _configure(program, [RollupKpi.CRITICAL_TASKS.value, RollupKpi.P80_COMPLETION.value])
    before = timezone.now()
    data = _get(member, program)
    as_of = datetime.datetime.fromisoformat(str(data["as_of"]))
    assert before <= as_of <= timezone.now()
    # program_health always; each KPI only while enabled; the sentences verbatim.
    assert data["definitions"] == {
        "program_health": METRIC_DEFINITIONS["program_health"],
        "critical_tasks": METRIC_DEFINITIONS["rollup.critical_tasks"],
        "p80_completion": METRIC_DEFINITIONS["rollup.p80_completion"],
        # The lead figure's P50/P95 range is always served beside it (#2408).
        "p50_completion": METRIC_DEFINITIONS["rollup.p50_completion"],
        "p95_completion": METRIC_DEFINITIONS["rollup.p95_completion"],
        # The overview's rows are always served, so their definition always is.
        "projects": METRIC_DEFINITIONS["rollup.project_row"],
        # So are the supporting tiles' counts.
        "projects_on_track": METRIC_DEFINITIONS["rollup.projects_on_track"],
        "open_risk_count": METRIC_DEFINITIONS["rollup.open_risk_count"],
        "cross_project_link_count": METRIC_DEFINITIONS["rollup.cross_project_link_count"],
        # And the no-KPI computed facts (#4855).
        "critical_project": METRIC_DEFINITIONS["rollup.critical_project"],
        "next_milestone": METRIC_DEFINITIONS["rollup.next_milestone"],
    }


@pytest.mark.django_db
def test_every_kpi_has_a_definition(member: Any, program: Program) -> None:
    _configure(program, ALL_KPIS)
    defs = _get(member, program)["definitions"]
    tiles = {
        "projects_on_track",
        "open_risk_count",
        "cross_project_link_count",
        "critical_project",
        "next_milestone",
    }
    range_ = ("p50_completion", "p95_completion")  # the lead figure's range (#2408)
    assert set(defs) == {"program_health", "projects", *tiles, *range_, *ALL_KPIS}
    assert all(defs[k] == METRIC_DEFINITIONS[ROLLUP_DEFINITION_KEY[k]] for k in ALL_KPIS)


# ---------------------------------------------------------------------------
# program_health — the SPI schedule-health rollup (ADR-0088), not project bands
# ---------------------------------------------------------------------------


def _late_on_spi(project: Project) -> None:
    """A baselined task due today and not complete: SPI 0 → critical schedule health."""
    t = Task.objects.create(project=project, name="due", duration=1, early_finish=TODAY)
    b = Baseline.objects.create(project=project, name="B", is_active=True, has_cpm_dates=True)
    BaselineTask.objects.create(baseline=b, task_id=t.pk, task_name="due", finish=TODAY, duration=1)


@pytest.mark.django_db
def test_program_health_is_the_schedule_health_rollup(
    member: Any, program: Program, calendar: Calendar
) -> None:
    _late_on_spi(_project(program, calendar, "Late on SPI"))
    _configure(program, [RollupKpi.SCHEDULE_HEALTH.value])
    data = _get(member, program)
    assert data["kpis"]["schedule_health"]["value"] == "critical"
    assert data["program_health"] == "critical"
    assert data["program_health_reason"] is None


@pytest.mark.django_db
def test_program_health_is_not_derived_from_project_health_bands(
    owner: Any, member: Any, program: Program, calendar: Calendar
) -> None:
    """A project with open work on its critical path but healthy SPI is not Critical.

    On real CPM data the longest path always holds an open critical leaf, so the
    project health band reads critical for nearly every project with open work.
    Rolling that band up would turn nearly every program Critical (the 0.5 decision
    to keep the SPI basis). The setup is the realistic one: all work due by today is
    complete (SPI 1.0) while the remaining critical-path work is still ahead.
    """
    p = _project(program, calendar, "On schedule")
    ProjectMembership.objects.create(project=p, user=owner, role=Role.OWNER)
    Task.objects.create(
        project=p,
        name="done",
        duration=1,
        early_finish=TODAY - datetime.timedelta(days=3),
        status=TaskStatus.COMPLETE,
        actual_finish=TODAY - datetime.timedelta(days=3),
    )
    Task.objects.create(
        project=p,
        name="ahead",
        duration=5,
        early_finish=TODAY + datetime.timedelta(days=10),
        is_critical=True,
    )
    project_band = (
        _client(owner).get(f"/api/v1/projects/{p.pk}/status-summary/").data["health_band"]
    )
    assert project_band == "critical"  # the project band DOES read critical ...
    data = _get(member, program)
    assert data["program_health"] == "on_track"  # ... the program band does not follow it


@pytest.mark.django_db
def test_program_health_ignores_a_filed_project_or_program_report(
    member: Any, program: Program, calendar: Calendar
) -> None:
    """Neither a project's nor the program's filed Health feeds the rollup (as before #4779)."""
    _project(program, calendar, "Reported", health=Health.CRITICAL)
    program.health = Health.CRITICAL
    program.save(update_fields=["health"])
    data = _get(member, program)
    assert data["program_health"] == "unknown"
    assert data["program_health_reason"] == "no_planned_work"
    assert "program_health_source" not in data


@pytest.mark.django_db
@pytest.mark.parametrize(
    ("policy", "expected"),
    [(AggregationPolicy.WORST.value, "critical"), (AggregationPolicy.AVERAGE.value, "at_risk")],
)
def test_program_health_follows_the_policy(
    member: Any, program: Program, calendar: Calendar, policy: str, expected: str
) -> None:
    _late_on_spi(_project(program, calendar, "A"))  # critical, ordinal 0
    ok = _project(program, calendar, "B")  # on track, ordinal 2
    Task.objects.create(
        project=ok,
        name="done",
        duration=1,
        early_finish=TODAY,
        status=TaskStatus.COMPLETE,
        actual_finish=TODAY,
    )
    _configure(program, [], policy)
    assert _get(member, program)["program_health"] == expected


@pytest.mark.django_db
def test_empty_program_health_is_unknown_with_a_reason(member: Any, program: Program) -> None:
    data = _get(member, program)
    assert data["program_health"] == "unknown"
    assert data["program_health_reason"] == "no_projects"


@pytest.mark.django_db
def test_top_contributing_project_ranks_by_schedule_health(
    member: Any, program: Program, calendar: Calendar
) -> None:
    _project(program, calendar, "Fine")
    late = _project(program, calendar, "Late")
    _late_on_spi(late)
    for row in Project.objects.filter(program=program):
        ProjectMembership.objects.create(project=row, user=member, role=Role.VIEWER)
    worst = top_contributing_project(program, member)
    assert worst is not None
    assert (worst["name"], worst["health"]) == ("Late", "critical")


# ---------------------------------------------------------------------------
# Rule 119 — not computable is a value plus a reason, never an omission
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_not_computable_kpis_carry_a_reason(
    member: Any, program: Program, calendar: Calendar
) -> None:
    p = _project(program, calendar, "Bare")
    # A future task with no planned-by-today work, no milestone, no baseline.
    Task.objects.create(
        project=p, name="later", duration=1, early_finish=TODAY + datetime.timedelta(days=30)
    )
    _configure(
        program,
        [
            RollupKpi.SCHEDULE_HEALTH.value,
            RollupKpi.MILESTONE_HEALTH.value,
            RollupKpi.BASELINE_VARIANCE.value,
            RollupKpi.SCHEDULE_VARIANCE.value,
            RollupKpi.P80_COMPLETION.value,
        ],
    )
    kpis = _get(member, program)["kpis"]
    assert kpis["schedule_health"] == {
        "available": True,
        "value": "unknown",
        "reason": "no_planned_work",
    }
    assert kpis["milestone_health"]["reason"] == "no_milestones"
    assert (kpis["baseline_variance"]["value"], kpis["baseline_variance"]["reason"]) == (
        None,
        "no_baseline",
    )
    assert kpis["schedule_variance"]["reason"] == "no_baseline"
    assert (kpis["p80_completion"]["value"], kpis["p80_completion"]["reason"]) == (
        None,
        "no_forecast",
    )
    assert kpis["p80_completion"]["projects_without_forecast"] == 1


@pytest.mark.django_db
def test_schedule_variance_with_a_baseline_but_nothing_done(
    member: Any, program: Program, calendar: Calendar
) -> None:
    p = _project(program, calendar, "Baselined")
    t = Task.objects.create(project=p, name="open", duration=1, early_finish=TODAY)
    b = Baseline.objects.create(project=p, name="B", is_active=True, has_cpm_dates=True)
    BaselineTask.objects.create(
        baseline=b, task_id=t.pk, task_name="open", finish=TODAY, duration=1
    )
    _configure(program, [RollupKpi.SCHEDULE_VARIANCE.value])
    entry = _get(member, program)["kpis"]["schedule_variance"]
    assert (entry["value"], entry["reason"]) == (None, "no_completed_work")


@pytest.mark.django_db
def test_a_computable_kpi_carries_no_reason(
    member: Any, program: Program, calendar: Calendar
) -> None:
    _critical(_project(program, calendar, "A"))
    _configure(program, [RollupKpi.CRITICAL_TASKS.value])
    assert _get(member, program)["kpis"]["critical_tasks"] == {"available": True, "value": 1}


# ---------------------------------------------------------------------------
# p80_completion
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_p80_completion_is_the_latest_project_p80_dated_by_its_oldest_input(
    member: Any, program: Program, calendar: Calendar
) -> None:
    a = _project(program, calendar, "A")
    b = _project(program, calendar, "B")
    _project(program, calendar, "No forecast")
    old_run = timezone.now() - datetime.timedelta(days=3)
    new_run = timezone.now() - datetime.timedelta(hours=1)
    # A's older run is superseded by its newer one; only the newest counts.
    _run(a, datetime.date(2027, 9, 1), old_run - datetime.timedelta(days=1))
    _run(a, datetime.date(2027, 3, 1), new_run)
    _run(b, datetime.date(2027, 5, 1), old_run)
    _configure(program, [RollupKpi.P80_COMPLETION.value])

    entry = _get(member, program)["kpis"]["p80_completion"]
    assert entry["available"] is True
    assert entry["unit"] == "date"
    assert entry["value"] == "2027-05-01"
    assert entry["driver_project_id"] == str(b.pk)
    assert datetime.datetime.fromisoformat(str(entry["as_of"])) == old_run
    assert entry["projects_without_forecast"] == 1
    assert "reason" not in entry


@pytest.mark.django_db
def test_p80_completion_reads_the_cache_first_like_monte_carlo_latest(
    member: Any, program: Program, calendar: Calendar
) -> None:
    """A Member-triggered run refreshes only the cache (#1502); the rollup sees it."""
    a = _project(program, calendar, "A")
    _run(a, datetime.date(2027, 1, 1), timezone.now() - datetime.timedelta(days=2))
    run_at = timezone.now()
    cache.set(
        mc_latest_cache_key(a.pk),
        {"p80": "2027-02-15", "last_run_at": run_at.isoformat()},
        timeout=60,
    )
    _configure(program, [RollupKpi.P80_COMPLETION.value])
    entry = _get(member, program)["kpis"]["p80_completion"]
    assert entry["value"] == "2027-02-15"
    assert datetime.datetime.fromisoformat(str(entry["as_of"])) == run_at


@pytest.mark.django_db
def test_p80_completion_counts_stale_forecasts_and_keeps_them_in_the_value(
    member: Any, program: Program, calendar: Calendar
) -> None:
    """#2408: a figure mixing today's run with a six-week-old one says so (#3140 rule)."""
    fresh = _project(program, calendar, "Fresh")
    aged = _project(program, calendar, "Aged")
    changed = _project(program, calendar, "Changed")
    unplaced = _project(program, calendar, "Version-less")
    now = timezone.now()
    for project, p80, taken_at in (
        (fresh, datetime.date(2027, 3, 1), now),
        (aged, datetime.date(2027, 9, 1), now - datetime.timedelta(days=42)),
        (changed, datetime.date(2027, 4, 1), now),
    ):
        project.refresh_from_db()
        run = MonteCarloRun.objects.create(
            project=project,
            n_simulations=100,
            p80=p80,
            plan_version=project.last_sync_version,
        )
        MonteCarloRun.objects.filter(pk=run.pk).update(taken_at=taken_at)
    # The plan moved after Changed's run was taken.
    Project.objects.filter(pk=changed.pk).update(last_sync_version=F("last_sync_version") + 1)
    # A run recorded before plan versions existed, and recent: unplaceable, not stale.
    _run(unplaced, datetime.date(2027, 2, 1), now)
    _configure(program, [RollupKpi.P80_COMPLETION.value])

    entry = _get(member, program)["kpis"]["p80_completion"]
    # The aged forecast still sets the date: dropping it would move the figure silently.
    assert entry["value"] == "2027-09-01"
    assert entry["driver_project_id"] == str(aged.pk)
    assert entry["projects_with_stale_forecast"] == 2
    assert entry["projects_with_stale_forecast_ids"] == sorted([str(aged.pk), str(changed.pk)])
    assert entry["projects_without_forecast"] == 0


@pytest.mark.django_db
def test_p80_completion_reads_staleness_inputs_from_the_cache_entry(
    member: Any, program: Program, calendar: Calendar
) -> None:
    """A Member-triggered run exists only in the cache (#1502); its plan version does too."""
    a = _project(program, calendar, "A")
    a.refresh_from_db()
    cache.set(
        mc_latest_cache_key(a.pk),
        {
            "p80": "2027-02-15",
            "last_run_at": timezone.now().isoformat(),
            "plan_version": a.last_sync_version - 1,
        },
        timeout=60,
    )
    _configure(program, [RollupKpi.P80_COMPLETION.value])
    entry = _get(member, program)["kpis"]["p80_completion"]
    assert entry["projects_with_stale_forecast_ids"] == [str(a.pk)]


@pytest.mark.django_db
@pytest.mark.parametrize("source", ["persisted", "cache"])
def test_p80_completion_counts_a_superseded_engine_run_as_stale(
    member: Any, program: Program, calendar: Calendar, source: str
) -> None:
    """#5064: the plan has not moved, but the run predates a forecast correctness fix."""
    a = _project(program, calendar, "A")
    a.refresh_from_db()
    inputs = {"plan_version": a.last_sync_version, "engine_epoch": MC_ENGINE_EPOCH - 1}
    if source == "persisted":
        MonteCarloRun.objects.create(
            project=a, n_simulations=100, p80=datetime.date(2027, 3, 1), **inputs
        )
    else:
        cache.set(
            mc_latest_cache_key(a.pk),
            {"p80": "2027-03-01", "last_run_at": timezone.now().isoformat(), **inputs},
            timeout=60,
        )
    _configure(program, [RollupKpi.P80_COMPLETION.value])
    entry = _get(member, program)["kpis"]["p80_completion"]
    assert entry["projects_with_stale_forecast_ids"] == [str(a.pk)]


@pytest.mark.django_db
def test_p80_completion_ignores_a_malformed_cached_plan_version(
    member: Any, program: Program, calendar: Calendar
) -> None:
    """``True`` is an int to Python; the payload parser reads it as unknown, as
    ``monte-carlo/latest/`` does, so the two pages cannot disagree about it."""
    a = _project(program, calendar, "A")
    cache.set(
        mc_latest_cache_key(a.pk),
        {"p80": "2027-02-15", "last_run_at": timezone.now().isoformat(), "plan_version": True},
        timeout=60,
    )
    _configure(program, [RollupKpi.P80_COMPLETION.value])
    entry = _get(member, program)["kpis"]["p80_completion"]
    assert entry["value"] == "2027-02-15"
    assert entry["projects_with_stale_forecast_ids"] == []


@pytest.mark.django_db
def test_p80_completion_counts_a_recalc_after_the_run_as_stale(
    member: Any, program: Program, calendar: Calendar
) -> None:
    """The plan version matches, but the CPM output moved after the run (#3140)."""
    a = _project(program, calendar, "A")
    a.refresh_from_db()
    taken_at = timezone.now() - datetime.timedelta(hours=2)
    run = MonteCarloRun.objects.create(
        project=a,
        n_simulations=100,
        p80=datetime.date(2027, 3, 1),
        plan_version=a.last_sync_version,
    )
    MonteCarloRun.objects.filter(pk=run.pk).update(taken_at=taken_at)
    Project.objects.filter(pk=a.pk).update(recalculated_at=taken_at + datetime.timedelta(hours=1))
    _configure(program, [RollupKpi.P80_COMPLETION.value])
    entry = _get(member, program)["kpis"]["p80_completion"]
    assert entry["projects_with_stale_forecast_ids"] == [str(a.pk)]


@pytest.mark.django_db
def test_p80_completion_carries_the_p50_p95_range_with_drivers_per_percentile(
    member: Any, program: Program, calendar: Calendar
) -> None:
    """#2408: each percentile is the latest of its own, with its own driver and gaps."""
    a = _project(program, calendar, "A")
    b = _project(program, calendar, "B")
    no_p95 = _project(program, calendar, "No P95")
    none = _project(program, calendar, "No forecast")
    for project, p50, p80, p95 in (
        # A has the latest P50 and P80; B's wide tail gives it the latest P95.
        (a, datetime.date(2027, 4, 1), datetime.date(2027, 5, 1), datetime.date(2027, 6, 1)),
        (b, datetime.date(2027, 2, 1), datetime.date(2027, 4, 1), datetime.date(2027, 8, 1)),
        # A persisted run with no P95 counts toward P50/P80 and is named for P95.
        (no_p95, datetime.date(2027, 1, 1), datetime.date(2027, 2, 1), None),
    ):
        MonteCarloRun.objects.create(project=project, n_simulations=100, p50=p50, p80=p80, p95=p95)
    _configure(program, [RollupKpi.P80_COMPLETION.value])

    entry = _get(member, program)["kpis"]["p80_completion"]
    pct = entry["percentiles"]
    assert (pct["p50"]["value"], pct["p50"]["driver_project_id"]) == ("2027-04-01", str(a.pk))
    assert (pct["p80"]["value"], pct["p80"]["driver_project_id"]) == (
        entry["value"],
        entry["driver_project_id"],
    )
    assert (pct["p95"]["value"], pct["p95"]["driver_project_id"]) == ("2027-08-01", str(b.pk))
    assert pct["p50"]["projects_without_ids"] == [str(none.pk)]
    assert pct["p80"]["projects_without_ids"] == entry["projects_without_forecast_ids"]
    assert pct["p95"]["projects_without"] == 2
    assert pct["p95"]["projects_without_ids"] == sorted([str(no_p95.pk), str(none.pk)])
    # The lead figure on the overview carries the same range.
    assert _get(member, program)["forecast"]["percentiles"] == pct


@pytest.mark.django_db
def test_p95_from_a_cache_entry_without_the_key_is_named_not_invented(
    member: Any, program: Program, calendar: Calendar
) -> None:
    """An entry lacking p95 leaves the project out of the P95; no older run fills it."""
    a = _project(program, calendar, "A")
    _run(a, datetime.date(2027, 1, 1), timezone.now() - datetime.timedelta(days=2))
    MonteCarloRun.objects.filter(project=a).update(p95=datetime.date(2027, 12, 1))
    cache.set(
        mc_latest_cache_key(a.pk),
        {"p50": "2027-02-01", "p80": "2027-02-15", "last_run_at": timezone.now().isoformat()},
        timeout=60,
    )
    _configure(program, [RollupKpi.P80_COMPLETION.value])
    pct = _get(member, program)["kpis"]["p80_completion"]["percentiles"]
    assert pct["p50"]["value"] == "2027-02-01"
    assert pct["p95"] == {
        "value": None,
        "driver_project_id": None,
        "projects_without": 1,
        "projects_without_ids": [str(a.pk)],
    }


@pytest.mark.django_db
def test_p80_completion_with_no_forecast_counts_no_stale_ones(
    member: Any, program: Program, calendar: Calendar
) -> None:
    _project(program, calendar, "A")
    _configure(program, [RollupKpi.P80_COMPLETION.value])
    entry = _get(member, program)["kpis"]["p80_completion"]
    assert (entry["projects_with_stale_forecast"], entry["projects_with_stale_forecast_ids"]) == (
        0,
        [],
    )


@pytest.mark.django_db
def test_p80_completion_ignores_a_policy(member: Any, program: Program, calendar: Calendar) -> None:
    a = _project(program, calendar, "A")
    b = _project(program, calendar, "B")
    _run(a, datetime.date(2027, 1, 1), timezone.now())
    _run(b, datetime.date(2027, 12, 1), timezone.now())
    _configure(program, [RollupKpi.P80_COMPLETION.value], AggregationPolicy.AVERAGE.value)
    assert _get(member, program)["kpis"]["p80_completion"]["value"] == "2027-12-01"


@pytest.mark.django_db
def test_p80_completion_skips_a_draft_project(
    member: Any, program: Program, calendar: Calendar
) -> None:
    from trueppm_api.apps.projects.models import ProjectLifecycle

    draft = _project(program, calendar, "Draft", lifecycle=ProjectLifecycle.DRAFT)
    _run(draft, datetime.date(2030, 1, 1), timezone.now())
    _configure(program, [RollupKpi.P80_COMPLETION.value])
    entry = _get(member, program)["kpis"]["p80_completion"]
    assert entry["value"] is None
    assert entry["reason"] == "no_projects"


# ---------------------------------------------------------------------------
# Permissions + query budget
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_program_member_without_project_membership_reads_the_rollup(
    member: Any, program: Program, calendar: Calendar
) -> None:
    """Program membership is the gate (ADR-0088), as for every other rollup KPI."""
    a = _project(program, calendar, "A")
    _run(a, datetime.date(2027, 1, 1), timezone.now())
    _configure(program, [RollupKpi.P80_COMPLETION.value])
    assert not ProjectMembership.objects.filter(user=member).exists()
    assert _get(member, program)["kpis"]["p80_completion"]["value"] == "2027-01-01"


@pytest.mark.django_db
def test_project_member_who_is_not_a_program_member_is_refused(
    program: Program, calendar: Calendar
) -> None:
    outsider = User.objects.create_user(username="outsider", password="pw")
    a = _project(program, calendar, "A")
    ProjectMembership.objects.create(project=a, user=outsider, role=Role.OWNER)
    resp = _client(outsider).get(f"/api/v1/programs/{program.pk}/rollup/")
    assert resp.status_code == 404


@pytest.mark.django_db
def test_query_count_does_not_grow_with_projects(program: Program, calendar: Calendar) -> None:
    _configure(program, ALL_KPIS)

    def count() -> int:
        with CaptureQueriesContext(connection) as ctx:
            compute_program_rollup(program)
        return len(ctx.captured_queries)

    for i in range(2):
        p = _project(program, calendar, f"P{i}")
        _critical(p)
        _run(p, datetime.date(2027, 1, 1 + i), timezone.now())
    two = count()
    for i in range(2, 6):
        p = _project(program, calendar, f"P{i}")
        _critical(p)
        _run(p, datetime.date(2027, 1, 1 + i), timezone.now())
    assert count() == two


# ---------------------------------------------------------------------------
# Overview summary tiles (#4799)
# ---------------------------------------------------------------------------


def _on_track(project: Project) -> None:
    """Two tasks due by today and complete against an active baseline: SPI 1.0."""
    from trueppm_api.apps.projects.models import Baseline, BaselineTask

    b = Baseline.objects.create(project=project, name="B", is_active=True, has_cpm_dates=True)
    for i in range(2):
        t = Task.objects.create(
            project=project,
            name=f"done{i}",
            duration=1,
            early_finish=TODAY,
            status=TaskStatus.COMPLETE,
            actual_finish=TODAY,
        )
        BaselineTask.objects.create(
            baseline=b, task_id=t.pk, task_name=t.name, finish=TODAY, duration=1
        )


@pytest.fixture
def two_member_projects(member: Any, program: Program, calendar: Calendar) -> tuple[Any, Any]:
    a = _project(program, calendar, "A")
    b = _project(program, calendar, "B")
    for p in (a, b):
        ProjectMembership.objects.create(project=p, user=member, role=Role.MEMBER)
    return a, b


@pytest.mark.django_db
def test_summary_counts_risks_and_only_cross_project_accepted_links(
    member: Any, program: Program, calendar: Calendar, two_member_projects: tuple[Any, Any]
) -> None:
    from trueppm_api.apps.projects.models import Dependency, Risk, RiskStatus

    a, b = two_member_projects
    other = Project.objects.create(
        name="Elsewhere", start_date=datetime.date(2026, 1, 1), calendar=calendar
    )
    ta = Task.objects.create(project=a, name="a1", duration=1)
    ta2 = Task.objects.create(project=a, name="a2", duration=1)
    tb = Task.objects.create(project=b, name="b1", duration=1)
    to = Task.objects.create(project=other, name="o1", duration=1)
    Dependency.objects.create(predecessor=ta, successor=tb)  # counts
    Dependency.objects.create(predecessor=ta, successor=ta2)  # same project
    Dependency.objects.create(predecessor=ta2, successor=to)  # leaves the program
    Dependency.objects.create(predecessor=tb, successor=ta2, pending_acceptance=True)  # inert
    Dependency.objects.create(
        predecessor=tb, successor=ta, is_deleted=True
    )  # soft-deleted: not a link
    _on_track(b)
    Risk.objects.create(project=a, title="r", probability=2, impact=2, status=RiskStatus.OPEN)
    Risk.objects.create(project=b, title="r", probability=2, impact=2, status=RiskStatus.CLOSED)
    Risk.objects.create(project=b, title="r", probability=2, impact=2, status=RiskStatus.MITIGATING)
    Risk.objects.create(
        project=a, title="gone", probability=2, impact=2, status=RiskStatus.OPEN, is_deleted=True
    )

    summary = _get(member, program)["summary"]

    assert summary["cross_project_link_count"] == 1
    assert summary["open_risk_count"] == 2  # OPEN + MITIGATING; CLOSED and soft-deleted drop
    assert summary["projects_on_track"] == 1
    assert summary["projects_in_scope_count"] == 2


@pytest.mark.django_db
def test_cross_project_links_are_counted_per_edge(
    member: Any, program: Program, two_member_projects: tuple[Any, Any]
) -> None:
    from trueppm_api.apps.projects.models import Dependency

    a, b = two_member_projects
    ta = Task.objects.create(project=a, name="a1", duration=1)
    tb = Task.objects.create(project=b, name="b1", duration=1)
    Dependency.objects.create(predecessor=ta, successor=tb)
    Dependency.objects.create(predecessor=tb, successor=ta)  # A→B and B→A: two edges

    assert _get(member, program)["summary"]["cross_project_link_count"] == 2


@pytest.mark.django_db
def test_summary_counts_only_projects_the_caller_can_open(
    member: Any, program: Program, calendar: Calendar, two_member_projects: tuple[Any, Any]
) -> None:
    """A redacted project's band, risks and links cannot be recovered by subtraction."""
    from trueppm_api.apps.projects.models import Dependency, Risk, RiskStatus

    a, _b = two_member_projects
    hidden = _project(program, calendar, "Hidden")  # the caller holds no membership on it
    _on_track(hidden)
    Risk.objects.create(project=hidden, title="r", probability=2, impact=2, status=RiskStatus.OPEN)
    Dependency.objects.create(
        predecessor=Task.objects.create(project=a, name="a1", duration=1),
        successor=Task.objects.create(project=hidden, name="h1", duration=1),
    )

    data = _get(member, program)

    assert data["project_count"] == 3  # the program's own figure still spans every project
    assert data["summary"] == {
        "projects_in_scope_count": 2,
        "projects_on_track": 0,
        "open_risk_count": 0,
        "cross_project_link_count": 0,
    }


@pytest.mark.django_db
def test_summary_of_a_caller_with_no_project_membership_is_zeros(
    member: Any, program: Program, calendar: Calendar
) -> None:
    _on_track(_project(program, calendar, "Hidden"))
    assert _get(member, program)["summary"] == {
        "projects_in_scope_count": 0,
        "projects_on_track": 0,
        "open_risk_count": 0,
        "cross_project_link_count": 0,
    }


@pytest.mark.django_db
def test_summary_of_an_empty_program_is_zeros(member: Any, program: Program) -> None:
    assert _get(member, program)["summary"] == {
        "projects_in_scope_count": 0,
        "projects_on_track": 0,
        "open_risk_count": 0,
        "cross_project_link_count": 0,
    }


def test_budget_gap_names_the_projects_without_a_budget(
    owner: Any, program: Program, calendar: Calendar
) -> None:
    _configure(program, [RollupKpi.BUDGET_UTILIZATION.value])
    ProjectMembership.objects.create(
        project=(unbudgeted := _project(program, calendar, "No budget")),
        user=owner,
        role=Role.ADMIN,
    )

    entry = _get(owner, program)["kpis"]["budget_utilization"]

    assert entry["reason"] == "no_budget"
    assert entry["projects_without_budget_ids"] == [str(unbudgeted.pk)]
