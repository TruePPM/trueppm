"""The forecast a project is owed without anybody pressing Run (#5650, #5651)."""

from __future__ import annotations

from collections.abc import Iterator
from datetime import date, timedelta
from types import SimpleNamespace
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.db.models import F
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.bundled_templates import BUNDLED_TEMPLATES
from trueppm_api.apps.projects.models import (
    Calendar,
    Project,
    ProjectTemplate,
    Task,
    TemplateApplication,
    TemplateApplicationStatus,
)
from trueppm_api.apps.projects.seed.reanchor import shift_sample_dates
from trueppm_api.apps.projects.seed.samples import load_sample
from trueppm_api.apps.projects.template_tasks import apply_template
from trueppm_api.apps.scheduling import views as scheduling_views
from trueppm_api.apps.scheduling.models import MonteCarloRun, ProjectForecastSnapshot
from trueppm_api.apps.scheduling.owed_forecast import (
    FIRST_FORECAST_WINDOW,
    RETRY_AFTER_TRANSIENT_FAILURE,
    TRANSIENT_FAILURES,
    queue_owed_forecasts,
)
from trueppm_api.apps.scheduling.tasks import (
    _run_program_schedule,
    execute_monte_carlo_task_run,
    recalculate_program_schedule,
    recalculate_schedule,
)
from trueppm_api.apps.taskruns.models import TaskRun, TaskRunStatus

pytestmark = pytest.mark.django_db

User = get_user_model()


@pytest.fixture(autouse=True)
def _run_in_place(monkeypatch: pytest.MonkeyPatch) -> Iterator[None]:
    """Run a queued simulation where it is queued, as the worker would a moment later."""

    def _inline(*, task_run_id: str, project_id: str, **kwargs: Any) -> None:
        task = SimpleNamespace(request=SimpleNamespace(id="inline"), name="inline")
        execute_monte_carlo_task_run(task, task_run_id, project_id, **kwargs)

    monkeypatch.setattr(scheduling_views, "_enqueue_monte_carlo_on_commit", _inline)
    yield


@pytest.fixture
def owner() -> Any:
    return User.objects.create_user(username="owed-pm", password="pw")


def _node(ref: str, path: str, *, ranged: bool) -> dict[str, Any]:
    node: dict[str, Any] = {"ref": ref, "name": ref, "wbs_path": path, "duration": 5}
    if ranged:
        node |= {"optimistic_duration": 4, "most_likely_duration": 5, "pessimistic_duration": 12}
    return node


def _apply(
    owner: Any,
    *,
    ranged: bool = True,
    role: int = Role.OWNER,
    structure: dict[str, Any] | None = None,
) -> TemplateApplication:
    project = Project.objects.create(
        name="From a template",
        start_date=date.today() + timedelta(days=7),
        calendar=Calendar.objects.create(name="Std"),
    )
    ProjectMembership.objects.create(project=project, user=owner, role=role)
    template = ProjectTemplate.objects.create(
        name="Shape",
        structure=structure
        or {
            "version": 1,
            "tasks": [_node("a", "1", ranged=ranged), _node("b", "2", ranged=ranged)],
            "dependencies": [
                {"predecessor": "a", "successor": "b", "dep_type": "FS", "lag": 0},
            ],
        },
    )
    application = TemplateApplication.objects.create(
        template=template, project=project, applied_by=owner
    )
    apply_template.apply(args=[str(application.pk)])
    application.refresh_from_db()
    assert application.status == TemplateApplicationStatus.SUCCESS
    return application


def _recalculate(project: Project) -> None:
    recalculate_schedule.apply(args=[str(project.pk)])


def test_a_project_from_a_template_gets_its_first_forecast(owner: Any) -> None:
    application = _apply(owner)
    assert application.result_summary["first_forecast"] is True
    assert not MonteCarloRun.objects.filter(project=application.project).exists()

    _recalculate(application.project)

    run = MonteCarloRun.objects.get(project=application.project)
    assert run.triggered_by == owner
    assert run.cpm_finish is not None and run.p80 is not None
    assert run.cpm_finish < run.p80
    client = APIClient()
    client.force_authenticate(owner)
    latest = client.get(f"/api/v1/projects/{application.project_id}/monte-carlo/latest/")
    assert latest.status_code == 200
    assert latest.data["confidence_curve"]
    # Measured against the dates just saved, so it does not open as out of date.
    assert latest.data["forecast_staleness"] == "current"

    # Settled once: a later recalculation does not simulate again.
    _recalculate(application.project)
    assert MonteCarloRun.objects.filter(project=application.project).count() == 1


