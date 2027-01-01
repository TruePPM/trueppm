"""Who hears about a commitment slip that was applied directly (ADR-1485 D8, #5672).

An accept-authority holder who moves committed work past the sprint's end decides it
themselves, so no request ever reached anyone else. The other leads get one notice
naming the actor, the task and the reason, which they cannot mute. The person the task
belongs to after the write is told as well, once, whichever write path moved it. The
reason goes only to people the Decisions log admits.
"""

from __future__ import annotations

import uuid
from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.notifications.models import (
    Notification,
    NotificationChannel,
    NotificationPreference,
)
from trueppm_api.apps.projects.models import (
    Calendar,
    Project,
    ProjectDecisionsPolicy,
    Sprint,
    SprintScopeChange,
    SprintState,
    Task,
)
from trueppm_api.apps.teams.models import Team, TeamMembership, TeamRole

User = get_user_model()

LEAD_EVENT = "sprint.commitment_at_risk"
TEAM_EVENT = "sprint.task_rescheduled"
ASSIGNEE_EVENT = "task.due_date_changed"
REASON = "Crane arrives late"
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


@pytest.fixture
def sprint(project: Project) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name="Sprint 4",
        start_date=SPRINT_START,
        finish_date=SPRINT_END,
        state=SprintState.ACTIVE,
    )


def _user(project: Project, name: str, role: int) -> Any:
    user = User.objects.create_user(
        username=name, password="pw", first_name=name.title(), last_name="Lee"
    )
    ProjectMembership.objects.create(project=project, user=user, role=role)
    return user


@pytest.fixture
def actor(project: Project) -> Any:
    return _user(project, "ada", Role.ADMIN)


@pytest.fixture
def other_admin(project: Project) -> Any:
    return _user(project, "omar", Role.ADMIN)


@pytest.fixture
def assignee(project: Project) -> Any:
    return _user(project, "mia", Role.MEMBER)


def _facet(project: Project, user: Any, **facets: bool) -> None:
    team, _ = Team.objects.get_or_create(
        project=project,
        is_default=True,
        defaults={"name": "Default Team", "short_id": "T01", "server_version": 1},
    )
    TeamMembership.objects.update_or_create(
        team=team, user=user, defaults={"role": TeamRole.MEMBER, **facets}
    )


def _task(project: Project, sprint: Sprint, name: str = "Pour slab", assignee: Any = None) -> Task:
    return Task.objects.create(
        project=project,
        name=name,
        planned_start=SPRINT_START,
        duration=3,
        sprint=sprint,
        assignee=assignee,
    )


