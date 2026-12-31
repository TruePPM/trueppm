"""Workspace area switches on ``/workspace/`` (ADR-1460, #4888).

Covers the server fact (``capabilities[]``, default on), who may flip a switch
(workspace Admin with a person's session, never a token), the audit row, the
active-sprint confirmation, and the one place a hide-only switch reaches the API:
resolved project views, where an off area is ``binding: enforced``.
"""

from __future__ import annotations

import secrets
import time
from datetime import date, timedelta
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.agents.models import AgentAction, AgentActionVerdict
from trueppm_api.apps.notifications.models import (
    Notification,
    NotificationChannel,
    NotificationEventType,
    NotificationPreference,
)
from trueppm_api.apps.profiles.models import UserProfile
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import (
    SCOPE_LEGACY_FULL,
    SCOPE_MCP_READ,
    ApiToken,
    Calendar,
    Project,
    Sprint,
    SprintState,
    Task,
)
from trueppm_api.apps.webhooks.models import Webhook, WebhookDelivery
from trueppm_api.apps.workspace.models import (
    AuditEvent,
    AuditEventType,
    Workspace,
    WorkspaceMembership,
    WorkspaceRole,
)

User = get_user_model()
URL = "/api/v1/workspace/"
#: The route the MCP tool ``get_workspace_capabilities`` reads. ``GET /workspace/``
#: takes only a full-access token, so an ``mcp:read`` token got 401 there.
CAP_URL = "/api/v1/workspace/capabilities/"


def _user(name: str, role: str) -> Any:
    user = User.objects.create_user(username=name, password="pw")
    WorkspaceMembership.objects.create(workspace=Workspace.load(), user=user, role=role)
    return user


@pytest.fixture
def admin(db: object) -> Any:
    return _user("cap_admin", WorkspaceRole.ADMIN)


@pytest.fixture
def member(db: object) -> Any:
    return _user("cap_member", WorkspaceRole.MEMBER)


