"""Time entry, resource assignment, decision and backlog webhooks (ADR-1687, #3462)."""

from __future__ import annotations

from collections.abc import Iterator
from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    BacklogItem,
    Calendar,
    Program,
    Project,
    ScopeChangeStatus,
    Sprint,
    SprintState,
    Task,
    TaskNote,
)
from trueppm_api.apps.projects.services import record_commitment_slip
from trueppm_api.apps.resources.models import ProjectResource, Resource
from trueppm_api.apps.resources.services import apply_task_owners
from trueppm_api.apps.timetracking import services as time_services
from trueppm_api.apps.webhooks.models import Webhook, WebhookDelivery

pytestmark = pytest.mark.django_db

PROJECT_EVENTS = [
    "time_entry.logged",
    "resource.assigned",
    "resource.unassigned",
    "decision.recorded",
]


@pytest.fixture(autouse=True)
def _no_broker() -> Iterator[None]:
    with patch("trueppm_api.apps.webhooks.tasks.deliver_webhook.delay"):
        yield


@pytest.fixture
def owner() -> Any:
    return get_user_model().objects.create_user(username="rk-owner", password="pw")


@pytest.fixture
def program(owner: Any) -> Program:
    p = Program.objects.create(name="Prog")
    ProgramMembership.objects.create(program=p, user=owner, role=Role.OWNER)
    return p


@pytest.fixture
def project(owner: Any, program: Program) -> Project:
    cal = Calendar.objects.create(name="Standard")
    p = Project.objects.create(name="P", start_date=date(2026, 3, 2), calendar=cal, program=program)
    ProjectMembership.objects.create(project=p, user=owner, role=Role.OWNER)
    return p


@pytest.fixture
def task(project: Project) -> Task:
    return Task.objects.create(project=project, name="T", duration=1)


@pytest.fixture
def client(owner: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=owner)
    return c


@pytest.fixture
def hook(project: Project, owner: Any) -> Webhook:
    return Webhook.objects.create(
        project=project,
        url="https://example.com/hook",
        secret="s" * 40,
        events=PROJECT_EVENTS,
        created_by=owner,
    )


@pytest.fixture
def program_hook(program: Program, owner: Any) -> Webhook:
    return Webhook.objects.create(
        program=program,
        url="https://example.com/program",
        secret="s" * 40,
        events=["backlog_item.status_changed"],
        created_by=owner,
    )


def _sent(event_type: str) -> list[dict[str, Any]]:
    rows = WebhookDelivery.objects.filter(event_type=event_type).order_by("sequence_number")
    return [{k: v for k, v in r.payload.items() if k != "_meta"} for r in rows]


def test_logged_time_and_stopped_timer_send_ids_only(
    hook: Webhook, client: APIClient, owner: Any, project: Project, task: Task
) -> None:
    res = client.post(
        f"/api/v1/tasks/{task.pk}/time-entries/",
        {"minutes": 45, "note": "secret note"},
        format="json",
    )
    assert res.status_code == 201, res.data
    time_services.start_timer(user=owner, task=task)
    stopped = time_services.stop_timer(user=owner)

    payloads = _sent("time_entry.logged")
    assert payloads == [
        {"id": str(res.data["id"]), "project": str(project.pk), "task": str(task.pk)},
        {"id": str(stopped.pk), "project": str(project.pk), "task": str(task.pk)},  # type: ignore[union-attr]
    ]


def test_non_project_time_sends_nothing(hook: Webhook, owner: Any) -> None:
    time_services.log_time(user=owner, task=None, minutes=10, category="admin")
    assert _sent("time_entry.logged") == []


def test_assignment_create_repoint_and_delete(
    hook: Webhook,
    client: APIClient,
    project: Project,
    task: Task,
    django_capture_on_commit_callbacks: Any,
) -> None:
    ana = Resource.objects.create(name="Ana")
    bo = Resource.objects.create(name="Bo")

    def ids(assignment: str, resource: Resource) -> dict[str, str]:
        return {
            "id": assignment,
            "project": str(project.pk),
            "task": str(task.pk),
            "resource": str(resource.pk),
        }

    with django_capture_on_commit_callbacks(execute=True):
        res = client.post(
            "/api/v1/task-resources/",
            {"task": str(task.pk), "resource": str(ana.pk), "units": "1.0"},
            format="json",
        )
    assert res.status_code == 201, res.data
    pk = str(res.data["id"])
    url = f"/api/v1/task-resources/{pk}/"
    with django_capture_on_commit_callbacks(execute=True):
        assert client.patch(url, {"units": "0.5"}, format="json").status_code == 200
    with django_capture_on_commit_callbacks(execute=True):
        assert client.patch(url, {"resource": str(bo.pk)}, format="json").status_code == 200
    with django_capture_on_commit_callbacks(execute=True):
        assert client.delete(url).status_code == 204

    assert _sent("resource.assigned") == [ids(pk, ana), ids(pk, bo)]
    assert _sent("resource.unassigned") == [ids(pk, ana), ids(pk, bo)]


