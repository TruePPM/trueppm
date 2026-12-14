"""Seeded-and-untouched counts on the project overview (#3086)."""

from __future__ import annotations

from datetime import date
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Project, Task
from trueppm_api.apps.resources.models import Resource, TaskResource


@pytest.mark.django_db
def test_counts_only_untouched_unowned_tasks_and_unconfirmed_milestones() -> None:
    user = get_user_model().objects.create_user(username="seed-owner", password="pw")
    project = Project.objects.create(
        name="Seeded", start_date=date(2026, 1, 5), calendar=Calendar.objects.create(name="Std")
    )
    ProjectMembership.objects.create(project=project, user=user, role=Role.VIEWER)

    def task(name: str, *, edited: bool = False, **extra: Any) -> Task:
        row = Task.objects.create(project=project, name=name, duration=1, **extra)
        if not edited:
            # save() stamps edited_at for a person's write; a template write has none.
            Task.objects.filter(pk=row.pk).update(edited_at=None)
        return row

    seeded: dict[str, Any] = {"seeded_at": timezone.now()}
    task("unowned", **seeded)
    owned = task("owned", **seeded)
    TaskResource.objects.create(task=owned, resource=Resource.objects.create(name="R"))
    task("edited", edited=True, **seeded)
    task("typed by hand")
    task("gate", is_milestone=True, **seeded)

    client = APIClient()
    client.force_authenticate(user)
    body = client.get(f"/api/v1/projects/{project.pk}/overview/").json()

    assert body["seed_unowned_task_count"] == 1
    assert body["seed_unconfirmed_milestone_count"] == 1
