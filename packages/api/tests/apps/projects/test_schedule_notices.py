"""Dependency-slip and became-critical notices from the CPM write-back (#1668)."""

from __future__ import annotations

from datetime import date
from types import SimpleNamespace
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.notifications.models import (
    Notification,
    NotificationChannel,
    NotificationEventType,
    NotificationPreference,
)
from trueppm_api.apps.notifications.services import apply_new_account_defaults
from trueppm_api.apps.projects.commit_moment import commit_project
from trueppm_api.apps.projects.commitment_risk import suppress_commitment_detection
from trueppm_api.apps.projects.models import (
    Calendar,
    Dependency,
    Program,
    Project,
    ProjectLifecycle,
    SlipPropagation,
    Task,
    TaskStatus,
)
from trueppm_api.apps.projects.schedule_notices import _transitions, notify_schedule_transitions
from trueppm_api.apps.resources.models import Resource, TaskResource
from trueppm_api.apps.scheduling.models import ScheduleRequest, ScheduleRequestReason
from trueppm_api.apps.scheduling.services import (
    collect_recalculates,
    enqueue_recalculate,
    ensure_pending_schedule_request,
)

User = get_user_model()
pytestmark = pytest.mark.django_db

SLIP = NotificationEventType.DEPENDENCY_SLIPPED
CRITICAL = NotificationEventType.TASK_BECAME_CRITICAL


@pytest.fixture(autouse=True)
def _no_broker() -> Any:
    with (
        patch("trueppm_api.apps.projects.views._enqueue_recalculate"),
        patch("trueppm_api.apps.scheduling.services.enqueue_recalculate"),
        patch("trueppm_api.apps.projects.views._dispatch_webhooks"),
    ):
        yield


@pytest.fixture
def project(db: object) -> Project:
    cal = Calendar.objects.create(name="Standard")
    return Project.objects.create(name="Notices", start_date=date(2026, 1, 1), calendar=cal)


def _person(project: Project, name: str) -> Any:
    user = User.objects.create_user(username=name, password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)
    return user


def _assign(task: Task, user: Any) -> None:
    resource = Resource.objects.create(name=user.username, user=user)
    TaskResource.objects.create(task=task, resource=resource, units="1.0")


def _link(pred: Task, succ: Task) -> None:
    Dependency.objects.create(
        predecessor=pred, successor=succ, dep_type="FS", lag=0, accepted_at=timezone.now()
    )


def _recalc(project: Project, capture: Any) -> None:
    from trueppm_api.apps.scheduling.tasks import recalculate_schedule

    with capture(execute=True):
        assert recalculate_schedule.apply(args=[str(project.pk)]).successful()


def _grow(task: Task, days: int) -> None:
    Task.objects.filter(pk=task.pk).update(duration=task.duration + days)


def _notices(user: Any, event: str) -> list[Notification]:
    return list(Notification.objects.filter(recipient=user, event_type=event))


@pytest.fixture
def diamond(project: Project) -> dict[str, Task]:
    """``short`` and ``long`` both precede ``succ``; ``short`` starts with float."""
    short = Task.objects.create(project=project, name="Short", duration=3)
    long = Task.objects.create(project=project, name="Long", duration=10)
    succ = Task.objects.create(project=project, name="Succ", duration=2)
    _link(short, succ)
    _link(long, succ)
    return {"short": short, "long": long, "succ": succ}


def test_a_first_schedule_sends_neither_notice(
    project: Project, diamond: dict[str, Task], django_capture_on_commit_callbacks: Any
) -> None:
    owner = _person(project, "first_owner")
    for t in diamond.values():
        _assign(t, owner)
    _recalc(project, django_capture_on_commit_callbacks)
    assert _notices(owner, SLIP) == []
    assert _notices(owner, CRITICAL) == []


def test_a_deadline_only_critical_task_is_not_told_it_only_moves_the_finish(
    project: Project, diamond: dict[str, Task], django_capture_on_commit_callbacks: Any
) -> None:
    """#804: "Short" keeps float to the project finish but misses its own deadline."""
    owner = _person(project, "deadline_owner")
    _assign(diamond["short"], owner)
    _recalc(project, django_capture_on_commit_callbacks)
    assert not Task.objects.get(pk=diamond["short"].pk).is_critical

    Task.objects.filter(pk=diamond["short"].pk).update(deadline=date(2026, 1, 1))
    _recalc(project, django_capture_on_commit_callbacks)

    short = Task.objects.get(pk=diamond["short"].pk)
    assert short.is_critical
    assert short.total_float < 0
    [notice] = _notices(owner, CRITICAL)
    assert "any delay to it now moves the project finish or misses a deadline." in notice.body


