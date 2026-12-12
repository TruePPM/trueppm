"""Tests for user-defined @mention group CRUD, RBAC, and resolution (ADR-0212, #515)."""

from __future__ import annotations

from datetime import date

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.groups import resolve_user_defined_group_members
from trueppm_api.apps.access.models import ProjectMembership, Role, UserDefinedMentionGroup
from trueppm_api.apps.projects.models import Project

User = get_user_model()


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def project(db: object) -> Project:
    return Project.objects.create(name="Proj", start_date=date(2026, 1, 1))


@pytest.fixture
def other_project(db: object) -> Project:
    return Project.objects.create(name="Other", start_date=date(2026, 1, 1))


def _member(project: Project, username: str, role: int) -> object:
    user = User.objects.create_user(username=username, password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=role)
    return user


@pytest.fixture
def admin_user(project: Project) -> object:
    return _member(project, "admin_u", Role.ADMIN)


@pytest.fixture
def scheduler_user(project: Project) -> object:
    return _member(project, "sched_u", Role.SCHEDULER)


@pytest.fixture
def member_user(project: Project) -> object:
    return _member(project, "member_u", Role.MEMBER)


@pytest.fixture
def viewer_user(project: Project) -> object:
    return _member(project, "viewer_u", Role.VIEWER)


@pytest.fixture
def outsider(db: object) -> object:
    return User.objects.create_user(username="outsider", password="pw")


def _client(user: object) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _url(project: Project) -> str:
    return f"/api/v1/projects/{project.id}/mention-groups/"


# ---------------------------------------------------------------------------
# Create — RBAC + validation
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_admin_can_create_group(project: Project, admin_user: object) -> None:
    resp = _client(admin_user).post(
        _url(project), {"name": "subcontractors", "description": "site subs"}, format="json"
    )
    assert resp.status_code == 201, resp.content
    assert resp.data["name"] == "subcontractors"
    assert resp.data["email_default_on"] is False
    assert resp.data["member_count"] == 0
    assert UserDefinedMentionGroup.objects.filter(project=project, name="subcontractors").exists()


@pytest.mark.django_db
@pytest.mark.parametrize("role_fixture", ["scheduler_user", "member_user", "viewer_user"])
def test_below_admin_cannot_create_group(
    project: Project, request: pytest.FixtureRequest, role_fixture: str
) -> None:
    user = request.getfixturevalue(role_fixture)
    resp = _client(user).post(_url(project), {"name": "subs"}, format="json")
    assert resp.status_code == 403


@pytest.mark.django_db
def test_outsider_cannot_create_group(project: Project, outsider: object) -> None:
    resp = _client(outsider).post(_url(project), {"name": "subs"}, format="json")
    assert resp.status_code in (403, 404)


@pytest.mark.django_db
def test_name_uniqueness_case_insensitive(project: Project, admin_user: object) -> None:
    _client(admin_user).post(_url(project), {"name": "Subs"}, format="json")
    resp = _client(admin_user).post(_url(project), {"name": "subs"}, format="json")
    assert resp.status_code == 400
    assert "already exists" in str(resp.data).lower()


@pytest.mark.django_db
@pytest.mark.parametrize(
    "reserved", ["admins", "owners", "schedulers", "members", "viewers", "all", "scrum-team"]
)
def test_reserved_auto_group_names_rejected(
    project: Project, admin_user: object, reserved: str
) -> None:
    resp = _client(admin_user).post(_url(project), {"name": reserved}, format="json")
    assert resp.status_code == 400
    assert "reserved" in str(resp.data).lower()


@pytest.mark.django_db
def test_leading_at_and_bad_chars_handled(project: Project, admin_user: object) -> None:
    # Leading @ is stripped and stored without it.
    ok = _client(admin_user).post(_url(project), {"name": "@inspectors"}, format="json")
    assert ok.status_code == 201
    assert ok.data["name"] == "inspectors"
    # A space is not a valid mention token.
    bad = _client(admin_user).post(_url(project), {"name": "bad name"}, format="json")
    assert bad.status_code == 400


