"""ProjectDetailSerializer exposes the demo-onramp fields the web reads (#1053).

The Schedule view shows a "recalculating" badge while a freshly-imported sample's
first CPM pass is pending (``recalculated_at`` null), and a per-project demo
indicator (``is_sample`` + ``program_detail``). All three are read-only — never
client-writable.
"""

from __future__ import annotations

from datetime import UTC, date, datetime
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.access.services import create_program
from trueppm_api.apps.projects.models import Project

pytestmark = pytest.mark.django_db

User = get_user_model()


@pytest.fixture
def user() -> Any:
    return User.objects.create_user(username="demo-fields-pm", password="pw")


@pytest.fixture
def client(user: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _project(user: Any, **kwargs: Any) -> Project:
    project = Project.objects.create(name="P", start_date=date(2026, 1, 1), **kwargs)
    ProjectMembership.objects.create(project=project, user=user, role=Role.ADMIN)
    return project


def test_detail_exposes_demo_fields_for_a_sample_project(client: APIClient, user: Any) -> None:
    program = create_program(
        name="Atlas Platform Launch", description="", methodology="HYBRID", created_by=user
    )
    project = _project(
        user,
        program=program,
        is_sample=True,
        recalculated_at=datetime(2026, 1, 2, tzinfo=UTC),
    )
    resp = client.get(f"/api/v1/projects/{project.pk}/")
    assert resp.status_code == 200, resp.content
    assert resp.data["is_sample"] is True
    assert resp.data["recalculated_at"] is not None
    assert resp.data["program_detail"] == {
        "id": str(program.pk),
        "name": "Atlas Platform Launch",
        "sample_days_stale": None,
    }


def test_recalculated_at_is_null_before_first_cpm_and_program_detail_optional(
    client: APIClient, user: Any
) -> None:
    project = _project(user, is_sample=True, recalculated_at=None)
    resp = client.get(f"/api/v1/projects/{project.pk}/")
    assert resp.status_code == 200, resp.content
    assert resp.data["recalculated_at"] is None  # CPM hasn't completed → web shows the badge
    assert resp.data["program_detail"] is None  # no program assigned


def test_demo_fields_are_read_only(client: APIClient, user: Any) -> None:
    project = _project(user, is_sample=False, recalculated_at=None)
    resp = client.patch(
        f"/api/v1/projects/{project.pk}/",
        {"recalculated_at": "2030-01-01T00:00:00Z", "is_sample": True},
        format="json",
    )
    assert resp.status_code in (200, 202), resp.content
    project.refresh_from_db()
    assert project.recalculated_at is None  # client write ignored
    assert project.is_sample is False


# #5212: the Schedule preview reads the server's resolved data date instead of the
# browser's UTC today. 23:30 UTC on 9 March 2026 is 19:30 in New York (still the
# 9th) and 12:30 on the 10th in Auckland; 00:30 UTC on the 10th is still the 9th in
# New York. A UTC "today" is a day off in both evening/morning windows.
@pytest.mark.parametrize(
    ("tz", "instant", "expected"),
    [
        ("America/New_York", datetime(2026, 3, 9, 23, 30, tzinfo=UTC), "2026-03-09"),
        ("America/New_York", datetime(2026, 3, 10, 0, 30, tzinfo=UTC), "2026-03-09"),
        ("Pacific/Auckland", datetime(2026, 3, 9, 23, 30, tzinfo=UTC), "2026-03-10"),
        ("", datetime(2026, 3, 9, 23, 30, tzinfo=UTC), "2026-03-09"),
    ],
)
def test_detail_data_date_is_project_local_today(
    client: APIClient,
    user: Any,
    monkeypatch: pytest.MonkeyPatch,
    tz: str,
    instant: datetime,
    expected: str,
) -> None:
    from django.utils import timezone as dj_timezone

    monkeypatch.setattr(dj_timezone, "now", lambda: instant)
    project = _project(user, timezone=tz)
    resp = client.get(f"/api/v1/projects/{project.pk}/")
    assert resp.status_code == 200, resp.content
    assert resp.data["data_date"] == expected


def test_detail_data_date_is_the_explicit_status_date_and_read_only(
    client: APIClient, user: Any
) -> None:
    project = _project(user, status_date=date(2026, 2, 3))
    resp = client.get(f"/api/v1/projects/{project.pk}/")
    assert resp.data["data_date"] == "2026-02-03"
    patch_resp = client.patch(
        f"/api/v1/projects/{project.pk}/", {"data_date": "2030-01-01"}, format="json"
    )
    assert patch_resp.status_code == 200, patch_resp.content
    project.refresh_from_db()
    assert project.status_date == date(2026, 2, 3)


def test_project_list_does_not_carry_data_date(client: APIClient, user: Any) -> None:
    _project(user)
    resp = client.get("/api/v1/projects/")
    assert resp.status_code == 200
    rows = resp.data["results"] if isinstance(resp.data, dict) else resp.data
    assert rows and "data_date" not in rows[0]
