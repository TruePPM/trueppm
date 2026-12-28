"""Mid-sprint scope-injection approve-gate tests (ADR-0102, #881).

Covers:
- the three math paths exclude pending tasks (committed/burndown/rollup);
- accept promotes into the commitment + recompute fires;
- reject removes from the sprint + writes history_change_reason;
- the team-owned gate: MEMBER is 403, and a non-member high-ordinal actor is
  403 *regardless of role ordinal* (the Enterprise back-door close, VoC 🔴 #1);
- no auto-accept: the guardrail/notify signal has zero input to status;
- bulk accept/reject (single sprint, ids + all-pending);
- close carry-over (pending re-flagged in next sprint) and close reject.
"""

from __future__ import annotations

import uuid
from datetime import date
from unittest.mock import MagicMock, patch

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    Calendar,
    Project,
    ScopeChangeStatus,
    ScopeDecisionAuthority,
    Sprint,
    SprintCloseRequest,
    SprintScopeChange,
    SprintState,
    Task,
    TaskStatus,
    committed_sprint_tasks,
)
from trueppm_api.apps.projects.services import (
    ScopeAcceptForbidden,
    ScopeAuthority,
    accept_scope_change,
    apply_pending_disposition,
    assert_scope_gate_for_project,
    record_sprint_scope_change,
    reject_scope_change,
    snapshot_committed_metrics,
    upsert_burndown_for_sprint,
)
from trueppm_api.apps.projects.views import SprintScopeChangeViewSet
from trueppm_api.apps.teams.models import Team, TeamMembership, TeamRole

User = get_user_model()


def _grant_facet(
    project: Project,
    user: object,
    *,
    is_product_owner: bool = False,
    is_scrum_master: bool = False,
) -> None:
    """Create the project's default team and a facet-bearing membership for ``user``.

    Mirrors the production invariant (one default team per project; facets live on
    the TeamMembership row) without relying on the on_commit mirror signal, which
    does not run under the test transaction.
    """
    team, _ = Team.objects.get_or_create(
        project=project,
        is_default=True,
        is_deleted=False,
        defaults={"name": "Default Team", "short_id": "T01", "server_version": 1},
    )
    TeamMembership.objects.update_or_create(
        team=team,
        user=user,
        is_deleted=False,
        defaults={
            "role": TeamRole.MEMBER,
            "is_product_owner": is_product_owner,
            "is_scrum_master": is_scrum_master,
        },
    )


# --------------------------------------------------------------------------- #
# Fixtures
# --------------------------------------------------------------------------- #


@pytest.fixture
def owner(db: object) -> object:
    return User.objects.create_user(username="owner", password="pw")


@pytest.fixture
def member_user(db: object) -> object:
    return User.objects.create_user(username="member", password="pw")


@pytest.fixture
def outsider(db: object) -> object:
    """A user with NO ProjectMembership — the only way an org/PMO principal arrives."""
    return User.objects.create_user(username="outsider", password="pw")


@pytest.fixture
def project(owner: object) -> Project:
    cal = Calendar.objects.create(name="Standard")
    p = Project.objects.create(name="P", start_date=date(2026, 1, 1), calendar=cal)
    ProjectMembership.objects.create(project=p, user=owner, role=Role.OWNER)
    return p


@pytest.fixture
def member(project: Project, member_user: object) -> object:
    ProjectMembership.objects.create(project=project, user=member_user, role=Role.MEMBER)
    return member_user


@pytest.fixture
def sprint(project: Project) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name="Sprint 1",
        start_date=date(2026, 1, 5),
        finish_date=date(2026, 1, 16),
        state=SprintState.ACTIVE,
        committed_points=8,
        committed_task_count=2,
    )


def _task(project: Project, name: str, **kwargs: object) -> Task:
    kwargs.setdefault("duration", 1)
    return Task.objects.create(project=project, name=name, **kwargs)


def _inject(task: Task, sprint: Sprint, by: object) -> SprintScopeChange:
    """Link a task to the active sprint and record a pending scope change."""
    task.sprint = sprint
    task.save(update_fields=["sprint"])
    return record_sprint_scope_change(task=task, sprint=sprint, by=by)


# --------------------------------------------------------------------------- #
# Math exclusion — pending contributes ZERO to each of the three paths.
# --------------------------------------------------------------------------- #


def test_committed_sprint_tasks_helper_excludes_pending(
    project: Project, sprint: Sprint, owner: object
) -> None:
    committed = _task(project, "Committed", sprint=sprint, story_points=5)
    pending = _task(project, "Pending", sprint=sprint, story_points=3)
    _inject(pending, sprint, owner)

    ids = set(committed_sprint_tasks(sprint.pk).values_list("pk", flat=True))
    assert committed.pk in ids
    assert pending.pk not in ids


def test_snapshot_committed_metrics_excludes_pending(
    project: Project, sprint: Sprint, owner: object
) -> None:
    _task(project, "Committed", sprint=sprint, story_points=5)
    pending = _task(project, "Pending", sprint=sprint, story_points=3)
    _inject(pending, sprint, owner)

    snapshot_committed_metrics(sprint)
    assert sprint.committed_points == 5
    assert sprint.committed_task_count == 1


