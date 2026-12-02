"""A failed recalculation leaves a persistent marker on the project (#5186).

When the engine refuses stored data (``SchedulerError``) or the pass times out, no
dates are written and ``recalculated_at`` does not move. The only signal used to be a
transient ``task_run_failed`` / ``cpm_error`` broadcast, so anyone who was not
connected at that moment saw the previous dates as current. ``schedule_failed_at`` is
set on failure, cleared by the next successful pass, and readable by every role on
the project detail. ``schedule_failure_reason`` (#4831, ADR-1533) carries the engine's
refusal text alongside it, and nothing for a timeout or an internal error.
"""

from __future__ import annotations

import contextlib
from collections.abc import Iterable, Iterator
from datetime import date
from unittest.mock import MagicMock, patch
from uuid import UUID

import pytest
from celery.exceptions import SoftTimeLimitExceeded
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient
from trueppm_scheduler import CyclicDependencyError, SchedulerError

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    Calendar,
    Dependency,
    Program,
    Project,
    Task,
    format_short_id_display,
)
from trueppm_api.apps.scheduling import tasks as sched_tasks
from trueppm_api.apps.scheduling.failure_reason import failure_reason_for
from trueppm_api.apps.scheduling.services import retire_schedule_requests

pytestmark = pytest.mark.django_db

ENGINE_MESSAGE = "Task 'Secret launch' links SS from a summary"


@pytest.fixture
def project() -> Project:
    return Project.objects.create(name="P", start_date=date(2026, 1, 5))


@pytest.fixture
def runs() -> Iterator[MagicMock]:
    """Stand in for the CPM pass; a pass retires the outbox rows it claimed."""

    def _pass(project_id: str, tracker: object = None, claimed_ids: Iterable[UUID] = ()) -> bool:
        retire_schedule_requests(claimed_ids)
        return False

    with (
        patch.object(sched_tasks, "_run_schedule", side_effect=_pass) as mock,
        patch("trueppm_api.apps.taskruns.tracker.TaskRunTracker"),
        # The timeout path broadcasts cpm_error on commit; no channel layer here.
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"),
    ):
        yield mock


def _succeeds(pid: str, tracker: object = None, claimed_ids: Iterable[UUID] = ()) -> bool:
    retire_schedule_requests(claimed_ids)
    return False


def _execute(project: Project, retries: int = 0) -> None:
    task = sched_tasks.recalculate_schedule
    task.push_request(id="m1", retries=retries)
    try:
        with patch("trueppm_api.core.idempotent.valkey.client"):
            task.run(str(project.pk))
    finally:
        task.pop_request()


@pytest.mark.parametrize(
    "failure", [SchedulerError(ENGINE_MESSAGE), SoftTimeLimitExceeded()], ids=["refused", "timeout"]
)
def test_failure_marks_the_project_and_recovery_clears_it(
    project: Project, runs: MagicMock, failure: BaseException
) -> None:
    runs.side_effect = failure
    _execute(project)

    project.refresh_from_db()
    assert project.schedule_failed_at is not None
    assert project.recalculated_at is None, "a failed pass must not read as a completed one"

    runs.side_effect = _succeeds
    _execute(project)

    project.refresh_from_db()
    assert project.schedule_failed_at is None
    assert project.recalculated_at is not None


def test_a_later_failure_keeps_the_last_good_recalculated_at(
    project: Project, runs: MagicMock
) -> None:
    _execute(project)
    project.refresh_from_db()
    good = project.recalculated_at
    assert good is not None and project.schedule_failed_at is None

    runs.side_effect = SchedulerError(ENGINE_MESSAGE)
    _execute(project)

    project.refresh_from_db()
    assert project.recalculated_at == good
    assert project.schedule_failed_at is not None