def test_a_slip_float_absorbs_tells_nobody(
    project: Project, diamond: dict[str, Task], django_capture_on_commit_callbacks: Any
) -> None:
    succ_owner = _person(project, "absorb_succ")
    _assign(diamond["succ"], succ_owner)
    _recalc(project, django_capture_on_commit_callbacks)
    before = Task.objects.get(pk=diamond["succ"].pk).early_finish

    _grow(diamond["short"], 3)  # still finishes before "Long"
    _recalc(project, django_capture_on_commit_callbacks)

    assert Task.objects.get(pk=diamond["succ"].pk).early_finish == before
    assert _notices(succ_owner, SLIP) == []


def test_a_slip_that_moves_the_successor_tells_its_assignees_only(
    project: Project, diamond: dict[str, Task], django_capture_on_commit_callbacks: Any
) -> None:
    succ_owner = _person(project, "slip_succ")
    short_owner = _person(project, "slip_short")
    long_owner = _person(project, "slip_long")
    _assign(diamond["succ"], succ_owner)
    _assign(diamond["short"], short_owner)
    _assign(diamond["long"], long_owner)
    _recalc(project, django_capture_on_commit_callbacks)

    _grow(diamond["short"], 20)  # now past "Long": drives the successor later
    _recalc(project, django_capture_on_commit_callbacks)

    (notice,) = _notices(succ_owner, SLIP)
    assert notice.task_id == diamond["succ"].pk
    assert notice.email_pending is False  # email is opt-in
    assert "“Short”" in notice.body and "“Long”" not in notice.body
    assert _notices(short_owner, SLIP) == []
    assert _notices(long_owner, SLIP) == []

    # "Short" was off the critical path and is now on it; "Succ" was already on it.
    (crit,) = _notices(short_owner, CRITICAL)
    assert crit.task_id == diamond["short"].pk
    assert _notices(succ_owner, CRITICAL) == []
    assert _notices(long_owner, CRITICAL) == []


def test_one_recipient_gets_one_notice_for_every_task_one_run_moved(
    project: Project, django_capture_on_commit_callbacks: Any
) -> None:
    pred = Task.objects.create(project=project, name="Pred", duration=3)
    a = Task.objects.create(project=project, name="A", duration=2)
    b = Task.objects.create(project=project, name="B", duration=2)
    _link(pred, a)
    _link(pred, b)
    owner = _person(project, "batch_owner")
    _assign(a, owner)
    _assign(b, owner)
    _recalc(project, django_capture_on_commit_callbacks)

    _grow(pred, 5)
    _recalc(project, django_capture_on_commit_callbacks)

    (notice,) = _notices(owner, SLIP)
    assert notice.task_id is None
    assert notice.subject.startswith("2 of your tasks")
    assert "“A”" in notice.body and "“B”" in notice.body and "“Pred”" in notice.body


def test_the_preference_matrix_governs_both_events(
    project: Project, diamond: dict[str, Task], django_capture_on_commit_callbacks: Any
) -> None:
    owner = _person(project, "muted_owner")
    _assign(diamond["succ"], owner)
    _assign(diamond["short"], owner)
    for event in (SLIP, CRITICAL):
        NotificationPreference.objects.create(
            user=owner, event_type=event, channel=NotificationChannel.IN_APP, enabled=False
        )
    _recalc(project, django_capture_on_commit_callbacks)
    _grow(diamond["short"], 20)
    _recalc(project, django_capture_on_commit_callbacks)
    assert _notices(owner, SLIP) == []
    assert _notices(owner, CRITICAL) == []


def test_a_suppressed_run_tells_nobody(
    project: Project, diamond: dict[str, Task], django_capture_on_commit_callbacks: Any
) -> None:
    owner = _person(project, "suppressed_owner")
    _assign(diamond["succ"], owner)
    _recalc(project, django_capture_on_commit_callbacks)
    _grow(diamond["short"], 20)
    with suppress_commitment_detection():
        _recalc(project, django_capture_on_commit_callbacks)
    assert _notices(owner, SLIP) == []