def test_snapshot_counts_unestimated_tasks_from_the_same_row_set(
    project: Project, sprint: Sprint
) -> None:
    """Count and points come from one aggregate (#4963): an unestimated task is
    counted (it is in the commitment) and adds no points; an empty sprint
    snapshots 0/0 rather than leaving the two figures disagreeing."""
    _task(project, "Sized", sprint=sprint, story_points=5)
    _task(project, "Unsized", sprint=sprint, story_points=None)
    snapshot_committed_metrics(sprint)
    assert (sprint.committed_points, sprint.committed_task_count) == (5, 2)


def test_snapshot_empty_sprint_is_zero_zero(sprint: Sprint) -> None:
    snapshot_committed_metrics(sprint)
    assert (sprint.committed_points, sprint.committed_task_count) == (0, 0)


def test_upsert_burndown_excludes_pending(project: Project, sprint: Sprint, owner: object) -> None:
    _task(project, "Committed", sprint=sprint, story_points=5, status=TaskStatus.IN_PROGRESS)
    pending = _task(
        project, "Pending", sprint=sprint, story_points=3, status=TaskStatus.IN_PROGRESS
    )
    _inject(pending, sprint, owner)

    upsert_burndown_for_sprint(sprint, snapshot_date=date(2026, 1, 6))
    snap = sprint.burn_snapshots.get(snapshot_date=date(2026, 1, 6))
    # Pending (3 pts) excluded — only the committed 5 pts remain.
    assert snap.remaining_points == 5
    assert snap.remaining_task_count == 1


def test_milestone_rollup_excludes_pending(project: Project, sprint: Sprint, owner: object) -> None:
    from trueppm_api.apps.projects.services import compute_milestone_rollup_payload

    milestone = _task(project, "M1", is_milestone=True, duration=0)
    sprint.target_milestone = milestone
    sprint.committed_points = 5
    sprint.save(update_fields=["target_milestone", "committed_points"])
    _task(project, "Committed", sprint=sprint, story_points=5, status=TaskStatus.COMPLETE)
    pending = _task(project, "Pending", sprint=sprint, story_points=3, status=TaskStatus.COMPLETE)
    _inject(pending, sprint, owner)

    payload = compute_milestone_rollup_payload(milestone)
    assert payload is not None
    # Pending completed task excluded from the numerator and the scope-change probe.
    assert payload["percent_complete"] == 100.0
    assert payload["sprint_scope_changed"] is False


# --------------------------------------------------------------------------- #
# Accept / reject happy paths.
# --------------------------------------------------------------------------- #


@patch("trueppm_api.apps.sync.broadcast.broadcast_board_event")
def test_accept_promotes_into_commitment(
    _broadcast: object, project: Project, sprint: Sprint, owner: object
) -> None:
    pending = _task(project, "Pending", sprint=sprint, story_points=3)
    sc = _inject(pending, sprint, owner)

    result = accept_scope_change(sc, owner)

    result.refresh_from_db()
    pending.refresh_from_db()
    assert result.status == ScopeChangeStatus.ACCEPTED
    assert pending.sprint_pending is False
    assert pending.sprint_id == sprint.pk  # still in the sprint
    # Now counted in the commitment math.
    assert pending.pk in set(committed_sprint_tasks(sprint.pk).values_list("pk", flat=True))


@patch("trueppm_api.apps.sync.broadcast.broadcast_board_event")
def test_reject_removes_from_sprint_and_writes_history(
    _broadcast: object, project: Project, sprint: Sprint, owner: object
) -> None:
    pending = _task(project, "Pending", sprint=sprint, story_points=3)
    sc = _inject(pending, sprint, owner)

    result = reject_scope_change(sc, owner)

    result.refresh_from_db()
    pending.refresh_from_db()
    assert result.status == ScopeChangeStatus.REJECTED
    assert pending.sprint_id is None  # removed from the sprint
    assert pending.sprint_pending is False
    latest = pending.history.first()
    assert latest.history_change_reason == "scope rejected — removed from sprint"


@patch("trueppm_api.apps.sync.broadcast.broadcast_board_event")
def test_accept_is_idempotent(
    _broadcast: object, project: Project, sprint: Sprint, owner: object
) -> None:
    pending = _task(project, "Pending", sprint=sprint, story_points=3)
    sc = _inject(pending, sprint, owner)
    accept_scope_change(sc, owner)
    # Second accept is a no-op — status stays ACCEPTED, no error.
    again = accept_scope_change(sc, owner)
    assert again.status == ScopeChangeStatus.ACCEPTED


# --------------------------------------------------------------------------- #
# Team-owned gate (VoC 🔴 #1 — the Enterprise back-door close).
# --------------------------------------------------------------------------- #


def test_member_cannot_accept(
    project: Project, sprint: Sprint, owner: object, member: object
) -> None:
    pending = _task(project, "Pending", sprint=sprint, story_points=3)
    sc = _inject(pending, sprint, owner)
    with pytest.raises(ScopeAcceptForbidden):
        accept_scope_change(sc, member)


def test_non_member_high_ordinal_actor_is_forbidden(
    project: Project, sprint: Sprint, owner: object, outsider: object
) -> None:
    """A user holding NO ProjectMembership cannot accept — regardless of any role
    ordinal they might carry elsewhere. This is the structural close of the
    Enterprise/PMO back-door: org principals arrive without a project membership.
    """
    pending = _task(project, "Pending", sprint=sprint, story_points=3)
    sc = _inject(pending, sprint, owner)
    # Even if the caller is a global superuser (a stand-in for a high-ordinal
    # custom Enterprise role), the membership-bound gate still 403s.
    outsider.is_superuser = True
    outsider.save(update_fields=["is_superuser"])
    with pytest.raises(ScopeAcceptForbidden):
        accept_scope_change(sc, outsider)
    with pytest.raises(ScopeAcceptForbidden):
        reject_scope_change(sc, outsider)


