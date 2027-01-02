"""Throughput per kind of task: whose figure applies, and who may state one (#5622)."""

from __future__ import annotations

from decimal import Decimal
from typing import Any

import pytest
from django.apps import apps
from django.contrib.auth import get_user_model
from django.db import IntegrityError, connection, transaction
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Project
from trueppm_api.apps.resources.models import ProjectResource, Resource, ResourceTaskKind
from trueppm_api.apps.resources.profile_rules import MAX_TASK_KINDS
from trueppm_api.apps.workspace.export import _table_specs
from trueppm_api.apps.workspace.models import Workspace, WorkspaceMembership, WorkspaceRole

User = get_user_model()
pytestmark = pytest.mark.django_db

URL = "/api/v1/resources/"

BOT: dict[str, Any] = {
    "name": "Planner bot",
    "resource_kind": "ai_agent",
    "concurrency": 3,
    "throughput": "20",
    "review_hours_per_day": "2",
    "review_minutes_per_unit": "5",
}
DRAFT = {"name": "Draft documents", "throughput": "20"}
REVIEW = {"name": "Review pull requests", "throughput": "5", "review_minutes_per_unit": "30"}


def _client(role: int | None) -> APIClient:
    user = User.objects.create_user(username=f"u{role}", password="pw")
    if role is not None:
        WorkspaceMembership.objects.create(workspace=Workspace.load(), user=user, role=role)
    client = APIClient()
    client.force_authenticate(user=user)
    return client


@pytest.fixture
def admin() -> APIClient:
    return _client(WorkspaceRole.ADMIN)


def _create(client: APIClient, **changed: Any) -> dict[str, Any]:
    response = client.post(URL, {**BOT, **changed}, format="json")
    assert response.status_code == 201, response.data
    return dict(response.data)


def _rates(body: dict[str, Any]) -> dict[str, tuple[str, str | None, str | None]]:
    return {
        row["name"]: (
            row["review"]["status"],
            row["review"]["reason"],
            row["review"]["effective_rate"],
        )
        for row in body["task_kinds"]
    }


def test_each_kind_has_its_own_verdict_from_its_own_figures(admin: APIClient) -> None:
    body = _create(admin, task_kinds=[REVIEW, DRAFT])
    # 2 h a day is 24 units at 5 minutes, and 4 at 30.
    assert _rates(body) == {
        "Draft documents": ("not_review_bound", None, "20.00"),
        "Review pull requests": ("review_bound", None, "4.00"),
    }
    assert body["review"]["effective_rate"] == "20.00"
    assert admin.get(f"{URL}{body['id']}/").data["task_kinds"] == body["task_kinds"]


def test_a_missing_figure_falls_back_to_the_resources(admin: APIClient) -> None:
    body = _create(
        admin,
        task_kinds=[
            {"name": "Slow to review", "review_minutes_per_unit": "60"},
            {"name": "Slow to make", "throughput": "2"},
        ],
    )
    rows = {row["name"]: row for row in body["task_kinds"]}
    assert rows["Slow to review"]["throughput"] is None
    assert rows["Slow to review"]["review"] == {
        "status": "review_bound",
        "reason": None,
        "throughput": "20.00",
        "review_hours_per_day": "2.00",
        "review_minutes_per_unit": "60.00",
        "review_rate": "2.00",
        "effective_rate": "2.00",
    }
    assert rows["Slow to make"]["review"]["review_minutes_per_unit"] == "5.00"
    assert rows["Slow to make"]["review"]["effective_rate"] == "2.00"

    # The fallback is read, not copied: a new single figure moves the row that uses it.
    changed = admin.patch(
        f"{URL}{body['id']}/", {"throughput": "1", "review_minutes_per_unit": "0"}, format="json"
    ).data
    assert _rates(changed) == {
        "Slow to review": ("not_review_bound", None, "1.00"),
        "Slow to make": ("not_review_bound", None, "2.00"),
    }


def test_an_explicit_zero_minutes_is_not_a_missing_figure(admin: APIClient) -> None:
    body = _create(admin, task_kinds=[{"name": "Tidy up", "review_minutes_per_unit": "0"}])
    assert _rates(body) == {"Tidy up": ("not_review_bound", None, "20.00")}


