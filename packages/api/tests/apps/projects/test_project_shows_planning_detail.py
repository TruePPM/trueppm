"""``ProjectSerializer.shows_planning_detail``: does planning detail start open? (#2863)

A display default the server owns, so no client compares role ordinals (ADR-1766).
Pinned to ``role_shows_planning_detail`` on both resolution paths, plus the concrete
boundary the web surfaces depend on.
"""

from __future__ import annotations

from datetime import date

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.access.permissions import role_shows_planning_detail
from trueppm_api.apps.projects.models import Calendar, Project
from trueppm_api.apps.projects.serializers import ProjectSerializer

User = get_user_model()


@pytest.fixture
def project(db: object) -> Project:
    calendar = Calendar.objects.create(name="Standard")
    return Project.objects.create(name="Detail", start_date=date(2026, 1, 1), calendar=calendar)


def _client_for(project: Project, role: int) -> APIClient:
    user = User.objects.create_user(username=f"detail-{role}", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=role)
    client = APIClient()
    client.force_authenticate(user=user)
    return client


ROLES = [Role.VIEWER, Role.MEMBER, Role.SCHEDULER, Role.ADMIN, 350, Role.OWNER]


@pytest.mark.django_db
@pytest.mark.parametrize("role", ROLES)
def test_detail_shows_planning_detail_agrees_with_the_predicate(
    project: Project, role: int
) -> None:
    r = _client_for(project, role).get(f"/api/v1/projects/{project.pk}/")
    assert r.status_code == 200, r.data
    assert r.data["shows_planning_detail"] is role_shows_planning_detail(role)


@pytest.mark.django_db
@pytest.mark.parametrize("role", [Role.VIEWER, Role.MEMBER])
def test_list_shows_planning_detail_uses_the_annotation_path(project: Project, role: int) -> None:
    """The list route resolves from the ``_my_role`` annotation, not a per-row lookup."""
    r = _client_for(project, role).get("/api/v1/projects/")
    assert r.status_code == 200, r.data
    rows = r.data["results"] if isinstance(r.data, dict) else r.data
    row = next(p for p in rows if p["id"] == str(project.pk))
    assert row["shows_planning_detail"] is role_shows_planning_detail(role)


@pytest.mark.django_db
def test_member_is_folded_and_scheduler_is_not(project: Project) -> None:
    member = _client_for(project, Role.MEMBER).get(f"/api/v1/projects/{project.pk}/")
    scheduler = _client_for(project, Role.SCHEDULER).get(f"/api/v1/projects/{project.pk}/")
    assert member.data["shows_planning_detail"] is False
    assert scheduler.data["shows_planning_detail"] is True


@pytest.mark.django_db
def test_serializer_without_request_is_folded(project: Project) -> None:
    assert ProjectSerializer(project).data["shows_planning_detail"] is False
