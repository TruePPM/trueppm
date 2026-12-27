"""Rows hanging off a deleted task are not served, and return on restore (#5570).

A task's soft delete leaves comments, notes, reactions and skill requirements live
(so a restore brings them back), so every reader has to check the task's tombstone.
"""

from __future__ import annotations

from collections.abc import Iterator
from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.notifications.models import Mention, Notification
from trueppm_api.apps.notifications.tasks import _render_email
from trueppm_api.apps.projects.models import (
    Calendar,
    CommentReaction,
    Project,
    Task,
    TaskComment,
    TaskNote,
)
from trueppm_api.apps.resources.models import Resource, Skill, TaskSkillRequirement

User = get_user_model()


@pytest.fixture(autouse=True)
def _mute_broadcasts() -> Iterator[None]:
    with patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"):
        yield


@pytest.fixture
def user(db: object) -> Any:
    return User.objects.create_user(username="owner", password="pw")


@pytest.fixture
def client(user: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


@pytest.fixture
def project(user: Any) -> Project:
    calendar = Calendar.objects.create(name="Standard")
    project = Project.objects.create(name="Alpha", start_date=date(2026, 1, 1), calendar=calendar)
    ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)
    return project


@pytest.fixture
def task(project: Project) -> Task:
    return Task.objects.create(project=project, name="Pour footings", duration=1)


def _rows(client: APIClient, url: str) -> list[str]:
    resp = client.get(url)
    assert resp.status_code == 200, resp.content
    data = resp.data["results"] if isinstance(resp.data, dict) else resp.data
    return [str(row["id"]) for row in data]


def test_deleted_task_rows_are_not_served_and_return_on_restore(
    client: APIClient, user: Any, project: Project, task: Task
) -> None:
    comment = TaskComment.objects.create(task=task, author=user, body="secret plan")
    reaction = CommentReaction.objects.create(comment=comment, user=user, emoji="\U0001f44d")
    note = TaskNote.objects.create(task=task, author=user, body="why", decision=True)
    requirement = TaskSkillRequirement.objects.create(
        task=task, skill=Skill.objects.create(name="Welding")
    )
    base = f"/api/v1/projects/{project.pk}/tasks/{task.pk}"
    comments = f"{base}/comments/"
    reactions = f"{comments}{comment.pk}/reactions/"
    expected = {
        comments: [str(comment.pk)],
        f"{base}/notes/": [str(note.pk)],
        f"/api/v1/projects/{project.pk}/decisions/": [str(note.pk)],
        f"/api/v1/task-skill-requirements/?task={task.pk}": [str(requirement.pk)],
    }
    for url, ids in expected.items():
        assert _rows(client, url) == ids, url

    task.soft_delete()

    for url in expected:
        assert _rows(client, url) == [], url
    assert client.get(f"{comments}{comment.pk}/").status_code == 404
    assert client.post(f"{comments}{comment.pk}/acknowledge/").status_code == 404
    assert client.post(reactions, {"emoji": "\U0001f44d"}, format="json").status_code == 404
    assert client.delete(f"{reactions}{reaction.pk}/").status_code == 404

    assert client.post(f"/api/v1/tasks/{task.pk}/restore/").status_code == 200

    for url, ids in expected.items():
        assert _rows(client, url) == ids, url


def test_mention_of_a_comment_on_a_deleted_task_drops_its_body(
    client: APIClient, user: Any, project: Project, task: Task
) -> None:
    comment = TaskComment.objects.create(task=task, author=user, body="secret plan")
    mention = Mention.objects.create(
        mentioner=user, mentioned_user=user, task_comment=comment, project=project
    )
    notification = Notification.objects.create(recipient=user, mention=mention, project=project)

    def snippet() -> str:
        resp = client.get(f"/api/v1/me/notifications/{notification.pk}/")
        assert resp.status_code == 200, resp.content
        return str(resp.data["snippet"])

    def email_body() -> str:
        fresh = Notification.objects.get(pk=notification.pk)
        return _render_email(fresh)[1]

    assert snippet() == "secret plan"
    assert "secret plan" in email_body()

    task.soft_delete()

    assert snippet() == ""
    assert email_body() == ""

    assert client.post(f"/api/v1/tasks/{task.pk}/restore/").status_code == 200

    assert snippet() == "secret plan"
    assert "secret plan" in email_body()


def test_resource_list_is_not_annotated_from_a_deleted_task(client: APIClient, task: Task) -> None:
    Resource.objects.create(name="Kim")
    TaskSkillRequirement.objects.create(task=task, skill=Skill.objects.create(name="Welding"))
    url = f"/api/v1/resources/?task={task.pk}"

    def annotated() -> bool:
        resp = client.get(url)
        assert resp.status_code == 200, resp.content
        rows = resp.data["results"] if isinstance(resp.data, dict) else resp.data
        assert rows, "fixture premise: the catalog lists the resource"
        return "missing_skills" in rows[0]

    assert annotated()
    task.soft_delete()
    assert not annotated()
    assert client.post(f"/api/v1/tasks/{task.pk}/restore/").status_code == 200
    assert annotated()