def test_every_role_reads_the_marker_and_the_engine_refusal(
    project: Project, runs: MagicMock
) -> None:
    """#4831: the refusal names only this project's tasks, which a Viewer can read,
    and it is the sentence that says which link to fix, so it is not withheld."""
    runs.side_effect = SchedulerError(ENGINE_MESSAGE)
    _execute(project)

    viewer = get_user_model().objects.create_user(username="marker_viewer", password="pw")
    ProjectMembership.objects.create(project=project, user=viewer, role=Role.VIEWER)
    client = APIClient()
    client.force_authenticate(user=viewer)

    res = client.get(f"/api/v1/projects/{project.pk}/")
    assert res.status_code == 200, res.data
    assert res.data["schedule_failed_at"] is not None
    assert res.data["schedule_failure_reason"] == ENGINE_MESSAGE

    runs.side_effect = _succeeds
    _execute(project)
    res = client.get(f"/api/v1/projects/{project.pk}/")
    assert res.data["schedule_failed_at"] is None
    assert res.data["schedule_failure_reason"] is None


@pytest.mark.parametrize(
    "failure",
    [SoftTimeLimitExceeded(), RuntimeError("/srv/app/worker.py line 9: secret")],
    ids=["timeout", "internal"],
)
def test_a_reasonless_failure_exposes_no_text_and_drops_an_earlier_reason(
    project: Project, runs: MagicMock, failure: BaseException
) -> None:
    """Raw worker text can carry internals: only a SchedulerError verdict is exposed,
    and a later reason-less failure must not keep showing the earlier refusal."""
    runs.side_effect = SchedulerError(ENGINE_MESSAGE)
    _execute(project)
    project.refresh_from_db()
    assert project.schedule_failure_reason == ENGINE_MESSAGE

    runs.side_effect = failure
    with contextlib.suppress(RuntimeError):
        _execute(project)
    project.refresh_from_db()
    assert project.schedule_failed_at is not None
    assert project.schedule_failure_reason == ""


def test_the_refusal_is_recorded_before_the_run_reports_failure(
    project: Project, runs: MagicMock
) -> None:
    """A client refetches the project on ``task_run_failed`` / ``task_run_completed``,
    which the tracker broadcasts on exit: the marker must already be written then."""
    from trueppm_api.apps.taskruns import tracker as tracker_mod

    seen: list[tuple[object, str]] = []

    def _on_exit(*_args: object) -> bool:
        row = Project.objects.get(pk=project.pk)
        seen.append((row.schedule_failed_at, row.schedule_failure_reason))
        return False

    tracker_mod.TaskRunTracker.return_value.__exit__.side_effect = _on_exit  # type: ignore[attr-defined]
    runs.side_effect = SchedulerError(ENGINE_MESSAGE)
    _execute(project)
    assert seen[-1][0] is not None and seen[-1][1] == ENGINE_MESSAGE

    runs.side_effect = _succeeds
    _execute(project)
    assert seen[-1] == (None, "")

    # A timeout and a final internal error after a refusal: the reason is cleared
    # before the terminal event, so a refetch on it cannot show the old refusal as
    # this failure's reason.
    for failure in (SoftTimeLimitExceeded(), RuntimeError("/srv/app/worker.py: boom")):
        runs.side_effect = SchedulerError(ENGINE_MESSAGE)
        _execute(project)
        assert seen[-1][1] == ENGINE_MESSAGE
        runs.side_effect = failure
        with contextlib.suppress(RuntimeError):
            _execute(project)
        assert seen[-1][0] is not None and seen[-1][1] == "", type(failure).__name__


def test_a_timeout_writes_the_marker_once(project: Project, runs: MagicMock) -> None:
    """The in-tracker write covers the timeout; the outer handler must not repeat it."""
    runs.side_effect = SoftTimeLimitExceeded()
    with patch.object(
        sched_tasks, "_mark_schedule_failed", wraps=sched_tasks._mark_schedule_failed
    ) as mark:
        _execute(project)
    assert mark.call_count == 1