@pytest.mark.django_db
def test_same_name_allowed_in_different_projects(
    project: Project, other_project: Project, admin_user: object
) -> None:
    # admin_user is admin on `project` only; make them admin on other_project too.
    ProjectMembership.objects.create(project=other_project, user=admin_user, role=Role.ADMIN)
    a = _client(admin_user).post(_url(project), {"name": "subs"}, format="json")
    b = _client(admin_user).post(_url(other_project), {"name": "subs"}, format="json")
    assert a.status_code == 201
    assert b.status_code == 201


# ---------------------------------------------------------------------------
# Rename / delete
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_admin_can_rename_and_delete(project: Project, admin_user: object) -> None:
    group = UserDefinedMentionGroup.objects.create(project=project, name="subs")
    detail = f"{_url(project)}{group.id}/"
    r = _client(admin_user).patch(detail, {"name": "trades"}, format="json")
    assert r.status_code == 200
    assert r.data["name"] == "trades"
    d = _client(admin_user).delete(detail)
    assert d.status_code == 204
    group.refresh_from_db()
    assert group.is_deleted is True


@pytest.mark.django_db
def test_name_reusable_after_soft_delete(project: Project, admin_user: object) -> None:
    # The unique constraint is partial (is_deleted=False), so a deleted group's
    # name is free to reuse — must NOT raise a 500 IntegrityError.
    group = UserDefinedMentionGroup.objects.create(project=project, name="subs")
    _client(admin_user).delete(f"{_url(project)}{group.id}/")
    resp = _client(admin_user).post(_url(project), {"name": "subs"}, format="json")
    assert resp.status_code == 201, resp.content


@pytest.mark.django_db
def test_cannot_delete_group_on_archived_project(project: Project, admin_user: object) -> None:
    # Archived projects are hard read-only; the shared IsProjectNotArchived bypass
    # for "destroy" is re-asserted explicitly in the viewset (RBAC finding).
    group = UserDefinedMentionGroup.objects.create(project=project, name="subs")
    project.is_archived = True
    project.save()
    resp = _client(admin_user).delete(f"{_url(project)}{group.id}/")
    assert resp.status_code == 403
    group.refresh_from_db()
    assert group.is_deleted is False


@pytest.mark.django_db
def test_scheduler_cannot_rename(project: Project, scheduler_user: object) -> None:
    group = UserDefinedMentionGroup.objects.create(project=project, name="subs")
    r = _client(scheduler_user).patch(
        f"{_url(project)}{group.id}/", {"name": "trades"}, format="json"
    )
    assert r.status_code == 403


# ---------------------------------------------------------------------------
# Membership — Scheduler+ manages, cross-project isolation
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_scheduler_can_add_and_remove_member(
    project: Project, scheduler_user: object, member_user: object
) -> None:
    group = UserDefinedMentionGroup.objects.create(project=project, name="subs")
    add = _client(scheduler_user).post(
        f"{_url(project)}{group.id}/add-member/", {"user": str(member_user.pk)}, format="json"
    )
    assert add.status_code == 200, add.content
    assert add.data["member_count"] == 1
    remove = _client(scheduler_user).post(
        f"{_url(project)}{group.id}/remove-member/", {"user": str(member_user.pk)}, format="json"
    )
    assert remove.status_code == 200
    assert remove.data["member_count"] == 0


@pytest.mark.django_db
def test_member_cannot_add_member(
    project: Project, member_user: object, viewer_user: object
) -> None:
    group = UserDefinedMentionGroup.objects.create(project=project, name="subs")
    r = _client(member_user).post(
        f"{_url(project)}{group.id}/add-member/", {"user": str(viewer_user.pk)}, format="json"
    )
    assert r.status_code == 403


@pytest.mark.django_db
def test_cannot_add_non_project_member(
    project: Project, scheduler_user: object, outsider: object
) -> None:
    group = UserDefinedMentionGroup.objects.create(project=project, name="subs")
    r = _client(scheduler_user).post(
        f"{_url(project)}{group.id}/add-member/", {"user": str(outsider.pk)}, format="json"
    )
    assert r.status_code == 400
    assert "not a member" in str(r.data).lower()