def test_member_high_role_not_admin_band_forbidden(
    project: Project, sprint: Sprint, owner: object
) -> None:
    """A SCHEDULER member (role 200, below ADMIN 300) cannot accept."""
    sched = User.objects.create_user(username="sched", password="pw")
    ProjectMembership.objects.create(project=project, user=sched, role=Role.SCHEDULER)
    pending = _task(project, "Pending", sprint=sprint, story_points=3)
    sc = _inject(pending, sprint, owner)
    with pytest.raises(ScopeAcceptForbidden):
        accept_scope_change(sc, sched)


# --------------------------------------------------------------------------- #
# Facet-widened gate (#1140 / ADR-0123 §3): the PO owns sprint scope and the SM
# facilitates, so each facet accepts/rejects even below the Admin role band —
# while the back-door close still holds (facet is a real team-owned assignment).
# --------------------------------------------------------------------------- #


def test_product_owner_facet_member_can_accept(
    project: Project, sprint: Sprint, owner: object, member: object
) -> None:
    """A Member holding the Product-Owner facet may accept — the PO owns scope."""
    _grant_facet(project, member, is_product_owner=True)
    pending = _task(project, "Pending", sprint=sprint, story_points=3)
    sc = _inject(pending, sprint, owner)
    result = accept_scope_change(sc, member)
    result.refresh_from_db()
    assert result.status == ScopeChangeStatus.ACCEPTED


def test_scrum_master_facet_member_can_accept(
    project: Project, sprint: Sprint, owner: object, member: object
) -> None:
    """A Member holding the Scrum-Master facet may accept — the SM facilitates."""
    _grant_facet(project, member, is_scrum_master=True)
    pending = _task(project, "Pending", sprint=sprint, story_points=3)
    sc = _inject(pending, sprint, owner)
    result = accept_scope_change(sc, member)
    result.refresh_from_db()
    assert result.status == ScopeChangeStatus.ACCEPTED


def test_product_owner_facet_member_can_reject(
    project: Project, sprint: Sprint, owner: object, member: object
) -> None:
    """The facet widens reject as well as accept (one gate guards both)."""
    _grant_facet(project, member, is_product_owner=True)
    pending = _task(project, "Pending", sprint=sprint, story_points=3)
    sc = _inject(pending, sprint, owner)
    result = reject_scope_change(sc, member)
    result.refresh_from_db()
    assert result.status == ScopeChangeStatus.REJECTED


def test_member_without_facet_still_forbidden(
    project: Project, sprint: Sprint, owner: object, member: object
) -> None:
    """A plain Member with NO facet is still 403 — the widening is facet-scoped,
    not a blanket Member grant (regression guard for the existing gate)."""
    _grant_facet(project, member, is_product_owner=False, is_scrum_master=False)
    pending = _task(project, "Pending", sprint=sprint, story_points=3)
    sc = _inject(pending, sprint, owner)
    with pytest.raises(ScopeAcceptForbidden):
        accept_scope_change(sc, member)


def test_non_member_with_no_facet_still_back_door_closed(
    project: Project, sprint: Sprint, owner: object, outsider: object
) -> None:
    """The back-door close survives the widening: an org/PMO principal with neither
    a ProjectMembership nor a team facet is still 403 even as a superuser. The
    facet path can only pass for a real, explicitly-assigned TeamMembership row."""
    outsider.is_superuser = True
    outsider.save(update_fields=["is_superuser"])
    pending = _task(project, "Pending", sprint=sprint, story_points=3)
    sc = _inject(pending, sprint, owner)
    with pytest.raises(ScopeAcceptForbidden):
        accept_scope_change(sc, outsider)


# --------------------------------------------------------------------------- #
# No auto-accept: the notify signal has zero input to status (ADR-0102 §3).
# --------------------------------------------------------------------------- #


def test_record_scope_change_only_ever_writes_pending(
    project: Project, sprint: Sprint, owner: object
) -> None:
    """The scope-change recorder (and its sprint_scope_changed signal) can only
    ever produce PENDING — there is no code path that flips status to ACCEPTED
    or REJECTED other than the two human-invoked services.
    """
    pending = _task(project, "Pending", sprint=sprint, story_points=3)
    sc = _inject(pending, sprint, owner)
    sc.refresh_from_db()
    assert sc.status == ScopeChangeStatus.PENDING
    # The guardrail policy resolver path supplies policy, never an action — there
    # is no resolver hook that can set status. Confirm the helper default holds.
    sc2 = record_sprint_scope_change(
        task=_task(project, "Pending2", sprint=sprint), sprint=sprint, by=owner
    )
    assert sc2.status == ScopeChangeStatus.PENDING


# --------------------------------------------------------------------------- #
# Bulk accept / reject.
# --------------------------------------------------------------------------- #


@pytest.fixture
def owner_client(owner: object) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=owner)
    return c


@patch("trueppm_api.apps.sync.broadcast.broadcast_board_event")
def test_bulk_accept_all_pending(
    _broadcast: object,
    owner_client: APIClient,
    project: Project,
    sprint: Sprint,
    owner: object,
) -> None:
    a = _task(project, "A", sprint=sprint, story_points=1)
    b = _task(project, "B", sprint=sprint, story_points=2)
    _inject(a, sprint, owner)
    _inject(b, sprint, owner)

    resp = owner_client.post(
        f"/api/v1/sprints/{sprint.pk}/scope-changes/accept/", {}, format="json"
    )
    assert resp.status_code == 200
    assert len(resp.data["accepted"]) == 2
    assert resp.data["pending_count"] == 0
    a.refresh_from_db()
    b.refresh_from_db()
    assert a.sprint_pending is False
    assert b.sprint_pending is False