def test_a_long_refusal_is_capped(project: Project, runs: MagicMock) -> None:
    runs.side_effect = SchedulerError("x" * 50_000)
    _execute(project)
    project.refresh_from_db()
    assert len(project.schedule_failure_reason) == sched_tasks._FAILURE_REASON_MAX


def test_a_time_limit_after_the_results_are_saved_is_not_a_failed_run(
    project: Project, runs: MagicMock
) -> None:
    """#4421: a follow-up step may now raise the limit; the saved run stays good."""
    with (
        patch(
            "trueppm_api.apps.scheduling.forecast_recompute.notify_if_forecast_stale",
            side_effect=SoftTimeLimitExceeded(),
        ),
        patch.object(sched_tasks, "_dead_letter_current") as dead_letter,
        pytest.raises(SoftTimeLimitExceeded),
    ):
        _execute(project)

    project.refresh_from_db()
    assert project.recalculated_at is not None
    assert project.schedule_failed_at is None
    dead_letter.assert_not_called()


def test_an_exhausted_retry_marks_the_project_but_leaves_the_outbox_row(
    project: Project, runs: MagicMock
) -> None:
    """#5214: a recurring statement timeout has no verdict to retire, so the rows stay
    DISPATCHED for the orphan sweep, but the project must still read as failed."""
    from django.db import OperationalError

    from trueppm_api.apps.scheduling.models import ScheduleRequest, ScheduleRequestStatus

    ScheduleRequest.objects.create(project=project, status=ScheduleRequestStatus.DISPATCHED)
    runs.side_effect = OperationalError("canceling statement due to statement timeout")

    # A retry is still available: Celery re-runs it, so nothing is marked yet.
    with pytest.raises(OperationalError):
        _execute(project, retries=0)
    project.refresh_from_db()
    assert project.schedule_failed_at is None

    with pytest.raises(OperationalError):
        _execute(project, retries=sched_tasks.recalculate_schedule.max_retries)
    project.refresh_from_db()
    assert project.schedule_failed_at is not None
    assert ScheduleRequest.objects.filter(
        project=project, status=ScheduleRequestStatus.DISPATCHED
    ).exists()

    runs.side_effect = _succeeds
    _execute(project)
    project.refresh_from_db()
    assert project.schedule_failed_at is None


def test_a_non_retriable_unexpected_error_marks_the_project_at_once(
    project: Project, runs: MagicMock
) -> None:
    runs.side_effect = RuntimeError("boom")
    with pytest.raises(RuntimeError):
        _execute(project)
    project.refresh_from_db()
    assert project.schedule_failed_at is not None


def test_a_failure_after_the_results_are_saved_does_not_mark_the_project(
    project: Project, runs: MagicMock
) -> None:
    """A follow-up step failing leaves good dates; marking them failed would be a lie."""
    with (
        patch(
            "trueppm_api.apps.scheduling.forecast_recompute.notify_if_forecast_stale",
            side_effect=RuntimeError("follow-up broke"),
        ),
        pytest.raises(RuntimeError),
    ):
        _execute(project)

    project.refresh_from_db()
    assert project.recalculated_at is not None
    assert project.schedule_failed_at is None


def test_a_failing_marker_write_does_not_replace_the_original_error(
    project: Project, runs: MagicMock
) -> None:
    """On a dead connection the marker write raises too; the original must surface."""
    from django.db import OperationalError
    from django.db.models import QuerySet

    runs.side_effect = RuntimeError("original")
    real_update = QuerySet.update

    def _update(self: QuerySet, **kwargs: object) -> int:  # type: ignore[type-arg]
        if "schedule_failed_at" in kwargs:
            raise OperationalError("marker write died")
        return real_update(self, **kwargs)

    with (
        patch.object(QuerySet, "update", _update),
        pytest.raises(RuntimeError, match="original"),
    ):
        _execute(project)