def test_a_failing_notice_never_costs_the_schedule(
    project: Project, diamond: dict[str, Task], django_capture_on_commit_callbacks: Any
) -> None:
    owner = _person(project, "fault_owner")
    _assign(diamond["succ"], owner)
    _recalc(project, django_capture_on_commit_callbacks)
    before = Task.objects.get(pk=diamond["succ"].pk).early_finish
    _grow(diamond["short"], 20)
    with patch(
        "trueppm_api.apps.notifications.services.create_event_notifications_batch",
        side_effect=RuntimeError("boom"),
    ):
        _recalc(project, django_capture_on_commit_callbacks)
    assert Task.objects.get(pk=diamond["succ"].pk).early_finish > before
    assert _notices(owner, SLIP) == []


def _edge(pred: Any, succ: Any) -> SimpleNamespace:
    """A driving edge as the engine reports it (string task ids)."""
    return SimpleNamespace(predecessor_id=str(pred.pk), successor_id=str(succ.pk), dep_type="FS")


def _row(key: str, **kw: Any) -> SimpleNamespace:
    base: dict[str, Any] = {
        "id": key,
        "pk": key,
        "project_id": "p1",
        "name": key,
        "early_start": date(2026, 1, 10),
        "early_finish": date(2026, 1, 12),
        "is_critical": True,
        "status": TaskStatus.IN_PROGRESS,
        "percent_complete": 0,
        "actual_finish": None,
    }
    base.update(kw)
    return SimpleNamespace(**base)


def test_transitions_skip_finished_work_skipped_projects_and_unscheduled_rows() -> None:
    before = (date(2026, 1, 5), date(2026, 1, 8), None, None)
    tasks = [
        _row("open"),
        _row("done", status=TaskStatus.COMPLETE),
        _row("full", percent_complete=100),
        _row("armed", project_id="p2"),
        _row("new"),
    ]
    old = {k: before for k in ("open", "done", "full", "armed")}
    slipped, moved, critical = _transitions(
        tasks, old, dict.fromkeys(old, False), skip_project_ids={"p2"}
    )
    assert set(moved) == {"open"}
    assert set(critical) == {"open"}
    # A finished task can still be the predecessor that slipped.
    assert set(slipped) == {"open", "done", "full"}


def test_notify_writes_nothing_for_a_skipped_project(project: Project) -> None:
    task = Task.objects.create(project=project, name="T", duration=2, is_critical=True)
    owner = _person(project, "skip_owner")
    _assign(task, owner)
    task.early_start, task.early_finish = date(2026, 1, 10), date(2026, 1, 12)
    old = {str(task.pk): (date(2026, 1, 5), date(2026, 1, 8), None, None)}
    assert (
        notify_schedule_transitions(
            [task], old, {str(task.pk): False}, skip_project_ids={project.pk}
        )
        == 0
    )
    assert notify_schedule_transitions([task], old, {str(task.pk): False}) == 1
    assert _notices(owner, CRITICAL)[0].task_id == task.pk


def test_a_cross_project_predecessor_is_not_named(project: Project) -> None:
    other = Project.objects.create(name="Other", start_date=date(2026, 1, 1))
    pred = Task.objects.create(project=other, name="Secret vendor work", duration=3)
    succ = Task.objects.create(project=project, name="Mine", duration=2)
    _link(pred, succ)
    owner = _person(project, "cross_owner")
    _assign(succ, owner)
    before = (date(2026, 1, 5), date(2026, 1, 8), None, None)
    pred.early_start, pred.early_finish = date(2026, 1, 5), date(2026, 1, 12)
    succ.early_start, succ.early_finish = date(2026, 1, 13), date(2026, 1, 14)
    old = {str(pred.pk): before, str(succ.pk): before}
    notify_schedule_transitions(
        [pred, succ],
        old,
        {str(pred.pk): True, str(succ.pk): True},
        driving_edges=[_edge(pred, succ)],
    )
    (notice,) = _notices(owner, SLIP)
    assert "Secret vendor work" not in notice.body
    assert "after a task in another project slipped" in notice.body