@pytest.mark.django_db
def test_membership_add_bumps_server_version(
    project: Project, scheduler_user: object, member_user: object
) -> None:
    group = UserDefinedMentionGroup.objects.create(project=project, name="subs")
    before = group.server_version
    _client(scheduler_user).post(
        f"{_url(project)}{group.id}/add-member/", {"user": str(member_user.pk)}, format="json"
    )
    group.refresh_from_db()
    assert group.server_version > before


@pytest.mark.django_db
def test_group_not_visible_from_other_project(
    project: Project, other_project: Project, admin_user: object
) -> None:
    ProjectMembership.objects.create(project=other_project, user=admin_user, role=Role.ADMIN)
    group = UserDefinedMentionGroup.objects.create(project=project, name="subs")
    # The group's detail is 404 under the WRONG project's URL scope.
    r = _client(admin_user).get(f"{_url(other_project)}{group.id}/")
    assert r.status_code == 404


# ---------------------------------------------------------------------------
# Member payload leak / existence oracle (#4578, security)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_member_payload_has_no_email(project: Project, member_user: object) -> None:
    """The member payload never carries ``email`` — username is enough to @mention
    (#4578). Mirrors the program-scoped test; fixing the class, not the instance."""
    group = UserDefinedMentionGroup.objects.create(project=project, name="subs")
    group.members.add(member_user)

    resp = _client(member_user).get(f"{_url(project)}{group.id}/")
    assert resp.status_code == 200, resp.content
    [member] = resp.data["members"]
    assert member["id"] == member_user.pk
    assert member["username"] == "member_u"
    assert "email" not in member


@pytest.mark.django_db
def test_add_member_unknown_and_unreachable_ids_return_identical_refusal(
    project: Project, scheduler_user: object, outsider: object
) -> None:
    """Unknown id and real-but-not-on-this-project id must be indistinguishable
    (#4578) — otherwise the endpoint is a user-id existence oracle for any
    Scheduler+ caller."""
    group = UserDefinedMentionGroup.objects.create(project=project, name="subs")
    unknown_id = outsider.pk + 999_999

    unknown = _client(scheduler_user).post(
        f"{_url(project)}{group.id}/add-member/", {"user": str(unknown_id)}, format="json"
    )
    unreachable = _client(scheduler_user).post(
        f"{_url(project)}{group.id}/add-member/", {"user": str(outsider.pk)}, format="json"
    )
    assert unknown.status_code == 400
    assert unreachable.status_code == 400
    assert unknown.data == unreachable.data


@pytest.mark.django_db
def test_add_member_rejects_inactive_user_like_an_unknown_id(
    project: Project, scheduler_user: object, member_user: object
) -> None:
    """An inactive account must refuse identically to an unknown id (#4578) — it
    must not confirm the account exists."""
    group = UserDefinedMentionGroup.objects.create(project=project, name="subs")
    member_user.is_active = False
    member_user.save(update_fields=["is_active"])
    unknown_id = member_user.pk + 999_999

    unknown = _client(scheduler_user).post(
        f"{_url(project)}{group.id}/add-member/", {"user": str(unknown_id)}, format="json"
    )
    inactive_resp = _client(scheduler_user).post(
        f"{_url(project)}{group.id}/add-member/", {"user": str(member_user.pk)}, format="json"
    )
    assert inactive_resp.status_code == 400
    assert unknown.data == inactive_resp.data
    assert not group.members.filter(pk=member_user.pk).exists()


# ---------------------------------------------------------------------------
# Mute — any member, self only
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_viewer_can_mute_and_unmute(project: Project, viewer_user: object) -> None:
    group = UserDefinedMentionGroup.objects.create(project=project, name="subs")
    detail = f"{_url(project)}{group.id}/"
    m = _client(viewer_user).post(f"{detail}mute/", {}, format="json")
    assert m.status_code == 200
    assert m.data["muted_by_me"] is True
    assert group.muted_by.filter(pk=viewer_user.pk).exists()
    u = _client(viewer_user).post(f"{detail}unmute/", {}, format="json")
    assert u.status_code == 200
    assert u.data["muted_by_me"] is False