def _session(user: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def _bearer(owner: Any, scope: str = SCOPE_LEGACY_FULL) -> APIClient:
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    ApiToken.objects.create(
        owner=owner,
        name="pat",
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        created_by=owner,
        scopes=[scope],
        expires_at=timezone.now() + timedelta(days=30),
    )
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return client


def _caps(data: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {c["key"]: c for c in data["capabilities"]}


def test_every_area_is_on_by_default_and_only_agents_is_enforced(member: Any) -> None:
    resp = _session(member).get(URL)
    assert resp.status_code == 200
    caps = resp.data["capabilities"]
    assert [c["key"] for c in caps] == ["agile", "resources", "time_cost", "agents"]
    assert all(c["enabled"] for c in caps)
    assert {c["key"] for c in caps if c["enforced"]} == {"agents"}
    assert all(c["changed_by"] is None and c["changed_at"] is None for c in caps)
    ws = Workspace.load()
    assert (ws.agile_enabled, ws.resources_enabled, ws.time_cost_enabled) == (True, True, True)


def test_agents_switch_is_mcp_enabled(admin: Any) -> None:
    Workspace.objects.filter(singleton_key=1).update(mcp_enabled=False)
    assert _caps(_session(admin).get(URL).data)["agents"]["enabled"] is False


def test_member_cannot_turn_an_area_off(member: Any) -> None:
    resp = _session(member).patch(URL, {"agile_enabled": False}, format="json")
    assert resp.status_code == 403
    assert Workspace.load().agile_enabled is True


def test_admin_turns_an_area_off_with_an_audited_reason(admin: Any) -> None:
    resp = _session(admin).patch(
        URL,
        {"resources_enabled": False, "capability_reason": "We do not level here"},
        format="json",
    )
    assert resp.status_code == 200, resp.data
    assert "capability_reason" not in resp.data
    assert Workspace.load().resources_enabled is False
    event = AuditEvent.objects.get(event_type=AuditEventType.CAPABILITY_CHANGED)
    assert event.metadata == {
        "key": "resources",
        "enabled": False,
        "reason": "We do not level here",
    }
    cap = _caps(_session(admin).get(URL).data)["resources"]
    assert cap["enabled"] is False
    assert cap["changed_by"] == event.actor_label
    assert cap["changed_at"] is not None
    assert _caps(_session(admin).get(CAP_URL).data)["resources"]["changed_by"] == (
        event.actor_label
    )


def test_a_no_op_write_records_no_switch_change(admin: Any) -> None:
    resp = _session(admin).patch(URL, {"agile_enabled": True}, format="json")
    assert resp.status_code == 200
    assert not AuditEvent.objects.filter(event_type=AuditEventType.CAPABILITY_CHANGED).exists()


@pytest.mark.parametrize("field", ["agile_enabled", "mcp_enabled"])
def test_a_token_sending_an_unchanged_switch_is_still_refused(admin: Any, field: str) -> None:
    """The rule is "a token may not send a switch field", not "may not change one".

    A script that GETs the settings and PATCHes the whole object back must leave the
    switch fields out; the docs say so.
    """
    resp = _bearer(admin).patch(URL, {field: True, "timezone": "Europe/Berlin"}, format="json")
    assert resp.status_code == 403, resp.data
    assert "API tokens cannot turn workspace areas" in str(resp.data)
    ws = Workspace.load()
    assert getattr(ws, field) is True
    assert ws.timezone != "Europe/Berlin"


@pytest.mark.parametrize("field", ["agile_enabled", "mcp_enabled"])
def test_a_token_cannot_flip_a_switch(admin: Any, field: str) -> None:
    """Agents included: a token that could turn MCP back on would unlock itself."""
    resp = _bearer(admin).patch(URL, {field: False}, format="json")
    assert resp.status_code == 403, resp.data
    assert "API tokens cannot turn workspace areas" in str(resp.data)
    ws = Workspace.load()
    assert getattr(ws, field) is True
    row = AgentAction.objects.get()
    assert row.verdict == AgentActionVerdict.REFUSED
    assert row.refusal_reason == "policy"
    assert row.object_type == "WorkspaceCapability"


def test_a_token_can_still_change_other_settings(admin: Any) -> None:
    """The refusal is scoped to the switches, not the whole settings route."""
    assert Workspace.load().timezone != "Europe/Berlin"
    resp = _bearer(admin).patch(URL, {"timezone": "Europe/Berlin"}, format="json")
    assert resp.status_code == 200, resp.data
    assert Workspace.load().timezone == "Europe/Berlin"


def test_a_token_cannot_turn_agents_back_on(admin: Any) -> None:
    """The self-unlock case: MCP is off and a token asks for it back."""
    Workspace.objects.filter(singleton_key=1).update(mcp_enabled=False)
    resp = _bearer(admin).patch(URL, {"mcp_enabled": True}, format="json")
    assert resp.status_code == 403, resp.data
    assert "API tokens cannot turn workspace areas" in str(resp.data)
    assert Workspace.load().mcp_enabled is False
    assert not AuditEvent.objects.filter(event_type=AuditEventType.CAPABILITY_CHANGED).exists()


def test_a_busy_area_does_not_erase_another_areas_last_change(admin: Any) -> None:
    client = _session(admin)
    assert client.patch(URL, {"resources_enabled": False}, format="json").status_code == 200
    before = _caps(client.get(URL).data)["resources"]
    for i in range(51):
        AuditEvent.objects.create(
            event_type=AuditEventType.CAPABILITY_CHANGED,
            actor_label=f"flip-{i}",
            metadata={"key": "agile", "enabled": bool(i % 2), "reason": ""},
        )
    caps = _caps(client.get(URL).data)
    assert before["changed_at"] is not None
    assert caps["resources"] == before
    assert caps["agile"]["changed_by"] == "flip-50"


def _active_sprint() -> None:
    cal = Calendar.objects.create(name="Std")
    project = Project.objects.create(name="P", start_date=date(2026, 9, 1), calendar=cal)
    Sprint.objects.create(
        project=project,
        name="S1",
        start_date=date(2026, 9, 1),
        finish_date=date(2026, 9, 14),
        state=SprintState.ACTIVE,
    )


def test_agile_off_with_an_active_sprint_needs_the_workspace_name(admin: Any) -> None:
    _active_sprint()
    client = _session(admin)
    resp = client.patch(URL, {"agile_enabled": False}, format="json")
    assert resp.status_code == 400
    assert resp.data["code"] == "confirm_required"
    assert resp.data["active_sprint_count"] == 1
    assert Workspace.load().agile_enabled is True
    wrong = client.patch(URL, {"agile_enabled": False, "confirm_text": "nope"}, format="json")
    assert wrong.status_code == 400
    name = Workspace.load().name
    ok = client.patch(
        URL,
        {"agile_enabled": False, "confirm_text": name, "counts_as_of": resp.data["counts_as_of"]},
        format="json",
    )
    assert ok.status_code == 200, ok.data
    assert Workspace.load().agile_enabled is False


def test_agile_off_without_a_sprint_needs_no_confirmation(admin: Any) -> None:
    resp = _session(admin).patch(URL, {"agile_enabled": False}, format="json")
    assert resp.status_code == 200, resp.data


def test_an_off_area_is_enforced_in_resolved_views_and_its_api_keeps_working(
    db: object,
) -> None:
    cal = Calendar.objects.create(name="Std")
    project = Project.objects.create(
        name="P", start_date=date(2026, 9, 1), calendar=cal, methodology="HYBRID"
    )
    user = User.objects.create_user(username="viewer-u", password="pw")
    UserProfile.objects.create(user=user, role_context="unified")
    ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)
    ws = Workspace.load()
    ws.agile_enabled = False
    ws.save()
    client = _session(user)

    views = {v["key"]: v for v in client.get(f"/api/v1/projects/{project.pk}/views/").data["views"]}
    for key in ("product-backlog", "sprints", "board"):
        assert views[key]["visible"] is False
        assert (views[key]["source"], views[key]["binding"]) == ("capability", "enforced")
    assert views["resources"]["binding"] == "advisory"

    # A user's own "show" cannot override the workspace switch.
    client.patch(
        f"/api/v1/projects/{project.pk}/views/", {"view": "sprints", "hidden": False}, format="json"
    )
    views = {v["key"]: v for v in client.get(f"/api/v1/projects/{project.pk}/views/").data["views"]}
    assert views["sprints"]["binding"] == "enforced"

    # Hide-only (ADR-0162): the area's own API still answers.
    assert client.get(f"/api/v1/projects/{project.pk}/sprints/").status_code == 200


# ---------------------------------------------------------------------------
# GET /workspace/capabilities/ — the agent-readable copy of the switches
# ---------------------------------------------------------------------------


def test_an_mcp_read_token_reads_the_capabilities(member: Any) -> None:
    """trueppm-mcp only starts with an ``mcp:read`` token, so this is the tool's path."""
    resp = _bearer(member, SCOPE_MCP_READ).get(CAP_URL)
    assert resp.status_code == 200, resp.data
    assert [c["key"] for c in resp.data["capabilities"]] == [
        "agile",
        "resources",
        "time_cost",
        "agents",
    ]
    assert resp.data["capabilities"][0]["changed_by"] is None


def test_a_member_session_reads_the_capabilities(member: Any) -> None:
    resp = _session(member).get(CAP_URL)
    assert resp.status_code == 200, resp.data
    assert set(resp.data) == {"capabilities"}
    assert all(c["enabled"] for c in resp.data["capabilities"])


def test_the_capabilities_route_refuses_agents_while_agents_is_off(member: Any) -> None:
    Workspace.objects.filter(singleton_key=1).update(mcp_enabled=False)
    resp = _bearer(member, SCOPE_MCP_READ).get(CAP_URL)
    assert resp.status_code == 403, resp.data
    # A person still sees the switch, off.
    assert _caps(_session(member).get(CAP_URL).data)["agents"]["enabled"] is False


def test_the_capabilities_route_is_read_only(admin: Any) -> None:
    resp = _session(admin).patch(CAP_URL, {"agile_enabled": False}, format="json")
    assert resp.status_code == 405
    assert Workspace.load().agile_enabled is True


@pytest.mark.parametrize("url", [URL, CAP_URL])
def test_only_a_signed_in_admin_sees_who_flipped_a_switch(
    admin: Any, member: Any, url: str
) -> None:
    """``changed_by`` falls back to the admin's email; the audit log is admin-only."""
    admin.email = "cap-admin@example.com"
    admin.save()
    assert _session(admin).patch(URL, {"agile_enabled": False}, format="json").status_code == 200
    event = AuditEvent.objects.get(event_type=AuditEventType.CAPABILITY_CHANGED)
    assert event.actor_label == "cap-admin@example.com"

    assert _caps(_session(admin).get(url).data)["agile"]["changed_by"] == "cap-admin@example.com"
    hidden = [
        _session(member).get(url),
        _bearer(admin).get(url),  # an admin's own token: scripts do not need the name
    ]
    if url == CAP_URL:
        hidden.append(_bearer(member, SCOPE_MCP_READ).get(url))
    for resp in hidden:
        assert resp.status_code == 200, resp.data
        agile = _caps(resp.data)["agile"]
        assert agile["changed_by"] is None
        assert agile["changed_at"] is not None
        assert "cap-admin@example.com" not in str(resp.data)


def _active_sprint_with_owners(*owners: Any) -> Any:
    from trueppm_api.apps.teams.models import Team, TeamMembership

    calendar = Calendar.objects.create(name="cal-notify")
    project = Project.objects.create(name="Apollo", start_date=date.today(), calendar=calendar)
    Sprint.objects.create(
        project=project,
        name="S1",
        start_date=date.today(),
        finish_date=date.today() + timedelta(days=14),
        state=SprintState.ACTIVE,
    )
    team, _ = Team.objects.get_or_create(project=project, is_default=True, defaults={"name": "T"})
    for index, user in enumerate(owners):
        ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)
        TeamMembership.objects.update_or_create(
            team=team,
            user=user,
            defaults={"is_product_owner": index == 0, "is_scrum_master": index == 1},
        )
    return project