@pytest.mark.parametrize("policy", [SlipPropagation.WARN, SlipPropagation.NONE])
def test_the_program_pass_tells_the_successor_in_another_project(
    project: Project, django_capture_on_commit_callbacks: Any, policy: str
) -> None:
    """A cross-project edge escalates to the program pass, which must notify too."""
    from trueppm_api.apps.scheduling.tasks import recalculate_program_schedule

    program = Program.objects.create(name="Program", risk_slip_propagation=policy)
    other = Project.objects.create(
        name="Other", start_date=project.start_date, calendar=project.calendar, program=program
    )
    Project.objects.filter(pk=project.pk).update(program=program)
    pred = Task.objects.create(project=project, name="Upstream", duration=3)
    succ = Task.objects.create(project=other, name="Downstream", duration=2)
    _link(pred, succ)
    owner = _person(other, "program_owner")
    _assign(succ, owner)
    with django_capture_on_commit_callbacks(execute=True):
        assert recalculate_program_schedule.apply(args=[str(program.pk)]).successful()
    assert _notices(owner, SLIP) == []

    _grow(pred, 5)
    with django_capture_on_commit_callbacks(execute=True):
        assert recalculate_program_schedule.apply(args=[str(program.pk)]).successful()

    if policy == SlipPropagation.NONE:
        assert _notices(owner, SLIP) == []
        return
    (notice,) = _notices(owner, SLIP)
    assert notice.project_id == other.pk
    assert "Upstream" not in notice.body


@pytest.mark.parametrize("program_pass", [False, True])
def test_the_floor_arming_run_sends_neither_notice(
    project: Project,
    diamond: dict[str, Task],
    django_capture_on_commit_callbacks: Any,
    program_pass: bool,
) -> None:
    """ADR-0752 section 7: the one-shot arming run moves dates nobody moved."""
    from trueppm_api.apps.scheduling.tasks import recalculate_program_schedule

    program = Program.objects.create(name="Arming")
    Project.objects.filter(pk=project.pk).update(program=program)
    owner = _person(project, "arming_owner")
    _assign(diamond["succ"], owner)
    _assign(diamond["short"], owner)

    def run() -> None:
        if not program_pass:
            _recalc(project, django_capture_on_commit_callbacks)
            return
        with django_capture_on_commit_callbacks(execute=True):
            assert recalculate_program_schedule.apply(args=[str(program.pk)]).successful()

    run()
    # A project scheduled before the floor existed: dated, never armed.
    Project.objects.filter(pk=project.pk).update(status_date_floor_armed_at=None)
    before = Task.objects.get(pk=diamond["succ"].pk).early_finish
    _grow(diamond["short"], 20)
    run()

    assert Task.objects.get(pk=diamond["succ"].pk).early_finish > before
    assert Project.objects.get(pk=project.pk).status_date_floor_armed_at is not None
    assert _notices(owner, SLIP) == []
    assert _notices(owner, CRITICAL) == []


@pytest.mark.parametrize("preference", ["default", "muted", "signal_only"])
def test_a_committed_plan_movement_reaches_an_assignee_once(
    project: Project, django_capture_on_commit_callbacks: Any, preference: str
) -> None:
    """The plan-amended notice covers the movement; the slip notice only fills in
    when the recipient got no row for it: muted, or a new account on the signal-only
    default with nothing stored (#1137)."""
    planner = User.objects.create_user(username="planner", password="pw")
    ProjectMembership.objects.create(project=project, user=planner, role=Role.OWNER)
    pred = Task.objects.create(project=project, name="Permits", duration=3, wbs_path="1")
    succ = Task.objects.create(project=project, name="Survey", duration=2, wbs_path="2")
    _link(pred, succ)
    owner = _person(project, "committed_owner")
    _assign(succ, owner)
    if preference == "signal_only":
        apply_new_account_defaults(owner)
        # Nothing stored for plan-amended, but they did opt in to the slip notice: it
        # arrives only if the pair was left out of what plan-amended reports as told.
        NotificationPreference.objects.create(
            user=owner,
            event_type=SLIP,
            channel=NotificationChannel.IN_APP,
            enabled=True,
        )
    elif preference == "muted":
        NotificationPreference.objects.create(
            user=owner,
            event_type=NotificationEventType.PLAN_AMENDED,
            channel=NotificationChannel.IN_APP,
            enabled=False,
        )
    Project.objects.filter(pk=project.pk).update(lifecycle=ProjectLifecycle.DRAFT)
    _recalc(project, django_capture_on_commit_callbacks)
    project.refresh_from_db()
    commit_project(project, user=planner)

    client = APIClient()
    client.force_authenticate(user=planner)
    with django_capture_on_commit_callbacks(execute=True):
        # A structural act opens the changeset entry; the duration edit moves the work.
        added = client.post(
            "/api/v1/tasks/",
            {"project": str(project.pk), "name": "Inspection", "duration": 1},
            format="json",
        )
        response = client.patch(f"/api/v1/tasks/{pred.pk}/", {"duration": 12}, format="json")
    assert added.status_code == 201, added.content
    assert response.status_code == 200, response.content
    _recalc(project, django_capture_on_commit_callbacks)

    (notice,) = Notification.objects.filter(recipient=owner)
    assert notice.event_type == (
        NotificationEventType.PLAN_AMENDED if preference == "default" else SLIP
    )


