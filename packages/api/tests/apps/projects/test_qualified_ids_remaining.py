"""Qualified task references on the payloads that name a task outside TaskSerializer (#5383)."""

from __future__ import annotations

import datetime
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    BacklogItem,
    Calendar,
    ChangesetEntry,
    Dependency,
    ForecastSnapshot,
    Program,
    Project,
    Risk,
    Sprint,
    SprintScopeChange,
    Task,
    format_qualified_task_ref,
)
from trueppm_api.apps.projects.program_rollup import next_program_milestone
from trueppm_api.apps.projects.serializers import CarryOverWarningSerializer
from trueppm_api.apps.projects.services import _carry_warnings
from trueppm_api.apps.resources.models import Resource, TaskResource
from trueppm_api.apps.scheduling.views import _qualify_run_sensitivity

User = get_user_model()


@pytest.fixture
def project(db: object) -> Project:
    return Project.objects.create(
        name="Ares",
        code="ARES",
        start_date="2026-01-05",
        calendar=Calendar.objects.create(name="Standard"),
    )


@pytest.fixture
def client(project: Project) -> APIClient:
    user = User.objects.create_user(username="qid_admin", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.ADMIN)
    api = APIClient()
    api.force_authenticate(user=user)
    return api


def _task(project: Project, name: str, wbs: str, **extra: Any) -> Task:
    return Task.objects.create(project=project, name=name, wbs_path=wbs, **extra)


@pytest.mark.django_db
def test_blocking_task_detail_carries_the_qualified_id(client: APIClient, project: Project) -> None:
    blocker = _task(project, "Blocker", "1")
    task = _task(project, "Waiting", "2", blocking_task=blocker)

    detail = client.get(f"/api/v1/tasks/{task.pk}/").json()["blocking_task_detail"]

    assert detail["qualified_id"] == format_qualified_task_ref(blocker)
    assert detail["qualified_id"].startswith("ARES-T-")


@pytest.mark.django_db
def test_phases_carry_the_qualified_id(client: APIClient, project: Project) -> None:
    phase = _task(project, "Phase", "1")

    rows = client.get(f"/api/v1/projects/{project.pk}/phases/").json()

    assert [r["qualified_id"] for r in rows] == [format_qualified_task_ref(phase)]


@pytest.mark.django_db
def test_resource_allocation_task_carries_the_qualified_id(
    client: APIClient, project: Project
) -> None:
    day = datetime.date(2026, 1, 5)
    task = _task(project, "Assigned", "1", early_start=day, early_finish=day)
    TaskResource.objects.create(task=task, resource=Resource.objects.create(name="Sam"), units=1)

    body = client.get(
        f"/api/v1/projects/{project.pk}/resource-allocation/",
        {"start": "2026-01-01", "end": "2026-01-31"},
    ).json()

    assert body["resources"][0]["tasks"][0]["qualified_id"] == format_qualified_task_ref(task)


@pytest.mark.django_db
def test_sprint_scope_change_event_carries_the_qualified_id(
    client: APIClient, project: Project
) -> None:
    sprint = Sprint.objects.create(
        project=project, name="S1", start_date="2026-01-05", finish_date="2026-01-16"
    )
    task = _task(project, "Injected", "1", sprint=sprint)
    SprintScopeChange.objects.create(sprint=sprint, task=task)

    events = client.get(f"/api/v1/sprints/{sprint.pk}/scope-changes/").json()["events"]

    assert events[0]["task_qualified_id"] == format_qualified_task_ref(task)


@pytest.mark.django_db
def test_changeset_entry_lists_qualified_ids_in_task_id_order(
    client: APIClient, project: Project
) -> None:
    task = _task(project, "Moved", "1")
    gone = "00000000-0000-4000-8000-000000000000"
    ChangesetEntry.objects.create(
        project=project,
        kind="duration",
        surface="api",
        task_ids=[str(task.pk), gone],
        task_names=["Moved", "Gone"],
    )

    entry = client.get(f"/api/v1/projects/{project.pk}/changeset/").json()["entries"][0]

    assert entry["task_qualified_ids"] == [format_qualified_task_ref(task), ""]