def _counts_stamp(client: APIClient) -> str:
    refused = client.patch(URL, {"agile_enabled": False}, format="json")
    assert refused.status_code == 400
    return str(refused.data["counts_as_of"])


def test_turning_off_an_area_with_data_needs_the_counts_echo(admin: Any) -> None:
    _active_sprint_with_owners()
    client = _session(admin)
    name = Workspace.load().name
    body = {"agile_enabled": False, "confirm_text": name}

    refused = client.patch(URL, body, format="json")
    assert refused.status_code == 400
    assert refused.data["counts"]["agile"]["sprints"] == 1

    for forged in ("2026-01-01T00:00:00Z", "agile@now:bad:signature"):
        again = client.patch(URL, {**body, "counts_as_of": forged}, format="json")
        assert again.status_code == 400
        # The typed name is right, so the text has to ask for the echo too.
        assert "counts_as_of" in again.data["detail"]
    assert "counts_as_of" in refused.data["detail"]
    assert Workspace.load().agile_enabled

    ok = client.patch(URL, {**body, "counts_as_of": refused.data["counts_as_of"]}, format="json")
    assert ok.status_code == 200
    assert not Workspace.load().agile_enabled


def test_a_stamp_for_another_area_or_an_old_one_does_not_count(admin: Any) -> None:
    from trueppm_api.apps.workspace.capabilities import counts_echo_covers, sign_counts_as_of

    assert not counts_echo_covers(sign_counts_as_of(["resources"]), ["agile"])
    with patch("time.time", return_value=time.time() - 3600):
        old = sign_counts_as_of(["agile"])
    assert not counts_echo_covers(old, ["agile"])


