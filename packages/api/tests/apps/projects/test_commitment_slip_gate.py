"""Commitment-slip gate (ADR-1485 D1, D10).

A date write that moves a committed ACTIVE-sprint task's finish past the sprint end
applies only for an accept-authority holder (with a reason). Anyone else, and every
API token, gets the write deferred: a PENDING ``slip`` row and a conflict carrying
``commitment_slip_requires_acceptance``, on every date-write path.
"""

from __future__ import annotations

import secrets
from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.agents.models import AgentAction, AgentActionVerdict
from trueppm_api.apps.notifications.models import Notification, NotificationEventType
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.commitment_risk import notify_scope_change_requested
from trueppm_api.apps.projects.models import (
    ApiToken,
    Calendar,
    Project,
    ScopeChangeKind,
    ScopeChangeStatus,
    Sprint,
    SprintScopeChange,
    SprintState,
    Task,
    TaskNote,
)
from trueppm_api.apps.projects.services import (
    COMMITMENT_SLIP_CODE,
    accept_scope_change,
    reject_scope_change,
)
from trueppm_api.apps.teams.models import Team, TeamMembership, TeamRole

User = get_user_model()

SPRINT_START = date(2026, 1, 5)  # Monday
SPRINT_END = date(2026, 1, 16)  # Friday


@pytest.fixture(autouse=True)
def _no_broker() -> Any:
    with (
        patch("trueppm_api.apps.projects.views._enqueue_recalculate"),
        patch("trueppm_api.apps.scheduling.services.enqueue_recalculate"),
    ):
        yield


@pytest.fixture
def project(db: object) -> Project:
    cal = Calendar.objects.create(name="Standard")
    return Project.objects.create(name="Slip", start_date=date(2026, 1, 1), calendar=cal)


def _user(project: Project, name: str, role: int) -> Any:
    user = User.objects.create_user(username=name, password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=role)
    return user


@pytest.fixture
def admin(project: Project) -> Any:
    return _user(project, "slip_admin", Role.ADMIN)


@pytest.fixture
def member(project: Project) -> Any:
    # A Member edits the tasks assigned to them and is below the accept authority.
    return _user(project, "slip_member", Role.MEMBER)


@pytest.fixture
def sprint(project: Project) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name="Sprint 4",
        start_date=SPRINT_START,
        finish_date=SPRINT_END,
        state=SprintState.ACTIVE,
    )


def _committed(project: Project, sprint: Sprint, name: str = "Committed") -> Task:
    # Assigned to the Member (when that fixture is in play) so they may edit it.
    return Task.objects.create(
        project=project,
        name=name,
        planned_start=SPRINT_START,
        duration=3,
        sprint=sprint,
        assignee=User.objects.filter(username="slip_member").first(),
    )


