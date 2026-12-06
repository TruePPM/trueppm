"""``?is_cpm_rollup`` task-list filter (#5225) and ``is_phase`` on My Work rows (#5162)."""

from __future__ import annotations

from datetime import date

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Project, Task, TaskType

User = get_user_model()


@pytest.fixture
def alice(db: object) -> object:
    return User.objects.create_user(username="alice", password="pw")


@pytest.fixture
def project(alice: object) -> Project:
    proj = Project.objects.create(
        name="P", start_date=date(2026, 4, 1), calendar=Calendar.objects.create(name="Std")
    )
    ProjectMembership.objects.create(project=proj, user=alice, role=Role.MEMBER)
    return proj


def _client(user: object) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


@pytest.mark.django_db
def test_is_cpm_rollup_false_keeps_a_task_whose_only_children_are_epics(
    alice: object, project: Project
) -> None:
    """The CPM schedules a task with only epic children as a leaf; ``is_phase`` does not."""
    Task.objects.create(project=project, name="Real phase", wbs_path="1", duration=5)
    Task.objects.create(project=project, name="Real child", wbs_path="1.1", duration=5)
    Task.objects.create(project=project, name="Epic parent", wbs_path="2", duration=5)
    Task.objects.create(
        project=project, name="Epic child", wbs_path="2.1", duration=5, type=TaskType.EPIC
    )
    base = f"/api/v1/tasks/?project={project.pk}"

    by_phase = _client(alice).get(f"{base}&is_phase=false")
    by_cpm = _client(alice).get(f"{base}&is_cpm_rollup=false")
    rollups = _client(alice).get(f"{base}&is_cpm_rollup=true")

    assert "Epic parent" not in {t["name"] for t in by_phase.data["results"]}
    assert {t["name"] for t in by_cpm.data["results"]} == {
        "Real child",
        "Epic parent",
        "Epic child",
    }
    assert by_cpm.data["count"] == 3
    assert {t["name"] for t in rollups.data["results"]} == {"Real phase"}


@pytest.mark.django_db
def test_is_cpm_rollup_ignores_drawer_subtasks(alice: object, project: Project) -> None:
    Task.objects.create(project=project, name="Leaf", wbs_path="1", duration=5)
    Task.objects.create(project=project, name="Sub", wbs_path="1.1", duration=1, is_subtask=True)

    r = _client(alice).get(f"/api/v1/tasks/?project={project.pk}&is_cpm_rollup=true")

    assert r.status_code == 200
    assert r.data["results"] == []


@pytest.mark.django_db
def test_me_work_rows_carry_is_phase(alice: object, project: Project) -> None:
    Task.objects.create(project=project, name="Phase row", wbs_path="1", duration=5, assignee=alice)
    Task.objects.create(
        project=project, name="Leaf row", wbs_path="1.1", duration=5, assignee=alice
    )

    r = _client(alice).get("/api/v1/me/work/")

    assert r.status_code == 200
    flags = {t["name"]: t["is_phase"] for t in r.data["results"]}
    assert flags == {"Phase row": True, "Leaf row": False}


@pytest.mark.django_db
def test_is_cpm_rollup_false_also_keeps_a_task_whose_only_children_are_recurring(
    alice: object, project: Project
) -> None:
    Task.objects.create(project=project, name="Recurring parent", wbs_path="1", duration=5)
    Task.objects.create(
        project=project, name="Recurring child", wbs_path="1.1", duration=5, is_recurring=True
    )

    r = _client(alice).get(f"/api/v1/tasks/?project={project.pk}&is_cpm_rollup=false")

    assert "Recurring parent" in {t["name"] for t in r.data["results"]}


@pytest.mark.django_db
def test_mcp_critical_query_count_equals_status_summary_critical_count(
    alice: object, project: Project
) -> None:
    """#5225 acceptance: the MCP call's filter set counts what status-summary counts.

    The engine never leaves a completed task critical, so the stored flag is False for it
    and the MCP call needs no status filter. (Between marking a task complete and the
    next recalculation the stored flag can still be True; status-summary excludes
    COMPLETE and the MCP list call cannot, so the two may differ for that window only.)
    """
    crit = {"is_critical": True}
    Task.objects.create(project=project, name="Leaf", wbs_path="1", duration=5, **crit)
    Task.objects.create(project=project, name="Epic parent", wbs_path="2", duration=5, **crit)
    Task.objects.create(
        project=project, name="Epic child", wbs_path="2.1", duration=5, type=TaskType.EPIC
    )
    Task.objects.create(project=project, name="Drawer parent", wbs_path="3", duration=5)
    Task.objects.create(
        project=project, name="Drawer sub", wbs_path="3.1", duration=1, is_subtask=True, **crit
    )
    Task.objects.create(project=project, name="Phase", wbs_path="4", duration=5, **crit)
    Task.objects.create(project=project, name="Phase child", wbs_path="4.1", duration=5, **crit)
    Task.objects.create(project=project, name="Done", wbs_path="5", duration=5, status="COMPLETE")
    c = _client(alice)

    listed = c.get(
        f"/api/v1/tasks/?project={project.pk}&is_critical=true&is_cpm_rollup=false&is_subtask=false"
    )
    summary = c.get(f"/api/v1/projects/{project.pk}/status-summary/")

    assert listed.status_code == 200 and summary.status_code == 200
    assert listed.data["count"] == summary.json()["critical_count"]
    assert {t["name"] for t in listed.data["results"]} == {"Leaf", "Epic parent", "Phase child"}