# ---------------------------------------------------------------------------
# Resolver — snapshot-at-write + active-member filtering
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_resolver_returns_current_members(
    project: Project, member_user: object, scheduler_user: object
) -> None:
    group = UserDefinedMentionGroup.objects.create(project=project, name="subs")
    group.members.add(member_user, scheduler_user)
    resolved = resolve_user_defined_group_members(project.id, "subs")
    assert resolved is not None
    assert set(resolved) == {member_user.pk, scheduler_user.pk}


@pytest.mark.django_db
def test_resolver_case_insensitive_and_unknown(project: Project, member_user: object) -> None:
    group = UserDefinedMentionGroup.objects.create(project=project, name="Subs")
    group.members.add(member_user)
    assert resolve_user_defined_group_members(project.id, "subs") == [member_user.pk]
    # A name with no live group resolves to None (caller treats as unknown user).
    assert resolve_user_defined_group_members(project.id, "nope") is None


@pytest.mark.django_db
def test_resolver_excludes_departed_members(project: Project, member_user: object) -> None:
    group = UserDefinedMentionGroup.objects.create(project=project, name="subs")
    group.members.add(member_user)
    # Member leaves the project (soft-deleted membership) — the lingering M2M row
    # must NOT resolve to a notification target.
    ProjectMembership.objects.filter(project=project, user=member_user).update(is_deleted=True)
    assert resolve_user_defined_group_members(project.id, "subs") == []


@pytest.mark.django_db
def test_deleted_group_does_not_resolve(project: Project, member_user: object) -> None:
    group = UserDefinedMentionGroup.objects.create(project=project, name="subs")
    group.members.add(member_user)
    group.is_deleted = True
    group.save()
    assert resolve_user_defined_group_members(project.id, "subs") is None


# ---------------------------------------------------------------------------
# Non-object request body (#3278)
# ---------------------------------------------------------------------------


@pytest.mark.django_db
@pytest.mark.parametrize("body", [[{"user": "x"}], [], "scalar", 42])
def test_add_member_rejects_a_non_object_body(
    project: Project, admin_user: object, body: object
) -> None:
    """400, never 500 — and never the "field is required" answer for a bad envelope.

    The pre-#3278 idiom here was ``(self.request.data or {}).get("user")``, which
    is the reason this is the one site in that change whose behaviour moved by
    more than 500 → 400. ``or {}`` swallowed the *falsy* non-objects (``[]``,
    ``""``, ``null``) into an empty dict and answered "this field is required",
    which describes a field on a body that has no fields. Only a **non-empty**
    list reached ``.get`` and 500'd. So both halves are pinned here: the empty
    list used to be a misleading 400 and the populated one used to be a crash,
    and they now give the same, accurate answer.
    """
    group = UserDefinedMentionGroup.objects.create(project=project, name="subs")
    resp = _client(admin_user).post(
        f"/api/v1/projects/{project.id}/mention-groups/{group.id}/add-member/",
        body,
        format="json",
    )
    assert resp.status_code == 400, resp.content
    assert resp.data == {
        "code": "invalid_body",
        "detail": "Request body must be a JSON object.",
    }


@pytest.mark.django_db
def test_add_member_still_reports_a_missing_field_on_a_real_object(
    project: Project, admin_user: object
) -> None:
    """The negative control: `{}` is a valid envelope, so the field answer stands."""
    group = UserDefinedMentionGroup.objects.create(project=project, name="subs")
    resp = _client(admin_user).post(
        f"/api/v1/projects/{project.id}/mention-groups/{group.id}/add-member/",
        {},
        format="json",
    )
    assert resp.status_code == 400, resp.content
    assert "user" in resp.data