@pytest.mark.parametrize(
    "build", [b for _, _, b in BUNDLED_TEMPLATES], ids=[n for n, _, _ in BUNDLED_TEMPLATES]
)
def test_each_bundled_template_writes_its_rows_and_gets_a_forecast(owner: Any, build: Any) -> None:
    structure = build()
    application = _apply(owner, structure=structure)
    project = application.project
    rows = Task.objects.filter(project=project, is_deleted=False)
    assert rows.count() == len(structure["tasks"]) > 0
    assert application.result_summary["first_forecast"] is True

    _recalculate(project)

    assert MonteCarloRun.objects.get(project=project).p80 is not None


@pytest.mark.parametrize("case", ["no ranges", "below scheduler"])
def test_no_forecast_is_promised_that_cannot_be_kept(owner: Any, case: str) -> None:
    application = (
        _apply(owner, ranged=False) if case == "no ranges" else _apply(owner, role=Role.MEMBER)
    )
    assert "first_forecast" not in application.result_summary
    _recalculate(application.project)
    assert not TaskRun.objects.filter(
        project=application.project, task_name=scheduling_views.MC_TASK_NAME
    ).exists()


@pytest.mark.parametrize("blocker", ["window passed", "undone", "in flight", "refused", "archived"])
def test_what_stops_an_owed_forecast(owner: Any, blocker: str) -> None:
    application = _apply(owner)
    project = application.project
    if blocker == "window passed":
        application.completed_at = timezone.now() - FIRST_FORECAST_WINDOW - timedelta(minutes=1)
        application.save(update_fields=["completed_at"])
    elif blocker == "undone":
        application.status = TemplateApplicationStatus.UNDONE
        application.save(update_fields=["status"])
    elif blocker == "archived":
        Project.objects.filter(pk=project.pk).update(is_archived=True)
    else:
        TaskRun.objects.create(
            task_name=scheduling_views.MC_TASK_NAME,
            project=project,
            status=TaskRunStatus.PENDING if blocker == "in flight" else TaskRunStatus.FAILED,
        )
    assert queue_owed_forecasts([project.pk]) == 0


