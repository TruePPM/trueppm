"""Every count that reads CPM output uses the CPM's own rollup set (#4277).

One chain is one "Leaf" plus one child the status-rollup phase test misreads: a drawer
subtask (the CPM rolls it into the leaf, so counting both double-counts) or an epic or
recurring row (the CPM never sees it, so the leaf is not a phase and must not be dropped).
Each site must count the leaf exactly once.
"""

from __future__ import annotations

import datetime
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.access.services import create_program
from trueppm_api.apps.projects.models import (
    Baseline,
    BaselineTask,
    Calendar,
    Methodology,
    Program,
    Project,
    Task,
    TaskStatus,
    TaskType,
)
from trueppm_api.apps.projects.program_rollup import (
    drift_counts_by_project,
    risk_counts_by_project,
    spi_counts_by_project,
    top_contributing_project,
)

pytestmark = pytest.mark.django_db

CHILDREN: dict[str, dict[str, Any]] = {
    "subtask-child": {"is_subtask": True},
    "epic-child": {"type": TaskType.EPIC},
    "recurring-child": {"is_recurring": True},
}


@pytest.fixture(params=list(CHILDREN))
def kind(request: pytest.FixtureRequest) -> str:
    return str(request.param)


@pytest.fixture
def user(db: object) -> Any:
    return get_user_model().objects.create_user(username="pm", password="pw")


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Standard")


@pytest.fixture
def project(calendar: Calendar, user: Any) -> Project:
    project = Project.objects.create(
        name="P", start_date=datetime.date(2026, 1, 1), calendar=calendar
    )
    ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)
    return project


def _chain(project: Project, kind: str) -> Task:
    """A late, critical, zero-float leaf with one child of ``kind``.

    A drawer subtask carries the same CPM output as the leaf it was rolled into; epic
    and recurring rows never reach the CPM, so they carry none.
    """
    yesterday = timezone.localdate() - datetime.timedelta(days=1)
    cpm: dict[str, Any] = {"early_finish": yesterday, "is_critical": True, "total_float": 0}
    leaf = Task.objects.create(project=project, name="Leaf", wbs_path="1", duration=5, **cpm)
    child = dict(CHILDREN[kind])
    if kind == "subtask-child":
        child.update(cpm)
    Task.objects.create(project=project, name="Child", wbs_path="1.1", duration=1, **child)
    return leaf


def _baseline_all(project: Project, finish: datetime.date) -> None:
    baseline = Baseline.objects.create(
        project=project, name="B1", is_active=True, has_cpm_dates=True
    )
    for task in Task.objects.filter(project=project, early_finish__isnull=False):
        BaselineTask.objects.create(
            baseline=baseline, task_id=task.pk, task_name=task.name, finish=finish, duration=1
        )


def _get(user: Any, path: str) -> Any:
    client = APIClient()
    client.force_authenticate(user=user)
    response = client.get(path)
    assert response.status_code == 200
    return response.json()


def test_overview_late_count_matches_the_drift_overdue_count(
    project: Project, user: Any, kind: str
) -> None:
    _chain(project, kind)
    overview = _get(user, f"/api/v1/projects/{project.pk}/overview/")
    drift = drift_counts_by_project([project.pk], timezone.localdate())
    assert overview["tasks_late_count"] == 1
    assert drift[project.pk] == (1, 1)


def test_risk_counts(project: Project, kind: str) -> None:
    _chain(project, kind)
    assert risk_counts_by_project([project.pk]) == {project.pk: (1, 1)}


def test_spi_planned_without_a_baseline(project: Project, kind: str) -> None:
    _chain(project, kind)
    assert spi_counts_by_project([project.pk], timezone.localdate()) == {project.pk: (1, 0)}


def test_spi_with_a_baseline(project: Project, kind: str) -> None:
    _chain(project, kind)
    today = timezone.localdate()
    _baseline_all(project, today)
    assert spi_counts_by_project([project.pk], today) == {project.pk: (1, 0)}

    # The same rows are in the numerator, so a finished chain reads 1 of 1.
    Task.objects.filter(project=project, early_finish__isnull=False).update(
        status=TaskStatus.COMPLETE, actual_finish=today
    )
    assert spi_counts_by_project([project.pk], today) == {project.pk: (1, 1)}


@pytest.mark.parametrize("item_type", ["critical_task_late", "baseline_drift"])
def test_attention_items_name_the_leaf_once(
    project: Project, user: Any, kind: str, item_type: str
) -> None:
    leaf = _chain(project, kind)
    _baseline_all(project, timezone.localdate() - datetime.timedelta(days=30))
    items = _get(user, f"/api/v1/projects/{project.pk}/attention/")["items"]
    assert [i["task_id"] for i in items if i["type"] == item_type] == [str(leaf.pk)]


def test_float_counts_band_reads_the_leaf_not_the_child(
    project: Project, user: Any, kind: str
) -> None:
    """The deprecated band is count-presence only, so the two directions need different rows."""
    leaf = _chain(project, kind)
    if kind == "subtask-child":
        # Only the subtask still reads critical: it must not drive the band.
        Task.objects.filter(pk=leaf.pk).update(is_critical=False, total_float=20)
        expected = "on_track"
    else:
        expected = "critical"
    url = f"/api/v1/projects/{project.pk}/status-summary/?health_basis=float_counts"
    assert _get(user, url)["health_band"] == expected


@pytest.mark.parametrize(
    ("child", "chain_name", "expected"),
    [
        # Counted once each, the two projects tie at 1 and the name decides. Counting
        # the subtask too would put "ZZZ" (2) first; dropping the leaf would put "AAA"
        # (0) behind "MMM".
        ("subtask-child", "ZZZ", "MMM"),
        ("epic-child", "AAA", "AAA"),
        ("recurring-child", "AAA", "AAA"),
    ],
)
def test_top_contributing_project_tie_break(
    calendar: Calendar, user: Any, child: str, chain_name: str, expected: str
) -> None:
    program: Program = create_program(
        name="Prog", description="", methodology=Methodology.HYBRID, created_by=user
    )
    today = timezone.localdate()

    def critical_project(name: str) -> Project:
        # One baselined, unfinished row → SPI 0 → both projects in the same band.
        project = Project.objects.create(
            name=name, start_date=datetime.date(2026, 1, 1), calendar=calendar, program=program
        )
        due = Task.objects.create(project=project, name="Due", duration=1, early_finish=today)
        _baseline_all(project, due.early_finish)
        return project

    _chain(critical_project(chain_name), child)
    Task.objects.create(
        project=critical_project("MMM"), name="Only", wbs_path="1", duration=1, is_critical=True
    )

    for row in Project.objects.filter(program=program):
        ProjectMembership.objects.create(project=row, user=user, role=Role.VIEWER)
    worst = top_contributing_project(program, user)
    assert worst is not None
    assert worst["name"] == expected
