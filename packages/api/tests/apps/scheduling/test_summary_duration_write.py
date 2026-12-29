"""A direct ``duration`` write on a summary is accepted and then recomputed.

The API stays permissive on purpose: offline sync and task upsert send whole rows,
so refusing the field would reject a parent row over a value the caller only
echoed back. The next schedule pass owns the number, which these tests pin for
both kinds of parent.
"""

from __future__ import annotations

from datetime import date
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Project, Task
from trueppm_api.apps.scheduling.tasks import _run_schedule


def _recompute(project: Project) -> None:
    with (
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"),
        patch("trueppm_api.apps.webhooks.dispatch.dispatch_webhooks"),
    ):
        _run_schedule(str(project.pk))


@pytest.mark.django_db
@pytest.mark.parametrize("child_is_subtask", [False, True], ids=["phase", "leaf-with-subtasks"])
def test_duration_write_on_a_summary_is_overwritten_by_the_rollup(
    child_is_subtask: bool,
) -> None:
    calendar = Calendar.objects.create(name="SummaryDurationWrite")
    project = Project.objects.create(name="P", start_date=date(2026, 1, 5), calendar=calendar)
    user = get_user_model().objects.create_user(username="summary-dur", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)
    parent = Task.objects.create(project=project, name="Parent", wbs_path="1", duration=1)
    Task.objects.create(
        project=project,
        name="Child",
        wbs_path="1.1",
        duration=4,
        is_subtask=child_is_subtask,
    )
    _recompute(project)
    parent.refresh_from_db()
    assert parent.duration == 4

    client = APIClient()
    client.force_authenticate(user)
    response = client.patch(f"/api/v1/tasks/{parent.pk}/", {"duration": 30}, format="json")

    assert response.status_code == 200, response.content
    _recompute(project)
    parent.refresh_from_db()
    assert parent.duration == 4
