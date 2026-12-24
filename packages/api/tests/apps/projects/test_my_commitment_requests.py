"""Commitment-change requests waiting on me, and the sprint band's slip count (#5250).

ADR-1485 D8: My Work shows a pending count with the oldest request's age, and the
sprint band counts pending date slips beside injected scope. Both decide in place
through the existing ``scope-changes/{id}/accept|reject/`` routes.
"""

from __future__ import annotations

from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    Calendar,
    Project,
    ScopeChangeKind,
    ScopeChangeStatus,
    Sprint,
    SprintScopeChange,
    SprintState,
    Task,
    format_qualified_task_ref,
)
from trueppm_api.apps.projects.services import (
    ScopeAcceptForbidden,
    accept_authority_project_ids,
    assert_scope_gate_for_project,
)
from trueppm_api.apps.teams.models import Team, TeamMembership

User = get_user_model()
pytestmark = pytest.mark.django_db

URL = "/api/v1/me/commitment-requests/"
SPRINT_START = date(2026, 1, 5)
SPRINT_END = date(2026, 1, 16)
LATE = date(2026, 1, 21)


@pytest.fixture(autouse=True)
def _no_broker() -> Any:
    with (
        patch("trueppm_api.apps.projects.views._enqueue_recalculate"),
        patch("trueppm_api.apps.scheduling.services.enqueue_recalculate"),
        patch("trueppm_api.apps.projects.views._dispatch_webhooks"),
    ):
        yield


def _project(name: str) -> Project:
    cal = Calendar.objects.create(name=f"Cal {name}")
    return Project.objects.create(name=name, start_date=date(2026, 1, 1), calendar=cal)


def _user(name: str, project: Project | None = None, role: int | None = None) -> Any:
    user = User.objects.create_user(username=name, password="pw")
    if project is not None and role is not None:
        ProjectMembership.objects.create(project=project, user=user, role=role)
    return user


def _sprint(project: Project) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name=f"{project.name} S1",
        start_date=SPRINT_START,
        finish_date=SPRINT_END,
        state=SprintState.ACTIVE,
    )


def _slip(project: Project, sprint: Sprint, name: str, by: Any) -> SprintScopeChange:
    task = Task.objects.create(
        project=project, name=name, planned_start=SPRINT_START, duration=3, sprint=sprint
    )
    return SprintScopeChange.objects.create(
        task=task,
        sprint=sprint,
        subtask_name=name,
        added_by=by,
        kind=ScopeChangeKind.SLIP,
        proposed_start=SPRINT_START,
        proposed_finish=LATE,
        proposed_duration=8,
        base_start=SPRINT_START,
        base_duration=3,
    )


def _injection(project: Project, sprint: Sprint, name: str, by: Any) -> SprintScopeChange:
    task = Task.objects.create(
        project=project, name=name, duration=1, sprint=sprint, sprint_pending=True
    )
    return SprintScopeChange.objects.create(
        task=task, sprint=sprint, subtask_name=name, added_by=by
    )


