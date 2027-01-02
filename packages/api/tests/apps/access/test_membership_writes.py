"""Writes to memberships and signal privacy settings apply to the current record.

Runs against real database transactions (``transaction=True``).
"""

from __future__ import annotations

import threading
import time
import uuid
from collections.abc import Callable
from datetime import date
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection, connections, transaction
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access import views as access_views
from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.access.services import (
    create_program,
    transfer_program_sponsorship,
    transfer_project_ownership,
)
from trueppm_api.apps.projects import signal_privacy_services as svc
from trueppm_api.apps.projects.models import (
    CeilingRaiseStatus,
    Methodology,
    Program,
    Project,
    ProjectSignalPrivacyPolicy,
    SignalAudience,
    SignalCeilingRaiseProposal,
)
from trueppm_api.apps.teams.models import Team, TeamMembership, TeamRole
from trueppm_api.apps.workspace import services as workspace_services
from trueppm_api.apps.workspace.models import (
    AuditEvent,
    AuditEventType,
    InviteStatus,
    MemberStatus,
    Workspace,
    WorkspaceMembership,
    WorkspaceRole,
)

User = get_user_model()

pytestmark = pytest.mark.django_db(transaction=True)

_TIMEOUT = 10
TEAM = SignalAudience.TEAM
PM = SignalAudience.TEAM_SM_PM
SHARED = SignalAudience.PROGRAM_SHARED


def _has_waiter(pid: int) -> bool:
    with connection.cursor() as cursor:
        cursor.execute(
            "SELECT count(*) FROM pg_locks WHERE NOT granted AND %s = ANY(pg_blocking_pids(pid))",
            [pid],
        )
        return bool(cursor.fetchone()[0])


def _backend_pid() -> int:
    with connection.cursor() as cursor:
        cursor.execute("SELECT pg_backend_pid()")
        return int(cursor.fetchone()[0])


def _run_pair(
    first: Callable[[], Any],
    second: Callable[[], Any],
    then: Callable[[], Any] | None = None,
) -> Any:
    """Run ``first`` and ``second`` on separate connections; return ``second``'s result.

    ``first`` commits after ``second`` waits on a lock or returns, running
    ``then`` just before it does.
    """
    written = threading.Event()
    second_done = threading.Event()
    errors: list[BaseException] = []

    def _first() -> None:
        try:
            with transaction.atomic():
                first()
                pid = _backend_pid()
                written.set()
                deadline = time.monotonic() + _TIMEOUT
                while not second_done.is_set() and not _has_waiter(pid):
                    if time.monotonic() >= deadline:
                        raise TimeoutError("second call did not wait or return")
                    second_done.wait(0.01)
                if then is not None:
                    then()
        except BaseException as exc:  # surfaced on the main thread below
            errors.append(exc)
        finally:
            written.set()
            connections.close_all()

    thread = threading.Thread(target=_first)
    thread.start()
    try:
        assert written.wait(_TIMEOUT)
        assert not errors, errors
        result = second()
    finally:
        second_done.set()
        thread.join(_TIMEOUT)
    assert not errors, errors
    return result


def _user(name: str) -> Any:
    return User.objects.create_user(username=name, password="pw", email=f"{name}@x.io")


