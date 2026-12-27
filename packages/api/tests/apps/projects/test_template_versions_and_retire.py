"""Correcting a published template: versions in the gallery, and ``retire`` (#3039, ADR-1720).

The assertions that matter most are about what retiring does *not* do. It never brings an
older version back, never touches a project already seeded from the template, and never
turns into a delete.
"""

from __future__ import annotations

from datetime import date
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    Calendar,
    Program,
    Project,
    ProjectTemplate,
    Task,
    TemplateApplication,
    TemplateApplicationStatus,
)
from trueppm_api.apps.projects.template_services import TemplateRetired, enqueue_template_apply
from trueppm_api.apps.projects.template_tasks import apply_template
from trueppm_api.apps.workspace.models import (
    AuditEvent,
    Workspace,
    WorkspaceMembership,
    WorkspaceRole,
)

from ...test_openapi_response_conformance import (
    assert_response_matches_schema,
    load_committed_schema,
)

User = get_user_model()
URL = "/api/v1/project-templates/"
STRUCTURE = {
    "version": 1,
    "tasks": [
        {"ref": "a", "name": "Design", "wbs_path": "1", "duration": 5},
        {"ref": "b", "name": "Build", "wbs_path": "2", "duration": 10},
    ],
    "dependencies": [{"predecessor": "a", "successor": "b", "dep_type": "FS", "lag": 0}],
}


def _user(name: str, *, workspace_admin: bool = False) -> Any:
    user = User.objects.create_user(username=name, password="pw")
    if workspace_admin:
        workspace = Workspace.objects.first() or Workspace.objects.create()
        WorkspaceMembership.objects.create(workspace=workspace, user=user, role=WorkspaceRole.ADMIN)
    return user


def _client(user: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=user)
    return client


@pytest.fixture
def publisher(db: object) -> Any:
    return _user("publisher")


@pytest.fixture
def client(publisher: Any) -> APIClient:
    return _client(publisher)


@pytest.fixture
def project(publisher: Any) -> Project:
    row = Project.objects.create(
        name="Target",
        start_date=date(2026, 9, 1),
        calendar=Calendar.objects.create(name="Std"),
    )
    ProjectMembership.objects.create(project=row, user=publisher, role=Role.OWNER)
    return row


def _chain(publisher: Any, versions: int, **fields: Any) -> list[ProjectTemplate]:
    rows: list[ProjectTemplate] = []
    for number in range(1, versions + 1):
        rows.append(
            ProjectTemplate.objects.create(
                name=fields.get("name", "Rollout"),
                version=number,
                supersedes=rows[-1] if rows else None,
                published_by=publisher,
                owner=publisher,
                structure=STRUCTURE,
                program=fields.get("program"),
            )
        )
    return rows


def _listed(client: APIClient, **params: Any) -> set[str]:
    response = client.get(URL, params)
    assert response.status_code == 200, response.data
    return {row["id"] for row in response.json()["results"]} - {
        str(pk)
        for pk in ProjectTemplate.objects.filter(source_kind="community").values_list(
            "pk", flat=True
        )
    }


def _ids(*rows: ProjectTemplate) -> set[str]:
    return {str(row.pk) for row in rows}


# --- the gallery reads `supersedes` -----------------------------------------


def test_the_gallery_lists_only_the_newest_version(client: APIClient, publisher: Any) -> None:
    v1, v2, v3 = _chain(publisher, 3)
    assert _listed(client) == _ids(v3)
    assert _listed(client, all_versions="true") == _ids(v1, v2, v3)


def test_an_older_version_is_reachable_from_the_detail_read(
    client: APIClient, publisher: Any
) -> None:
    v1, v2, v3 = _chain(publisher, 3)
    # Same name, never linked: a different template, not another version of this one.
    ProjectTemplate.objects.create(name="Rollout", published_by=publisher, structure=STRUCTURE)

    for row in (v1, v2, v3):
        response = client.get(f"{URL}{row.pk}/")
        assert response.status_code == 200
        assert [v["id"] for v in response.json()["versions"]] == [
            str(v3.pk),
            str(v2.pk),
            str(v1.pk),
        ]
        assert response.json()["is_superseded"] is (row is not v3)
    assert_response_matches_schema(
        load_committed_schema(), response, "/api/v1/project-templates/{id}/", "get"
    )


