"""Request-derived dates at ``date.max`` must be a 400, never an OverflowError 500 (#5389).

``datetime.date.fromisoformat('9999-12-31')`` parses, and the endpoints below then
add days or weeks to it. Each case sends the far-future date and asserts a 400
keyed on the offending parameter.
"""

from __future__ import annotations

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Project

User = get_user_model()
FAR = "9999-12-31"


@pytest.fixture
def project(db: object) -> Project:
    cal = Calendar.objects.create(name="Std", working_days=31, hours_per_day=8.0)
    from datetime import date

    return Project.objects.create(name="P", start_date=date(2026, 3, 2), calendar=cal)


@pytest.fixture
def client(project: Project) -> APIClient:
    user = User.objects.create_user(username="owner", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)
    c = APIClient(raise_request_exception=False)
    c.force_authenticate(user=user)
    return c


@pytest.mark.django_db
class TestDateMaxOverflow:
    def test_people_load_week_start(self, client: APIClient) -> None:
        resp = client.get("/api/v1/me/people-load/", {"week_start": FAR})
        assert resp.status_code == 400
        assert "week_start" in resp.json()

    def test_people_load_week_start_last_valid_accepted(self, client: APIClient) -> None:
        resp = client.get("/api/v1/me/people-load/", {"week_start": "2099-01-05", "weeks": 1})
        assert resp.status_code == 200

    def test_heatmap_start_rejected_before_schedule_check(
        self, client: APIClient, project: Project
    ) -> None:
        """The date refusal comes first, so it holds with no CPM dates too."""
        resp = client.get(f"/api/v1/projects/{project.pk}/resources/heatmap/", {"start": FAR})
        assert resp.status_code == 400

    def test_utilization_window(self, client: APIClient, project: Project) -> None:
        resp = client.get(
            f"/api/v1/projects/{project.pk}/utilization/", {"start": "2026-03-02", "end": FAR}
        )
        assert resp.status_code == 400

    def test_calendar_preview_start(self, client: APIClient, project: Project) -> None:
        resp = client.get(
            f"/api/v1/projects/{project.pk}/calendars/preview/", {"start": FAR, "end": FAR}
        )
        assert resp.status_code == 400
        assert "start" in resp.json()

    def test_calendar_preview_far_end_alone(self, client: APIClient, project: Project) -> None:
        resp = client.get(
            f"/api/v1/projects/{project.pk}/calendars/preview/",
            {"start": "2026-03-02", "end": FAR},
        )
        assert resp.status_code == 400
        assert "end" in resp.json()