def _client(user: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def _patch(user: Any, task: Task, **body: Any) -> None:
    body = {"slip_reason": REASON, **body}
    res = _client(user).patch(f"/api/v1/tasks/{task.pk}/", body, format="json")
    assert res.status_code == 200, res.data


def _bulk(user: Any, project: Project, ops: list[dict[str, Any]]) -> Any:
    res = _client(user).post(
        f"/api/v1/projects/{project.pk}/tasks/bulk/", {"operations": ops}, format="json"
    )
    assert res.status_code in (200, 207), res.data
    return res


def _sync(user: Any, project: Project, rows: list[dict[str, Any]]) -> None:
    res = _client(user).post(
        f"/api/v1/projects/{project.pk}/sync/",
        {
            "client_batch_id": str(uuid.uuid4()),
            "changes": {"tasks": {"created": [], "updated": rows, "deleted": []}},
        },
        format="json",
    )
    assert res.status_code == 200, res.data
    assert not res.data["conflicts"]["tasks"], res.data


def _write(path: str, user: Any, task: Task, **fields: Any) -> None:
    """One slip of ``task`` through the named write path."""
    fields = {"slip_reason": REASON, **fields}
    if path == "patch":
        _patch(user, task, **fields)
    elif path == "bulk":
        _bulk(user, task.project, [{"op": "update", "id": str(task.pk), "data": fields}])
    else:
        _sync(user, task.project, [{"id": str(task.pk), **fields}])


def _notes(user: Any, event: str) -> list[Notification]:
    return list(Notification.objects.filter(recipient=user, event_type=event))


def test_every_other_lead_gets_one_notice_naming_actor_task_and_reason(
    project: Project, sprint: Sprint, actor: Any, other_admin: Any, assignee: Any
) -> None:
    po = _user(project, "pia", Role.MEMBER)
    sm = _user(project, "sam", Role.MEMBER)
    bystander = _user(project, "ben", Role.MEMBER)
    _facet(project, po, is_product_owner=True)
    _facet(project, sm, is_scrum_master=True)
    task = _task(project, sprint, assignee=assignee)

    _patch(actor, task, duration=15)

    row = SprintScopeChange.objects.get(task=task)
    assert row.proposed_finish is not None
    for lead in (other_admin, po, sm):
        (note,) = _notes(lead, LEAD_EVENT)
        assert note.subject == 'Ada Lee moved "Pour slab" past the end of Sprint 4'
        assert "Ada Lee" in note.body
        assert row.proposed_finish.isoformat() in note.body
        assert SPRINT_END.isoformat() in note.body
        assert f"Reason: {REASON}" in note.body
        assert note.task_id == task.pk
        assert note.email_pending is False
    assert not Notification.objects.filter(recipient=actor).exists()
    assert not Notification.objects.filter(recipient=bystander).exists()


def test_a_batch_makes_one_notice_per_lead(
    project: Project, sprint: Sprint, actor: Any, other_admin: Any, assignee: Any
) -> None:
    tasks = [_task(project, sprint, f"T{i}", assignee) for i in range(7)]
    _bulk(
        actor,
        project,
        [
            {"op": "update", "id": str(t.pk), "data": {"duration": 15, "slip_reason": REASON}}
            for t in tasks
        ],
    )
    (note,) = _notes(other_admin, LEAD_EVENT)
    assert note.subject == "Ada Lee moved 7 committed tasks past the end of their sprint"
    assert '"T0"' in note.body and "and 2 more" in note.body
    assert note.body.count(REASON) == 1
    assert note.task_id is None
    (mine,) = _notes(assignee, ASSIGNEE_EVENT)
    assert mine.subject == "7 of your tasks now run past the end of their sprint"


def test_a_batch_with_several_reasons_says_which_task_each_is_for(
    project: Project, sprint: Sprint, actor: Any, other_admin: Any
) -> None:
    ops = [
        {
            "op": "update",
            "id": str(_task(project, sprint, name).pk),
            "data": {"duration": 15, "slip_reason": why},
        }
        for name, why in (("A", "Rain"), ("B", "No steel"))
    ]
    _bulk(actor, project, ops)
    (note,) = _notes(other_admin, LEAD_EVENT)
    assert 'Reasons: "A": Rain; "B": No steel' in note.body


def test_two_requests_make_two_notices(
    project: Project, sprint: Sprint, actor: Any, other_admin: Any
) -> None:
    _patch(actor, _task(project, sprint, "A"), duration=15)
    _patch(actor, _task(project, sprint, "B"), duration=15)
    assert len(_notes(other_admin, LEAD_EVENT)) == 2


@pytest.mark.parametrize("shared", [False, True], ids=["log closed", "log shared"])
def test_a_lead_the_decisions_log_refuses_is_not_shown_the_reason(
    project: Project, sprint: Sprint, actor: Any, shared: bool
) -> None:
    """A Product Owner seated as a Viewer holds the authority but not the log."""
    po = _user(project, "pia", Role.VIEWER)
    _facet(project, po, is_product_owner=True)
    if shared:
        ProjectDecisionsPolicy.objects.create(project=project, oversight_visible=True)
    log = _client(po).get(f"/api/v1/projects/{project.pk}/decisions/")
    assert log.status_code == (200 if shared else 403)

    _patch(actor, _task(project, sprint), duration=15)

    (note,) = _notes(po, LEAD_EVENT)
    assert "Ada Lee" in note.subject
    assert (REASON in note.body) is shared
    assert ("which your role cannot open" in note.body) is not shared


def test_duration_only_slip_tells_the_assignee(
    project: Project, sprint: Sprint, actor: Any, assignee: Any
) -> None:
    task = _task(project, sprint, assignee=assignee)
    _patch(actor, task, duration=15)
    (note,) = _notes(assignee, ASSIGNEE_EVENT)
    assert note.subject == 'Your task "Pour slab" now runs past the end of Sprint 4'
    assert "Ada Lee changed its duration from 3 to 15 working days" in note.body
    assert REASON in note.body
    assert note.task_id == task.pk


def test_a_start_move_is_told_once_by_the_reschedule_notice(
    project: Project,
    sprint: Sprint,
    actor: Any,
    assignee: Any,
    django_capture_on_commit_callbacks: Any,
) -> None:
    task = _task(project, sprint, assignee=assignee)
    with django_capture_on_commit_callbacks(execute=True):
        _patch(actor, task, planned_start="2026-01-15")
    (note,) = _notes(assignee, ASSIGNEE_EVENT)
    assert note.subject == "Planned start changed on Pour slab"


def test_a_lead_with_work_in_the_sprint_is_told_once(
    project: Project,
    sprint: Sprint,
    actor: Any,
    other_admin: Any,
    assignee: Any,
    django_capture_on_commit_callbacks: Any,
) -> None:
    """The reschedule fan-out to the sprint team skips the leads the slip notice told."""
    teammate = _user(project, "tom", Role.MEMBER)
    _task(project, sprint, "Lead's own", other_admin)
    _task(project, sprint, "Teammate's own", teammate)
    with django_capture_on_commit_callbacks(execute=True):
        _patch(actor, _task(project, sprint, assignee=assignee), planned_start="2026-01-15")
    (note,) = _notes(other_admin, LEAD_EVENT)
    assert REASON in note.body
    assert _notes(other_admin, TEAM_EVENT) == []
    (generic,) = _notes(teammate, TEAM_EVENT)
    assert REASON not in generic.body


def test_an_assignee_who_is_a_lead_is_told_once(
    project: Project, sprint: Sprint, actor: Any, other_admin: Any
) -> None:
    _patch(actor, _task(project, sprint, "A", other_admin), duration=15)
    assert len(_notes(other_admin, LEAD_EVENT)) == 1
    assert _notes(other_admin, ASSIGNEE_EVENT) == []


def test_a_lead_cannot_mute_the_notice(
    project: Project, sprint: Sprint, actor: Any, other_admin: Any
) -> None:
    """ADR-1485: applying your own slip is accepted only because the others are told."""
    for event in (LEAD_EVENT, TEAM_EVENT):
        NotificationPreference.objects.update_or_create(
            user=other_admin,
            event_type=event,
            channel=NotificationChannel.IN_APP,
            defaults={"enabled": False},
        )
    _patch(actor, _task(project, sprint), duration=15)
    (note,) = _notes(other_admin, LEAD_EVENT)
    assert REASON in note.body


@pytest.mark.parametrize("path", ["bulk", "sync"])
def test_a_start_move_outside_the_patch_tells_the_assignee(
    project: Project,
    sprint: Sprint,
    actor: Any,
    assignee: Any,
    path: str,
    django_capture_on_commit_callbacks: Any,
) -> None:
    """Neither path sends the reschedule notice, so the slip notice has to."""
    task = _task(project, sprint, assignee=assignee)
    with django_capture_on_commit_callbacks(execute=True):
        _write(path, actor, task, planned_start="2026-01-15")
    (note,) = _notes(assignee, ASSIGNEE_EVENT)
    assert note.subject == 'Your task "Pour slab" now runs past the end of Sprint 4'
    assert "Ada Lee moved its start from 2026-01-05 to 2026-01-15." in note.body
    assert REASON in note.body


def test_a_bulk_move_of_several_starts_is_one_notice_for_the_assignee(
    project: Project, sprint: Sprint, actor: Any, assignee: Any
) -> None:
    data = {"planned_start": "2026-01-15", "slip_reason": REASON}
    ops = [
        {"op": "update", "id": str(_task(project, sprint, n, assignee).pk), "data": data}
        for n in ("A", "B")
    ]
    _bulk(actor, project, ops)
    (note,) = _notes(assignee, ASSIGNEE_EVENT)
    assert note.subject == "2 of your tasks now run past the end of their sprint"
    assert 'rescheduled "A"' in note.body


@pytest.mark.parametrize("path", ["patch", "bulk", "sync"])
def test_a_slip_that_reassigns_the_task_tells_the_new_assignee_only(
    project: Project,
    sprint: Sprint,
    actor: Any,
    assignee: Any,
    path: str,
    django_capture_on_commit_callbacks: Any,
) -> None:
    new = _user(project, "noa", Role.MEMBER)
    task = _task(project, sprint, assignee=assignee)
    with django_capture_on_commit_callbacks(execute=True):
        _write(path, actor, task, duration=15, assignee=new.pk)
    (note,) = _notes(new, ASSIGNEE_EVENT)
    assert note.subject.startswith('Your task "Pour slab"')
    assert REASON in note.body
    assert not Notification.objects.filter(recipient=assignee).exists()


def test_a_new_assignee_the_decisions_log_refuses_is_not_shown_the_reason(
    project: Project, sprint: Sprint, actor: Any, assignee: Any
) -> None:
    viewer = _user(project, "vic", Role.VIEWER)
    _patch(actor, _task(project, sprint, assignee=assignee), duration=15, assignee=viewer.pk)
    (note,) = _notes(viewer, ASSIGNEE_EVENT)
    assert REASON not in note.body
    assert "which your role cannot open" in note.body


def test_a_slip_that_hands_the_task_to_the_actor_or_nobody_tells_no_assignee(
    project: Project, sprint: Sprint, actor: Any, assignee: Any
) -> None:
    _patch(actor, _task(project, sprint, "A", assignee), duration=15, assignee=actor.pk)
    _patch(actor, _task(project, sprint, "B", assignee), duration=15, assignee=None)
    assert not Notification.objects.exists()


def test_a_notice_written_meanwhile_does_not_join_the_group(
    project: Project, other_admin: Any
) -> None:
    """A plain notice committed by someone else mid-write must not be tagged, or the
    group's next rewrite would overwrite it."""
    from trueppm_api.apps.notifications import services

    real = services.create_event_notifications_multi_project

    def with_a_concurrent_notice(**kwargs: Any) -> int:
        Notification.objects.create(
            recipient=other_admin, event_type=LEAD_EVENT, project=project, subject="plain"
        )
        return real(**kwargs)

    with patch.object(
        services, "create_event_notifications_multi_project", with_a_concurrent_notice
    ):
        services.upsert_grouped_event_notification(
            event_type=LEAD_EVENT,
            recipient_ids=[other_admin.pk],
            project_id=project.pk,
            group_key="slip:x",
            subject="grouped",
            body="",
        )
    keys = dict(Notification.objects.values_list("subject", "group_key"))
    assert keys == {"plain": "", "grouped": "slip:x"}


def test_people_who_left_the_project_are_told_nothing(
    project: Project, sprint: Sprint, actor: Any, other_admin: Any, assignee: Any
) -> None:
    _facet(project, other_admin, is_scrum_master=True)
    ProjectMembership.objects.filter(user__in=[other_admin, assignee]).update(is_deleted=True)
    _patch(actor, _task(project, sprint, assignee=assignee), duration=15)
    assert not Notification.objects.exists()


def test_a_move_inside_the_sprint_sends_no_slip_notice(
    project: Project, sprint: Sprint, actor: Any, other_admin: Any, assignee: Any
) -> None:
    _patch(actor, _task(project, sprint, assignee=assignee), duration=5)
    assert not Notification.objects.exists()


def test_a_deferred_slip_still_asks_for_a_decision_and_nothing_else(
    project: Project, sprint: Sprint, other_admin: Any, assignee: Any
) -> None:
    task = _task(project, sprint, assignee=assignee)
    res = _client(assignee).patch(f"/api/v1/tasks/{task.pk}/", {"duration": 15}, format="json")
    assert res.status_code == 409, res.data
    assert [n.event_type for n in Notification.objects.all()] == ["sprint.scope_change_requested"]


def test_a_failed_notice_never_refuses_the_move(
    project: Project, sprint: Sprint, actor: Any, other_admin: Any
) -> None:
    task = _task(project, sprint)
    with patch(
        "trueppm_api.apps.notifications.services.upsert_grouped_event_notification",
        side_effect=RuntimeError("boom"),
    ):
        _patch(actor, task, duration=15)
    task.refresh_from_db()
    assert task.duration == 15
    assert not Notification.objects.exists()


def test_notice_cost_per_slip_does_not_grow_with_the_batch(
    project: Project, sprint: Sprint, actor: Any, other_admin: Any, assignee: Any
) -> None:
    """The notice is rewritten per row, so its queries must not scale with the rows before it."""
    from trueppm_api.apps.projects.commitment_risk import (
        notify_commitment_slip_applied,
        notify_commitment_slip_assignee,
    )

    tasks = [_task(project, sprint, f"T{i}", assignee) for i in range(9)]
    _bulk(
        actor,
        project,
        [
            {"op": "update", "id": str(t.pk), "data": {"duration": 15, "slip_reason": REASON}}
            for t in tasks
        ],
    )
    row = SprintScopeChange.objects.select_related("task", "sprint", "decided_by").last()
    with CaptureQueriesContext(
        connection,
    ) as many:
        notify_commitment_slip_applied(row)
        notify_commitment_slip_assignee(row, start_notice_follows=False)
    SprintScopeChange.objects.filter(batch_id=row.batch_id).exclude(pk=row.pk).delete()
    with CaptureQueriesContext(connection) as one:
        notify_commitment_slip_applied(row)
        notify_commitment_slip_assignee(row, start_notice_follows=False)
    assert len(many) == len(one)