@patch("trueppm_api.apps.sync.broadcast.broadcast_board_event")
def test_bulk_reject_subset_by_ids(
    _broadcast: object,
    owner_client: APIClient,
    project: Project,
    sprint: Sprint,
    owner: object,
) -> None:
    a = _task(project, "A", sprint=sprint, story_points=1)
    b = _task(project, "B", sprint=sprint, story_points=2)
    sc_a = _inject(a, sprint, owner)
    _inject(b, sprint, owner)

    resp = owner_client.post(
        f"/api/v1/sprints/{sprint.pk}/scope-changes/reject/",
        {"ids": [str(sc_a.pk)]},
        format="json",
    )
    assert resp.status_code == 200
    assert len(resp.data["rejected"]) == 1
    # b is still pending.
    assert resp.data["pending_count"] == 1
    a.refresh_from_db()
    assert a.sprint_id is None


@patch("trueppm_api.apps.sync.broadcast.broadcast_board_event")
def test_single_accept_endpoint(
    _broadcast: object,
    owner_client: APIClient,
    project: Project,
    sprint: Sprint,
    owner: object,
) -> None:
    a = _task(project, "A", sprint=sprint, story_points=1)
    sc = _inject(a, sprint, owner)
    resp = owner_client.post(f"/api/v1/scope-changes/{sc.pk}/accept/", {}, format="json")
    assert resp.status_code == 200
    assert resp.data["status"] == ScopeChangeStatus.ACCEPTED
    assert resp.data["pending_count"] == 0


@patch("trueppm_api.apps.sync.broadcast.broadcast_board_event")
def test_bulk_accept_endpoint_product_owner_facet_member(
    _broadcast: object,
    project: Project,
    sprint: Sprint,
    owner: object,
    member: object,
) -> None:
    """#1140: a Member holding the PO facet may bulk-accept via the endpoint.

    This exercises BOTH gates end-to-end: the view-layer permission
    (IsProjectScopeManager) AND the service-layer gate must honor the facet — a
    role-only view permission would 403 the PO at the permission layer before the
    service gate ran.
    """
    _grant_facet(project, member, is_product_owner=True)
    a = _task(project, "A", sprint=sprint, story_points=1)
    _inject(a, sprint, owner)
    client = APIClient()
    client.force_authenticate(user=member)
    resp = client.post(f"/api/v1/sprints/{sprint.pk}/scope-changes/accept/", {}, format="json")
    assert resp.status_code == 200
    assert len(resp.data["accepted"]) == 1


@patch("trueppm_api.apps.sync.broadcast.broadcast_board_event")
def test_single_reject_endpoint_scrum_master_facet_member(
    _broadcast: object,
    project: Project,
    sprint: Sprint,
    owner: object,
    member: object,
) -> None:
    """#1140: a Member holding the SM facet may reject a single injection via the
    endpoint (queryset member-scope + service gate both pass on the facet)."""
    _grant_facet(project, member, is_scrum_master=True)
    a = _task(project, "A", sprint=sprint, story_points=1)
    sc = _inject(a, sprint, owner)
    client = APIClient()
    client.force_authenticate(user=member)
    resp = client.post(f"/api/v1/scope-changes/{sc.pk}/reject/", {}, format="json")
    assert resp.status_code == 200
    assert resp.data["status"] == ScopeChangeStatus.REJECTED


def test_bulk_accept_endpoint_plain_member_403(
    project: Project, sprint: Sprint, owner: object, member: object
) -> None:
    """Regression guard: a Member with NO facet is still 403 at the view layer —
    the widening is facet-scoped, not a blanket Member grant."""
    a = _task(project, "A", sprint=sprint, story_points=1)
    _inject(a, sprint, owner)
    client = APIClient()
    client.force_authenticate(user=member)
    resp = client.post(f"/api/v1/sprints/{sprint.pk}/scope-changes/accept/", {}, format="json")
    assert resp.status_code == 403


def test_bulk_accept_endpoint_non_member_403(
    project: Project, sprint: Sprint, owner: object, outsider: object
) -> None:
    """The view-layer back-door close: an org/PMO principal with no
    ProjectMembership and no facet cannot accept injected scope, **even as a
    superuser** — the facet path cannot be synthesized.

    The refusal is 404 since #2995, and the docstring used to misdescribe why.
    It claimed ``IsProjectScopeManager`` denied this "at the HTTP layer", but on
    this flat ``/sprints/<pk>/`` route ``_project_pk_from_view`` finds no
    ``project_pk`` kwarg, so ``has_permission`` returns True unconditionally and
    the real denial came from ``has_object_permission`` *after* the body had
    already resolved the sprint from the bare manager. Now the sprint is resolved
    through the membership-scoped queryset, so a non-member never reaches the
    object check at all — and there is no superuser escape hatch in
    ``ProjectScopedViewSet.get_queryset``. The guarantee under test is unchanged;
    only which layer enforces it, and the status code, have moved.
    """
    a = _task(project, "A", sprint=sprint, story_points=1)
    _inject(a, sprint, owner)
    outsider.is_superuser = True
    outsider.save(update_fields=["is_superuser"])
    client = APIClient()
    client.force_authenticate(user=outsider)
    resp = client.post(f"/api/v1/sprints/{sprint.pk}/scope-changes/accept/", {}, format="json")
    assert resp.status_code == 404