def test_unbounded_retries_are_never_final() -> None:
    """Celery's ``max_retries = None`` means retry forever."""
    retriable = sched_tasks._RETRIABLE
    exc = (retriable if isinstance(retriable, tuple) else (retriable,))[0]()
    task = MagicMock(max_retries=None)
    task.request.retries = 10_000
    assert sched_tasks._failure_is_final(task, exc) is False


def test_the_serializer_hides_a_stale_reason_while_the_marker_is_clear(project: Project) -> None:
    """The reason is shown only with its marker: a leftover value is never read alone."""
    Project.objects.filter(pk=project.pk).update(
        schedule_failed_at=None, schedule_failure_reason="left over"
    )
    viewer = get_user_model().objects.create_user(username="stale_viewer", password="pw")
    ProjectMembership.objects.create(project=project, user=viewer, role=Role.VIEWER)
    client = APIClient()
    client.force_authenticate(user=viewer)
    res = client.get(f"/api/v1/projects/{project.pk}/")
    assert res.status_code == 200, res.data
    assert res.data["schedule_failed_at"] is None
    assert res.data["schedule_failure_reason"] is None


def test_a_workspace_visible_non_member_never_reads_the_reason(
    project: Project, runs: MagicMock
) -> None:
    """ADR-1434: a non-member retrieves a WORKSPACE project's record but nothing under
    it, so the reason, which names the project's tasks, must not reach them. The
    summary-record allowlist (``WORKSPACE_NON_MEMBER_PROJECT_FIELDS``) is what keeps
    it out; MCP ``get_project`` reads this same endpoint, so it is covered too."""
    from trueppm_api.apps.projects.models import Visibility

    Project.objects.filter(pk=project.pk).update(visibility=Visibility.WORKSPACE)
    phase = Task.objects.create(project=project, name="Phase 1", duration=0, wbs_path="1")
    runs.side_effect = SchedulerError(_summary_link_message(phase))
    _execute(project)
    project.refresh_from_db()
    phase.refresh_from_db()
    assert _label(phase) in project.schedule_failure_reason

    outsider = get_user_model().objects.create_user(username="ws_outsider", password="pw")
    client = APIClient()
    client.force_authenticate(user=outsider)
    res = client.get(f"/api/v1/projects/{project.pk}/")
    assert res.status_code == 200, res.data
    assert res.data["my_role"] is None
    assert res.data.get("schedule_failure_reason") is None
    body = res.content.decode()
    assert "Phase 1" not in body and str(phase.pk) not in body
    assert format_short_id_display(phase.short_id, "T") not in body

    # A member of the same project still reads it.
    member = get_user_model().objects.create_user(username="ws_member", password="pw")
    ProjectMembership.objects.create(project=project, user=member, role=Role.VIEWER)
    client.force_authenticate(user=member)
    res = client.get(f"/api/v1/projects/{project.pk}/")
    assert res.data["schedule_failure_reason"] == project.schedule_failure_reason


def test_a_failing_name_lookup_does_not_replace_the_refusal(
    project: Project, runs: MagicMock
) -> None:
    """The name lookup queries while the refusal is handled; if it dies, the refusal's
    own handling (dead-letter row, retired outbox rows, marker) must still run."""
    from django.db import OperationalError

    from trueppm_api.apps.scheduling.models import (
        FailedTask,
        ScheduleRequest,
        ScheduleRequestStatus,
    )

    ScheduleRequest.objects.create(project=project, status=ScheduleRequestStatus.DISPATCHED)
    runs.side_effect = SchedulerError(ENGINE_MESSAGE)
    with patch.object(
        sched_tasks, "failure_reason_for", side_effect=OperationalError("lookup died")
    ):
        _execute(project)  # returns cleanly: no retry path

    project.refresh_from_db()
    assert project.schedule_failed_at is not None
    assert project.schedule_failure_reason == ""
    assert FailedTask.objects.filter(project=project).exists()
    assert not ScheduleRequest.objects.filter(
        project=project, status=ScheduleRequestStatus.DISPATCHED
    ).exists()


