"""Two edits of one project or program in flight together must not undo each other.

``ModelSerializer.update`` writes every column, so each test loads two copies of a
row before either writes, which is what two overlapping PATCH requests do.
"""

from __future__ import annotations

import threading
from datetime import date
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connections, transaction
from rest_framework import serializers
from rest_framework.request import Request
from rest_framework.test import APIRequestFactory

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Program, Project
from trueppm_api.apps.projects.serializers import ProgramSerializer, ProjectSerializer
from trueppm_api.apps.sync.conflict import MergeConflict

User = get_user_model()


def _project() -> Project:
    return Project.objects.create(name="Apollo", start_date=date(2027, 1, 4))


def _edit(
    serializer_class: Any, instance: Any, data: dict[str, Any], **context: Any
) -> serializers.BaseSerializer[Any]:
    """A validated partial edit of an already-loaded row, not yet saved."""
    serializer = serializer_class(instance, data=data, partial=True, context=context)
    serializer.is_valid(raise_exception=True)
    return serializer


def _request(user: Any, **headers: Any) -> Request:
    request = Request(APIRequestFactory().patch("/", **headers))
    request.user = user
    return request


@pytest.mark.django_db
def test_project_edits_of_different_fields_both_survive() -> None:
    project = _project()
    first = _edit(ProjectSerializer, Project.objects.get(pk=project.pk), {"name": "Artemis"})
    second = _edit(ProjectSerializer, Project.objects.get(pk=project.pk), {"description": "Moon"})

    first.save()
    second.save()

    project.refresh_from_db()
    assert (project.name, project.description) == ("Artemis", "Moon")
    # The history row must match the committed row, or the field-level merge would
    # report the other writer's field as changed back.
    latest = project.history.order_by("-history_date").first()
    assert (latest.name, latest.description) == ("Artemis", "Moon")


@pytest.mark.django_db
def test_program_edits_of_different_fields_both_survive() -> None:
    program = Program.objects.create(name="Lunar")
    first = _edit(ProgramSerializer, Program.objects.get(pk=program.pk), {"name": "Mars"})
    second = _edit(ProgramSerializer, Program.objects.get(pk=program.pk), {"description": "Red"})

    first.save()
    second.save()

    program.refresh_from_db()
    assert (program.name, program.description) == ("Mars", "Red")


@pytest.mark.django_db
def test_an_echoed_value_that_went_stale_is_judged_as_a_change() -> None:
    """A Scheduler may not rename, even by sending back the name they loaded."""
    project = _project()
    scheduler = User.objects.create_user(username="sched", password="pw")
    ProjectMembership.objects.create(project=project, user=scheduler, role=Role.SCHEDULER)
    edit = _edit(
        ProjectSerializer,
        Project.objects.get(pk=project.pk),
        {"name": "Apollo"},
        request=_request(scheduler),
    )
    Project.objects.filter(pk=project.pk).update(name="Artemis")

    with pytest.raises(serializers.ValidationError), transaction.atomic():
        edit.save()

    project.refresh_from_db()
    assert project.name == "Artemis"


@pytest.mark.django_db
def test_same_field_edit_committed_after_the_view_check_still_conflicts() -> None:
    project = _project()
    admin = User.objects.create_user(username="pm", password="pw")
    ProjectMembership.objects.create(project=project, user=admin, role=Role.ADMIN)
    stale = _edit(
        ProjectSerializer,
        Project.objects.get(pk=project.pk),
        {"name": "Gemini"},
        request=_request(admin, HTTP_X_BASE_VERSION=str(project.server_version)),
    )
    _edit(ProjectSerializer, Project.objects.get(pk=project.pk), {"name": "Artemis"}).save()

    with pytest.raises(MergeConflict), transaction.atomic():
        stale.save()

    project.refresh_from_db()
    assert project.name == "Artemis"


@pytest.mark.django_db(transaction=True)
def test_project_edit_waiting_on_an_uncommitted_one_keeps_it() -> None:
    project = _project()
    first = _edit(ProjectSerializer, Project.objects.get(pk=project.pk), {"name": "Artemis"})
    second = _edit(ProjectSerializer, Project.objects.get(pk=project.pk), {"description": "Moon"})
    errors: list[BaseException] = []

    def save_second() -> None:
        try:
            second.save()
        except BaseException as exc:  # surfaced on the main thread
            errors.append(exc)
        finally:
            connections.close_all()

    thread = threading.Thread(target=save_second)
    with transaction.atomic():
        first.save()
        thread.start()
        # It cannot finish: the row is locked until this block commits.
        thread.join(timeout=1)
    thread.join(timeout=30)

    assert not thread.is_alive()
    assert errors == []
    project.refresh_from_db()
    assert (project.name, project.description) == ("Artemis", "Moon")