@pytest.mark.django_db
def test_expanded_run_sensitivity_is_qualified_without_mutating_the_stored_row(
    project: Project,
) -> None:
    task = _task(project, "Driver", "1")
    stored = {"sensitivity": [{"task_id": str(task.pk), "index": 0.9}]}
    runs: list[dict[str, Any]] = [{"distribution": stored}, {"distribution": None}]

    _qualify_run_sensitivity(project, runs)

    assert runs[0]["distribution"]["sensitivity"][0]["qualified_id"] == (
        format_qualified_task_ref(task)
    )
    assert "qualified_id" not in stored["sensitivity"][0]
    assert runs[1]["distribution"] is None


def _other_project(name: str, code: str, program: Program | None = None) -> Project:
    return Project.objects.create(
        name=name,
        code=code,
        program=program,
        start_date="2026-01-05",
        calendar=Calendar.objects.create(name=f"cal-{code}"),
    )


def _sprint_on(project: Project, milestone: Task) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name="S1",
        start_date="2026-01-05",
        finish_date="2026-01-16",
        target_milestone=milestone,
    )


@pytest.mark.django_db
def test_risk_lists_qualified_ids_in_task_order(client: APIClient, project: Project) -> None:
    tasks = [_task(project, "A", "1"), _task(project, "B", "2")]
    risk = Risk.objects.create(project=project, title="R", probability=2, impact=2)
    risk.tasks.set(tasks)

    row = client.get(f"/api/v1/projects/{project.pk}/risks/").json()["results"][0]

    by_id = {str(t.pk): format_qualified_task_ref(t) for t in tasks}
    assert row["task_qualified_ids"] == [by_id[i] for i in row["tasks"]]


@pytest.mark.django_db
@pytest.mark.parametrize("member_of_other", [True, False])
def test_sprint_milestone_names_a_foreign_predecessor_only_to_its_readers(
    client: APIClient, project: Project, member_of_other: bool
) -> None:
    other = _other_project("Zeus", "ZEUS")
    if member_of_other:
        ProjectMembership.objects.create(
            project=other, user=User.objects.get(username="qid_admin"), role=Role.VIEWER
        )
    milestone = _task(project, "Gate", "1", is_milestone=True, duration=0)
    local = _task(project, "Local", "2")
    foreign = _task(other, "Foreign", "1")
    Dependency.objects.create(predecessor=local, successor=milestone)
    Dependency.objects.create(predecessor=foreign, successor=milestone)
    sprint = _sprint_on(project, milestone)

    listed = client.get(f"/api/v1/projects/{project.pk}/sprints/").json()["results"][0]
    detail = client.get(f"/api/v1/sprints/{sprint.pk}/").json()

    for body in (listed, detail):
        card = body["target_milestone_detail"]
        assert card["qualified_id"] == format_qualified_task_ref(milestone)
        refs = dict(zip(card["predecessor_ids"], card["predecessor_qualified_ids"], strict=True))
        assert refs[str(local.pk)] == format_qualified_task_ref(local)
        expected = format_qualified_task_ref(foreign) if member_of_other else None
        assert refs[str(foreign.pk)] == expected
        assert ("ZEUS" in str(card)) is member_of_other


@pytest.mark.django_db
def test_backlog_pulled_task_ref_is_withheld_from_non_readers_without_per_row_queries(
    django_assert_max_num_queries: Any,
) -> None:
    program = Program.objects.create(name="Olympus", code="OLY")
    mine = _other_project("Mine", "MINE", program)
    theirs = _other_project("Theirs", "THRS", program)
    user = User.objects.create_user(username="qid_pm", password="pw")
    ProgramMembership.objects.create(program=program, user=user, role=Role.ADMIN)
    ProjectMembership.objects.create(project=mine, user=user, role=Role.ADMIN)
    pulled = _task(mine, "Pulled here", "1")
    hidden = _task(theirs, "Pulled there", "1")
    for title, task in (("a", pulled), ("b", hidden), ("c", None)):
        BacklogItem.objects.create(program=program, title=title, pulled_task=task)
    api = APIClient()
    api.force_authenticate(user=user)
    url = f"/api/v1/programs/{program.pk}/backlog-items/"

    with django_assert_max_num_queries(12):
        body = api.get(url).json()

    refs = {r["title"]: r["pulled_task_qualified_id"] for r in body["results"]}
    assert refs == {"a": format_qualified_task_ref(pulled), "b": None, "c": None}
    assert "THRS" not in str(body)