# --- The stored reason names tasks, not uuids (ADR-1533) -------------------------


def _label(task: Task) -> str:
    return f"'{task.name}' ({format_short_id_display(task.short_id, 'T')})"


def _summary_link_message(summary: Task) -> str:
    """The engine's real wording for an SS link from a summary (summary.py)."""
    return (
        "Start-to-Start/Start-to-Finish dependency from summary task "
        f"{summary.pk!s} is not supported (ADR-0024); link to a specific leaf task instead."
    )


def test_a_real_engine_refusal_is_stored_with_the_task_name(project: Project) -> None:
    """End to end, the real engine: the uuid in its refusal becomes the task's name."""
    phase = Task.objects.create(project=project, name="Design phase", duration=0, wbs_path="1")
    Task.objects.create(project=project, name="Wireframes", duration=2, wbs_path="1.1")
    review = Task.objects.create(project=project, name="Review", duration=1, wbs_path="2")
    Dependency.objects.create(predecessor=phase, successor=review, dep_type="SS")

    with (
        patch("trueppm_api.apps.taskruns.tracker.TaskRunTracker"),
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"),
    ):
        _execute(project)

    project.refresh_from_db()
    phase.refresh_from_db()
    assert project.schedule_failed_at is not None
    assert project.schedule_failure_reason == (
        f"Start-to-Start/Start-to-Finish dependency from summary task {_label(phase)} is "
        "not supported (ADR-0024); link to a specific leaf task instead."
    )
    assert str(phase.pk) not in project.schedule_failure_reason


def test_a_cycle_names_its_tasks_and_leaves_a_foreign_uuid_alone(project: Project) -> None:
    a = Task.objects.create(project=project, name="Build", duration=1)
    b = Task.objects.create(project=project, name="Test", duration=1)
    gone = Task.objects.create(project=project, name="Removed", duration=1, is_deleted=True)
    stranger = "00000000-0000-4000-8000-000000000000"
    exc = CyclicDependencyError([str(a.pk), str(b.pk), str(gone.pk), stranger, str(a.pk)])

    reason = failure_reason_for(exc, project.pk, own_tasks_only=False)

    assert reason == (
        f"Cyclic dependency detected: {_label(a)} → {_label(b)} → '{gone.pk}' → "
        f"'{stranger}' → {_label(a)}"
    )
    # A program pass may not show text naming a task outside the project.
    assert failure_reason_for(exc, project.pk, own_tasks_only=True) is None


def test_the_cap_applies_after_names_are_resolved(project: Project, runs: MagicMock) -> None:
    task = Task.objects.create(project=project, name="N" * 500, duration=1)
    # ~200 characters before resolving, ~2,500 after: the cap must see the latter.
    runs.side_effect = SchedulerError(" → ".join([f"'{task.pk}'"] * 5))
    _execute(project)
    project.refresh_from_db()
    assert project.schedule_failure_reason.startswith("'NNN")
    assert len(project.schedule_failure_reason) == sched_tasks._FAILURE_REASON_MAX


# --- A refused program pass (ADR-0120 D5) ----------------------------------------

GENERIC = (
    "The program schedule could not be recalculated because of a problem in "
    "another project in this program. Ask a member of that project to resolve it."
)
LOOP = (
    "The program schedule could not be recalculated because a dependency loop runs "
    "through this project and another project in this program. Review the "
    "cross-project links on this project's tasks, and ask the other project's "
    "members to review theirs."
)