def test_single_accept_endpoint_member_403(
    project: Project, sprint: Sprint, owner: object, member: object
) -> None:
    a = _task(project, "A", sprint=sprint, story_points=1)
    sc = _inject(a, sprint, owner)
    client = APIClient()
    client.force_authenticate(user=member)
    resp = client.post(f"/api/v1/scope-changes/{sc.pk}/accept/", {}, format="json")
    assert resp.status_code == 403
    assert resp.data["code"] == "scope_accept_forbidden"


def test_single_accept_endpoint_non_member_404(
    project: Project, sprint: Sprint, owner: object, outsider: object
) -> None:
    """#996: a non-member must get 404 (absent), not the old 403 (found, no
    permission). The membership-scoped queryset removes the 403-vs-404 oracle
    that let any authenticated user probe scope-change UUID existence anywhere.
    """
    a = _task(project, "A", sprint=sprint, story_points=1)
    sc = _inject(a, sprint, owner)
    client = APIClient()
    client.force_authenticate(user=outsider)
    resp = client.post(f"/api/v1/scope-changes/{sc.pk}/accept/", {}, format="json")
    assert resp.status_code == 404


# --------------------------------------------------------------------------- #
# Close lifecycle — carry-over (re-flag pending in next sprint) and reject.
# --------------------------------------------------------------------------- #


@pytest.fixture(autouse=True)
def _mock_redis_lock() -> object:
    mock_client = MagicMock()
    mock_client.set.return_value = True
    mock_client.register_script.return_value = MagicMock(return_value=1)
    with patch("trueppm_api.core.idempotent.valkey") as redis_module:
        redis_module.client.return_value = mock_client
        yield mock_client


def _next_sprint(project: Project) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name="Sprint 2",
        start_date=date(2026, 1, 17),
        finish_date=date(2026, 1, 30),
        state=SprintState.PLANNED,
    )


@patch("trueppm_api.apps.sync.broadcast.broadcast_board_event")
def test_close_carry_over_reflags_pending_in_next_sprint(
    _broadcast: object, project: Project, sprint: Sprint, owner: object
) -> None:
    from trueppm_api.apps.projects.tasks import close_sprint

    target = _next_sprint(project)
    pending = _task(
        project, "Pending", sprint=sprint, story_points=3, status=TaskStatus.IN_PROGRESS
    )
    _inject(pending, sprint, owner)

    req = SprintCloseRequest.objects.create(
        sprint=sprint,
        requested_by=owner,
        carry_over_to=str(target.pk),
        pending_disposition="carry",
    )
    close_sprint.run(str(req.id))

    pending.refresh_from_db()
    assert pending.sprint_id == target.pk
    # Re-flagged pending in the incoming sprint with a fresh PENDING row.
    assert pending.sprint_pending is True
    fresh = SprintScopeChange.objects.filter(sprint=target, status=ScopeChangeStatus.PENDING)
    assert fresh.count() == 1


@patch("trueppm_api.apps.sync.broadcast.broadcast_board_event")
def test_close_reject_disposition_removes_pending(
    _broadcast: object, project: Project, sprint: Sprint, owner: object
) -> None:
    from trueppm_api.apps.projects.tasks import close_sprint

    pending = _task(
        project, "Pending", sprint=sprint, story_points=3, status=TaskStatus.IN_PROGRESS
    )
    sc = _inject(pending, sprint, owner)

    req = SprintCloseRequest.objects.create(
        sprint=sprint,
        requested_by=owner,
        carry_over_to="backlog",
        pending_disposition="reject",
    )
    close_sprint.run(str(req.id))

    pending.refresh_from_db()
    sc.refresh_from_db()
    assert pending.sprint_id is None
    assert pending.sprint_pending is False
    assert sc.status == ScopeChangeStatus.REJECTED


def test_close_reject_disposition_member_403_endpoint(
    project: Project, sprint: Sprint, owner: object, member: object
) -> None:
    """ADR-0102 §3: a MEMBER may close a sprint but may NOT use the close path's
    reject disposition to reject pending injections — that is the team-owned
    ADMIN gate, and the close endpoint must enforce it synchronously (the bug the
    gate-cluster review caught: reject-on-close bypassed the gate)."""
    pending = _task(project, "Pending", sprint=sprint, story_points=3)
    sc = _inject(pending, sprint, owner)
    client = APIClient()
    client.force_authenticate(user=member)
    resp = client.post(
        f"/api/v1/sprints/{sprint.pk}/close/",
        {"carry_over_to": "backlog", "pending_disposition": "reject"},
        format="json",
    )
    assert resp.status_code == 403
    assert resp.data["code"] == "scope_accept_forbidden"
    # The pending row must be untouched — the close was rejected before enqueue.
    sc.refresh_from_db()
    assert sc.status == ScopeChangeStatus.PENDING


def test_close_carry_disposition_member_allowed_endpoint(
    project: Project, sprint: Sprint, owner: object, member: object
) -> None:
    """The safe default (carry-over) is NOT a scope decision, so a MEMBER closing
    a sprint with pending items proceeds (202) — only reject is ADMIN-gated."""
    pending = _task(project, "Pending", sprint=sprint, story_points=3)
    _inject(pending, sprint, owner)
    client = APIClient()
    client.force_authenticate(user=member)
    resp = client.post(
        f"/api/v1/sprints/{sprint.pk}/close/",
        {"carry_over_to": "backlog", "pending_disposition": "carry"},
        format="json",
    )
    assert resp.status_code == 202