def test_a_figure_missing_in_both_places_is_named(admin: APIClient) -> None:
    body = _create(
        admin, throughput=None, task_kinds=[{"name": "x", "review_minutes_per_unit": "5"}]
    )
    assert _rates(body) == {"x": ("not_computable", "no_throughput", None)}


def test_the_list_replaces_and_its_absence_changes_nothing(admin: APIClient) -> None:
    body = _create(admin, task_kinds=[DRAFT, REVIEW])
    url = f"{URL}{body['id']}/"
    kept = ResourceTaskKind.objects.get(name="Draft documents")

    assert len(admin.patch(url, {"job_role": "Writer"}, format="json").data["task_kinds"]) == 2

    sent = [{"name": "draft  DOCUMENTS", "throughput": "9"}, {"name": "Test", "throughput": "1"}]
    after = admin.patch(url, {"task_kinds": sent}, format="json")
    assert after.status_code == 200, after.data
    assert [row["name"] for row in after.data["task_kinds"]] == ["draft DOCUMENTS", "Test"]
    assert after.data["server_version"] > body["server_version"]
    row = ResourceTaskKind.objects.get(name="draft DOCUMENTS")
    assert (row.pk, row.throughput) == (kept.pk, Decimal("9.00"))
    assert row.server_version > kept.server_version
    assert ResourceTaskKind.objects.count() == 2

    assert admin.patch(url, {"task_kinds": []}, format="json").data["task_kinds"] == []
    assert not ResourceTaskKind.objects.exists()


def test_what_was_read_can_be_sent_back(admin: APIClient) -> None:
    body = _create(admin, task_kinds=[DRAFT, REVIEW])
    body.pop("cost_rate")
    again = admin.put(f"{URL}{body['id']}/", body, format="json")
    assert again.status_code == 200, again.data
    assert again.data["task_kinds"] == body["task_kinds"]


@pytest.mark.parametrize(
    ("rows", "position", "field", "code"),
    [
        (
            [DRAFT, {"name": "DRAFT  documents", "throughput": "1"}],
            1,
            "name",
            "task_kind_duplicate",
        ),
        ([DRAFT, {"name": "Nothing"}], 1, "throughput", "task_kind_empty"),
        ([{"name": " ", "throughput": "1"}], 0, "name", "blank"),
        ([{"name": "x", "throughput": "0"}], 0, "throughput", "min_value"),
        (
            [{"name": "x", "review_minutes_per_unit": "-1"}],
            0,
            "review_minutes_per_unit",
            "min_value",
        ),
    ],
)
def test_a_bad_row_is_refused_on_that_row(
    admin: APIClient, rows: list[dict[str, Any]], position: int, field: str, code: str
) -> None:
    response = admin.post(URL, {**BOT, "task_kinds": rows}, format="json")
    assert response.status_code == 400
    assert list(response.json()["task_kinds"]) == [str(position)]
    [row] = response.data["task_kinds"].values()
    assert row[field][0].code == code
    if code.startswith("task_kind_"):
        assert response.json()["code"] == code
    assert not Resource.objects.exists()


@pytest.mark.parametrize("rows", [[{"throughput": "1"}], [DRAFT, None], ["x"], None, {"a": 1}])
def test_a_malformed_list_is_refused_on_a_patch_too(admin: APIClient, rows: Any) -> None:
    url = f"{URL}{_create(admin, task_kinds=[DRAFT])['id']}/"
    response = admin.patch(url, {"task_kinds": rows}, format="json")
    assert response.status_code == 400, response.data
    assert "task_kinds" in response.data
    assert ResourceTaskKind.objects.count() == 1


def test_the_number_of_kinds_is_capped(admin: APIClient) -> None:
    rows = [{"name": f"Kind {i}", "throughput": "1"} for i in range(MAX_TASK_KINDS + 1)]
    response = admin.post(URL, {**BOT, "task_kinds": rows}, format="json")
    assert response.status_code == 400
    assert "task_kinds" in response.data
    assert len(_create(admin, task_kinds=rows[1:])["task_kinds"]) == MAX_TASK_KINDS