def test_agile_off_notifies_the_owners_of_active_sprints(admin: Any) -> None:
    po, sm = _user("cap_po", WorkspaceRole.MEMBER), _user("cap_sm", WorkspaceRole.MEMBER)
    muted = _user("cap_muted", WorkspaceRole.MEMBER)
    _active_sprint_with_owners(po, sm, muted)
    from trueppm_api.apps.teams.models import TeamMembership

    TeamMembership.objects.filter(user=muted).update(is_scrum_master=True)
    NotificationPreference.objects.create(
        user=muted,
        event_type=NotificationEventType.PROJECT_CONFIG_CHANGED,
        channel=NotificationChannel.IN_APP,
        enabled=False,
    )
    client = _session(admin)
    response = client.patch(
        URL,
        {
            "agile_enabled": False,
            "confirm_text": Workspace.load().name,
            "counts_as_of": _counts_stamp(client),
        },
        format="json",
    )

    assert response.status_code == 200
    assert {p["user_id"]: p["roles"] for p in response.data["notified"]} == {
        str(po.pk): ["product_owner"],
        str(sm.pk): ["scrum_master"],
    }
    told = Notification.objects.filter(event_type=NotificationEventType.PROJECT_CONFIG_CHANGED)
    assert set(told.values_list("recipient_id", flat=True)) == {po.pk, sm.pk}