def _client(user: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def _ok(response: Any, status: int = 200) -> None:
    assert response.status_code == status, getattr(response, "data", response)


# --------------------------------------------------------------------------- #
# Project and program membership
# --------------------------------------------------------------------------- #


class _Scope:
    """One membership axis: its rows, its URL and its ownership transfer."""

    def __init__(self, kind: str) -> None:
        self.kind = kind
        self.owner = _user("owner")
        self.second = _user("second")
        self.member = _user("member")
        if kind == "project":
            self.model: Any = ProjectMembership
            self.parent: Any = Project.objects.create(name="P", start_date=date(2026, 1, 1))
            self.rows = {"owner": self._add(self.owner, Role.OWNER)}
        else:
            self.model = ProgramMembership
            self.parent = create_program(
                name="G",
                description="",
                methodology=Methodology.HYBRID,
                created_by=self.owner,
            )
            self.rows = {"owner": ProgramMembership.objects.get(user=self.owner)}
        self.rows["second"] = self._add(self.second, Role.OWNER)
        self.rows["member"] = self._add(self.member, Role.ADMIN)

    def _add(self, user: Any, role: int, **extra: Any) -> Any:
        return self.model.objects.create(**{self.kind: self.parent}, user=user, role=role, **extra)

    def url(self, who: str) -> str:
        return f"/api/v1/{self.kind}s/{self.parent.pk}/members/{self.rows[who].pk}/"

    def patch(self, actor: Any, who: str, body: dict[str, Any]) -> Any:
        return _client(actor).patch(self.url(who), body, format="json")

    def delete(self, actor: Any, who: str) -> Any:
        return _client(actor).delete(self.url(who))

    def row(self, who: str) -> Any:
        return self.model.objects.get(pk=self.rows[who].pk)

    def make_member_owner(self) -> None:
        if isinstance(self.parent, Program):
            transfer_program_sponsorship(
                program=self.parent, new_owner=self.member, actor=self.owner
            )
        else:
            transfer_project_ownership(project=self.parent, new_owner=self.member, actor=self.owner)


@pytest.fixture(params=["project", "program"])
def scope(request: pytest.FixtureRequest) -> _Scope:
    return _Scope(request.param)


def test_a_role_edit_of_a_removed_member_is_not_found(scope: _Scope) -> None:
    response = _run_pair(
        lambda: _ok(scope.delete(scope.owner, "member"), 204),
        lambda: scope.patch(scope.second, "member", {"role": Role.MEMBER}),
    )

    _ok(response, 404)
    assert scope.row("member").is_deleted
    assert scope.row("member").role == Role.ADMIN


def test_a_member_removal_is_recorded_once(scope: _Scope) -> None:
    response = _run_pair(
        lambda: _ok(scope.delete(scope.owner, "member"), 204),
        lambda: scope.delete(scope.second, "member"),
    )

    _ok(response, 404)
    assert AuditEvent.objects.filter(event_type=AuditEventType.MEMBER_REMOVED).count() == 1


def test_an_empty_edit_returns_the_current_role(scope: _Scope) -> None:
    response = _run_pair(
        lambda: _ok(scope.patch(scope.owner, "member", {"role": Role.MEMBER})),
        lambda: scope.patch(scope.second, "member", {}),
    )

    _ok(response)
    assert response.data["role"] == Role.MEMBER
    assert scope.row("member").role == Role.MEMBER


def test_a_title_edit_keeps_the_current_role() -> None:
    scope = _Scope("program")

    response = _run_pair(
        lambda: _ok(scope.patch(scope.owner, "member", {"role": Role.MEMBER})),
        lambda: scope.patch(scope.second, "member", {"role_title": "Tech Lead"}),
    )

    _ok(response)
    row = scope.row("member")
    assert (row.role, row.role_title) == (Role.MEMBER, "Tech Lead")


def test_one_owner_always_remains(scope: _Scope) -> None:
    response = _run_pair(
        lambda: _ok(scope.patch(scope.second, "second", {"role": Role.ADMIN})),
        lambda: scope.patch(scope.owner, "owner", {"role": Role.ADMIN}),
    )

    _ok(response, 400)
    assert scope.row("owner").role == Role.OWNER


def test_the_only_owner_cannot_leave(scope: _Scope) -> None:
    scope.rows["second"].soft_delete()

    response = _run_pair(scope.make_member_owner, lambda: scope.delete(scope.member, "member"))

    _ok(response, 400)
    row = scope.row("member")
    assert (row.role, row.is_deleted) == (Role.OWNER, False)


def test_leaving_keeps_the_current_role(scope: _Scope) -> None:
    response = _run_pair(
        lambda: _ok(scope.patch(scope.owner, "member", {"role": Role.MEMBER})),
        lambda: scope.delete(scope.member, "member"),
    )

    _ok(response, 204)
    row = scope.row("member")
    assert (row.role, row.is_deleted) == (Role.MEMBER, True)


def test_sequential_edits_and_removal_succeed(scope: _Scope) -> None:
    response = scope.patch(scope.owner, "member", {"role": Role.MEMBER})
    _ok(response)
    assert response.data["role"] == Role.MEMBER
    assert response.data["user_detail"]["username"] == "member"
    _ok(scope.delete(scope.owner, "member"), 204)
    _ok(scope.patch(scope.owner, "member", {"role": Role.MEMBER}), 404)
    _ok(scope.delete(scope.second, "second"), 204)


@pytest.mark.parametrize("kind", ["project", "program"])
def test_a_transfer_locks_both_members_in_pk_order(kind: str) -> None:
    """Lock order: ascending pk, in one statement."""
    scope = _Scope(kind)
    scope.rows["member"].delete()
    scope.rows["member"] = scope._add(scope.member, Role.ADMIN, id=uuid.UUID(int=1))

    def _lock(who: str) -> Callable[[], Any]:
        return lambda: scope.model.objects.select_for_update().get(pk=scope.rows[who].pk)

    _run_pair(_lock("member"), scope.make_member_owner, then=_lock("owner"))

    assert (scope.row("owner").role, scope.row("member").role) == (Role.ADMIN, Role.OWNER)


def test_the_locked_row_is_applied_without_a_query() -> None:
    scope = _Scope("project")
    instance = ProjectMembership.objects.select_related("user", "project").get(
        pk=scope.rows["member"].pk
    )
    ProjectMembership.objects.filter(pk=instance.pk).update(role=Role.MEMBER)
    locked_rows = list(ProjectMembership.objects.filter(pk=instance.pk))

    with CaptureQueriesContext(connection) as queries:
        access_views._reload_locked_member(instance, locked_rows)
        assert (instance.user.username, instance.project.name) == ("member", "P")

    assert instance.role == Role.MEMBER
    assert len(queries) == 0


# --------------------------------------------------------------------------- #
# Workspace membership on invite accept
# --------------------------------------------------------------------------- #


def _invited_member() -> tuple[Any, Any, str]:
    admin = User.objects.create_superuser(username="root", password="pw", email="root@x.io")
    invitee = _user("invitee")
    WorkspaceMembership.objects.create(
        workspace=Workspace.load(), user=invitee, role=WorkspaceRole.MEMBER
    )
    invite = workspace_services.create_invite(
        workspace=Workspace.load(),
        email=invitee.email,
        role=WorkspaceRole.ADMIN,
        invited_by=admin,
    )
    return admin, invitee, invite.email_token


def test_a_deactivated_member_cannot_accept_an_invite() -> None:
    admin, invitee, token = _invited_member()

    def _accept() -> None:
        with pytest.raises(workspace_services.InviteError, match="deactivated"):
            workspace_services.accept_invite(token=token)

    _run_pair(
        lambda: _ok(_client(admin).delete(f"/api/v1/workspace/members/{invitee.pk}/"), 204),
        _accept,
    )

    row = WorkspaceMembership.objects.get(user=invitee)
    assert (row.status, row.role) == (MemberStatus.DEACTIVATED, WorkspaceRole.MEMBER)


def test_accepting_an_invite_elevates_the_member() -> None:
    _admin, invitee, token = _invited_member()

    workspace_services.accept_invite(token=token)

    row = WorkspaceMembership.objects.get(user=invitee)
    assert (row.status, row.role) == (MemberStatus.ACTIVE, WorkspaceRole.ADMIN)
    assert row.workspace.invites.get().status == InviteStatus.ACCEPTED


# --------------------------------------------------------------------------- #
# Signal privacy policy
# --------------------------------------------------------------------------- #


@pytest.fixture
def signals() -> tuple[Project, str]:
    """A project whose first signal is at ceiling SHARED, audience PM."""
    project = Project.objects.create(name="P", start_date=date(2026, 1, 1))
    key = svc.SIGNAL_KEYS[0]
    policy = svc.get_or_create_policy(project)
    policy.signal_visibility = {key: {"audience": PM, "ceiling": SHARED}}
    policy.save()
    return project, key


def _policy(project: Project) -> ProjectSignalPrivacyPolicy:
    return ProjectSignalPrivacyPolicy.objects.get(project=project)


def _resolved(project: Project, key: str) -> tuple[str, str]:
    value = _policy(project).resolved(key)
    return value["audience"], value["ceiling"]


def _lower_ceiling_to_team(project: Project, key: str) -> Callable[[], Any]:
    return lambda: svc.raise_signal_ceiling(_policy(project), key, TEAM)


def test_the_audience_is_bounded_by_the_current_ceiling(signals: tuple[Project, str]) -> None:
    project, key = signals
    loaded = _policy(project)

    def _set_shared() -> None:
        with pytest.raises(svc.ValidationError, match="exceeds"):
            svc.set_signal_audience(loaded, key, SHARED)

    _run_pair(_lower_ceiling_to_team(project, key), _set_shared)

    assert _resolved(project, key) == (TEAM, TEAM)


def test_a_ceiling_change_keeps_the_current_audience(signals: tuple[Project, str]) -> None:
    project, key = signals
    loaded = _policy(project)

    _run_pair(
        lambda: svc.ratchet_down_to_team(_policy(project)),
        lambda: svc.raise_signal_ceiling(loaded, key, PM),
    )

    assert _resolved(project, key) == (TEAM, PM)


def test_a_ratchet_keeps_the_current_ceiling(signals: tuple[Project, str]) -> None:
    project, key = signals
    loaded = _policy(project)

    _run_pair(_lower_ceiling_to_team(project, key), lambda: svc.ratchet_down_to_team(loaded))

    assert _resolved(project, key) == (TEAM, TEAM)


def test_a_ceiling_raise_needs_a_proposal(
    signals: tuple[Project, str],
) -> None:
    project, key = signals
    admin = _user("lead")
    ProjectMembership.objects.create(project=project, user=admin, role=Role.OWNER)
    loaded = _policy(project)

    proposal = _run_pair(
        _lower_ceiling_to_team(project, key),
        lambda: svc.propose_or_apply_ceiling_change(loaded, key, PM, actor=admin),
    )

    assert proposal is not None
    assert proposal.from_ceiling == TEAM
    if proposal.status == CeilingRaiseStatus.OPEN:
        assert _resolved(project, key) == (TEAM, TEAM)


def test_sequential_signal_writes_apply(signals: tuple[Project, str]) -> None:
    project, key = signals
    admin = _user("lead")
    ProjectMembership.objects.create(project=project, user=admin, role=Role.OWNER)
    url = f"/api/v1/projects/{project.pk}/signal-privacy/"
    client = _client(admin)

    _ok(client.patch(url, {"signal": key, "audience": SHARED}, format="json"))
    assert _resolved(project, key) == (SHARED, SHARED)
    _ok(client.post(f"{url}raise-ceiling/", {"signal": key, "ceiling": PM}, format="json"))
    assert _resolved(project, key) == (PM, PM)
    _ok(client.post(f"{url}ratchet-down/"))
    assert _resolved(project, key) == (TEAM, PM)
    assert not SignalCeilingRaiseProposal.objects.exists()


def test_a_new_policy_is_committed_with_its_seeded_posture() -> None:
    project = Project.objects.create(name="P", start_date=date(2026, 1, 1))
    key = svc.SIGNAL_KEYS[0]
    visible: list[bool] = []

    def _look() -> None:
        try:
            visible.append(ProjectSignalPrivacyPolicy.objects.filter(project=project).exists())
        finally:
            connections.close_all()

    def _provider(_project: Project) -> dict[str, dict[str, str]]:
        thread = threading.Thread(target=_look)
        thread.start()
        thread.join(_TIMEOUT)
        return {key: {"audience": PM, "ceiling": SHARED}}

    svc.register_default_posture_provider(_provider)
    try:
        svc.get_or_create_policy(project)
    finally:
        svc.register_default_posture_provider(None)

    assert visible == [False]
    assert _resolved(project, key) == (PM, SHARED)


def test_a_lower_and_a_vote_both_complete(
    signals: tuple[Project, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    """Lock order: proposal rows before the policy row."""
    project, key = signals
    svc.raise_signal_ceiling(_policy(project), key, PM)
    team = Team.objects.filter(project=project, is_default=True).first() or Team.objects.create(
        project=project, name="Default", short_id="T01", is_default=True
    )
    lead, voter = _user("lead"), _user("voter")
    for user in (lead, voter):
        ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)
        TeamMembership.objects.get_or_create(
            team=team, user=user, defaults={"role": TeamRole.ADMIN}
        )
    loaded = _policy(project)
    outcomes: list[str] = []
    threads: list[threading.Thread] = []
    supersede = svc._supersede_open_proposals

    def _vote(proposal_id: Any) -> None:
        try:
            svc.cast_ceiling_vote(proposal_id, voter, "approve")
            outcomes.append("voted")
        except svc.CeilingProposalConflict as exc:
            outcomes.append(exc.code)
        except BaseException as exc:  # asserted on the main thread
            outcomes.append(repr(exc))
        finally:
            connections.close_all()

    def _supersede_after_a_vote_arrives(project_id: Any, signal_key: str) -> None:
        proposal = SignalCeilingRaiseProposal.objects.get(status=CeilingRaiseStatus.OPEN)
        threads.append(threading.Thread(target=_vote, args=(proposal.pk,)))
        threads[0].start()
        pid = _backend_pid()
        deadline = time.monotonic() + _TIMEOUT
        while not _has_waiter(pid):
            assert time.monotonic() < deadline, "the vote did not wait"
            threads[0].join(0.01)
        supersede(project_id, signal_key)

    monkeypatch.setattr(svc, "_supersede_open_proposals", _supersede_after_a_vote_arrives)

    _run_pair(
        lambda: svc.propose_or_apply_ceiling_change(_policy(project), key, SHARED, actor=lead),
        lambda: svc.propose_or_apply_ceiling_change(loaded, key, TEAM, actor=lead),
    )
    threads[0].join(_TIMEOUT)

    assert outcomes == ["proposal_closed"]
    assert _resolved(project, key) == (TEAM, TEAM)
    assert SignalCeilingRaiseProposal.objects.get().status == CeilingRaiseStatus.SUPERSEDED


def test_ratcheting_every_shared_signal_records_their_names() -> None:
    project = Project.objects.create(name="P", start_date=date(2026, 1, 1))
    policy = svc.get_or_create_policy(project)
    policy.signal_visibility = {
        key: {"audience": SHARED, "ceiling": SHARED} for key in svc.SIGNAL_KEYS
    }
    policy.save()

    svc.ratchet_down_to_team(policy)

    reason = policy.history.latest().history_change_reason
    assert all(_resolved(project, key)[0] == TEAM for key in svc.SIGNAL_KEYS)
    assert all(key in reason for key in svc.SIGNAL_KEYS)