def test_forced_roster_removal_sends_unassigned_per_live_assignment(
    hook: Webhook,
    client: APIClient,
    project: Project,
    task: Task,
    django_capture_on_commit_callbacks: Any,
) -> None:
    ana = Resource.objects.create(name="Ana")
    other = Task.objects.create(project=project, name="U", duration=1)
    rows = apply_task_owners(task, [{"resource": ana}], broadcast=False)
    rows += apply_task_owners(other, [{"resource": ana}], broadcast=False)
    roster = ProjectResource.objects.get(project=project, resource=ana)

    with django_capture_on_commit_callbacks(execute=True):
        res = client.delete(f"/api/v1/project-resources/{roster.pk}/?force=true")
    assert res.status_code == 200, res.data

    assert sorted(_sent("resource.unassigned"), key=lambda p: p["id"]) == sorted(
        (
            {
                "id": str(row.pk),
                "project": str(project.pk),
                "task": str(row.task_id),
                "resource": str(ana.pk),
            }
            for row in rows
        ),
        key=lambda p: p["id"],
    )


def test_a_reasoned_scope_decision_records_a_decision(
    hook: Webhook, owner: Any, project: Project, task: Task
) -> None:
    sprint = Sprint.objects.create(
        project=project,
        name="S1",
        start_date=date(2026, 3, 2),
        finish_date=date(2026, 3, 13),
        state=SprintState.ACTIVE,
    )
    record_commitment_slip(
        task=task,
        sprint=sprint,
        by=owner,
        proposed_start=None,
        proposed_finish=date(2026, 3, 20),
        proposed_duration=15,
        reason="vendor slipped",
        status=ScopeChangeStatus.ACCEPTED,
    )

    note = TaskNote.objects.get(task=task, decision=True)
    assert _sent("decision.recorded") == [
        {"id": str(note.pk), "project": str(project.pk), "task": str(task.pk)}
    ]


def test_inline_owners_send_assigned_once_per_new_row(
    hook: Webhook, task: Task, django_capture_on_commit_callbacks: Any
) -> None:
    ana = Resource.objects.create(name="Ana")
    for _ in range(2):
        with django_capture_on_commit_callbacks(execute=True):
            apply_task_owners(task, [{"resource": ana}], broadcast=False)
    assert [p["resource"] for p in _sent("resource.assigned")] == [str(ana.pk)]


def test_flagging_a_note_records_a_decision_without_its_body(
    hook: Webhook, client: APIClient, owner: Any, project: Project, task: Task
) -> None:
    note = TaskNote.objects.create(task=task, author=owner, body="confidential reasoning")
    url = f"/api/v1/projects/{project.pk}/tasks/{task.pk}/notes/{note.pk}/decision/"
    assert client.post(url).status_code == 200
    # Unflagging removes it from the log and announces nothing.
    assert client.post(url).status_code == 200

    assert _sent("decision.recorded") == [
        {"id": str(note.pk), "project": str(project.pk), "task": str(task.pk)}
    ]


def test_backlog_status_changes_reach_the_program_webhook(
    program_hook: Webhook,
    client: APIClient,
    owner: Any,
    program: Program,
    project: Project,
) -> None:
    item = BacklogItem.objects.create(program=program, title="Secret title", created_by=owner)
    url = f"/api/v1/programs/{program.pk}/backlog-items/{item.pk}/"
    assert client.patch(url, {"title": "Renamed"}, format="json").status_code == 200
    assert client.patch(url, {"status": "archived"}, format="json").status_code == 200
    assert client.patch(url, {"status": "proposed"}, format="json").status_code == 200
    pulled = client.post(f"{url}pull/", {"project_id": str(project.pk)}, format="json")
    assert pulled.status_code == 201, pulled.data
    Task.objects.get(pk=pulled.data["task"]["id"]).soft_delete()

    payloads = _sent("backlog_item.status_changed")
    assert [(p["previous_status"], p["status"]) for p in payloads] == [
        ("proposed", "archived"),
        ("archived", "proposed"),
        ("proposed", "pulled"),
        ("pulled", "proposed"),
    ]
    assert set(payloads[0]) == {"id", "program", "status", "previous_status"}


def test_backlog_event_needs_a_program_admin_registrant(
    program_hook: Webhook, client: APIClient, owner: Any, program: Program
) -> None:
    ProgramMembership.objects.filter(program=program, user=owner).update(role=Role.MEMBER)
    item = BacklogItem.objects.create(program=program, title="X", created_by=owner)
    from trueppm_api.apps.projects.backlog_services import announce_backlog_status

    announce_backlog_status(item, "archived")
    assert _sent("backlog_item.status_changed") == []


def test_project_webhook_cannot_subscribe_to_a_program_only_event(
    client: APIClient, project: Project, program: Program
) -> None:
    body = {"url": "https://example.com/h", "events": ["backlog_item.status_changed"]}
    refused = client.post(f"/api/v1/projects/{project.pk}/webhooks/", body, format="json")
    assert refused.status_code == 400, refused.data
    assert "events" in refused.data
    accepted = client.post(f"/api/v1/programs/{program.pk}/webhooks/", body, format="json")
    assert accepted.status_code == 201, accepted.data