@pytest.mark.django_db
def test_a_non_admin_is_refused_before_the_body_is_inspected(
    project: Project, member_user: object
) -> None:
    """403 beats 400 — the guard must not become a membership oracle.

    A caller without the role gets the same 403 for a malformed body as for a
    well-formed one, so the new envelope check cannot be used to probe whether a
    group id is real.
    """
    group = UserDefinedMentionGroup.objects.create(project=project, name="subs")
    for body in ([{"user": "x"}], {"user": "x"}):
        resp = _client(member_user).post(
            f"/api/v1/projects/{project.id}/mention-groups/{group.id}/add-member/",
            body,
            format="json",
        )
        assert resp.status_code == 403, (body, resp.content)


# ---------------------------------------------------------------------------
# Permission-layer declaration (#4579)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("action_name", "expected"),
    [
        ("create", "IsProjectAdmin"),
        ("update", "IsProjectAdmin"),
        ("partial_update", "IsProjectAdmin"),
        ("destroy", "IsProjectAdmin"),
        ("add_member", "IsProjectScheduler"),
        ("remove_member", "IsProjectScheduler"),
    ],
)
def test_role_floor_is_declared_at_the_permission_layer(action_name: str, expected: str) -> None:
    from trueppm_api.apps.access.views import UserDefinedMentionGroupViewSet

    view = UserDefinedMentionGroupViewSet()
    view.action = action_name
    names = [type(p).__name__ for p in view.get_permissions()]
    assert expected in names


@pytest.mark.parametrize("action_name", ["list", "retrieve", "mute", "unmute"])
def test_read_and_mute_actions_declare_no_role_floor(action_name: str) -> None:
    from trueppm_api.apps.access.views import UserDefinedMentionGroupViewSet

    view = UserDefinedMentionGroupViewSet()
    view.action = action_name
    names = [type(p).__name__ for p in view.get_permissions()]
    assert "IsProjectAdmin" not in names
    assert "IsProjectScheduler" not in names


@pytest.mark.django_db
@pytest.mark.parametrize("role_fixture", ["member_user", "viewer_user"])
def test_below_scheduler_refused_by_permission_class_on_roster_actions(
    project: Project,
    admin_user: object,
    request: pytest.FixtureRequest,
    role_fixture: str,
) -> None:
    group = UserDefinedMentionGroup.objects.create(
        project=project, name="subs", created_by=admin_user
    )
    user = request.getfixturevalue(role_fixture)
    resp = _client(user).post(
        f"{_url(project)}{group.id}/add-member/", {"user": user.pk}, format="json"
    )
    assert resp.status_code == 403
    # The permission class's message, not the in-body detail, proves the layer fired.
    assert "Resource Manager" in str(resp.data["detail"])


@pytest.mark.django_db
def test_scheduler_refused_by_permission_class_on_lifecycle(
    project: Project, scheduler_user: object
) -> None:
    resp = _client(scheduler_user).post(_url(project), {"name": "subs"}, format="json")
    assert resp.status_code == 403
    assert "Project Manager" in str(resp.data["detail"])


# ---------------------------------------------------------------------------
# #4658: bare-array ceiling — body stays a bare list, truncation rides headers
# ---------------------------------------------------------------------------


def test_list_over_ceiling_truncates_and_flags_headers(
    project: Project, admin_user: object, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("trueppm_api.core.bounded_list.BARE_LIST_ROW_CEILING", 2)
    for i in range(3):
        UserDefinedMentionGroup.objects.create(project=project, name=f"g{i}")
    resp = _client(admin_user).get(_url(project))
    assert resp.status_code == 200
    assert isinstance(resp.data, list)
    assert len(resp.data) == 2
    assert resp["X-Truncated"] == "true"
    assert resp["X-Total-Count"] == "3"


def test_list_under_ceiling_has_no_truncation_headers(project: Project, admin_user: object) -> None:
    UserDefinedMentionGroup.objects.create(project=project, name="g0")
    resp = _client(admin_user).get(_url(project))
    assert resp.status_code == 200
    assert "X-Truncated" not in resp
    assert "X-Total-Count" not in resp