def test_a_person_has_none_and_keeps_none(admin: APIClient) -> None:
    refused = admin.post(URL, {"name": "Ana", "task_kinds": [DRAFT]}, format="json")
    assert refused.status_code == 400
    assert refused.data["task_kinds"][0].code == "field_not_for_kind"
    ana = admin.post(URL, {"name": "Ana", "task_kinds": []}, format="json")
    assert (ana.status_code, ana.data["task_kinds"]) == (201, [])


def test_a_kind_change_never_strands_or_drops_the_rows(admin: APIClient) -> None:
    body = _create(admin, task_kinds=[DRAFT], concurrency=1)
    url = f"{URL}{body['id']}/"
    assert admin.patch(url, {"resource_kind": "crew"}, format="json").status_code == 200
    assert ResourceTaskKind.objects.count() == 1

    to_person = {
        "resource_kind": "person",
        "throughput": None,
        "review_hours_per_day": None,
        "review_minutes_per_unit": None,
    }
    refused = admin.patch(url, to_person, format="json")
    assert refused.status_code == 400
    assert refused.data["task_kinds"][0].code == "field_not_for_kind"
    assert ResourceTaskKind.objects.count() == 1

    assert admin.patch(url, {**to_person, "task_kinds": []}, format="json").status_code == 200
    assert not ResourceTaskKind.objects.exists()


@pytest.mark.parametrize("role", [None, WorkspaceRole.MEMBER])
def test_any_account_reads_and_only_an_admin_writes(admin: APIClient, role: int | None) -> None:
    body = _create(admin, task_kinds=[DRAFT])
    other = _client(role)
    assert other.get(f"{URL}{body['id']}/").data["task_kinds"] == body["task_kinds"]
    for response in (
        other.patch(f"{URL}{body['id']}/", {"task_kinds": []}, format="json"),
        other.post(URL, {**BOT, "task_kinds": [DRAFT]}, format="json"),
        other.post(f"{URL}preview/", {**BOT, "task_kinds": [DRAFT]}, format="json"),
    ):
        assert response.status_code == 403
    assert ResourceTaskKind.objects.count() == 1


def test_the_preview_answers_in_the_order_sent_and_writes_nothing(admin: APIClient) -> None:
    response = admin.post(f"{URL}preview/", {**BOT, "task_kinds": [REVIEW, DRAFT]}, format="json")
    assert response.status_code == 200, response.data
    assert [(r["name"], r["review"]["effective_rate"]) for r in response.data["task_kinds"]] == [
        ("Review pull requests", "4.00"),
        ("Draft documents", "20.00"),
    ]
    assert not ResourceTaskKind.objects.exists()


def test_the_database_refuses_what_the_api_refuses() -> None:
    bot = Resource.objects.create(name="Bot", resource_kind="machine")
    ResourceTaskKind.objects.create(resource=bot, name="Cut", throughput=1)
    for values in ({"name": "CUT", "throughput": 2}, {"name": "Weld"}):
        with pytest.raises(IntegrityError), transaction.atomic():
            ResourceTaskKind.objects.create(resource=bot, **values)


def test_neither_the_catalog_nor_a_roster_queries_per_row(admin: APIClient) -> None:
    project = Project.objects.create(
        name="P", start_date="2026-01-05", calendar=Calendar.objects.create(name="Std")
    )
    owner = User.objects.create_user(username="pm", password="pw")
    ProjectMembership.objects.create(project=project, user=owner, role=Role.OWNER)
    roster = APIClient()
    roster.force_authenticate(user=owner)

    def add(i: int) -> None:
        bot = Resource.objects.create(name=f"Bot {i}", resource_kind="machine")
        ProjectResource.objects.create(project=project, resource=bot)
        for j in range(3):
            ResourceTaskKind.objects.create(resource=bot, name=f"Kind {j}", throughput=1)

    def count() -> list[int]:
        found = []
        for url in (URL, f"/api/v1/project-resources/?project={project.pk}"):
            roster.get(url)
            with CaptureQueriesContext(connection) as queries:
                response = roster.get(url)
            assert response.status_code == 200
            assert "Kind 2" in response.content.decode()
            found.append(len(queries))
        return found

    add(0)
    one = count()
    for i in range(1, 5):
        add(i)
    assert count() == one


def test_the_workspace_archive_holds_every_resource_table() -> None:
    archived = {rows.model for _, rows, _ in _table_specs()}
    assert set(apps.get_app_config("resources").get_models()) <= archived