def _client(user: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def _patch(client: APIClient, task: Task, body: dict[str, Any]) -> Any:
    return client.patch(f"/api/v1/tasks/{task.pk}/", body, format="json")


def _personal_token(owner: Any) -> str:
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    ApiToken.objects.create(
        owner=owner,
        name="slip-token",
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        created_by=owner,
    )
    return raw


def _bearer(raw: str) -> APIClient:
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return client


# --------------------------------------------------------------------------- #
# PATCH
# --------------------------------------------------------------------------- #


def test_member_slip_is_not_applied_and_records_pending(
    project: Project, sprint: Sprint, member: Any
) -> None:
    task = _committed(project, sprint)
    res = _patch(_client(member), task, {"duration": 15})
    assert res.status_code == 409, res.data
    assert res.data["code"] == COMMITMENT_SLIP_CODE
    assert res.data["sprint_name"] == "Sprint 4"
    assert res.data["structure_role"] == "work"
    task.refresh_from_db()
    assert task.duration == 3
    row = SprintScopeChange.objects.get(pk=res.data["scope_change_id"])
    assert row.kind == ScopeChangeKind.SLIP
    assert row.status == ScopeChangeStatus.PENDING
    assert row.proposed_duration == 15
    assert row.proposed_finish is not None and row.proposed_finish > SPRINT_END
    assert row.added_by == member
    # A slip is a date decision, not a membership change.
    assert task.sprint_pending is False


def test_planned_finish_input_is_guarded(project: Project, sprint: Sprint, member: Any) -> None:
    task = _committed(project, sprint)
    res = _patch(_client(member), task, {"planned_finish": "2026-01-23"})
    assert res.status_code == 409, res.data
    assert SprintScopeChange.objects.get(pk=res.data["scope_change_id"]).proposed_finish == date(
        2026, 1, 23
    )


def test_a_move_inside_the_sprint_is_not_a_slip(
    project: Project, sprint: Sprint, member: Any
) -> None:
    task = _committed(project, sprint)
    res = _patch(_client(member), task, {"duration": 5})
    assert res.status_code == 200, res.data
    assert not SprintScopeChange.objects.filter(kind=ScopeChangeKind.SLIP).exists()


def test_uncommitted_pending_task_is_not_guarded(
    project: Project, sprint: Sprint, member: Any
) -> None:
    task = _committed(project, sprint)
    Task.objects.filter(pk=task.pk).update(sprint_pending=True)
    res = _patch(_client(member), task, {"duration": 15})
    assert res.status_code == 200, res.data


def test_admin_slip_needs_a_reason(project: Project, sprint: Sprint, admin: Any) -> None:
    task = _committed(project, sprint)
    res = _patch(_client(admin), task, {"duration": 15})
    assert res.status_code == 400, res.data
    assert "slip_reason" in res.data
    task.refresh_from_db()
    assert task.duration == 3


def test_admin_slip_with_reason_applies_and_records_accepted(
    project: Project, sprint: Sprint, admin: Any
) -> None:
    task = _committed(project, sprint)
    res = _patch(_client(admin), task, {"duration": 15, "slip_reason": "Vendor late"})
    assert res.status_code == 200, res.data
    task.refresh_from_db()
    assert task.duration == 15
    row = SprintScopeChange.objects.get(task=task, kind=ScopeChangeKind.SLIP)
    assert row.status == ScopeChangeStatus.ACCEPTED
    assert row.reason == "Vendor late"
    assert row.decided_by == admin


def _in_progress(project: Project, sprint: Sprint) -> Task:
    """10 days, started Jan 5, 80% done: the engine leaves 2 remaining days, Jan 13-14."""
    task = _committed(project, sprint, "Started")
    Task.objects.filter(pk=task.pk).update(
        duration=10,
        actual_start=SPRINT_START,
        percent_complete=80,
        early_start=date(2026, 1, 13),
        early_finish=date(2026, 1, 14),
    )
    task.refresh_from_db()
    return task


def test_reestimate_of_in_progress_work_inside_the_sprint_is_not_a_slip(
    project: Project, sprint: Sprint, member: Any
) -> None:
    # 11 days at 80% leaves 3 remaining from Jan 13: Jan 15, inside the sprint.
    # Adding the full duration to the remaining-work start would say Jan 27.
    task = _in_progress(project, sprint)
    res = _patch(_client(member), task, {"duration": 11})
    assert res.status_code == 200, res.data
    assert not SprintScopeChange.objects.filter(kind=ScopeChangeKind.SLIP).exists()


def test_reestimate_of_in_progress_work_past_the_end_is_a_slip(
    project: Project, sprint: Sprint, member: Any
) -> None:
    # 25 days at 80% leaves 5 remaining from Jan 13: Jan 19, past the Jan 16 end.
    task = _in_progress(project, sprint)
    res = _patch(_client(member), task, {"duration": 25})
    assert res.status_code == 409, res.data
    row = SprintScopeChange.objects.get(pk=res.data["scope_change_id"])
    assert row.proposed_finish == date(2026, 1, 19)


def test_planned_start_past_the_end_on_a_started_task_is_a_slip(
    project: Project, sprint: Sprint, member: Any
) -> None:
    # The engine floors a started task at its planned_start as well as its actual
    # start, so moving it past the sprint pushes the 2 remaining days to Feb 2-3.
    task = _in_progress(project, sprint)
    res = _patch(_client(member), task, {"planned_start": "2026-02-02"})
    assert res.status_code == 409, res.data
    row = SprintScopeChange.objects.get(pk=res.data["scope_change_id"])
    assert row.proposed_finish == date(2026, 2, 3)
    task.refresh_from_db()
    assert task.planned_start == SPRINT_START


def test_planned_start_edit_behind_the_remaining_work_is_not_a_slip(
    project: Project, sprint: Sprint, member: Any
) -> None:
    # Jan 12 is before the remaining work's Jan 13 start, so nothing moves.
    task = _in_progress(project, sprint)
    res = _patch(_client(member), task, {"planned_start": "2026-01-12"})
    assert res.status_code == 200, res.data
    assert not SprintScopeChange.objects.filter(kind=ScopeChangeKind.SLIP).exists()


def test_started_task_at_zero_percent_is_measured_from_where_the_engine_put_it(
    project: Project, sprint: Sprint, member: Any
) -> None:
    # Started Jan 5 with no progress logged; the engine has laid the work forward
    # from Jan 13. 5 days from there ends Jan 19, not the Jan 9 that five days
    # from the actual start would give.
    task = _committed(project, sprint, "Started, no progress")
    Task.objects.filter(pk=task.pk).update(
        actual_start=SPRINT_START,
        early_start=date(2026, 1, 13),
        early_finish=date(2026, 1, 15),
    )
    task.refresh_from_db()
    res = _patch(_client(member), task, {"duration": 5})
    assert res.status_code == 409, res.data
    row = SprintScopeChange.objects.get(pk=res.data["scope_change_id"])
    assert row.proposed_finish == date(2026, 1, 19)


def test_not_started_task_still_counts_the_full_duration(
    project: Project, sprint: Sprint, member: Any
) -> None:
    task = _committed(project, sprint)
    Task.objects.filter(pk=task.pk).update(
        early_start=date(2026, 1, 13), early_finish=date(2026, 1, 15)
    )
    task.refresh_from_db()
    # 4 days from Jan 13 ends Jan 16 (inside); 5 days ends Jan 19 (past).
    assert _patch(_client(member), task, {"duration": 4}).status_code == 200
    task.refresh_from_db()
    assert _patch(_client(member), task, {"duration": 5}).status_code == 409


# --------------------------------------------------------------------------- #
# Bulk edit and sync push
# --------------------------------------------------------------------------- #


def test_bulk_slips_share_one_batch_and_are_not_applied(
    project: Project, sprint: Sprint, member: Any
) -> None:
    a = _committed(project, sprint, "A")
    b = _committed(project, sprint, "B")
    ops = [{"op": "update", "id": str(t.pk), "data": {"duration": 20}} for t in (a, b)]
    res = _client(member).post(
        f"/api/v1/projects/{project.pk}/tasks/bulk/", {"operations": ops}, format="json"
    )
    assert res.status_code in (200, 207), res.data
    codes = {r["code"] for r in res.data["rejected"]}
    assert codes == {COMMITMENT_SLIP_CODE}
    rows = SprintScopeChange.objects.filter(kind=ScopeChangeKind.SLIP)
    assert rows.count() == 2
    assert len({r.batch_id for r in rows}) == 1
    a.refresh_from_db()
    assert a.duration == 3


def test_sync_push_returns_a_conflict_with_the_code(
    project: Project, sprint: Sprint, member: Any
) -> None:
    task = _committed(project, sprint)
    payload = {
        "client_batch_id": "6f1c9a52-6c55-4f0e-9d0b-2f5f9a1d3c01",
        "changes": {
            "tasks": {
                "created": [],
                "updated": [{"id": str(task.pk), "duration": 20}],
                "deleted": [],
            }
        },
    }
    res = _client(member).post(f"/api/v1/projects/{project.pk}/sync/", payload, format="json")
    assert res.status_code == 200, res.data
    conflicts = res.data["conflicts"]["tasks"]
    assert conflicts and conflicts[0]["code"] == COMMITMENT_SLIP_CODE
    task.refresh_from_db()
    assert task.duration == 3


# --------------------------------------------------------------------------- #
# Decisions
# --------------------------------------------------------------------------- #


def _pending_slip(project: Project, sprint: Sprint, member: Any) -> tuple[Task, SprintScopeChange]:
    task = _committed(project, sprint)
    res = _patch(_client(member), task, {"duration": 15})
    assert res.status_code == 409
    return task, SprintScopeChange.objects.get(pk=res.data["scope_change_id"])


def test_a_further_row_in_a_batch_brings_the_archived_request_notice_back(
    project: Project, sprint: Sprint, member: Any, admin: Any
) -> None:
    _task, row = _pending_slip(project, sprint, member)
    notes = Notification.objects.filter(
        recipient=admin, event_type=NotificationEventType.SPRINT_SCOPE_CHANGE_REQUESTED
    )
    notes.update(is_archived=True)

    notify_scope_change_requested(row)

    assert [n.is_archived for n in notes.all()] == [False]


def test_accept_applies_the_stored_dates_and_double_accept_is_a_noop(
    project: Project, sprint: Sprint, member: Any, admin: Any
) -> None:
    task, row = _pending_slip(project, sprint, member)
    accept_scope_change(row, admin, reason="OK, it slips")
    task.refresh_from_db()
    assert task.duration == 15
    row.refresh_from_db()
    assert row.status == ScopeChangeStatus.ACCEPTED
    assert row.decision_reason == "OK, it slips"
    # Second accept: no-op, dates untouched.
    Task.objects.filter(pk=task.pk).update(duration=7)
    res = _client(admin).post(f"/api/v1/scope-changes/{row.pk}/accept/", {}, format="json")
    assert res.status_code == 200
    task.refresh_from_db()
    assert task.duration == 7


def test_reject_discards_the_dates_and_keeps_the_task_in_the_sprint(
    project: Project, sprint: Sprint, member: Any, admin: Any
) -> None:
    task, row = _pending_slip(project, sprint, member)
    reject_scope_change(row, admin, reason="Hold the date")
    task.refresh_from_db()
    assert task.duration == 3
    assert task.sprint_id == sprint.pk
    row.refresh_from_db()
    assert row.status == ScopeChangeStatus.REJECTED
    assert row.decision_reason == "Hold the date"


def test_member_cannot_accept_a_slip(project: Project, sprint: Sprint, member: Any) -> None:
    _task, row = _pending_slip(project, sprint, member)
    res = _client(member).post(f"/api/v1/scope-changes/{row.pk}/accept/", {}, format="json")
    assert res.status_code == 403


def test_batch_accept_by_batch_id(
    project: Project, sprint: Sprint, member: Any, admin: Any
) -> None:
    a = _committed(project, sprint, "A")
    b = _committed(project, sprint, "B")
    ops = [{"op": "update", "id": str(t.pk), "data": {"duration": 20}} for t in (a, b)]
    _client(member).post(
        f"/api/v1/projects/{project.pk}/tasks/bulk/", {"operations": ops}, format="json"
    )
    batch_id = SprintScopeChange.objects.filter(kind=ScopeChangeKind.SLIP).first().batch_id
    res = _client(admin).post(
        f"/api/v1/sprints/{sprint.pk}/scope-changes/accept/",
        {"batch_id": str(batch_id), "reason": "Both slip"},
        format="json",
    )
    assert res.status_code == 200, res.data
    assert len(res.data["accepted"]) == 2
    a.refresh_from_db()
    b.refresh_from_db()
    assert a.duration == 20 and b.duration == 20


def test_batch_reject_by_batch_id(
    project: Project, sprint: Sprint, member: Any, admin: Any
) -> None:
    a = _committed(project, sprint, "A")
    ops = [{"op": "update", "id": str(a.pk), "data": {"duration": 20}}]
    _client(member).post(
        f"/api/v1/projects/{project.pk}/tasks/bulk/", {"operations": ops}, format="json"
    )
    batch_id = SprintScopeChange.objects.get(kind=ScopeChangeKind.SLIP).batch_id
    res = _client(admin).post(
        f"/api/v1/sprints/{sprint.pk}/scope-changes/reject/",
        {"batch_id": str(batch_id)},
        format="json",
    )
    assert res.status_code == 200, res.data
    assert len(res.data["rejected"]) == 1
    a.refresh_from_db()
    assert a.duration == 3


# --------------------------------------------------------------------------- #
# Tokens (D1 human-only decisions, D10 audit)
# --------------------------------------------------------------------------- #


def test_token_slip_is_deferred_even_for_an_admin_owner(
    project: Project, sprint: Sprint, admin: Any
) -> None:
    task = _committed(project, sprint)
    raw = _personal_token(admin)
    res = _patch(_bearer(raw), task, {"duration": 15, "slip_reason": "bot says so"})
    assert res.status_code == 409, res.data
    task.refresh_from_db()
    assert task.duration == 3
    assert AgentAction.objects.filter(verdict=AgentActionVerdict.REQUIRES_APPROVAL).exists()


@pytest.mark.parametrize("verb", ["accept", "reject"])
def test_token_cannot_decide_a_single_row(
    project: Project, sprint: Sprint, member: Any, admin: Any, verb: str
) -> None:
    _task, row = _pending_slip(project, sprint, member)
    raw = _personal_token(admin)
    res = _bearer(raw).post(f"/api/v1/scope-changes/{row.pk}/{verb}/", {}, format="json")
    assert res.status_code == 403
    row.refresh_from_db()
    assert row.status == ScopeChangeStatus.PENDING
    refused = AgentAction.objects.filter(verdict=AgentActionVerdict.REFUSED)
    assert refused.filter(refusal_reason="identity").exists()


@pytest.mark.parametrize("verb", ["accept", "reject"])
def test_token_cannot_decide_a_batch(
    project: Project, sprint: Sprint, member: Any, admin: Any, verb: str
) -> None:
    _task, row = _pending_slip(project, sprint, member)
    raw = _personal_token(admin)
    res = _bearer(raw).post(f"/api/v1/sprints/{sprint.pk}/scope-changes/{verb}/", {}, format="json")
    assert res.status_code == 403
    row.refresh_from_db()
    assert row.status == ScopeChangeStatus.PENDING
    refused = AgentAction.objects.filter(verdict=AgentActionVerdict.REFUSED)
    assert refused.filter(refusal_reason="identity").exists()


# --------------------------------------------------------------------------- #
# Authority includes the SM/PO facet (ADR-1485 D1 amendment, #1140)
# --------------------------------------------------------------------------- #


def _product_owner(project: Project) -> Any:
    po = _user(project, "slip_po", Role.MEMBER)
    team = Team.objects.create(
        project=project, is_default=True, name="Default Team", short_id="T01", server_version=1
    )
    TeamMembership.objects.create(team=team, user=po, role=TeamRole.MEMBER, is_product_owner=True)
    return po


def test_product_owner_below_admin_can_apply_a_slip(project: Project, sprint: Sprint) -> None:
    po = _product_owner(project)
    task = Task.objects.create(
        project=project,
        name="PO task",
        planned_start=SPRINT_START,
        duration=3,
        sprint=sprint,
        assignee=po,
    )
    res = _patch(_client(po), task, {"duration": 15, "slip_reason": "Scope trade-off"})
    assert res.status_code == 200, res.data
    row = SprintScopeChange.objects.get(task=task, kind=ScopeChangeKind.SLIP)
    assert row.status == ScopeChangeStatus.ACCEPTED


def test_product_owner_below_admin_can_decide_a_slip(
    project: Project, sprint: Sprint, member: Any
) -> None:
    po = _product_owner(project)
    task, row = _pending_slip(project, sprint, member)
    res = _client(po).post(
        f"/api/v1/scope-changes/{row.pk}/accept/", {"reason": "PO accepts"}, format="json"
    )
    assert res.status_code == 200, res.data
    task.refresh_from_db()
    assert task.duration == 15


# --------------------------------------------------------------------------- #
# D10: reasons feed the Decisions view (ADR-0167)
# --------------------------------------------------------------------------- #


def test_decision_reasons_become_decision_notes(
    project: Project, sprint: Sprint, member: Any, admin: Any
) -> None:
    from trueppm_api.apps.projects.decisions_services import decision_notes_queryset

    _task, row = _pending_slip(project, sprint, member)
    reject_scope_change(row, admin, reason="Hold the date")
    notes = list(decision_notes_queryset(project.pk))
    assert [n.body for n in notes] == ["Commitment slip rejected for Sprint 4: Hold the date"]
    assert notes[0].author == admin


def test_a_decision_without_a_reason_adds_no_note(
    project: Project, sprint: Sprint, member: Any, admin: Any
) -> None:
    _task, row = _pending_slip(project, sprint, member)
    accept_scope_change(row, admin)
    assert not TaskNote.objects.filter(decision=True).exists()


# --------------------------------------------------------------------------- #
# Every date-write route answers a non-authority slip with the code
# --------------------------------------------------------------------------- #


def _via_patch(client: APIClient, project: Project, task: Task) -> str:
    res = _patch(client, task, {"duration": 15})
    assert res.status_code == 409, res.data
    return str(res.data["code"])


def _via_bulk(client: APIClient, project: Project, task: Task) -> str:
    ops = [{"op": "update", "id": str(task.pk), "data": {"duration": 15}}]
    res = client.post(
        f"/api/v1/projects/{project.pk}/tasks/bulk/", {"operations": ops}, format="json"
    )
    return str(res.data["rejected"][0]["code"])


def _via_sync(client: APIClient, project: Project, task: Task) -> str:
    payload = {
        "client_batch_id": "6f1c9a52-6c55-4f0e-9d0b-2f5f9a1d3c02",
        "changes": {
            "tasks": {
                "created": [],
                "updated": [{"id": str(task.pk), "duration": 15}],
                "deleted": [],
            }
        },
    }
    res = client.post(f"/api/v1/projects/{project.pk}/sync/", payload, format="json")
    return str(res.data["conflicts"]["tasks"][0]["code"])


@pytest.mark.parametrize(
    "route",
    [_via_patch, _via_bulk, _via_sync],
    ids=["PATCH tasks/{id}/", "POST projects/{id}/tasks/bulk/", "POST projects/{id}/sync/"],
)
def test_every_date_write_route_defers_a_non_authority_slip(
    project: Project, sprint: Sprint, member: Any, route: Any
) -> None:
    """The date-write route table (ADR-1485 D1). Token and agent writes reach these
    same routes; "Schedule selected…" placement (D5) does not exist yet.

    Kept here rather than in ``tests/apps/access/``'s role-route-matrix oracle on
    purpose: that oracle asserts what each role is *allowed* to reach on each route,
    a property of the route alone. The slip outcome is a property of the data (an
    ACTIVE sprint, a committed task, a finish past the sprint end) under a role that
    the matrix already records as allowed to write, so a 409 here is not a matrix
    cell and adding it would make the oracle depend on fixture state."""
    task = _committed(project, sprint)
    assert route(_client(member), project, task) == COMMITMENT_SLIP_CODE
    task.refresh_from_db()
    assert task.duration == 3
    assert SprintScopeChange.objects.filter(
        task=task, kind=ScopeChangeKind.SLIP, status=ScopeChangeStatus.PENDING
    ).exists()


# --------------------------------------------------------------------------- #
# Sprint close: a PENDING slip is expired, never carried or rejected as scope
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize("disposition", ["carry", "reject"])
@patch("trueppm_api.apps.sync.broadcast.broadcast_board_event")
def test_sprint_close_expires_a_pending_slip_without_touching_the_task(
    _broadcast: object,
    project: Project,
    sprint: Sprint,
    member: Any,
    admin: Any,
    disposition: str,
) -> None:
    from trueppm_api.apps.projects.models import SprintCloseRequest, TaskStatus
    from trueppm_api.apps.projects.services import SLIP_SPRINT_CLOSED_REASON
    from trueppm_api.apps.projects.tasks import close_sprint

    done, done_row = _pending_slip(project, sprint, member)
    Task.objects.filter(pk=done.pk).update(status=TaskStatus.COMPLETE)
    carried = _committed(project, sprint, "Carried")
    Task.objects.filter(pk=carried.pk).update(status=TaskStatus.IN_PROGRESS)
    res = _patch(_client(member), carried, {"duration": 15})
    assert res.status_code == 409, res.data
    carried_row = SprintScopeChange.objects.get(pk=res.data["scope_change_id"])
    target = Sprint.objects.create(
        project=project,
        name="Sprint 5",
        start_date=date(2026, 1, 19),
        finish_date=date(2026, 1, 30),
        state=SprintState.PLANNED,
    )

    req = SprintCloseRequest.objects.create(
        sprint=sprint,
        requested_by=admin,
        carry_over_to=str(target.pk),
        pending_disposition=disposition,
    )
    close_sprint.run(str(req.id))

    done.refresh_from_db()
    carried.refresh_from_db()
    # The completed committed task stays in the closed sprint (velocity keeps it).
    assert done.sprint_id == sprint.pk
    assert carried.sprint_id == target.pk  # ordinary carry-over, not the slip
    for task in (done, carried):
        assert task.sprint_pending is False
        assert task.duration == 3
        assert task.planned_start == SPRINT_START
    for row in (done_row, carried_row):
        row.refresh_from_db()
        assert row.status == ScopeChangeStatus.REJECTED
        assert row.decision_reason == SLIP_SPRINT_CLOSED_REASON
        assert row.decided_at is not None
    assert not SprintScopeChange.objects.filter(sprint=target).exists()


def test_close_advisory_does_not_count_a_pending_slip(
    project: Project, sprint: Sprint, member: Any
) -> None:
    from trueppm_api.apps.projects.services import pending_scope_advisory

    _pending_slip(project, sprint, member)
    assert pending_scope_advisory(sprint) is None


# --------------------------------------------------------------------------- #
# Scope-change reads: a slip is listed with its kind, never counted as scope
# --------------------------------------------------------------------------- #


def test_scope_change_summary_ignores_pending_and_rejected_slips(
    project: Project, sprint: Sprint, member: Any, admin: Any
) -> None:
    pending_task, _row = _pending_slip(project, sprint, member)
    other = _committed(project, sprint, "Other")
    res = _patch(_client(member), other, {"duration": 15})
    rejected = SprintScopeChange.objects.get(pk=res.data["scope_change_id"])
    reject_scope_change(rejected, admin)
    Task.objects.filter(pk__in=[pending_task.pk, other.pk]).update(story_points=5)

    res = _client(member).get(f"/api/v1/sprints/{sprint.pk}/scope-changes/")
    assert res.status_code == 200, res.data
    summary = res.data["summary"]
    assert (summary["points_added"], summary["points_removed"]) == (0, 0)
    assert summary["added_mid_sprint_count"] == 0
    assert {e["kind"] for e in res.data["events"]} == {"slip"}
    assert len(res.data["events"]) == 2

    task_res = _client(member).get(f"/api/v1/tasks/{pending_task.pk}/")
    assert task_res.data["sprint_scope_changes"] == []


# --------------------------------------------------------------------------- #
# Staleness: accept never replays dates over a newer change
# --------------------------------------------------------------------------- #


def test_two_slips_then_admin_edit_keeps_the_admin_date(
    project: Project, sprint: Sprint, member: Any, admin: Any
) -> None:
    from trueppm_api.apps.projects.services import (
        COMMITMENT_SLIP_STALE_CODE,
        SLIP_SUPERSEDED_REASON,
    )

    task = _committed(project, sprint)
    first = _patch(_client(member), task, {"duration": 15})
    second = _patch(_client(member), task, {"duration": 20})
    assert first.status_code == second.status_code == 409
    old = SprintScopeChange.objects.get(pk=first.data["scope_change_id"])
    new = SprintScopeChange.objects.get(pk=second.data["scope_change_id"])
    old.refresh_from_db()
    assert old.status == ScopeChangeStatus.REJECTED
    assert old.decision_reason == SLIP_SUPERSEDED_REASON
    assert new.status == ScopeChangeStatus.PENDING

    moved = date(2026, 1, 6)
    res = _patch(_client(admin), task, {"planned_start": moved.isoformat()})
    assert res.status_code == 200, res.data

    # The superseded row is no longer decidable: accepting it is a no-op.
    res = _client(admin).post(f"/api/v1/scope-changes/{old.pk}/accept/", {}, format="json")
    assert res.status_code == 200
    # The live row was proposed against the old start: refused as stale.
    res = _client(admin).post(f"/api/v1/scope-changes/{new.pk}/accept/", {}, format="json")
    assert res.status_code == 409, res.data
    assert res.data["code"] == COMMITMENT_SLIP_STALE_CODE
    task.refresh_from_db()
    assert task.planned_start == moved
    assert task.duration == 3
    new.refresh_from_db()
    assert new.status == ScopeChangeStatus.REJECTED
    assert new.decision_reason.startswith("Not applied:")


def test_accept_refuses_when_the_task_left_the_sprint_or_was_deleted(
    project: Project, sprint: Sprint, member: Any, admin: Any
) -> None:
    from trueppm_api.apps.projects.services import SLIP_STALE_ATTR

    left, left_row = _pending_slip(project, sprint, member)
    Task.objects.filter(pk=left.pk).update(sprint=None)
    assert getattr(accept_scope_change(left_row, admin), SLIP_STALE_ATTR)
    gone = _committed(project, sprint, "Gone")
    res = _patch(_client(member), gone, {"duration": 15})
    gone_row = SprintScopeChange.objects.get(pk=res.data["scope_change_id"])
    Task.objects.filter(pk=gone.pk).update(is_deleted=True)
    res = _client(admin).post(f"/api/v1/scope-changes/{gone_row.pk}/accept/", {}, format="json")
    assert res.status_code == 409, res.data
    left.refresh_from_db()
    assert left.duration == 3


def test_batch_accept_applies_fresh_rows_and_lists_stale_ones(
    project: Project, sprint: Sprint, member: Any, admin: Any
) -> None:
    a = _committed(project, sprint, "A")
    b = _committed(project, sprint, "B")
    ops = [{"op": "update", "id": str(t.pk), "data": {"duration": 20}} for t in (a, b)]
    res = _client(member).post(
        f"/api/v1/projects/{project.pk}/tasks/bulk/", {"operations": ops}, format="json"
    )
    batch_id = res.data["rejected"][0]["batch_id"]
    assert res.data["rejected"][0]["scope_change_id"]
    # An Admin edit to B (inside the sprint) makes B's proposal stale.
    assert _patch(_client(admin), b, {"duration": 4}).status_code == 200

    res = _client(admin).post(
        f"/api/v1/sprints/{sprint.pk}/scope-changes/accept/",
        {"batch_id": batch_id},
        format="json",
    )
    assert res.status_code == 200, res.data
    assert [r["task"] for r in res.data["accepted"]] == [str(a.pk)]
    assert [r["task"] for r in res.data["stale"]] == [str(b.pk)]
    a.refresh_from_db()
    b.refresh_from_db()
    assert (a.duration, b.duration) == (20, 4)


def test_accept_runs_the_serializer_side_effects(
    project: Project, sprint: Sprint, member: Any, admin: Any
) -> None:
    """The accepted dates land through the ordinary write path: a duration change
    on a task with progress records its ``TaskDurationChangeEvent``."""
    from trueppm_api.apps.projects.models import TaskDurationChangeEvent

    task = _committed(project, sprint)
    Task.objects.filter(pk=task.pk).update(percent_complete=50)
    # 30 days at 50% leaves 15 remaining: past the sprint end.
    res = _patch(_client(member), task, {"duration": 30})
    row = SprintScopeChange.objects.get(pk=res.data["scope_change_id"])
    accept_scope_change(row, admin)
    task.refresh_from_db()
    assert task.duration == 30
    assert TaskDurationChangeEvent.objects.filter(task=task, new_duration=30).exists()


# --------------------------------------------------------------------------- #
# D10: a token-caused slip is audited requires_approval on every write route
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize("route", [_via_bulk, _via_sync], ids=["bulk", "sync"])
def test_token_slip_on_bulk_and_sync_is_audited_requires_approval(
    project: Project, sprint: Sprint, admin: Any, route: Any
) -> None:
    task = _committed(project, sprint)
    assert route(_bearer(_personal_token(admin)), project, task) == COMMITMENT_SLIP_CODE
    task.refresh_from_db()
    assert task.duration == 3
    assert AgentAction.objects.filter(verdict=AgentActionVerdict.REQUIRES_APPROVAL).exists()


# --------------------------------------------------------------------------- #
# Authority holders on bulk and sync, PUT, containers, a failing batch replay
# --------------------------------------------------------------------------- #


def test_admin_sync_push_defers_a_reasonless_slip_per_row(
    project: Project, sprint: Sprint, admin: Any
) -> None:
    """An offline push cannot answer a reason prompt: the slipping row comes back
    as a per-row conflict and a PENDING row; the ordinary row still applies."""
    slipping = _committed(project, sprint, "Slips")
    ordinary = _committed(project, sprint, "Fits")
    payload = {
        "client_batch_id": "6f1c9a52-6c55-4f0e-9d0b-2f5f9a1d3c09",
        "changes": {
            "tasks": {
                "created": [],
                "updated": [
                    {"id": str(slipping.pk), "duration": 20},
                    {"id": str(ordinary.pk), "duration": 4},
                ],
                "deleted": [],
            }
        },
    }
    res = _client(admin).post(f"/api/v1/projects/{project.pk}/sync/", payload, format="json")
    assert res.status_code == 200, res.data
    conflicts = res.data["conflicts"]["tasks"]
    assert [c["id"] for c in conflicts] == [str(slipping.pk)]
    assert conflicts[0]["code"] == COMMITMENT_SLIP_CODE
    slipping.refresh_from_db()
    ordinary.refresh_from_db()
    assert (slipping.duration, ordinary.duration) == (3, 4)
    row = SprintScopeChange.objects.get(task=slipping, kind=ScopeChangeKind.SLIP)
    assert row.status == ScopeChangeStatus.PENDING


def test_admin_bulk_slip_without_reason_is_a_per_row_reject(
    project: Project, sprint: Sprint, admin: Any
) -> None:
    slipping = _committed(project, sprint, "Slips")
    ordinary = _committed(project, sprint, "Fits")
    ops = [
        {"op": "update", "id": str(slipping.pk), "data": {"duration": 20}},
        {"op": "update", "id": str(ordinary.pk), "data": {"duration": 4}},
    ]
    res = _client(admin).post(
        f"/api/v1/projects/{project.pk}/tasks/bulk/", {"operations": ops}, format="json"
    )
    assert res.status_code in (200, 207), res.data
    assert [r["id"] for r in res.data["rejected"]] == [str(slipping.pk)]
    assert res.data["rejected"][0]["message"].startswith("slip_reason")
    slipping.refresh_from_db()
    ordinary.refresh_from_db()
    assert (slipping.duration, ordinary.duration) == (3, 4)
    assert not SprintScopeChange.objects.filter(kind=ScopeChangeKind.SLIP).exists()


def test_admin_bulk_slip_with_reason_applies_and_records_accepted(
    project: Project, sprint: Sprint, admin: Any
) -> None:
    task = _committed(project, sprint)
    ops = [{"op": "update", "id": str(task.pk), "data": {"duration": 20, "slip_reason": "Late"}}]
    res = _client(admin).post(
        f"/api/v1/projects/{project.pk}/tasks/bulk/", {"operations": ops}, format="json"
    )
    assert res.status_code in (200, 207), res.data
    assert not res.data["rejected"], res.data
    task.refresh_from_db()
    assert task.duration == 20
    row = SprintScopeChange.objects.get(task=task, kind=ScopeChangeKind.SLIP)
    assert (row.status, row.reason) == (ScopeChangeStatus.ACCEPTED, "Late")


def test_put_slip_is_deferred(project: Project, sprint: Sprint, member: Any) -> None:
    task = _committed(project, sprint)
    body = {"project": str(project.pk), "name": task.name, "duration": 15}
    res = _client(member).put(f"/api/v1/tasks/{task.pk}/", body, format="json")
    assert res.status_code == 409, res.data
    assert res.data["code"] == COMMITMENT_SLIP_CODE
    task.refresh_from_db()
    assert task.duration == 3


def test_batch_accept_reports_a_row_whose_replay_fails_validation(
    project: Project, sprint: Sprint, member: Any, admin: Any
) -> None:
    """A replay the task serializer refuses leaves the row PENDING and is listed
    under ``failed``, never a silent 200 that looks like nothing was pending."""
    from rest_framework.exceptions import ValidationError

    task, row = _pending_slip(project, sprint, member)
    with patch(
        "trueppm_api.apps.projects.serializers.TaskSerializer.validate",
        side_effect=ValidationError({"duration": ["Refused."]}),
    ):
        res = _client(admin).post(
            f"/api/v1/sprints/{sprint.pk}/scope-changes/accept/",
            {"batch_id": str(row.batch_id)},
            format="json",
        )
    assert res.status_code == 200, res.data
    assert res.data["accepted"] == []
    assert res.data["failed"] == [{"id": str(row.pk), "detail": "duration: Refused."}]
    row.refresh_from_db()
    assert row.status == ScopeChangeStatus.PENDING
    task.refresh_from_db()
    assert task.duration == 3


def test_a_committed_container_slip_states_its_container_role(
    project: Project, sprint: Sprint, admin: Any
) -> None:
    """A phase (a task with a structural child) can sit in a sprint; a token's slip
    on it is deferred like any task's, and the 409 says it is a container."""
    phase = Task.objects.create(
        project=project,
        name="Phase",
        planned_start=SPRINT_START,
        duration=3,
        sprint=sprint,
        wbs_path="1",
    )
    Task.objects.create(project=project, name="Leaf", duration=3, wbs_path="1.1")
    res = _bearer(_personal_token(admin)).patch(
        f"/api/v1/tasks/{phase.pk}/", {"duration": 15}, format="json"
    )
    assert res.status_code == 409, res.data
    assert res.data["code"] == COMMITMENT_SLIP_CODE
    assert res.data["structure_role"] == "container"


# --------------------------------------------------------------------------- #
# Machine-readable pending state, provenance and decision memory
# --------------------------------------------------------------------------- #


def test_refusal_body_and_events_carry_what_the_proposal_is_measured_against(
    project: Project, sprint: Sprint, member: Any, admin: Any
) -> None:
    admin.first_name, admin.last_name = "Ada", "Admin"
    admin.save()
    task = _committed(project, sprint)
    res = _patch(_client(member), task, {"duration": 15, "slip_reason": "Crane is late"})
    assert res.status_code == 409, res.data
    assert res.data["sprint_finish_date"] == SPRINT_END.isoformat()
    assert res.data["current_start"] == SPRINT_START.isoformat()
    # Three working days from Monday: the pre-write finish, not the proposed one.
    assert res.data["current_finish"] == "2026-01-07"

    url = f"/api/v1/sprints/{sprint.pk}/scope-changes/"
    payload = _client(member).get(url).data
    (event,) = payload["events"]
    assert payload["summary"]["pending_slip_count"] == 1
    assert event["task_id"] == str(task.pk)
    assert event["sprint_finish_date"] == SPRINT_END.isoformat()
    assert (event["current_start"], event["current_finish"]) == (
        SPRINT_START.isoformat(),
        "2026-01-07",
    )
    assert event["reason"] == "Crane is late"
    assert (event["decided_by_name"], event["decided_at"]) == (None, None)

    reject_scope_change(SprintScopeChange.objects.get(pk=event["id"]), admin, reason="No")
    payload = _client(member).get(url).data
    (event,) = payload["events"]
    assert payload["summary"]["pending_slip_count"] == 0
    assert event["decided_by_name"] == "Ada Admin"
    assert event["decided_at"] is not None
    assert (event["reason"], event["decision_reason"]) == ("Crane is late", "No")


def test_task_read_exposes_the_newest_pending_slip(
    project: Project, sprint: Sprint, member: Any, admin: Any
) -> None:
    task = _committed(project, sprint)
    url = f"/api/v1/tasks/{task.pk}/"
    assert _client(member).get(url).data["pending_commitment_slip"] is None

    assert _patch(_client(member), task, {"duration": 15}).status_code == 409
    # A second requester: an agent token, which only ever causes PENDING rows.
    agent = _bearer(_personal_token(admin))
    second = _patch(agent, task, {"duration": 20, "slip_reason": "Rework"})
    assert second.status_code == 409, second.data

    pending = _client(member).get(url).data["pending_commitment_slip"]
    assert pending["scope_change_id"] == second.data["scope_change_id"]
    assert pending["sprint_id"] == str(sprint.pk)
    assert pending["proposed_finish"] == second.data["proposed_finish"]
    assert pending["batch_id"] == second.data["batch_id"]
    assert pending["reason"] == "Rework"
    listed = _client(member).get(f"/api/v1/tasks/?project={project.pk}").data["results"]
    assert listed[0]["pending_commitment_slip"] == pending
    assert listed[0]["sprint_scope_changes"] == []


def test_pending_slips_add_no_query_per_task_to_the_task_list(
    project: Project, sprint: Sprint, member: Any
) -> None:
    from django.db import connection
    from django.test.utils import CaptureQueriesContext

    client = _client(member)
    for i in range(4):
        task = _committed(project, sprint, f"T{i}")
        assert _patch(client, task, {"duration": 15}).status_code == 409
    with CaptureQueriesContext(connection) as ctx:
        res = client.get(f"/api/v1/tasks/?project={project.pk}")
    assert len(res.data["results"]) == 4
    assert all(row["pending_commitment_slip"] for row in res.data["results"])
    # Both fields that read the rows share the list's one prefetch.
    reads = [
        q["sql"] for q in ctx.captured_queries if 'FROM "projects_sprintscopechange"' in q["sql"]
    ]
    assert len(reads) == 1, reads


# --------------------------------------------------------------------------- #
# Supersede is per requester; every system closure is signalled
# --------------------------------------------------------------------------- #


@pytest.fixture
def closures() -> Any:
    """Every ``sprint_scope_changed`` dispatch as ``(row id, status, decision_reason)``."""
    from trueppm_api.apps.projects.signals import sprint_scope_changed

    seen: list[tuple[str, str, str]] = []

    def _receiver(sender: Any, scope_change: Any, **kwargs: Any) -> None:
        seen.append((str(scope_change.pk), scope_change.status, scope_change.decision_reason))

    sprint_scope_changed.connect(_receiver, weak=False)
    yield seen
    sprint_scope_changed.disconnect(_receiver)


def _two_requesters(project: Project, sprint: Sprint, member: Any, admin: Any) -> Any:
    """The Member asks for 15 days, then the Admin's agent token asks for 20."""
    task = _committed(project, sprint)
    first = _patch(_client(member), task, {"duration": 15})
    second = _patch(_bearer(_personal_token(admin)), task, {"duration": 20})
    assert first.status_code == second.status_code == 409, (first.data, second.data)
    return task, first.data["scope_change_id"], second.data["scope_change_id"]


def test_accepting_one_requesters_slip_closes_the_others(
    project: Project, sprint: Sprint, member: Any, admin: Any, closures: Any
) -> None:
    from trueppm_api.apps.projects.services import SLIP_OTHER_ACCEPTED_REASON

    task, older, newest = _two_requesters(project, sprint, member, admin)
    assert {r.status for r in SprintScopeChange.objects.filter(pk__in=[older, newest])} == {
        ScopeChangeStatus.PENDING
    }
    closures.clear()

    res = _client(admin).post(f"/api/v1/scope-changes/{newest}/accept/", {}, format="json")
    assert res.status_code == 200, res.data
    assert closures == [
        (newest, ScopeChangeStatus.ACCEPTED, ""),
        (older, ScopeChangeStatus.REJECTED, SLIP_OTHER_ACCEPTED_REASON),
    ]
    assert SprintScopeChange.objects.get(pk=older).status == ScopeChangeStatus.REJECTED
    assert _client(admin).get(f"/api/v1/tasks/{task.pk}/").data["pending_commitment_slip"] is None
    payload = _client(admin).get(f"/api/v1/sprints/{sprint.pk}/scope-changes/").data
    assert payload["summary"]["pending_slip_count"] == 0
    task.refresh_from_db()
    assert task.duration == 20


def test_accept_all_applies_the_newest_proposal_and_lists_the_older_as_stale(
    project: Project, sprint: Sprint, member: Any, admin: Any
) -> None:
    task, older, newest = _two_requesters(project, sprint, member, admin)
    res = _client(admin).post(
        f"/api/v1/sprints/{sprint.pk}/scope-changes/accept/", {}, format="json"
    )
    assert res.status_code == 200, res.data
    assert [r["id"] for r in res.data["accepted"]] == [newest]
    assert [r["id"] for r in res.data["stale"]] == [older]
    assert res.data["failed"] == []
    task.refresh_from_db()
    assert task.duration == 20


def test_a_slip_left_behind_in_another_sprint_is_not_reported_on_the_task(
    project: Project, sprint: Sprint, member: Any
) -> None:
    task, _row = _pending_slip(project, sprint, member)
    Task.objects.filter(pk=task.pk).update(sprint=None)
    assert _client(member).get(f"/api/v1/tasks/{task.pk}/").data["pending_commitment_slip"] is None


@pytest.mark.parametrize(
    ("verb", "outcome"),
    [("accept", ScopeChangeStatus.ACCEPTED), ("reject", ScopeChangeStatus.REJECTED)],
)
def test_a_persons_decision_on_a_slip_is_signalled(
    project: Project,
    sprint: Sprint,
    member: Any,
    admin: Any,
    closures: Any,
    verb: str,
    outcome: str,
) -> None:
    _task, row = _pending_slip(project, sprint, member)
    closures.clear()
    res = _client(admin).post(
        f"/api/v1/scope-changes/{row.pk}/{verb}/", {"reason": "Seen"}, format="json"
    )
    assert res.status_code == 200, res.data
    assert closures == [(str(row.pk), outcome, "Seen")]


def test_a_requester_supersedes_only_their_own_rows_and_the_closure_is_signalled(
    project: Project, sprint: Sprint, member: Any, closures: Any
) -> None:
    from trueppm_api.apps.projects.services import SLIP_SUPERSEDED_REASON, record_commitment_slip

    task = _committed(project, sprint)
    # A row with no requester is nobody's, so nothing supersedes it or is superseded by it.
    orphans = [
        record_commitment_slip(
            task=task,
            sprint=sprint,
            by=None,
            proposed_start=None,
            proposed_finish=date(2026, 2, 1),
            proposed_duration=20,
        )
        for _ in range(2)
    ]
    first = _patch(_client(member), task, {"duration": 15}).data["scope_change_id"]
    closures.clear()
    second = _patch(_client(member), task, {"duration": 20}).data["scope_change_id"]

    assert closures == [
        (first, ScopeChangeStatus.REJECTED, SLIP_SUPERSEDED_REASON),
        (second, ScopeChangeStatus.PENDING, ""),
    ]
    for row in orphans:
        row.refresh_from_db()
        assert row.status == ScopeChangeStatus.PENDING


def test_sprint_close_signals_each_expired_slip(
    project: Project, sprint: Sprint, member: Any, closures: Any
) -> None:
    from trueppm_api.apps.projects.services import SLIP_SPRINT_CLOSED_REASON, _expire_pending_slips

    _task, row = _pending_slip(project, sprint, member)
    closures.clear()
    assert _expire_pending_slips(sprint) == 1
    assert closures == [(str(row.pk), ScopeChangeStatus.REJECTED, SLIP_SPRINT_CLOSED_REASON)]
