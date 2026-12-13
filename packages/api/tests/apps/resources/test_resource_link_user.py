"""POST/DELETE /resources/{id}/link-user/ — link a resource to a user account (#5237).

``Resource.user`` is the sole identity test behind ``is_me`` and "My tasks" since
#3665, and it is read-only on the serializer, so this action is the only way a
resource created after that upgrade can become anybody's.
"""

from __future__ import annotations

import secrets
from datetime import date
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import SCOPE_API_FULL, ApiToken, Calendar, Project
from trueppm_api.apps.resources.models import Resource
from trueppm_api.apps.workspace.models import (
    AuditEvent,
    AuditEventType,
    MemberStatus,
    Workspace,
    WorkspaceMembership,
    WorkspaceRole,
)

User = get_user_model()

pytestmark = pytest.mark.django_db


def _ws_role(user: Any, role: int, status: str = MemberStatus.ACTIVE) -> None:
    ws = Workspace.objects.first() or Workspace.objects.create()
    WorkspaceMembership.objects.create(workspace=ws, user=user, role=role, status=status)


def _client(user: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _url(resource: Resource) -> str:
    return f"/api/v1/resources/{resource.pk}/link-user/"


@pytest.fixture
def admin() -> Any:
    user = User.objects.create_user(username="ws_admin", password="pw", email="a@x.test")
    _ws_role(user, WorkspaceRole.ADMIN)
    return user


@pytest.fixture
def person() -> Any:
    return User.objects.create_user(
        username="maria", password="pw", email="maria@x.test", first_name="Maria"
    )


@pytest.fixture
def resource() -> Resource:
    # Created with no user, exactly like a post-#3665 POST /resources/ or an import.
    return Resource.objects.create(name="Maria Chen", email="maria@x.test")


def test_admin_links_and_resource_becomes_me(admin: Any, person: Any, resource: Resource) -> None:
    resp = _client(admin).post(_url(resource), {"user": person.pk}, format="json")
    assert resp.status_code == 200, resp.content
    assert resp.json()["user"] == person.pk
    resource.refresh_from_db()
    assert resource.user_id == person.pk

    # The acceptance line: made "mine" without database access.
    mine = _client(person).get(f"/api/v1/resources/{resource.pk}/")
    assert mine.json()["is_me"] is True

    event = AuditEvent.objects.get(event_type=AuditEventType.RESOURCE_USER_LINKED)
    assert event.actor_id == admin.pk
    assert event.target_id == resource.pk
    assert event.target_label == "Maria Chen"
    assert event.metadata["user_id"] == person.pk
    assert event.metadata["user_label"] == "Maria"
    assert event.metadata["previous_user_id"] is None


def test_admin_unlinks_and_audit_records_previous(
    admin: Any, person: Any, resource: Resource
) -> None:
    resource.user = person
    resource.save()
    resp = _client(admin).delete(_url(resource))
    assert resp.status_code == 200, resp.content
    assert resp.json()["user"] is None
    resource.refresh_from_db()
    assert resource.user_id is None
    event = AuditEvent.objects.get(event_type=AuditEventType.RESOURCE_USER_UNLINKED)
    assert event.metadata == {"previous_user_id": person.pk, "previous_user_label": "Maria"}
    assert _client(person).get(f"/api/v1/resources/{resource.pk}/").json()["is_me"] is False


def test_unchanged_link_writes_no_audit_row(admin: Any, person: Any, resource: Resource) -> None:
    resource.user = person
    resource.save()
    version = Resource.objects.get(pk=resource.pk).server_version
    assert (
        _client(admin).post(_url(resource), {"user": person.pk}, format="json").status_code == 200
    )
    unlinked = Resource.objects.create(name="Spare")
    assert _client(admin).delete(_url(unlinked)).status_code == 200
    assert not AuditEvent.objects.filter(
        event_type__in=[AuditEventType.RESOURCE_USER_LINKED, AuditEventType.RESOURCE_USER_UNLINKED]
    ).exists()
    assert Resource.objects.get(pk=resource.pk).server_version == version


def test_relink_to_another_user_records_previous(
    admin: Any, person: Any, resource: Resource
) -> None:
    resource.user = person
    resource.save()
    other = User.objects.create_user(username="lee", password="pw", email="lee@x.test")
    resp = _client(admin).post(_url(resource), {"user": other.pk}, format="json")
    assert resp.status_code == 200
    event = AuditEvent.objects.get(event_type=AuditEventType.RESOURCE_USER_LINKED)
    assert event.metadata["previous_user_id"] == person.pk
    assert event.metadata["user_id"] == other.pk


@pytest.mark.parametrize("deactivated", [False, True])
def test_refuses_user_who_already_has_a_linked_resource(
    admin: Any, person: Any, resource: Resource, deactivated: bool
) -> None:
    """One resource per account — a deactivated one counts, since restore brings it back."""
    Resource.objects.create(name="Maria (old)", user=person, is_deleted=deactivated)
    resp = _client(admin).post(_url(resource), {"user": person.pk}, format="json")
    assert resp.status_code == 409
    body = resp.json()
    assert body["code"] == "user_already_linked"
    assert "Maria (old)" in body["detail"]
    resource.refresh_from_db()
    assert resource.user_id is None
    assert not AuditEvent.objects.filter(event_type=AuditEventType.RESOURCE_USER_LINKED).exists()


def test_deactivated_resource_stale_link_can_be_removed(admin: Any, person: Any) -> None:
    stale = Resource.objects.create(name="Maria (old)", user=person, is_deleted=True)
    assert _client(admin).delete(_url(stale)).status_code == 200
    stale.refresh_from_db()
    assert stale.user_id is None


def test_refuses_missing_inactive_and_deactivated_users(admin: Any, resource: Resource) -> None:
    c = _client(admin)
    assert c.post(_url(resource), {"user": 999_999}, format="json").json()["code"] == (
        "user_not_found"
    )
    inactive = User.objects.create_user(username="gone", password="pw", is_active=False)
    assert c.post(_url(resource), {"user": inactive.pk}, format="json").status_code == 400
    ws_off = User.objects.create_user(username="off", password="pw")
    _ws_role(ws_off, WorkspaceRole.MEMBER, MemberStatus.DEACTIVATED)
    resp = c.post(_url(resource), {"user": ws_off.pk}, format="json")
    assert resp.status_code == 400
    assert resp.json()["code"] == "user_deactivated"
    assert c.post(_url(resource), {"user": "abc"}, format="json").status_code == 400
    assert c.post(_url(resource), {}, format="json").status_code == 400
    resource.refresh_from_db()
    assert resource.user_id is None


def test_unknown_resource_is_404(admin: Any, person: Any) -> None:
    resp = _client(admin).post(
        "/api/v1/resources/00000000-0000-0000-0000-000000000000/link-user/",
        {"user": person.pk},
        format="json",
    )
    assert resp.status_code == 404


def test_project_owner_without_workspace_role_is_refused(person: Any, resource: Resource) -> None:
    """The self-grantable org-admin derivation (#3569) must not reach the link."""
    owner = User.objects.create_user(username="proj_owner", password="pw")
    cal = Calendar.objects.create(name="Std")
    project = Project.objects.create(name="P", calendar=cal, start_date=date(2026, 1, 5))
    ProjectMembership.objects.create(user=owner, project=project, role=Role.OWNER)
    c = _client(owner)
    assert c.post(_url(resource), {"user": owner.pk}, format="json").status_code == 403
    assert c.delete(_url(resource)).status_code == 403
    resource.refresh_from_db()
    assert resource.user_id is None


def test_unauthenticated_is_refused(resource: Resource, person: Any) -> None:
    resp = APIClient().post(_url(resource), {"user": person.pk}, format="json")
    assert resp.status_code in (401, 403)


def test_user_field_is_admin_only_and_read_only(
    admin: Any, person: Any, resource: Resource
) -> None:
    resource.user = person
    resource.save()
    assert _client(admin).get(f"/api/v1/resources/{resource.pk}/").json()["user"] == person.pk
    # Not even the linked person reads the id: their own link is answered by is_me.
    assert "user" not in _client(person).get(f"/api/v1/resources/{resource.pk}/").json()
    # A PATCH that changes ``user`` is refused and names the action — DRF would
    # otherwise ignore the read-only key and the 200 would read as a saved link.
    other = User.objects.create_user(username="other", password="pw")
    url = f"/api/v1/resources/{resource.pk}/"
    resp = _client(admin).patch(url, {"user": other.pk}, format="json")
    assert resp.status_code == 400
    assert "link-user" in resp.json()["user"][0]
    resource.refresh_from_db()
    assert resource.user_id == person.pk
    # Echoing the current value (a GET-then-PUT round trip) still saves.
    resp = _client(admin).patch(url, {"user": person.pk, "job_role": "Lead"}, format="json")
    assert resp.status_code == 200, resp.content
    # And a create cannot smuggle a link in either.
    resp = _client(admin).post("/api/v1/resources/", {"name": "N", "user": other.pk}, format="json")
    assert resp.status_code == 400


def _full_token_client(user: Any) -> APIClient:
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    ApiToken.objects.create(
        owner=user,
        name="full",
        scopes=[SCOPE_API_FULL],
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        created_by=user,
    )
    c = APIClient()
    c.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return c


def test_admin_full_scope_token_cannot_link(admin: Any, person: Any, resource: Resource) -> None:
    """Linking mints task-assignee authority a token revocation does not undo (#3847)."""
    resp = _full_token_client(admin).post(_url(resource), {"user": person.pk}, format="json")
    assert resp.status_code == 403
    resource.refresh_from_db()
    assert resource.user_id is None
    assert not AuditEvent.objects.filter(event_type=AuditEventType.RESOURCE_USER_LINKED).exists()


def test_admin_full_scope_token_can_unlink(admin: Any, person: Any) -> None:
    """Unlinking only removes authority, so it stays token-reachable like a member DELETE."""
    linked = Resource.objects.create(name="Linked", user=person)
    resp = _full_token_client(admin).delete(_url(linked))
    assert resp.status_code == 200, resp.content
    linked.refresh_from_db()
    assert linked.user_id is None