def test_create_task_into_active_sprint_enters_pending(
    owner_client: APIClient, project: Project, sprint: Sprint
) -> None:
    """ADR-0102 §4: a non-subtask task CREATED directly into an active sprint (the
    board 'add card to the active sprint' flow) enters pending-acceptance, not the
    commitment — the create path must apply the same injection gate as update/sync.
    """
    resp = owner_client.post(
        "/api/v1/tasks/",
        {"project": str(project.pk), "name": "New card", "duration": 1, "sprint": str(sprint.pk)},
        format="json",
    )
    assert resp.status_code == 201
    created = Task.objects.get(pk=resp.data["id"])
    assert created.sprint_pending is True
    assert SprintScopeChange.objects.filter(
        sprint=sprint, task=created, status=ScopeChangeStatus.PENDING
    ).exists()


def test_pending_task_sprint_cannot_be_changed_via_generic_patch(
    project: Project, sprint: Sprint, owner: object, member: object
) -> None:
    """ADR-0102 §3: a pending task's sprint link may only change by accept/reject.
    A generic task PATCH that clears/moves the sprint is blocked (closes the
    bypass where a member-assignee — or the sync upload — could un-gate a pending
    injection through TaskSerializer, stranding the flag + skipping the audit row).
    """
    # The member must be the task's assignee, otherwise IsProjectMemberWriteOrOwn
    # rejects the PATCH at the object-permission layer (403) before the serializer
    # guard runs — and it is the serializer guard (400) we are exercising here.
    pending = _task(project, "Pending", sprint=sprint, story_points=3, assignee=member)
    _inject(pending, sprint, owner)
    client = APIClient()
    client.force_authenticate(user=member)
    resp = client.patch(f"/api/v1/tasks/{pending.pk}/", {"sprint": None}, format="json")
    assert resp.status_code == 400
    assert "sprint" in resp.data
    pending.refresh_from_db()
    # The pending injection is untouched — still linked, still pending.
    assert pending.sprint_id == sprint.pk
    assert pending.sprint_pending is True


def test_apply_pending_disposition_carry_to_backlog_clears_flag(
    project: Project, sprint: Sprint, owner: object
) -> None:
    """A pending task carried to the backlog (no sprint) has its flag cleared —
    there is no sprint for it to be pending in.
    """
    pending = _task(project, "Pending", sprint=sprint, story_points=3)
    _inject(pending, sprint, owner)
    # Simulate carry-over to backlog already moved it (sprint=None).
    pending.sprint = None
    pending.save(update_fields=["sprint"])
    apply_pending_disposition(sprint, "carry", by=owner)
    pending.refresh_from_db()
    assert pending.sprint_pending is False


# --------------------------------------------------------------------------- #
# Broadcast wiring — the accept on-commit fires sprint_scope_changed.
# --------------------------------------------------------------------------- #


def test_accept_fires_sprint_scope_changed_broadcast_on_commit(
    project: Project,
    sprint: Sprint,
    owner: object,
    django_capture_on_commit_callbacks: object,
) -> None:
    """The accept service defers its board broadcast via ``transaction.on_commit``
    (deferred dispatch — ADR-0079). Under the default test transaction the
    callback never runs, so ``django_capture_on_commit_callbacks(execute=True)``
    is required to fire it and assert the wire event/payload.
    """
    pending = _task(project, "Pending", sprint=sprint, story_points=3)
    sc = _inject(pending, sprint, owner)

    with (
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as mock_bcast,
        django_capture_on_commit_callbacks(execute=True),  # type: ignore[operator]
    ):
        accept_scope_change(sc, owner)

    mock_bcast.assert_called_once()
    _pid, event_type, payload = mock_bcast.call_args.args
    assert event_type == "sprint_scope_changed"
    assert payload["sprint_id"] == str(sprint.pk)
    assert payload["task_id"] == str(pending.pk)


def test_accept_upserts_burndown_on_commit_via_refetched_sprint(
    project: Project,
    sprint: Sprint,
    owner: object,
    django_capture_on_commit_callbacks: object,
) -> None:
    """#1009: the accept on-commit closure captures only the sprint pk (a plain
    value) and re-fetches the Sprint inside the callback before recomputing the
    burndown. Executing the deferred callback must produce a burn snapshot — which
    it can only do if the ``Sprint.objects.get(pk=...)`` re-fetch succeeded (a
    failed re-fetch would raise inside the callback and fail this test).
    """
    pending = _task(project, "Pending", sprint=sprint, story_points=3)
    sc = _inject(pending, sprint, owner)
    # Creating a task in an ACTIVE sprint already stamps today's burn snapshot:
    # Task.save() fires task_status_changed on INSERT (old None != new status),
    # and the burndown receiver upserts today's row. Clear it so the post-accept
    # assertion proves the on-commit re-fetch path — not setup — wrote the snapshot.
    sprint.burn_snapshots.all().delete()
    assert sprint.burn_snapshots.count() == 0

    with (
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"),
        django_capture_on_commit_callbacks(execute=True),  # type: ignore[operator]
    ):
        accept_scope_change(sc, owner)

    # The re-fetched Sprint reached upsert_burndown_for_sprint — one snapshot written.
    assert sprint.burn_snapshots.exists()