def test_a_slip_on_a_link_with_slack_is_not_named(
    project: Project, diamond: dict[str, Task], django_capture_on_commit_callbacks: Any
) -> None:
    """Driving links only: "Short" slipped and "Succ" moved, but "Long" moved it."""
    owner = _person(project, "driving_owner")
    _assign(diamond["succ"], owner)
    _recalc(project, django_capture_on_commit_callbacks)

    _grow(diamond["short"], 2)  # slips, still inside its slack before "Long"
    _grow(diamond["long"], 5)  # drives "Succ" later
    _recalc(project, django_capture_on_commit_callbacks)

    (notice,) = _notices(owner, SLIP)
    assert "“Long”" in notice.body
    assert "“Short”" not in notice.body


def test_without_a_driving_edge_no_slip_is_told(project: Project) -> None:
    pred = Task.objects.create(project=project, name="P", duration=3)
    succ = Task.objects.create(project=project, name="S", duration=2)
    _link(pred, succ)
    owner = _person(project, "nodrive_owner")
    _assign(succ, owner)
    before = (date(2026, 1, 5), date(2026, 1, 8), None, None)
    pred.early_start, pred.early_finish = date(2026, 1, 5), date(2026, 1, 12)
    succ.early_start, succ.early_finish = date(2026, 1, 13), date(2026, 1, 14)
    old = {str(pred.pk): before, str(succ.pk): before}
    flags = {str(pred.pk): True, str(succ.pk): True}
    tasks = [pred, succ]
    assert notify_schedule_transitions(tasks, old, flags) == 0
    assert notify_schedule_transitions(tasks, old, flags, driving_edges=[_edge(succ, pred)]) == 0
    assert notify_schedule_transitions(tasks, old, flags, driving_edges=[_edge(pred, succ)]) == 1


def test_an_in_progress_start_that_moved_alone_is_not_a_slip(project: Project) -> None:
    """ADR-0752: ``early_start`` is the remaining-work start, so it moves with the data
    date while the finish holds. That successor did not move later."""
    pred = Task.objects.create(project=project, name="P", duration=3)
    succ = Task.objects.create(project=project, name="Underway", duration=5)
    owner = _person(project, "inprogress_owner")
    _assign(succ, owner)
    pred.early_start, pred.early_finish = date(2026, 1, 5), date(2026, 1, 12)
    succ.status, succ.percent_complete = TaskStatus.IN_PROGRESS, 40
    succ.early_start, succ.early_finish = date(2026, 1, 13), date(2026, 1, 20)
    old = {
        str(pred.pk): (date(2026, 1, 5), date(2026, 1, 8), None, None),
        str(succ.pk): (date(2026, 1, 9), date(2026, 1, 20), None, None),
    }
    slipped, moved, _ = _transitions([pred, succ], old, {}, set())
    assert set(slipped) == {str(pred.pk)}
    assert str(succ.pk) not in moved
    notify_schedule_transitions(
        [pred, succ],
        old,
        {str(pred.pk): True, str(succ.pk): True},
        driving_edges=[_edge(pred, succ)],
    )
    assert _notices(owner, SLIP) == []


def _queue(project: Project, reason: str) -> None:
    """A PENDING outbox row the next run claims, as an edit would leave."""
    ScheduleRequest.objects.create(project=project, reason=reason)