def test_agile_off_does_not_notify_a_signal_only_account(admin: Any) -> None:
    """The quiet profile does not keep "project settings changed" on (ADR-1768)."""
    from trueppm_api.apps.notifications.services import set_signal_only_default

    po, sm = _user("cap_po", WorkspaceRole.MEMBER), _user("cap_sm", WorkspaceRole.MEMBER)
    _active_sprint_with_owners(po, sm)
    set_signal_only_default(po, True)
    client = _session(admin)

    response = client.patch(
        URL,
        {
            "agile_enabled": False,
            "confirm_text": Workspace.load().name,
            "counts_as_of": _counts_stamp(client),
        },
        format="json",
    )

    assert response.status_code == 200
    assert [p["user_id"] for p in response.data["notified"]] == [str(sm.pk)]
    told = Notification.objects.filter(event_type=NotificationEventType.PROJECT_CONFIG_CHANGED)
    assert list(told.values_list("recipient_id", flat=True)) == [sm.pk]


def test_workspace_webhooks_skip_trashed_projects(admin: Any) -> None:
    from trueppm_api.apps.webhooks.dispatch import dispatch_workspace_webhooks

    calendar = Calendar.objects.create(name="cal-trash")
    hooks = []
    for name in ("Live", "Trashed"):
        project = Project.objects.create(name=name, start_date=date.today(), calendar=calendar)
        ProjectMembership.objects.create(project=project, user=admin, role=Role.ADMIN)
        hooks.append(
            Webhook.objects.create(
                project=project,
                url="https://example.com/hook",
                events=["capabilities.changed"],
                secret="test-secret-123",
                created_by=admin,
            )
        )
    Project.objects.filter(pk=hooks[1].project_id).update(is_deleted=True)

    with patch("trueppm_api.apps.webhooks.tasks.deliver_webhook.delay"):
        dispatch_workspace_webhooks("capabilities.changed", {"changes": []})

    assert list(WebhookDelivery.objects.values_list("webhook_id", flat=True)) == [hooks[0].pk]


def test_a_switch_change_reaches_webhooks_and_open_boards(
    admin: Any, django_capture_on_commit_callbacks: Any
) -> None:
    project = _active_sprint_with_owners()
    ProjectMembership.objects.create(project=project, user=admin, role=Role.ADMIN)
    Webhook.objects.create(
        project=project,
        url="https://example.com/hook",
        events=["capabilities.changed"],
        secret="test-secret-123",
        created_by=admin,
    )
    with (
        patch("trueppm_api.apps.webhooks.tasks.deliver_webhook.delay") as delay,
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as broadcast,
        django_capture_on_commit_callbacks(execute=True),
    ):
        response = _session(admin).patch(URL, {"resources_enabled": False}, format="json")

    assert response.status_code == 200
    delivery = WebhookDelivery.objects.get(event_type="capabilities.changed")
    assert delivery.payload["changes"] == [{"key": "resources", "enabled": False}]
    delay.assert_called_once_with(str(delivery.pk))
    broadcast.assert_any_call(
        str(project.pk),
        "capability_changed",
        {"changes": [{"key": "resources", "enabled": False}]},
    )


def test_refusals_are_counted_from_when_agents_was_turned_off(admin: Any, member: Any) -> None:
    client = _session(admin)
    assert client.get(URL).data["agent_refusals_since_off"] is None
    assert client.patch(URL, {"mcp_enabled": False}, format="json").status_code == 200
    assert client.get(URL).data["agent_refusals_since_off"] == 0

    assert _bearer(member, SCOPE_MCP_READ).get(CAP_URL).status_code == 403

    assert client.get(URL).data["agent_refusals_since_off"] == 1
    assert _session(member).get(URL).data["agent_refusals_since_off"] is None


def test_the_mcp_refusal_gauge_is_operator_only(admin: Any, member: Any) -> None:
    assert _session(member).get("/api/v1/health/mcp/").status_code == 403
    admin.is_superuser = True
    admin.save(update_fields=["is_superuser"])
    response = _session(admin).get("/api/v1/health/mcp/")
    assert response.status_code == 200
    gauge = 'trueppm_mcp_refusals_recent{constraint="capability_scope"}'
    assert f"{gauge} 0" in response.content.decode()

    assert _session(admin).patch(URL, {"mcp_enabled": False}, format="json").status_code == 200
    token_client = _bearer(member, SCOPE_MCP_READ)
    # One refusal from before the gauge's one-hour window, one inside it.
    two_hours_ago = timezone.now() - timedelta(hours=2)
    with patch("django.utils.timezone.now", return_value=two_hours_ago):
        assert token_client.get(CAP_URL).status_code == 403
    assert token_client.get(CAP_URL).status_code == 403
    assert AgentAction.objects.filter(verdict=AgentActionVerdict.REFUSED).count() == 2

    after = _session(admin).get("/api/v1/health/mcp/").content.decode()
    assert f"{gauge} 1" in after