def test_reject_fires_broadcast_and_upserts_burndown_on_commit(
    project: Project,
    sprint: Sprint,
    owner: object,
    django_capture_on_commit_callbacks: object,
) -> None:
    """#1009: the reject on-commit closure likewise captures the sprint pk (plain
    value), re-fetches the Sprint, recomputes the burndown, and fires the
    ``sprint_scope_changed`` board broadcast — all deferred via
    ``transaction.on_commit``. Assert both effects after the callback executes.
    """
    pending = _task(project, "Pending", sprint=sprint, story_points=3)
    sc = _inject(pending, sprint, owner)

    with (
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as mock_bcast,
        django_capture_on_commit_callbacks(execute=True),  # type: ignore[operator]
    ):
        reject_scope_change(sc, owner)

    mock_bcast.assert_called_once()
    _pid, event_type, payload = mock_bcast.call_args.args
    assert event_type == "sprint_scope_changed"
    assert payload["sprint_id"] == str(sprint.pk)
    assert payload["task_id"] == str(pending.pk)
    # The re-fetched Sprint reached upsert_burndown_for_sprint even though the task
    # was removed from the sprint — the recompute path still runs on commit.
    assert sprint.burn_snapshots.exists()


# --------------------------------------------------------------------------- #
# Reject idempotency + single reject endpoint.
# --------------------------------------------------------------------------- #


@patch("trueppm_api.apps.sync.broadcast.broadcast_board_event")
def test_accept_then_reject_is_noop(
    _broadcast: object, project: Project, sprint: Sprint, owner: object
) -> None:
    """Rejecting an already-ACCEPTED row is a no-op (the status field is the
    idempotency key on the reject path too): the row stays ACCEPTED and the task
    remains committed in the sprint.
    """
    pending = _task(project, "Pending", sprint=sprint, story_points=3)
    sc = _inject(pending, sprint, owner)
    accept_scope_change(sc, owner)

    result = reject_scope_change(sc, owner)

    result.refresh_from_db()
    pending.refresh_from_db()
    assert result.status == ScopeChangeStatus.ACCEPTED  # unchanged by the reject
    assert pending.sprint_id == sprint.pk  # still in the sprint
    assert pending.sprint_pending is False


@patch("trueppm_api.apps.sync.broadcast.broadcast_board_event")
def test_single_reject_endpoint(
    _broadcast: object,
    owner_client: APIClient,
    project: Project,
    sprint: Sprint,
    owner: object,
) -> None:
    a = _task(project, "A", sprint=sprint, story_points=1)
    sc = _inject(a, sprint, owner)
    resp = owner_client.post(f"/api/v1/scope-changes/{sc.pk}/reject/", {}, format="json")
    assert resp.status_code == 200
    assert resp.data["status"] == ScopeChangeStatus.REJECTED
    assert resp.data["pending_count"] == 0
    a.refresh_from_db()
    assert a.sprint_id is None  # rejection removed it from the sprint
    assert a.sprint_pending is False


# --------------------------------------------------------------------------- #
# #3412 — the bulk loop resolves the gate once, not per row.
# --------------------------------------------------------------------------- #


def _membership_query_count(
    owner_client: APIClient, sprint: Sprint, project: Project, n: int, by: object, accept: bool
) -> int:
    from django.db import connection
    from django.test.utils import CaptureQueriesContext

    for i in range(n):
        _inject(_task(project, f"bulk-{n}-{i}", story_points=1), sprint, by)
    action = "accept" if accept else "reject"
    with CaptureQueriesContext(connection) as ctx:
        resp = owner_client.post(
            f"/api/v1/sprints/{sprint.pk}/scope-changes/{action}/", {}, format="json"
        )
    assert resp.status_code == 200
    assert len(resp.data["accepted" if accept else "rejected"]) == n
    return sum(
        1
        for q in ctx.captured_queries
        if "membership" in q["sql"].lower() and q["sql"].lstrip().upper().startswith("SELECT")
    )


@pytest.mark.parametrize("accept", [True, False])
@patch("trueppm_api.apps.sync.broadcast.broadcast_board_event")
def test_bulk_scope_change_membership_queries_do_not_grow_with_row_count(
    _broadcast: object,
    accept: bool,
    owner_client: APIClient,
    project: Project,
    sprint: Sprint,
    owner: object,
) -> None:
    """The gate costs the same number of membership reads at 2 rows and at 7 rows."""
    small = _membership_query_count(owner_client, sprint, project, 2, owner, accept)
    large = _membership_query_count(owner_client, sprint, project, 7, owner, accept)
    assert small == large


@patch("trueppm_api.apps.sync.broadcast.broadcast_board_event")
def test_bulk_accept_refuses_revoked_admin_and_decides_nothing(
    _broadcast: object, project: Project, sprint: Sprint, owner: object, member: object
) -> None:
    """Hoisting the gate must still refuse a revoked member (#3386): 403 and every
    pending row left PENDING."""
    ProjectMembership.objects.filter(project=project, user=member).update(
        role=Role.ADMIN, is_deleted=True
    )
    _grant_facet(project, member, is_product_owner=True)
    a = _task(project, "A", story_points=1)
    _inject(a, sprint, owner)
    client = APIClient()
    client.force_authenticate(user=member)
    resp = client.post(f"/api/v1/sprints/{sprint.pk}/scope-changes/accept/", {}, format="json")
    assert resp.status_code in (403, 404)
    assert SprintScopeChange.objects.get(task=a).status == ScopeChangeStatus.PENDING


