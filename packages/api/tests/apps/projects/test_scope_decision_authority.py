"""``SprintScopeChange.decided_via``: a team decision versus an admin override.

An Admin or Owner may decide scope without holding the Scrum Master or Product Owner
facet. That is allowed and recorded as ``admin_override``; it is never recorded as the
team deciding. The value is what was true at decision time, and null is "not known".
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects import views
from trueppm_api.apps.projects.models import (
    Calendar,
    Project,
    ScopeChangeKind,
    ScopeChangeStatus,
    ScopeDecisionAuthority,
    Sprint,
    SprintCloseRequest,
    SprintScopeChange,
    SprintState,
    Task,
)
from trueppm_api.apps.projects.services import (
    SCOPE_REJECTED_AT_CLOSE_REASON,
    SLIP_STALE_ATTR,
    accept_scope_change,
    record_sprint_scope_change,
    reject_scope_change,
    sprint_scope_change_payload,
)
from trueppm_api.apps.projects.tasks import close_sprint
from trueppm_api.apps.teams.models import Team, TeamMembership, TeamRole

User = get_user_model()
pytestmark = pytest.mark.django_db

TEAM = ScopeDecisionAuthority.TEAM
OVERRIDE = ScopeDecisionAuthority.ADMIN_OVERRIDE

#: (project role, facet on the default team, what the decision is recorded as)
DECIDERS = [
    pytest.param(Role.ADMIN, None, OVERRIDE, id="admin-only"),
    pytest.param(Role.OWNER, None, OVERRIDE, id="owner-only"),
    pytest.param(Role.MEMBER, "is_scrum_master", TEAM, id="scrum-master"),
    pytest.param(Role.MEMBER, "is_product_owner", TEAM, id="product-owner"),
    pytest.param(Role.ADMIN, "is_product_owner", TEAM, id="admin-and-product-owner"),
    pytest.param(Role.OWNER, "is_scrum_master", TEAM, id="owner-and-scrum-master"),
]


@pytest.fixture(autouse=True)
def _no_broker() -> Any:
    with (
        patch("trueppm_api.apps.projects.views._enqueue_recalculate"),
        patch("trueppm_api.apps.scheduling.services.enqueue_recalculate"),
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"),
    ):
        yield


@pytest.fixture
def project() -> Project:
    cal = Calendar.objects.create(name="Standard")
    return Project.objects.create(name="P", start_date=date(2026, 1, 1), calendar=cal)


@pytest.fixture
def sprint(project: Project) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name="Sprint 1",
        start_date=date(2026, 1, 5),
        finish_date=date(2026, 1, 16),
        state=SprintState.ACTIVE,
    )


@pytest.fixture
def requester(project: Project) -> Any:
    return _user(project, Role.MEMBER, None, name="requester")


def _user(project: Project, role: int, facet: str | None, *, name: str = "decider") -> Any:
    user = User.objects.create_user(username=name, password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=role)
    if facet is not None:
        _grant(project, user, facet)
    return user


def _grant(project: Project, user: Any, facet: str) -> None:
    team, _ = Team.objects.get_or_create(
        project=project,
        is_default=True,
        defaults={"name": "Default Team", "short_id": "T01", "server_version": 1},
    )
    TeamMembership.objects.update_or_create(
        team=team, user=user, defaults={"role": TeamRole.MEMBER, facet: True}
    )


def _injection(sprint: Sprint, by: Any, name: str = "Injected") -> SprintScopeChange:
    task = Task.objects.create(project=sprint.project, name=name, duration=1, sprint=sprint)
    return record_sprint_scope_change(task=task, sprint=sprint, by=by)


def _slip(sprint: Sprint, by: Any) -> SprintScopeChange:
    """A PENDING slip made the way a Member makes one: a refused PATCH."""
    task = Task.objects.create(
        project=sprint.project,
        name="Committed",
        planned_start=sprint.start_date,
        duration=3,
        sprint=sprint,
        assignee=by,
    )
    res = _client(by).patch(f"/api/v1/tasks/{task.pk}/", {"duration": 15}, format="json")
    assert res.status_code == 409, res.data
    return SprintScopeChange.objects.get(task=task, kind=ScopeChangeKind.SLIP)


def _client(user: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def _stored(row: SprintScopeChange) -> str | None:
    return SprintScopeChange.objects.values_list("decided_via", flat=True).get(pk=row.pk)


@pytest.mark.parametrize("verb", ["accept", "reject"])
@pytest.mark.parametrize(("role", "facet", "expected"), DECIDERS)
def test_single_decision_records_the_deciders_capacity(
    sprint: Sprint, requester: Any, role: int, facet: str | None, expected: str, verb: str
) -> None:
    decider = _user(sprint.project, role, facet)
    row = _injection(sprint, requester)
    res = _client(decider).post(f"/api/v1/scope-changes/{row.pk}/{verb}/", {}, format="json")
    assert res.status_code == 200, res.data  # an Admin's ability to act is unchanged
    assert res.data["decided_via"] == expected
    assert _stored(row) == expected


@pytest.mark.parametrize("verb", ["accept", "reject"])
@pytest.mark.parametrize(("role", "facet", "expected"), DECIDERS)
def test_bulk_decision_records_the_deciders_capacity_on_every_row(
    sprint: Sprint, requester: Any, role: int, facet: str | None, expected: str, verb: str
) -> None:
    decider = _user(sprint.project, role, facet)
    rows = [_injection(sprint, requester, name) for name in ("A", "B")]
    res = _client(decider).post(
        f"/api/v1/sprints/{sprint.pk}/scope-changes/{verb}/", {}, format="json"
    )
    assert res.status_code == 200, res.data
    assert [r["decided_via"] for r in res.data[f"{verb}ed"]] == [expected, expected]
    assert [_stored(r) for r in rows] == [expected, expected]


@pytest.mark.parametrize("verb", ["accept", "reject"])
@pytest.mark.parametrize(("role", "facet", "expected"), DECIDERS)
def test_slip_decision_records_the_deciders_capacity(
    sprint: Sprint, requester: Any, role: int, facet: str | None, expected: str, verb: str
) -> None:
    decider = _user(sprint.project, role, facet)
    row = _slip(sprint, requester)
    res = _client(decider).post(f"/api/v1/scope-changes/{row.pk}/{verb}/", {}, format="json")
    assert res.status_code == 200, res.data
    assert _stored(row) == expected


@pytest.mark.parametrize(("role", "facet", "expected"), DECIDERS)
def test_a_direct_slip_with_a_reason_records_the_capacity(
    sprint: Sprint, role: int, facet: str | None, expected: str
) -> None:
    """Applying a slip directly is a decision made at creation, so it is marked too."""
    decider = _user(sprint.project, role, facet)
    task = Task.objects.create(
        project=sprint.project,
        name="Committed",
        planned_start=sprint.start_date,
        duration=3,
        sprint=sprint,
        assignee=decider,
    )
    res = _client(decider).patch(
        f"/api/v1/tasks/{task.pk}/", {"duration": 15, "slip_reason": "Vendor late"}, format="json"
    )
    assert res.status_code == 200, res.data
    row = SprintScopeChange.objects.get(task=task)
    assert (row.status, row.decided_via) == (ScopeChangeStatus.ACCEPTED, expected)


def test_the_record_survives_a_later_facet_change(sprint: Sprint, requester: Any) -> None:
    """Becoming Product Owner afterwards does not turn an override into a team decision,
    and an idempotent re-accept does not restamp it."""
    decider = _user(sprint.project, Role.ADMIN, None)
    row = _injection(sprint, requester)
    accept_scope_change(row, decider)
    _grant(sprint.project, decider, "is_product_owner")
    accept_scope_change(row, decider)
    assert _stored(row) == OVERRIDE
    assert sprint_scope_change_payload(sprint)["events"][0]["decided_via"] == OVERRIDE


def test_a_row_decided_before_the_capacity_was_recorded_reads_null(
    sprint: Sprint, requester: Any
) -> None:
    """The decider is an Admin *now*; the read must still not infer an override."""
    decider = _user(sprint.project, Role.ADMIN, None)
    row = _injection(sprint, requester)
    SprintScopeChange.objects.filter(pk=row.pk).update(
        status=ScopeChangeStatus.ACCEPTED, decided_by=decider
    )
    res = _client(requester).get(f"/api/v1/sprints/{sprint.pk}/scope-changes/")
    assert res.status_code == 200, res.data
    event = res.data["events"][0]
    assert event["status"] == "accepted"
    assert event["decided_via"] is None


def test_undecided_and_system_closed_rows_have_no_capacity(sprint: Sprint, requester: Any) -> None:
    """A stale slip is closed by the system, not by the Admin who tried to accept it."""
    decider = _user(sprint.project, Role.ADMIN, None)
    row = _slip(sprint, requester)
    assert _stored(row) is None
    Task.objects.filter(pk=row.task_id).update(duration=4)
    closed = accept_scope_change(row, decider)
    assert getattr(closed, SLIP_STALE_ATTR)
    assert closed.decided_by_id is None
    assert _stored(row) is None


@pytest.mark.parametrize("decide", [accept_scope_change, reject_scope_change])
def test_the_webhook_payload_shape_is_unchanged(
    sprint: Sprint,
    requester: Any,
    decide: Callable[..., Any],
    django_capture_on_commit_callbacks: Callable[..., Any],
) -> None:
    """Existing ``sprint.scope_changed`` consumers see exactly the keys they had."""
    decider = _user(sprint.project, Role.ADMIN, None)
    row = _injection(sprint, requester)
    with (
        patch.object(views, "_dispatch_webhooks") as dispatch,
        django_capture_on_commit_callbacks(execute=True),
    ):
        decide(row, decider)
    payload = next(
        c.args[2] for c in dispatch.call_args_list if c.args[1] == "sprint.scope_changed"
    )
    assert set(payload) == {
        "id",
        "sprint",
        "project",
        "task",
        "item_name",
        "status",
        "kind",
        "goal_impact",
        "requested_by",
        "decided_by",
        "added_at",
        "source",
        "closed_by",
    }


def test_an_account_with_no_full_name_is_named_by_username(sprint: Sprint, requester: Any) -> None:
    """Username-only accounts must not read as "Decided by someone" (#3461)."""
    decider = _user(sprint.project, Role.ADMIN, None)
    row = _injection(sprint, requester)
    pending = _client(decider).get(f"/api/v1/tasks/{row.task_id}/")
    assert pending.data["sprint_scope_changes"][0]["added_by_name"] == "requester"
    res = _client(decider).post(f"/api/v1/scope-changes/{row.pk}/accept/", {}, format="json")
    assert res.status_code == 200, res.data
    log = _client(decider).get(f"/api/v1/sprints/{sprint.pk}/scope-changes/")
    (event,) = log.data["events"]
    assert (event["added_by_name"], event["decided_by_name"]) == ("requester", "decider")


def _close_rejecting(sprint: Sprint, by: Any) -> None:
    """Run the real drain: close the sprint with the ``reject`` disposition."""
    req = SprintCloseRequest.objects.create(
        sprint=sprint, requested_by=by, carry_over_to="backlog", pending_disposition="reject"
    )
    close_sprint.run(str(req.id))


@pytest.mark.parametrize(("role", "facet", "expected"), DECIDERS)
def test_reject_at_close_records_who_when_why_and_capacity(
    sprint: Sprint, requester: Any, role: int, facet: str | None, expected: str
) -> None:
    decider = _user(sprint.project, role, facet)
    rows = [_injection(sprint, requester, name) for name in ("A", "B")]
    before = timezone.now()

    _close_rejecting(sprint, decider)

    for row in rows:
        row.refresh_from_db()
        assert row.status == ScopeChangeStatus.REJECTED
        assert row.decided_by_id == decider.pk
        assert row.decided_at is not None and row.decided_at >= before
        assert row.decision_reason == SCOPE_REJECTED_AT_CLOSE_REASON
        assert row.decided_via == expected


def test_reject_at_close_with_no_person_records_time_and_reason(
    sprint: Sprint, requester: Any
) -> None:
    row = _injection(sprint, requester)

    _close_rejecting(sprint, None)

    row.refresh_from_db()
    assert row.status == ScopeChangeStatus.REJECTED
    assert row.decided_by_id is None
    assert row.decided_at is not None
    assert row.decision_reason == SCOPE_REJECTED_AT_CLOSE_REASON
    assert row.decided_via is None


def test_reject_at_close_leaves_capacity_unknown_when_the_gate_no_longer_passes(
    sprint: Sprint, requester: Any
) -> None:
    """The endpoint gated the request; authority lost before the drain is not invented."""
    decider = _user(sprint.project, Role.MEMBER, None)
    row = _injection(sprint, requester)

    _close_rejecting(sprint, decider)

    row.refresh_from_db()
    assert row.decided_by_id == decider.pk
    assert row.decided_via is None
