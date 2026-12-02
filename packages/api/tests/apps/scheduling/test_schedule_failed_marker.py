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
from rest_framework.test import APIClient
from trueppm_scheduler import SchedulerError

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Project
from trueppm_api.apps.scheduling import tasks as sched_tasks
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

    runs.side_effect = lambda pid, tracker=None, claimed_ids=(): (
        retire_schedule_requests(claimed_ids) or False
    )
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