def _program(bad: str) -> tuple[Project, Project, dict[str, Task]]:
    """Two member projects joined by an accepted cross edge Leaf (A) -> Go-live (B).

    ``bad="summary"`` adds an SS link from a summary inside A; ``bad="cross-cycle"``
    closes a cycle through both projects with a second accepted edge back into A.
    """
    cal = Calendar.objects.create(name="Standard")
    program = Program.objects.create(name="Launch")
    a = Project.objects.create(name="A", start_date=date(2026, 3, 2), calendar=cal, program=program)
    b = Project.objects.create(name="B", start_date=date(2026, 3, 2), calendar=cal, program=program)
    t = {
        "phase": Task.objects.create(project=a, name="Phase", duration=0, wbs_path="1"),
        "leaf": Task.objects.create(project=a, name="Leaf", duration=2, wbs_path="1.1"),
        "other": Task.objects.create(project=a, name="Other", duration=1, wbs_path="2"),
        "target": Task.objects.create(project=b, name="Go-live secret", duration=1, wbs_path="1"),
    }
    accepted = {"pending_acceptance": False, "accepted_at": timezone.now()}
    Dependency.objects.create(
        predecessor=t["leaf"], successor=t["target"], dep_type="FS", **accepted
    )
    if bad == "summary":
        Dependency.objects.create(predecessor=t["phase"], successor=t["other"], dep_type="SS")
    else:
        Dependency.objects.create(
            predecessor=t["target"], successor=t["other"], dep_type="FS", **accepted
        )
        Dependency.objects.create(predecessor=t["other"], successor=t["leaf"], dep_type="FS")
    for task in t.values():
        task.refresh_from_db()
    return a, b, t


def _refuse_program(project: Project) -> None:
    from trueppm_api.apps.scheduling.tasks import recalculate_program_schedule

    task = recalculate_program_schedule
    task.push_request(id="p1", retries=0)
    try:
        with (
            patch("trueppm_api.core.idempotent.valkey.client"),
            patch("trueppm_api.apps.taskruns.tracker.broadcast_board_event"),
        ):
            task.run(str(project.program_id))
    finally:
        task.pop_request()


def _viewer_body(project: Project, username: str) -> str:
    viewer = get_user_model().objects.create_user(username=username, password="pw")
    ProjectMembership.objects.create(project=project, user=viewer, role=Role.VIEWER)
    client = APIClient()
    client.force_authenticate(user=viewer)
    res = client.get(f"/api/v1/projects/{project.pk}/")
    assert res.status_code == 200, res.data
    return str(res.content.decode())


def test_a_program_refusal_gives_the_offender_the_named_text_and_the_rest_the_generic() -> None:
    a, b, t = _program("summary")
    _refuse_program(a)
    a.refresh_from_db()
    b.refresh_from_db()

    raw = (
        f"Start-to-Start/Start-to-Finish dependency from summary task {_label(t['phase'])} "
        "is not supported (ADR-0024); link to a specific leaf task instead."
    )
    assert a.schedule_failure_reason == raw
    assert b.schedule_failure_reason == GENERIC
    body = _viewer_body(b, "bystander_viewer")
    assert "Phase" not in body and str(t["phase"].pk) not in body
    assert GENERIC in body


def test_a_cross_project_cycle_is_never_shown_to_either_member() -> None:
    """The cycle names tasks of both projects, so neither member gets its text. Both
    hold part of the loop, so both are told to review their own cross-project links
    rather than to wait on another project; a member outside the loop is a bystander."""
    a, b, t = _program("cross-cycle")
    c = Project.objects.create(
        name="C", start_date=date(2026, 3, 2), calendar=a.calendar, program=a.program
    )
    _refuse_program(a)
    for project in (a, b):
        project.refresh_from_db()
        assert project.schedule_failed_at is not None
        assert project.schedule_failure_reason == LOOP
    c.refresh_from_db()
    assert c.schedule_failed_at is not None
    assert c.schedule_failure_reason == GENERIC
    for project, name in ((a, "a_viewer"), (b, "b_viewer")):
        body = _viewer_body(project, name)
        for task in t.values():
            assert str(task.pk) not in body
        assert "Go-live secret" not in body and "'Leaf'" not in body