def test_a_failure_to_queue_never_reaches_the_recalculation(
    owner: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    application = _apply(owner)

    def _boom(**_kwargs: Any) -> None:
        raise RuntimeError("no")

    monkeypatch.setattr(scheduling_views, "_enqueue_monte_carlo_on_commit", _boom)
    assert queue_owed_forecasts([application.project_id]) == 0


def _forecastable(program: Any) -> list[Project]:
    return list(Project.objects.filter(program=program, monte_carlo_runs__isnull=False).distinct())


def test_a_loaded_sample_ends_with_a_simulated_forecast(owner: Any) -> None:
    program = load_sample("atlas-platform-launch", owner=owner, create_users=True)
    projects = _forecastable(program)
    assert len(projects) == 3
    history = {p.pk: MonteCarloRun.objects.filter(project=p).count() for p in projects}

    _run_program_schedule(str(program.pk))
    assert queue_owed_forecasts([p.pk for p in projects]) == 3

    client = APIClient()
    client.force_authenticate(owner)
    for project in projects:
        cache.clear()  # the stored row, not only the day-long cache entry
        data = client.get(f"/api/v1/projects/{project.pk}/monte-carlo/latest/").data
        assert data["confidence_curve"], project.name
        assert data["cpm_finish"] <= data["p80"], project.name
        # The authored trend stays; the real run is added to the end of it.
        assert MonteCarloRun.objects.filter(project=project).count() == history[project.pk] + 1
    assert queue_owed_forecasts([p.pk for p in projects]) == 0


def test_the_program_recalculation_queues_what_its_samples_are_owed(owner: Any) -> None:
    program = load_sample("atlas-platform-launch", owner=owner, create_users=True)
    projects = _forecastable(program)
    history = {p.pk: MonteCarloRun.objects.filter(project=p).count() for p in projects}

    recalculate_program_schedule.apply(args=[str(program.pk)])

    for project in projects:
        assert MonteCarloRun.objects.filter(project=project).count() == history[project.pk] + 1


# 28 days is a whole number of weeks. 4 to 6 round up to one, so the run taken on the day
# the sample was loaded would land up to three days from now.
@pytest.mark.parametrize("age", [4, 5, 6, 28])
def test_a_re_anchored_sample_is_simulated_again_and_only_once(owner: Any, age: int) -> None:
    program = load_sample("atlas-platform-launch", owner=owner, create_users=True)
    projects = _forecastable(program)
    _run_program_schedule(str(program.pk))
    queue_owed_forecasts([p.pk for p in projects])
    # Age the sample: the anchor, and the runs and snapshots the load left behind.
    aged = timedelta(days=age)
    program.refresh_from_db()
    program.sample_anchor_date -= aged
    program.save(update_fields=["sample_anchor_date"])
    runs = MonteCarloRun.objects.filter(project__in=projects)
    snapshots = ProjectForecastSnapshot.objects.filter(project__in=projects)
    runs.update(taken_at=F("taken_at") - aged)
    snapshots.update(captured_at=F("captured_at") - aged)

    shift_sample_dates(program, actor=owner)

    # Nothing may sort ahead of what is written from here on.
    assert not runs.filter(taken_at__gt=timezone.now()).exists()
    assert not snapshots.filter(captured_at__gt=timezone.now()).exists()
    # A kept curve would still hold the dates from before the shift.
    assert not runs.filter(distribution__isnull=False).exists()
    before = runs.count()
    recalculate_program_schedule.apply(args=[str(program.pk)])
    assert runs.count() == before + len(projects)

    assert queue_owed_forecasts([p.pk for p in projects]) == 0
    client = APIClient()
    client.force_authenticate(owner)
    for project in projects:
        cache.delete(scheduling_views.mc_latest_cache_key(str(project.pk)))
        latest = client.get(f"/api/v1/projects/{project.pk}/monte-carlo/latest/").data
        assert latest["from_history"] is True
        assert latest["confidence_curve"], project.name


def test_a_synthesized_run_dated_ahead_of_now_does_not_queue_without_end(owner: Any) -> None:
    """A sample shifted before the cap existed can already hold such a row."""
    program = load_sample("atlas-platform-launch", owner=owner, create_users=True)
    project = _forecastable(program)[0]
    _run_program_schedule(str(program.pk))
    newest = MonteCarloRun.objects.filter(project=project).order_by("-taken_at").first()
    assert newest is not None
    MonteCarloRun.objects.filter(pk=newest.pk).update(taken_at=timezone.now() + timedelta(days=2))

    assert queue_owed_forecasts([project.pk]) == 1
    assert queue_owed_forecasts([project.pk]) == 0


def _failed_run(project: Project, error: str, *, ago: timedelta) -> None:
    run = TaskRun.objects.create(
        task_name=scheduling_views.MC_TASK_NAME,
        project=project,
        status=TaskRunStatus.FAILED,
        completed_at=timezone.now() - ago,
        result_summary={"error": error, "status_code": 503},
    )
    # An abandoned run is found out some minutes after it began.
    TaskRun.objects.filter(pk=run.pk).update(
        created_at=timezone.now() - ago - timedelta(minutes=10)
    )


@pytest.mark.parametrize("error", sorted(TRANSIENT_FAILURES))
def test_a_busy_or_broken_server_does_not_cost_the_first_forecast(owner: Any, error: str) -> None:
    project = _apply(owner).project
    _failed_run(project, error, ago=timedelta(minutes=1))
    assert queue_owed_forecasts([project.pk]) == 0

    TaskRun.objects.filter(project=project, task_name=scheduling_views.MC_TASK_NAME).update(
        completed_at=timezone.now() - RETRY_AFTER_TRANSIENT_FAILURE - timedelta(seconds=1)
    )
    assert FIRST_FORECAST_WINDOW > RETRY_AFTER_TRANSIENT_FAILURE
    assert queue_owed_forecasts([project.pk]) == 1


def test_a_refused_project_is_not_tried_again_the_same_day(owner: Any) -> None:
    project = _apply(owner).project
    _failed_run(project, "simulation_cell_cap_exceeded", ago=timedelta(minutes=30))
    # A transient failure beside it does not reopen the way.
    _failed_run(project, "simulation_busy", ago=timedelta(minutes=20))
    assert queue_owed_forecasts([project.pk]) == 0