@pytest.mark.parametrize(
    ("reason", "silent"),
    [
        (ScheduleRequestReason.CALENDAR_CHANGE, True),
        (ScheduleRequestReason.PROJECT_START_CHANGE, True),
        (ScheduleRequestReason.SAMPLE_REANCHOR, True),
        (ScheduleRequestReason.TASK_CHANGE, False),
        (ScheduleRequestReason.MANUAL, False),
    ],
)
@pytest.mark.parametrize("program_pass", [False, True])
def test_a_run_a_schedule_wide_change_caused_reports_no_movement(
    project: Project,
    diamond: dict[str, Task],
    django_capture_on_commit_callbacks: Any,
    reason: str,
    silent: bool,
    program_pass: bool,
) -> None:
    """The reason on the claimed outbox row reaches both passes."""
    from trueppm_api.apps.scheduling.tasks import recalculate_program_schedule

    program = Program.objects.create(name="Reasons")
    Project.objects.filter(pk=project.pk).update(program=program)
    owner = _person(project, "reason_owner")
    _assign(diamond["succ"], owner)
    _assign(diamond["short"], owner)
    _recalc(project, django_capture_on_commit_callbacks)

    _grow(diamond["short"], 20)
    _queue(project, reason)
    if program_pass:
        # What an escalated single-project run leaves for the program pass.
        ScheduleRequest.objects.filter(project=project).update(status="dispatched")
        with django_capture_on_commit_callbacks(execute=True):
            assert recalculate_program_schedule.apply(args=[str(program.pk)]).successful()
    else:
        _recalc(project, django_capture_on_commit_callbacks)

    assert (
        not ScheduleRequest.objects.filter(project=project, reason=reason)
        .exclude(status="done")
        .exists()
    ), "the run did not claim the row"
    got = len(_notices(owner, SLIP)) + len(_notices(owner, CRITICAL))
    assert (got == 0) is silent


@pytest.mark.parametrize(
    ("first", "then", "kept"),
    [
        (ScheduleRequestReason.TASK_CHANGE, ScheduleRequestReason.PROJECT_START_CHANGE, "silent"),
        (ScheduleRequestReason.CALENDAR_CHANGE, ScheduleRequestReason.TASK_CHANGE, "first"),
        (ScheduleRequestReason.TASK_CHANGE, ScheduleRequestReason.MANUAL, "first"),
        (ScheduleRequestReason.CALENDAR_CHANGE, ScheduleRequestReason.SAMPLE_REANCHOR, "first"),
    ],
)
def test_a_coalesced_request_keeps_a_movement_silent_reason(
    project: Project, first: ScheduleRequestReason, then: ScheduleRequestReason, kept: str
) -> None:
    """One run serves both writes and cannot tell which moved a task, so a silent
    reason wins whichever came first; otherwise the first reason stays."""
    expected = then if kept == "silent" else first
    ensure_pending_schedule_request(str(project.pk), first)
    row, adopted = ensure_pending_schedule_request(str(project.pk), then)
    assert adopted
    assert ScheduleRequest.objects.get(pk=row.pk).reason == expected

    # The same rule inside a collect_recalculates block, before any row exists. The
    # block's exit call reaches the module's enqueue_recalculate, which the autouse
    # fixture replaced with a mock; the two held calls used the real one.
    from trueppm_api.apps.scheduling import services

    with collect_recalculates():
        enqueue_recalculate(str(project.pk), first)
        enqueue_recalculate(str(project.pk), then)
    services.enqueue_recalculate.assert_called_once_with(  # type: ignore[attr-defined]
        str(project.pk), reason=expected
    )


def test_a_512_character_name_costs_nobody_their_notice(
    project: Project, django_capture_on_commit_callbacks: Any
) -> None:
    pred = Task.objects.create(project=project, name="Pred", duration=5)
    long_named = Task.objects.create(project=project, name="x" * 512, duration=2)
    short_named = Task.objects.create(project=project, name="Brief", duration=2)
    long_owner = _person(project, "long_name_owner")
    short_owner = _person(project, "short_name_owner")
    for succ, owner in ((long_named, long_owner), (short_named, short_owner)):
        _link(pred, succ)
        _assign(succ, owner)
    _recalc(project, django_capture_on_commit_callbacks)
    # Both start off the critical path again, so this run tells both events.
    Task.objects.filter(pk__in=[long_named.pk, short_named.pk]).update(is_critical=False)

    _grow(pred, 3)
    _recalc(project, django_capture_on_commit_callbacks)

    for owner in (long_owner, short_owner):
        for event in (SLIP, CRITICAL):
            (notice,) = _notices(owner, event)
            assert len(notice.subject) <= 255
    assert "…”" in _notices(long_owner, SLIP)[0].subject
    assert "…”" in _notices(long_owner, CRITICAL)[0].subject