def test_a_successor_the_reader_cannot_see_does_not_hide_the_original(
    client: APIClient, publisher: Any
) -> None:
    """Links written before #3309 could cross pools. Hiding would leave nothing in its place."""
    [shared] = _chain(publisher, 1)
    ProjectTemplate.objects.create(
        name="Rollout",
        version=2,
        supersedes=shared,
        program=Program.objects.create(name="Elsewhere"),
        structure=STRUCTURE,
    )
    assert _listed(client) == _ids(shared)


# --- retire ------------------------------------------------------------------


def test_retiring_withdraws_the_template_and_no_older_version_returns(
    client: APIClient, publisher: Any
) -> None:
    v1, v2, v3 = _chain(publisher, 3)
    other = _chain(publisher, 1, name="Other")[0]

    response = client.post(f"{URL}{v3.pk}/retire/")

    assert response.status_code == 200, response.data
    assert response.json()["retired_at"] is not None
    assert response.json()["can_retire"] is False
    assert _listed(client) == _ids(other)
    # Withdrawn, not deleted: every row is still readable by id.
    for row in (v1, v2, v3):
        assert client.get(f"{URL}{row.pk}/").json()["retired_at"] is not None
    assert_response_matches_schema(
        load_committed_schema(), response, "/api/v1/project-templates/{id}/retire/", "post"
    )


def test_retiring_an_old_version_leaves_its_replacement_alone(
    client: APIClient, publisher: Any
) -> None:
    v1, v2, v3 = _chain(publisher, 3)
    assert client.post(f"{URL}{v2.pk}/retire/").status_code == 200
    assert _listed(client) == _ids(v3)
    v1.refresh_from_db()
    v3.refresh_from_db()
    assert v1.retired_at is not None
    assert v3.retired_at is None


def test_retiring_twice_is_one_retirement(client: APIClient, publisher: Any) -> None:
    _, v2 = _chain(publisher, 2)
    first = client.post(f"{URL}{v2.pk}/retire/").json()["retired_at"]
    again = client.post(f"{URL}{v2.pk}/retire/")

    assert again.status_code == 200
    assert again.json()["retired_at"] == first
    event = AuditEvent.objects.get(event_type="template_retired")
    assert event.actor_id == publisher.pk
    assert event.target_label == "Rollout v2"
    assert event.metadata == {"version": 2, "retired_versions": [1, 2]}


@pytest.mark.parametrize(
    ("published", "caller", "expected"),
    [
        (True, "publisher", 200),
        (True, "stranger", 403),
        (True, "workspace_admin", 200),
        # A bundled starter has no publisher, so only a workspace admin holds it.
        (False, "publisher", 403),
        (False, "workspace_admin", 200),
    ],
)
def test_retiring_takes_the_authority_superseding_takes(
    publisher: Any, project: Project, published: bool, caller: str, expected: int
) -> None:
    users = {
        "publisher": publisher,
        "stranger": _user("stranger"),
        "workspace_admin": _user("root", workspace_admin=True),
    }
    # Owner of the project the template came from: a project role gives nothing here.
    ProjectMembership.objects.create(project=project, user=users["stranger"], role=Role.OWNER)
    [template] = _chain(publisher if published else None, 1)
    ProjectTemplate.objects.filter(pk=template.pk).update(source_project=project)
    client = _client(users[caller])

    assert client.get(f"{URL}{template.pk}/").json()["can_retire"] is (expected == 200)
    assert client.post(f"{URL}{template.pk}/retire/").status_code == expected
    template.refresh_from_db()
    assert (template.retired_at is not None) is (expected == 200)


def test_a_template_the_caller_cannot_see_is_a_404(client: APIClient, publisher: Any) -> None:
    """Its publisher, but no longer a member of the program that holds it."""
    [template] = _chain(publisher, 1, program=Program.objects.create(name="Left"))
    assert client.post(f"{URL}{template.pk}/retire/").status_code == 404


# --- a retired template takes no new applications ----------------------------


def test_apply_and_preview_refuse_a_retired_template(
    client: APIClient, publisher: Any, project: Project
) -> None:
    [template] = _chain(publisher, 1)
    client.post(f"{URL}{template.pk}/retire/")

    for path, body in (
        ("apply", {"project": str(project.pk)}),
        ("preview", {"start": "2027-01-04"}),
    ):
        response = client.post(f"{URL}{template.pk}/{path}/", body, format="json")
        assert response.status_code == 409, response.data
        assert response.json()["code"] == "template_retired"
        assert "retired" in response.json()["detail"]
    assert not TemplateApplication.objects.exists()

    # The caller's stale copy says live; the service reads the row under its lock.
    with pytest.raises(TemplateRetired):
        enqueue_template_apply(template, project)