@pytest.mark.django_db
def test_overview_next_milestone_carries_the_qualified_id(
    client: APIClient, project: Project
) -> None:
    milestone = _task(
        project, "Gate", "1", is_milestone=True, duration=0, early_finish="2999-01-05"
    )

    body = client.get(f"/api/v1/projects/{project.pk}/overview/").json()

    assert body["next_milestone"]["qualified_id"] == format_qualified_task_ref(milestone)


@pytest.mark.django_db
def test_program_next_milestone_carries_the_qualified_id(project: Project) -> None:
    milestone = _task(
        project, "Gate", "1", is_milestone=True, duration=0, early_finish="2999-01-05"
    )

    payload = next_program_milestone([project.pk])

    assert payload is not None
    assert payload["qualified_id"] == format_qualified_task_ref(milestone)


@pytest.mark.django_db
def test_forecast_milestone_carries_the_qualified_id(client: APIClient, project: Project) -> None:
    milestone = _task(project, "Gate", "1", is_milestone=True, duration=0)
    _sprint_on(project, milestone)
    ForecastSnapshot.objects.create(
        project=project, milestone=milestone, basis="cpm", confidence="low"
    )

    body = client.get(f"/api/v1/projects/{project.pk}/forecast/").json()

    assert body["milestones"][0]["milestone_qualified_id"] == format_qualified_task_ref(milestone)


@pytest.mark.django_db
def test_utilization_day_lists_qualified_ids_in_task_order(
    client: APIClient, project: Project
) -> None:
    day = datetime.date(2026, 1, 5)
    task = _task(project, "Assigned", "1", early_start=day, early_finish=day)
    TaskResource.objects.create(task=task, resource=Resource.objects.create(name="Sam"), units=1)

    body = client.get(
        f"/api/v1/projects/{project.pk}/utilization/",
        {"start": "2026-01-01", "end": "2026-01-31"},
    ).json()

    cell = body["resources"][0]["days"]["2026-01-05"]
    assert cell["tasks"] == [str(task.pk)]
    assert cell["task_qualified_ids"] == [format_qualified_task_ref(task)]


@pytest.mark.django_db
def test_carry_over_warning_row_carries_the_qualified_id(project: Project) -> None:
    task = _task(project, "Carried", "1")

    rows = _carry_warnings(task, ["outside_window"], None)

    assert rows[0]["task_qualified_id"] == format_qualified_task_ref(task)
    assert (
        CarryOverWarningSerializer(rows[0]).data["task_qualified_id"]
        == (rows[0]["task_qualified_id"])
    )


@pytest.mark.django_db
def test_backlog_pull_response_carries_the_pulled_task_ref() -> None:
    program = Program.objects.create(name="Olympus", code="OLY")
    target = _other_project("Mine", "MINE", program)
    user = User.objects.create_user(username="qid_puller", password="pw")
    ProgramMembership.objects.create(program=program, user=user, role=Role.ADMIN)
    ProjectMembership.objects.create(project=target, user=user, role=Role.ADMIN)
    item = BacklogItem.objects.create(program=program, title="Pull me")
    api = APIClient()
    api.force_authenticate(user=user)

    response = api.post(
        f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/pull/",
        {"project_id": str(target.pk)},
        format="json",
    )

    assert response.status_code == 201, response.json()
    task = Task.objects.get(pk=response.json()["task"]["id"])
    assert response.json()["backlog_item"]["pulled_task_qualified_id"] == (
        format_qualified_task_ref(task)
    )


@pytest.mark.django_db
def test_burndown_names_a_readable_foreign_predecessor(client: APIClient, project: Project) -> None:
    other = _other_project("Zeus", "ZEUS")
    ProjectMembership.objects.create(
        project=other, user=User.objects.get(username="qid_admin"), role=Role.VIEWER
    )
    milestone = _task(project, "Gate", "1", is_milestone=True, duration=0)
    foreign = _task(other, "Foreign", "1")
    Dependency.objects.create(predecessor=foreign, successor=milestone)
    sprint = _sprint_on(project, milestone)

    body = client.get(f"/api/v1/sprints/{sprint.pk}/burndown/").json()

    card = body["sprint"]["target_milestone_detail"]
    assert card["predecessor_qualified_ids"] == [format_qualified_task_ref(foreign)]
