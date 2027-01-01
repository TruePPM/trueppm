"""The forecast a project is owed without anybody pressing Run (#5650, #5651)."""

from __future__ import annotations

from collections.abc import Iterator
from datetime import date, timedelta
from types import SimpleNamespace
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.core.cache import cache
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
from trueppm_api.apps.scheduling.models import MonteCarloRun
from trueppm_api.apps.scheduling.owed_forecast import (
    FIRST_FORECAST_WINDOW,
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


def test_a_re_anchored_sample_is_simulated_again(owner: Any) -> None:
    program = load_sample("atlas-platform-launch", owner=owner, create_users=True)
    projects = _forecastable(program)
    _run_program_schedule(str(program.pk))
    queue_owed_forecasts([p.pk for p in projects])
    program.refresh_from_db()
    program.sample_anchor_date -= timedelta(days=28)
    program.save(update_fields=["sample_anchor_date"])

    shift_sample_dates(program, actor=owner)

    # A kept curve would still hold the dates from before the shift.
    runs = MonteCarloRun.objects.filter(project__in=projects)
    assert not runs.filter(distribution__isnull=False).exists()
    assert queue_owed_forecasts([p.pk for p in projects]) == 3
