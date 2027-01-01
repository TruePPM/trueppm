"""`POST /resources/preview/`: the review verdict before a save, and nothing written (#5623)."""

from __future__ import annotations

from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Project
from trueppm_api.apps.resources.models import Resource
from trueppm_api.apps.workspace.models import Workspace, WorkspaceMembership, WorkspaceRole

User = get_user_model()
pytestmark = pytest.mark.django_db

CREATE = "/api/v1/resources/"
PREVIEW = f"{CREATE}preview/"

BOT: dict[str, Any] = {
    "resource_kind": "ai_agent",
    "concurrency": 3,
    "throughput": "12",
    "review_hours_per_day": "2",
    "review_minutes_per_unit": "15",
}


@pytest.fixture
def admin() -> APIClient:
    user = User.objects.create_user(username="admin_5623", password="pw")
    WorkspaceMembership.objects.create(
        workspace=Workspace.load(), user=user, role=WorkspaceRole.ADMIN
    )
    client = APIClient()
    client.force_authenticate(user=user)
    return client


@pytest.mark.parametrize(
    "changed",
    [
        {},
        {"throughput": "4"},
        {"throughput": None},
        {"review_minutes_per_unit": "0", "review_hours_per_day": None},
        {"review_hours_per_day": None},
        {"resource_kind": "machine"},
        {"resource_kind": "crew", "throughput": "8.005"},
        {"task_kinds": [{"name": "Review", "throughput": "5"}]},
        {"throughput": None, "task_kinds": [{"name": "b", "throughput": "5"}, {"name": "B"}]},
    ],
)
def test_the_preview_is_what_the_create_then_returns(
    admin: APIClient, changed: dict[str, Any]
) -> None:
    body = {"name": "Planner bot", **BOT, **changed}
    preview = admin.post(PREVIEW, body, format="json")
    created = admin.post(CREATE, body, format="json")
    if created.status_code == 400:
        assert (preview.status_code, preview.data) == (400, created.data)
        return
    assert created.status_code == 201, created.data
    assert preview.status_code == 200, preview.data
    assert preview.data == {
        "resource_kind": created.data["resource_kind"],
        "review": created.data["review"],
        "task_kinds": [
            {"name": row["name"], "review": row["review"]} for row in created.data["task_kinds"]
        ],
    }


def test_the_effective_rate_is_the_servers(admin: APIClient) -> None:
    review = admin.post(PREVIEW, BOT, format="json").data["review"]
    assert (review["status"], review["effective_rate"]) == ("review_bound", "8.00")


@pytest.mark.parametrize("name", [{}, {"name": ""}])
def test_the_name_may_still_be_missing(admin: APIClient, name: dict[str, str]) -> None:
    assert admin.post(PREVIEW, {**BOT, **name}, format="json").status_code == 200


def test_a_person_has_no_verdict(admin: APIClient) -> None:
    resp = admin.post(PREVIEW, {"name": "Sam"}, format="json")
    assert resp.data == {"resource_kind": "person", "review": None, "task_kinds": []}


@pytest.mark.parametrize(
    "bad",
    [
        {"concurrency": 100},
        {"concurrency": None},
        {"throughput": "-1"},
        {"resource_kind": "crew", "usage_ceiling": 5, "usage_ceiling_unit": "calls"},
        {"resource_kind": "robot"},
        {"cost_rate": "10"},
        {"reviewer": "self"},
    ],
)
def test_it_refuses_what_the_create_refuses(admin: APIClient, bad: dict[str, Any]) -> None:
    body = {"name": "Planner bot", **BOT, **bad}
    preview = admin.post(PREVIEW, body, format="json")
    created = admin.post(CREATE, body, format="json")
    assert preview.status_code == created.status_code == 400
    assert preview.data == created.data


def test_a_non_human_reviewer_is_refused(admin: APIClient) -> None:
    other = Resource.objects.create(name="Press", resource_kind="machine")
    resp = admin.post(PREVIEW, {**BOT, "reviewer": str(other.pk)}, format="json")
    assert resp.status_code == 400
    assert "reviewer" in resp.data


def test_it_writes_nothing(admin: APIClient) -> None:
    reviewer = Resource.objects.create(name="Rae")
    with CaptureQueriesContext(
        connection,
    ) as queries:
        resp = admin.post(
            PREVIEW, {"name": "Planner bot", **BOT, "reviewer": str(reviewer.pk)}, format="json"
        )
    assert resp.status_code == 200
    writes = [
        q["sql"]
        for q in queries.captured_queries
        if q["sql"].lstrip().upper().startswith(("INSERT", "UPDATE", "DELETE"))
    ]
    assert writes == []
    assert Resource.objects.count() == 1
    assert Calendar.objects.count() == 0


def test_only_who_may_create_may_preview() -> None:
    """A project Owner is self-made, so it must not open this either."""
    owner = User.objects.create_user(username="owner_5623", password="pw")
    project = Project.objects.create(name="P", start_date="2026-04-01")
    ProjectMembership.objects.create(project=project, user=owner, role=Role.OWNER)
    client = APIClient()
    assert client.post(PREVIEW, BOT, format="json").status_code == 401
    client.force_authenticate(user=owner)
    assert client.post(PREVIEW, BOT, format="json").status_code == 403
    assert client.post(CREATE, {"name": "x", **BOT}, format="json").status_code == 403


def test_previews_do_not_use_up_the_catalogs_rate_limit() -> None:
    from trueppm_api.apps.resources.views import (
        ResourceCatalogThrottle,
        ResourcePreviewThrottle,
        ResourceViewSet,
    )

    assert ResourceViewSet.preview.kwargs["throttle_classes"] == [ResourcePreviewThrottle]
    assert ResourcePreviewThrottle.scope != ResourceCatalogThrottle.scope