def _client(user: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def _facet(project: Project, user: Any, **flags: bool) -> None:
    team = Team.objects.filter(project=project, is_default=True, is_deleted=False).first()
    if team is None:
        team = Team.objects.create(project=project, name="Team", is_default=True)
    TeamMembership.objects.update_or_create(team=team, user=user, defaults=flags)


@pytest.fixture
def world() -> dict[str, Any]:
    project = _project("Alpha")
    other = _project("Beta")
    admin = _user("cr_admin", project, Role.ADMIN)
    member = _user("cr_member", project, Role.MEMBER)
    sprint = _sprint(project)
    other_sprint = _sprint(other)
    other_admin = _user("cr_other_admin", other, Role.ADMIN)
    return {
        "project": project,
        "other": other,
        "admin": admin,
        "member": member,
        "sprint": sprint,
        "other_sprint": other_sprint,
        "other_admin": other_admin,
    }


def test_empty_envelope_when_nothing_waits(world: dict[str, Any]) -> None:
    body = _client(world["admin"]).get(URL).json()
    assert body["pending_count"] == 0
    assert body["slip_count"] == 0
    assert body["oldest_requested_at"] is None
    assert body["oldest_age_seconds"] is None
    assert body["requests"] == []
    assert body["truncated"] is False


def test_counts_both_kinds_with_the_oldest_age(world: dict[str, Any]) -> None:
    p, s, m = world["project"], world["sprint"], world["member"]
    old = _slip(p, s, "Old slip", m)
    _injection(p, s, "Added", m)
    SprintScopeChange.objects.filter(pk=old.pk).update(
        added_at=timezone.now() - timezone.timedelta(days=4)
    )
    # Decided and deleted-task rows are not waiting on anyone.
    gone = _slip(p, s, "Gone", m)
    Task.objects.filter(pk=gone.task_id).update(is_deleted=True)
    decided = _slip(p, s, "Decided", m)
    SprintScopeChange.objects.filter(pk=decided.pk).update(status=ScopeChangeStatus.REJECTED)

    body = _client(world["admin"]).get(URL).json()
    assert body["pending_count"] == 2
    assert body["slip_count"] == 1
    assert body["injection_count"] == 1
    assert body["oldest_age_seconds"] >= 4 * 86400
    first = body["requests"][0]
    assert first["id"] == str(old.pk)
    assert first["kind"] == "slip"
    assert first["project_id"] == str(p.pk)
    assert first["project_name"] == "Alpha"
    assert first["sprint_id"] == str(s.pk)
    assert first["proposed_finish"] == LATE.isoformat()
    assert first["requested_by"] == m.pk
    assert first["task_qualified_id"] == format_qualified_task_ref(old.task)

    slips = _client(world["admin"]).get(URL, {"kind": "slip"}).json()
    assert slips["pending_count"] == 1
    by_sprint = _client(world["admin"]).get(URL, {"sprint": str(world["other_sprint"].pk)}).json()
    assert by_sprint["pending_count"] == 0


@pytest.mark.parametrize("role", [Role.VIEWER, Role.MEMBER, Role.SCHEDULER])
def test_below_the_bar_sees_nothing(world: dict[str, Any], role: int) -> None:
    _slip(world["project"], world["sprint"], "Slip", world["member"])
    user = _user(f"cr_role_{role}", world["project"], role)
    assert _client(user).get(URL).json()["pending_count"] == 0


def test_non_member_and_other_projects_do_not_leak(world: dict[str, Any]) -> None:
    _slip(world["project"], world["sprint"], "Alpha slip", world["member"])
    beta = _slip(world["other"], world["other_sprint"], "Beta slip", world["other_admin"])

    stranger = _user("cr_stranger")
    assert _client(stranger).get(URL).json()["pending_count"] == 0

    # Admin on Alpha does not see Beta's request, even when asking for Beta's sprint.
    alpha_admin = _client(world["admin"])
    assert [r["project_name"] for r in alpha_admin.get(URL).json()["requests"]] == ["Alpha"]
    asked = alpha_admin.get(URL, {"sprint": str(world["other_sprint"].pk)}).json()
    assert asked["pending_count"] == 0
    assert [r["id"] for r in _client(world["other_admin"]).get(URL).json()["requests"]] == [
        str(beta.pk)
    ]


def test_revoked_and_archived_and_trashed_projects_drop_out(world: dict[str, Any]) -> None:
    _slip(world["project"], world["sprint"], "Slip", world["member"])
    admin = world["admin"]
    Project.objects.filter(pk=world["project"].pk).update(is_archived=True)
    assert _client(admin).get(URL).json()["pending_count"] == 0
    Project.objects.filter(pk=world["project"].pk).update(is_archived=False)
    ProjectMembership.objects.filter(user=admin).update(is_deleted=True)
    assert _client(admin).get(URL).json()["pending_count"] == 0


def test_facet_holder_sees_requests(world: dict[str, Any]) -> None:
    _slip(world["project"], world["sprint"], "Slip", world["member"])
    po = _user("cr_po", world["project"], Role.MEMBER)
    _facet(world["project"], po, is_product_owner=True)
    assert _client(po).get(URL).json()["pending_count"] == 1
    # A revoked member's residual facet row confers nothing (#3386).
    ProjectMembership.objects.filter(user=po).update(is_deleted=True)
    assert _client(po).get(URL).json()["pending_count"] == 0


def test_set_helper_agrees_with_the_gate(world: dict[str, Any]) -> None:
    """The list must name exactly the projects the decision gate would let through."""
    p = world["project"]
    sm = _user("cr_sm", p, Role.MEMBER)
    _facet(p, sm, is_scrum_master=True)
    plain = _user("cr_plain", p, Role.MEMBER)
    for user in (world["admin"], world["member"], sm, plain, world["other_admin"]):
        for project in (p, world["other"]):
            try:
                assert_scope_gate_for_project(project.pk, user)
                allowed = True
            except ScopeAcceptForbidden:
                allowed = False
            assert (project.pk in accept_authority_project_ids(user)) is allowed


def test_bad_params_are_400_not_500(world: dict[str, Any]) -> None:
    client = _client(world["admin"])
    assert client.get(URL, {"sprint": "nope"}).status_code == 400
    assert client.get(URL, {"kind": "other"}).status_code == 400


def test_anonymous_is_refused() -> None:
    assert APIClient().get(URL).status_code == 401


def test_decide_in_place_then_the_count_drops_and_a_resubmit_is_a_noop(
    world: dict[str, Any],
) -> None:
    p, s, m = world["project"], world["sprint"], world["member"]
    accept = _slip(p, s, "Accept me", m)
    decline = _slip(p, s, "Decline me", m)
    admin = _client(world["admin"])
    assert admin.get(URL).json()["slip_count"] == 2

    assert admin.post(f"/api/v1/scope-changes/{decline.pk}/reject/", {}).status_code == 200
    # Double submit: the row is already decided, so the second call changes nothing.
    assert admin.post(f"/api/v1/scope-changes/{decline.pk}/reject/", {}).status_code == 200
    decline.refresh_from_db()
    assert decline.status == ScopeChangeStatus.REJECTED
    assert decline.decided_by_id == world["admin"].pk

    res = admin.post(f"/api/v1/scope-changes/{accept.pk}/accept/", {"reason": "agreed"})
    assert res.status_code == 200, res.content
    accept.refresh_from_db()
    assert accept.status == ScopeChangeStatus.ACCEPTED
    assert admin.get(URL).json()["pending_count"] == 0

    # Below the bar, the in-place decision is refused by the existing gate.
    again = _slip(p, s, "Member tries", m)
    res = _client(m).post(f"/api/v1/scope-changes/{again.pk}/accept/", {})
    assert res.status_code == 403


def test_sprint_band_counts_pending_slips(world: dict[str, Any]) -> None:
    p, s, m = world["project"], world["sprint"], world["member"]
    admin = _client(world["admin"])
    detail_url = f"/api/v1/sprints/{s.pk}/"
    assert admin.get(detail_url).data["pending_slip_count"] == 0
    _slip(p, s, "One", m)
    _slip(p, s, "Two", m)
    _injection(p, s, "Added", m)
    gone = _slip(p, s, "Gone", m)
    Task.objects.filter(pk=gone.task_id).update(is_deleted=True)

    detail = admin.get(detail_url).data
    listed = admin.get(f"/api/v1/projects/{p.pk}/sprints/").data
    results = listed["results"] if isinstance(listed, dict) else listed
    from_list = next(x for x in results if str(x["id"]) == str(s.pk))
    assert detail["pending_slip_count"] == 2
    assert from_list["pending_slip_count"] == 2
    # The slip count must not fan out the task counts sharing the queryset.
    assert from_list["pending_count"] == detail["pending_count"] == 1


# ---------------------------------------------------------------------------
# API-token callers: the default authentication stack admits
# ``OwnerScopedApiTokenAuthentication`` and this view only asks ``IsAuthenticated``,
# so what a scoped token gets is pinned here rather than assumed.
# ---------------------------------------------------------------------------

_RAW = "tppm_" + "0123456789abcdef" * 4


def _bearer_client(raw: str = _RAW) -> APIClient:
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return client


def _mint_token(creator: Any, **scope: Any) -> Any:
    from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
    from trueppm_api.apps.projects.models import ApiToken

    return ApiToken.objects.create(
        name="Integration",
        token_prefix=_RAW[len(TOKEN_PREFIX) :][:8],
        token_hash=sha256_hex(_RAW),
        created_by=creator,
        **scope,
    )


class TestApiTokenCallers:
    def test_project_scoped_token_is_refused_not_served_the_owners_list(
        self, world: dict[str, Any]
    ) -> None:
        _slip(world["project"], world["sprint"], "Slip", world["member"])
        _mint_token(world["admin"], project=world["project"])
        resp = _bearer_client().get(URL)
        assert resp.status_code == 401
        assert resp.json()["refusal"]["constraint"] == "token_identity"

    def test_program_scoped_token_is_refused_not_served_the_owners_list(
        self, world: dict[str, Any]
    ) -> None:
        from trueppm_api.apps.projects.models import Program

        _slip(world["project"], world["sprint"], "Slip", world["member"])
        program = Program.objects.create(name="Prog")
        _mint_token(world["admin"], program=program, project=None)
        resp = _bearer_client().get(URL)
        assert resp.status_code == 401
        assert resp.json()["refusal"]["constraint"] == "token_identity"