def test_apply_accepts_a_superseded_version(
    client: APIClient, publisher: Any, project: Project
) -> None:
    """Superseded is not retired: retrying an apply of v1 must not break when v2 lands."""
    v1, _ = _chain(publisher, 2)
    response = client.post(f"{URL}{v1.pk}/apply/", {"project": str(project.pk)}, format="json")
    assert response.status_code == 202, response.data


@pytest.mark.django_db
def test_the_application_read_says_the_template_was_retired(
    client: APIClient, publisher: Any, project: Project
) -> None:
    [template] = _chain(publisher, 1)
    application = TemplateApplication.objects.create(
        template=template,
        template_name=template.name,
        template_version=1,
        project=project,
        applied_by=publisher,
        status=TemplateApplicationStatus.FAILED,
    )
    url = f"/api/v1/template-applications/{application.pk}/"
    assert client.get(url).json()["template_retired"] is False

    assert client.post(f"{URL}{template.pk}/retire/").status_code == 200
    body = client.get(url)
    assert body.json()["template_retired"] is True
    assert_response_matches_schema(
        load_committed_schema(), body, "/api/v1/template-applications/{id}/", "get"
    )

    # A deleted template is gone, not retired: `template: null` already says so.
    TemplateApplication.objects.filter(pk=application.pk).update(template=None)
    assert client.get(url).json()["template_retired"] is False


@pytest.mark.django_db
def test_the_application_poll_does_not_load_the_template_structure(
    client: APIClient, publisher: Any, project: Project
) -> None:
    """The join is for ``retired_at``; the frozen plan must not ride along every 2s."""
    [template] = _chain(publisher, 1)
    application = TemplateApplication.objects.create(
        template=template,
        template_name=template.name,
        template_version=1,
        project=project,
        applied_by=publisher,
    )
    with CaptureQueriesContext(connection) as queries:
        assert client.get(f"/api/v1/template-applications/{application.pk}/").status_code == 200

    table = ProjectTemplate._meta.db_table
    joined = [q["sql"] for q in queries if f'"{table}"."retired_at"' in q["sql"]]
    assert joined, "the template is no longer joined; this test would pass vacuously"
    assert not any(f'"{table}"."structure"' in q["sql"] for q in queries)


@pytest.mark.django_db(transaction=True)
def test_a_seeded_project_outlives_the_retirement(
    client: APIClient, publisher: Any, project: Project
) -> None:
    [template] = _chain(publisher, 1)
    application = TemplateApplication.objects.create(
        template=template,
        template_name=template.name,
        template_version=1,
        project=project,
        applied_by=publisher,
    )
    # Retired while the job is still queued: it was accepted, so it still runs.
    assert client.post(f"{URL}{template.pk}/retire/").status_code == 200
    apply_template.apply(args=[str(application.pk)])
    application.refresh_from_db()
    assert application.status == TemplateApplicationStatus.SUCCESS
    assert Task.objects.filter(project=project, is_deleted=False).count() == 2

    digest = client.get(f"/api/v1/projects/{project.pk}/template-divergence/")
    assert digest.status_code == 200, digest.data
    assert digest.json()["template_available"] is True
    assert digest.json()["unchanged"] == 2

    undone = client.post(f"/api/v1/template-applications/{application.pk}/undo/")
    assert undone.status_code == 200, undone.data
    assert undone.json()["undo"] == {"deleted": 2, "kept": 0}
    assert not Task.objects.filter(project=project, is_deleted=False).exists()


def test_publishing_the_name_again_continues_the_chain(
    client: APIClient, publisher: Any, project: Project
) -> None:
    _, v2 = _chain(publisher, 2)
    client.post(f"{URL}{v2.pk}/retire/")
    Task.objects.create(project=project, name="Design", duration=5, wbs_path="1")
    body = {"project": str(project.pk), "name": "Rollout"}

    refused = client.post(f"{URL}publish/", body, format="json")
    assert refused.status_code == 409
    assert refused.json()["next_version"] == 3
    assert "(v2, retired)" in refused.json()["detail"]

    v3 = client.post(f"{URL}publish/", {**body, "new_version": True}, format="json")
    assert v3.status_code == 201, v3.data
    assert v3.json()["version"] == 3
    assert _listed(client) == {v3.json()["id"]}