def test_notices_skip_a_revoked_owner_and_the_actor(admin: Any) -> None:
    from trueppm_api.apps.teams.models import TeamMembership

    po, sm = _user("cap_po", WorkspaceRole.MEMBER), _user("cap_sm", WorkspaceRole.MEMBER)
    project = _active_sprint_with_owners(po, sm)
    ProjectMembership.objects.filter(project=project, user=po).update(is_deleted=True)
    ProjectMembership.objects.create(project=project, user=admin, role=Role.ADMIN)
    TeamMembership.objects.create(
        team=TeamMembership.objects.get(user=sm).team, user=admin, is_scrum_master=True
    )
    client = _session(admin)

    response = client.patch(
        URL,
        {
            "agile_enabled": False,
            "confirm_text": Workspace.load().name,
            "counts_as_of": _counts_stamp(client),
        },
        format="json",
    )

    assert response.status_code == 200
    assert [p["user_id"] for p in response.data["notified"]] == [str(sm.pk)]
    told = Notification.objects.filter(event_type=NotificationEventType.PROJECT_CONFIG_CHANGED)
    assert list(told.values_list("recipient_id", flat=True)) == [sm.pk]


def test_workspace_webhooks_reach_programs_and_drop_lapsed_owners(admin: Any) -> None:
    from trueppm_api.apps.access.models import ProgramMembership
    from trueppm_api.apps.projects.models import Program
    from trueppm_api.apps.webhooks.dispatch import dispatch_workspace_webhooks

    calendar = Calendar.objects.create(name="cal-hooks")
    program = Program.objects.create(name="Prog")
    project = Project.objects.create(
        name="Apollo", start_date=date.today(), calendar=calendar, program=program
    )

    def _hook(name: str, project_role: int | None, program_role: int | None) -> Any:
        owner = _user(name, WorkspaceRole.MEMBER)
        if project_role is not None:
            ProjectMembership.objects.create(project=project, user=owner, role=project_role)
        if program_role is not None:
            ProgramMembership.objects.create(program=program, user=owner, role=program_role)
        scope = {"program": program} if program_role is not None else {"project": project}
        return Webhook.objects.create(
            url="https://example.com/hook",
            events=["capabilities.changed"],
            secret="test-secret-123",
            created_by=owner,
            **scope,
        )

    # A program webhook has no firing project here, so only the program role gates it.
    program_live = _hook("hook_prog", None, Role.ADMIN)
    _hook("hook_prog_demoted", None, Role.VIEWER)
    project_live = _hook("hook_proj", Role.ADMIN, None)
    _hook("hook_proj_demoted", Role.MEMBER, None)
    _hook("hook_proj_removed", None, None)

    with patch("trueppm_api.apps.webhooks.tasks.deliver_webhook.delay"):
        dispatch_workspace_webhooks("capabilities.changed", {"changes": []})

    assert set(WebhookDelivery.objects.values_list("webhook_id", flat=True)) == {
        program_live.pk,
        project_live.pk,
    }


def test_time_cost_off_counts_only_live_time_entries(admin: Any) -> None:
    from trueppm_api.apps.timetracking.models import TimeEntry

    calendar = Calendar.objects.create(name="cal-time")
    project = Project.objects.create(name="Apollo", start_date=date.today(), calendar=calendar)
    task = Task.objects.create(project=project, name="T", duration=1)
    for deleted in (False, True):
        TimeEntry.objects.create(
            task=task, user=admin, entry_date=date.today(), minutes=30, is_deleted=deleted
        )

    refused = _session(admin).patch(URL, {"time_cost_enabled": False}, format="json")

    assert refused.status_code == 400
    assert refused.data["code"] == "counts_required"
    assert refused.data["counts"] == {"time_cost": {"time_entries": 1}}