@pytest.mark.parametrize("action", ["accept", "reject"])
@patch("trueppm_api.apps.sync.broadcast.broadcast_board_event")
def test_bulk_hoisted_gate_refuses_past_the_view_layer(
    _broadcast: object,
    action: str,
    project: Project,
    sprint: Sprint,
    owner: object,
    member: object,
) -> None:
    """The service gate hoisted into ``_bulk_scope_change`` (#3412) is the ONLY
    refusal here: the view-layer permission is forced open, and the actor is a live
    facet-less Member, so removing the hoisted call would let every row through
    (each row is passed the caller's ``ScopeAuthority``). 403 and nothing decided."""
    a = _task(project, "A", story_points=1)
    b = _task(project, "B", story_points=1)
    _inject(a, sprint, owner)
    _inject(b, sprint, owner)
    client = APIClient()
    client.force_authenticate(user=member)
    with (
        patch(
            "trueppm_api.apps.access.permissions.IsProjectScopeManager.has_permission",
            return_value=True,
        ),
        patch(
            "trueppm_api.apps.access.permissions.IsProjectScopeManager.has_object_permission",
            return_value=True,
        ),
    ):
        resp = client.post(
            f"/api/v1/sprints/{sprint.pk}/scope-changes/{action}/", {}, format="json"
        )
    assert resp.status_code == 403
    assert resp.json()["code"] == ScopeAcceptForbidden.code
    assert set(
        SprintScopeChange.objects.filter(sprint=sprint).values_list("status", flat=True)
    ) == {ScopeChangeStatus.PENDING}


def test_authority_for_another_project_or_actor_does_not_waive_gate(
    project: Project, sprint: Sprint, owner: object, member: object
) -> None:
    """A passed-in ``ScopeAuthority`` skips the check only for its own project and actor."""
    sc = _inject(_task(project, "A", story_points=1), sprint, owner)
    other_project = ScopeAuthority(str(uuid.uuid4()), str(member.pk), ScopeDecisionAuthority.TEAM)
    other_actor = assert_scope_gate_for_project(project.pk, owner)
    for authority in (other_project, other_actor):
        with pytest.raises(ScopeAcceptForbidden):
            accept_scope_change(sc, member, authority=authority)


# --------------------------------------------------------------------------- #
# Archived-project floor on the flat single-item routes (#4650).
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize("verb,expected", [("accept", "ACCEPTED"), ("reject", "REJECTED")])
@patch("trueppm_api.apps.sync.broadcast.broadcast_board_event")
def test_single_scope_change_refused_on_archived_project(
    _broadcast: object,
    verb: str,
    expected: str,
    owner_client: APIClient,
    project: Project,
    sprint: Sprint,
    owner: object,
) -> None:
    """An Admin cannot rewrite a frozen sprint plan; unarchiving restores the route."""
    task = _task(project, "A", sprint=sprint, story_points=1)
    sc = _inject(task, sprint, owner)
    project.is_archived = True
    project.save(update_fields=["is_archived"])

    resp = owner_client.post(f"/api/v1/scope-changes/{sc.pk}/{verb}/", {}, format="json")

    assert resp.status_code == 403
    assert "archived" in str(resp.data["detail"]).lower()
    sc.refresh_from_db()
    task.refresh_from_db()
    assert sc.status == ScopeChangeStatus.PENDING
    assert task.sprint_pending is True
    assert task.sprint_id == sprint.pk

    # Same call succeeds once the project is unarchived: the refusal is the archived
    # floor, not the role gate.
    project.is_archived = False
    project.save(update_fields=["is_archived"])
    resp = owner_client.post(f"/api/v1/scope-changes/{sc.pk}/{verb}/", {}, format="json")
    assert resp.status_code == 200
    assert resp.data["status"] == getattr(ScopeChangeStatus, expected)


@pytest.mark.django_db
@pytest.mark.parametrize("verb", ["accept", "reject"])
def test_single_decision_hides_scope_change_from_non_member(
    verb: str, project: Project, sprint: Sprint, owner: object, outsider: object
) -> None:
    """A non-member cannot tell a real scope change from a missing one (#996).

    The service gate alone would answer 403 for an existing row and 404 for an
    unknown id, which confirms that a UUID exists in a project the caller cannot
    see. The member-scoped queryset is what makes both a 404.
    """
    row = _inject(_task(project, "Hidden", sprint=sprint), sprint, owner)
    client = APIClient()
    client.force_authenticate(user=outsider)

    existing = client.post(f"/api/v1/scope-changes/{row.pk}/{verb}/", {}, format="json")
    missing = client.post(f"/api/v1/scope-changes/{uuid.uuid4()}/{verb}/", {}, format="json")

    assert existing.status_code == 404
    assert (existing.status_code, existing.data) == (missing.status_code, missing.data)
    row.refresh_from_db()
    assert row.status == ScopeChangeStatus.PENDING


@pytest.mark.django_db
def test_scope_change_queryset_is_empty_for_non_member(
    project: Project, sprint: Sprint, owner: object, outsider: object
) -> None:
    """The queryset itself fails closed, whatever permission classes sit above it (#996)."""
    _inject(_task(project, "Hidden", sprint=sprint), sprint, owner)
    view = SprintScopeChangeViewSet()
    view.request = MagicMock(user=outsider)

    assert not view.get_queryset().exists()
