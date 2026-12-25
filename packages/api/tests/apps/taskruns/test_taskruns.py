"""Tests for task run progress tracking."""

from __future__ import annotations

from datetime import date
from typing import Any
from unittest.mock import MagicMock, patch

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Project
from trueppm_api.apps.taskruns.models import TaskRun, TaskRunStatus

User = get_user_model()


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture
def user(db: object) -> object:
    return User.objects.create_user(username="tr_user", password="pw")


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Standard")


@pytest.fixture
def project(calendar: Calendar) -> Project:
    return Project.objects.create(name="TR Project", start_date=date(2026, 1, 1), calendar=calendar)


@pytest.fixture
def admin_client(user: object, project: Project) -> APIClient:
    ProjectMembership.objects.create(project=project, user=user, role=Role.ADMIN)
    c = APIClient()
    c.force_authenticate(user=user)
    return c


@pytest.fixture
def viewer_client(project: Project) -> APIClient:
    viewer = User.objects.create_user(username="tr_viewer", password="pw")
    ProjectMembership.objects.create(project=project, user=viewer, role=Role.VIEWER)
    c = APIClient()
    c.force_authenticate(user=viewer)
    return c


@pytest.fixture
def task_run(project: Project, user: object) -> TaskRun:
    return TaskRun.objects.create(
        task_name="scheduling.recalculate",
        celery_task_id="fake-celery-id",
        project=project,
        initiated_by=user,
    )


# ---------------------------------------------------------------------------
# Model tests
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_task_run_default_status(project: Project, user: object) -> None:
    run = TaskRun.objects.create(
        task_name="test.task",
        celery_task_id="abc",
        project=project,
        initiated_by=user,
    )
    assert run.status == TaskRunStatus.PENDING
    assert run.progress_pct is None
    assert run.result_summary is None


@pytest.mark.django_db
def test_task_run_str(task_run: TaskRun) -> None:
    assert "scheduling.recalculate" in str(task_run)
    assert "pending" in str(task_run)


# ---------------------------------------------------------------------------
# TaskRunTracker lifecycle tests
# ---------------------------------------------------------------------------


def _make_celery_task(name: str = "test.task") -> MagicMock:
    """Return a mock Celery task instance with a request.id."""
    mock_task = MagicMock()
    mock_task.name = name
    mock_task.request.id = "celery-task-id-123"
    return mock_task


@pytest.mark.django_db
def test_tracker_success_lifecycle(project: Project) -> None:
    """Tracker creates TaskRun, marks SUCCESS on clean exit."""
    from trueppm_api.apps.taskruns.tracker import TaskRunTracker

    mock_task = _make_celery_task()

    with (
        patch("trueppm_api.apps.taskruns.tracker.broadcast_board_event"),
        TaskRunTracker(
            mock_task,
            project_id=str(project.pk),
            task_name="test.success",
        ) as tracker,
    ):
        assert tracker.task_run_id is not None
        run = TaskRun.objects.get(pk=tracker.task_run_id)
        assert run.status == TaskRunStatus.RUNNING
        assert run.started_at is not None
        tracker.set_result({"items": 5})

    run.refresh_from_db()
    assert run.status == TaskRunStatus.SUCCESS
    assert run.result_summary == {"items": 5}
    assert run.completed_at is not None
    assert run.progress_pct == 100


@pytest.mark.django_db
def test_tracker_failure_lifecycle(project: Project) -> None:
    """Tracker marks FAILED and stores error_detail on exception."""
    from trueppm_api.apps.taskruns.tracker import TaskRunTracker

    mock_task = _make_celery_task()
    task_run_id: str | None = None

    with (
        patch("trueppm_api.apps.taskruns.tracker.broadcast_board_event"),
        pytest.raises(ValueError, match="something went wrong"),
        TaskRunTracker(
            mock_task,
            project_id=str(project.pk),
            task_name="test.failure",
        ) as tracker,
    ):
        task_run_id = tracker.task_run_id
        raise ValueError("something went wrong")

    assert task_run_id is not None
    run = TaskRun.objects.get(pk=task_run_id)
    assert run.status == TaskRunStatus.FAILED
    assert "something went wrong" in run.error_detail
    assert run.completed_at is not None


@pytest.mark.django_db
def test_tracker_cancellation(project: Project) -> None:
    """Tracker marks CANCELLED when TaskCancelled is raised and suppresses it."""
    from trueppm_api.apps.taskruns.tracker import TaskCancelled, TaskRunTracker

    mock_task = _make_celery_task()
    task_run_id: str | None = None

    # TaskCancelled should be suppressed (not re-raised).
    with (
        patch("trueppm_api.apps.taskruns.tracker.broadcast_board_event"),
        TaskRunTracker(
            mock_task,
            project_id=str(project.pk),
            task_name="test.cancel",
        ) as tracker,
    ):
        task_run_id = tracker.task_run_id
        raise TaskCancelled()

    assert task_run_id is not None
    run = TaskRun.objects.get(pk=task_run_id)
    assert run.status == TaskRunStatus.CANCELLED
    assert run.completed_at is not None


@pytest.mark.django_db
def test_tracker_progress_update(project: Project) -> None:
    """tracker.update() writes progress_pct and progress_msg to the DB."""
    from trueppm_api.apps.taskruns.tracker import TaskRunTracker

    mock_task = _make_celery_task()
    task_run_id: str | None = None

    # Disable debounce by making Redis unavailable.
    with (
        patch("trueppm_api.apps.taskruns.tracker.broadcast_board_event"),
        patch(
            "trueppm_api.apps.taskruns.tracker.TaskRunTracker._get_redis",
            return_value=None,
        ),
        TaskRunTracker(
            mock_task,
            project_id=str(project.pk),
            task_name="test.progress",
        ) as tracker,
    ):
        task_run_id = tracker.task_run_id
        tracker.update(42, "Processing items…")

    assert task_run_id is not None
    run = TaskRun.objects.get(pk=task_run_id)
    assert run.status == TaskRunStatus.SUCCESS
    # The success exit overwrites progress_pct to 100 but never touches progress_msg,
    # so the intermediate update()'s message survives. A no-op update() would leave
    # progress_msg at the "" default while status still reached SUCCESS on clean exit —
    # so assert the written message, not merely the terminal status.
    assert run.progress_msg == "Processing items…"
    assert run.progress_pct == 100


# transaction=True: tracker broadcasts are now deferred with transaction.on_commit
# (#1323). Without a wrapping atomic (the Celery production path), Django runs the
# callback immediately, so the patched broadcast is captured synchronously here —
# under the default rolled-back django_db transaction the callbacks would never fire.
@pytest.mark.django_db(transaction=True)
def test_tracker_broadcasts_started_and_completed(project: Project) -> None:
    """TaskRunTracker broadcasts task_run_started and task_run_completed events."""
    from trueppm_api.apps.taskruns.tracker import TaskRunTracker

    mock_task = _make_celery_task()
    broadcast_calls: list[dict] = []

    def capture(**kwargs: object) -> None:
        broadcast_calls.append(dict(kwargs))

    with (
        patch(
            "trueppm_api.apps.taskruns.tracker.broadcast_board_event",
            side_effect=capture,
        ),
        TaskRunTracker(
            mock_task,
            project_id=str(project.pk),
            task_name="test.broadcast",
        ),
    ):
        pass

    event_types = [c["event_type"] for c in broadcast_calls]
    assert "task_run_started" in event_types
    assert "task_run_completed" in event_types


@pytest.mark.django_db(transaction=True)
def test_tracker_completed_broadcast_omits_the_callers_result(project: Project) -> None:
    """A non-stored run's own forecast stays on the persisted summary, off the socket (#5181)."""
    from trueppm_api.apps.taskruns.tracker import TaskRunTracker

    mock_task = _make_celery_task()
    broadcast_calls: list[dict] = []

    def capture(**kwargs: object) -> None:
        broadcast_calls.append(dict(kwargs))

    summary = {
        "run_id": None,
        "n_simulations": 5,
        "stored_as_latest": False,
        "result": {"p80": "x"},
    }
    with (
        patch(
            "trueppm_api.apps.taskruns.tracker.broadcast_board_event",
            side_effect=capture,
        ),
        TaskRunTracker(
            mock_task,
            project_id=str(project.pk),
            task_name="test.broadcast",
        ) as tracker,
    ):
        tracker.set_result(summary)

    completed = next(c for c in broadcast_calls if c["event_type"] == "task_run_completed")
    assert "result" not in completed["payload"]["result_summary"]
    assert completed["payload"]["result_summary"]["n_simulations"] == 5
    persisted = TaskRun.objects.get(project=project, task_name="test.broadcast")
    assert persisted.result_summary["result"] == {"p80": "x"}


@pytest.mark.django_db(transaction=True)
def test_tracker_broadcasts_failed(project: Project) -> None:
    """TaskRunTracker broadcasts task_run_failed on exception."""
    from trueppm_api.apps.taskruns.tracker import TaskRunTracker

    mock_task = _make_celery_task()
    broadcast_calls: list[dict] = []

    def capture(**kwargs: object) -> None:
        broadcast_calls.append(dict(kwargs))

    with (
        patch(
            "trueppm_api.apps.taskruns.tracker.broadcast_board_event",
            side_effect=capture,
        ),
        pytest.raises(RuntimeError),
        TaskRunTracker(
            mock_task,
            project_id=str(project.pk),
            task_name="test.fail_broadcast",
        ),
    ):
        raise RuntimeError("boom")

    event_types = [c["event_type"] for c in broadcast_calls]
    assert "task_run_started" in event_types
    assert "task_run_failed" in event_types


def _terminal_payload(project: Project, event: str, body: object) -> dict:
    """Run a tracker around ``body`` and return the payload of the ``event`` broadcast."""
    from trueppm_api.apps.taskruns.tracker import TaskRunTracker

    calls: list[dict] = []
    with patch.object(
        TaskRunTracker,
        "_broadcast",
        lambda self, et, payload: calls.append({"e": et, "p": payload}),
    ):
        body(_make_celery_task(), str(project.pk))  # type: ignore[operator]
    return next(c["p"] for c in calls if c["e"] == event)


@pytest.mark.django_db(transaction=True)
def test_terminal_events_carry_task_name(project: Project) -> None:
    """completed, failed (TaskRunRefused) and cancelled all name the task (#2273)."""
    from trueppm_api.apps.taskruns.tracker import TaskCancelled, TaskRunRefused, TaskRunTracker

    def completed(task: object, pid: str) -> None:
        with TaskRunTracker(task, project_id=pid, task_name="test.named"):
            pass

    def failed(task: object, pid: str) -> None:
        with (
            pytest.raises(TaskRunRefused),
            TaskRunTracker(task, project_id=pid, task_name="test.named"),
        ):
            raise TaskRunRefused({"error": "nope", "status_code": 402})

    def cancelled(task: object, pid: str) -> None:
        with TaskRunTracker(task, project_id=pid, task_name="test.named"):
            raise TaskCancelled()

    for event, body in (
        ("task_run_completed", completed),
        ("task_run_failed", failed),
        ("task_run_cancelled", cancelled),
    ):
        assert _terminal_payload(project, event, body)["task_name"] == "test.named"


@pytest.mark.django_db
def test_tracker_debounce_skips_rapid_updates(project: Project) -> None:
    """tracker.update() is skipped when called more than once within 1 second."""
    from trueppm_api.apps.taskruns.tracker import TaskRunTracker

    mock_task = _make_celery_task()

    # Simulate Redis returning a recent timestamp (< 1s ago).
    mock_redis = MagicMock()
    mock_redis.exists.return_value = 0  # no cancel signal
    mock_redis.get.return_value = b"9999999999.0"  # far future — always debounced

    with (
        patch("trueppm_api.apps.taskruns.tracker.broadcast_board_event"),
        patch(
            "trueppm_api.apps.taskruns.tracker.TaskRunTracker._get_redis",
            return_value=mock_redis,
        ),
        TaskRunTracker(
            mock_task,
            project_id=str(project.pk),
            task_name="test.debounce",
        ) as tracker,
    ):
        task_run_id = tracker.task_run_id
        tracker.update(10, "first")
        tracker.update(20, "second")  # should be skipped by debounce

    assert mock_redis.get.called
    # Both updates are debounced (the mock returns a far-future timestamp on every
    # get, so now - last < 1.0 always holds), so neither progress write reaches the
    # DB — progress_msg stays the "" default. If the `< 1.0` comparison were inverted
    # (the #809 flood-disabling regression), both writes would land and progress_msg
    # would be "second". Asserting the write was skipped is what makes this test able
    # to fail; `mock_redis.get.called` alone is true either way.
    run = TaskRun.objects.get(pk=task_run_id)
    assert run.progress_msg == ""


@pytest.mark.django_db
def test_tracker_cancel_signal_raises(project: Project) -> None:
    """tracker.update() raises TaskCancelled when the Redis cancel key is set."""
    from trueppm_api.apps.taskruns.tracker import TaskRunTracker

    mock_task = _make_celery_task()

    mock_redis = MagicMock()
    # exists() returns 1 (truthy) — cancel key is set.
    mock_redis.exists.return_value = 1
    mock_redis.get.return_value = None  # no debounce timestamp

    task_run_id: str | None = None

    # TaskCancelled must propagate to __exit__ — do NOT catch it here.
    with (
        patch("trueppm_api.apps.taskruns.tracker.broadcast_board_event"),
        patch(
            "trueppm_api.apps.taskruns.tracker.TaskRunTracker._get_redis",
            return_value=mock_redis,
        ),
        TaskRunTracker(
            mock_task,
            project_id=str(project.pk),
            task_name="test.cancel_signal",
        ) as tracker,
    ):
        task_run_id = tracker.task_run_id
        tracker.update(10, "should raise")  # raises TaskCancelled → __exit__

    assert task_run_id is not None
    # The TaskCancelled was raised inside the with block; __exit__ sees it.
    run = TaskRun.objects.get(pk=task_run_id)
    assert run.status == TaskRunStatus.CANCELLED


# ---------------------------------------------------------------------------
# REST API tests
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_list_task_runs_viewer(
    viewer_client: APIClient, project: Project, task_run: TaskRun
) -> None:
    resp = viewer_client.get(f"/api/v1/projects/{project.pk}/task-runs/")
    assert resp.status_code == 200
    assert len(resp.data["results"]) == 1
    assert resp.data["results"][0]["id"] == str(task_run.pk)


@pytest.mark.django_db
def test_retrieve_task_run(admin_client: APIClient, project: Project, task_run: TaskRun) -> None:
    resp = admin_client.get(f"/api/v1/projects/{project.pk}/task-runs/{task_run.pk}/")
    assert resp.status_code == 200
    assert resp.data["task_name"] == "scheduling.recalculate"


@pytest.mark.django_db
def test_cancel_requires_admin(
    viewer_client: APIClient, project: Project, task_run: TaskRun
) -> None:
    task_run.status = TaskRunStatus.RUNNING
    task_run.save()
    resp = viewer_client.post(f"/api/v1/projects/{project.pk}/task-runs/{task_run.pk}/cancel/")
    assert resp.status_code == 403


@pytest.mark.django_db
def test_cancel_running_task_run(
    admin_client: APIClient, project: Project, task_run: TaskRun
) -> None:
    task_run.status = TaskRunStatus.RUNNING
    task_run.save()

    # The view imports the factory inside the function, so patch the factory
    # itself rather than a module attribute that does not exist at import time.
    with patch("trueppm_api.core.valkey.client") as mock_client:
        mock_redis_inst = MagicMock()
        mock_client.return_value = mock_redis_inst

        resp = admin_client.post(f"/api/v1/projects/{project.pk}/task-runs/{task_run.pk}/cancel/")
    assert resp.status_code == 202
    mock_redis_inst.set.assert_called_once()


@pytest.mark.django_db
def test_cancel_already_done_returns_409(
    admin_client: APIClient, project: Project, task_run: TaskRun
) -> None:
    task_run.status = TaskRunStatus.SUCCESS
    task_run.save()
    resp = admin_client.post(f"/api/v1/projects/{project.pk}/task-runs/{task_run.pk}/cancel/")
    assert resp.status_code == 409


@pytest.mark.django_db
def test_global_active_endpoint(admin_client: APIClient, project: Project, user: object) -> None:
    TaskRun.objects.create(
        task_name="scheduling.recalculate",
        celery_task_id="t1",
        project=project,
        initiated_by=user,
        status=TaskRunStatus.RUNNING,
    )
    TaskRun.objects.create(
        task_name="scheduling.recalculate",
        celery_task_id="t2",
        project=project,
        initiated_by=user,
        status=TaskRunStatus.SUCCESS,
    )
    resp = admin_client.get("/api/v1/task-runs/active/")
    assert resp.status_code == 200
    # Only the running one should appear. Paginated (#1317).
    rows = resp.data["results"]
    assert len(rows) == 1
    assert rows[0]["status"] == "running"


def test_global_active_endpoint_is_paginated(
    admin_client: APIClient, project: Project, user: object
) -> None:
    """200 in-flight runs return a single bounded page (#1317).

    The ``active`` action returned the full set across every project the user is
    a member of; with many long-running recalcs that was unbounded.
    """
    TaskRun.objects.bulk_create(
        [
            TaskRun(
                task_name="scheduling.recalculate",
                celery_task_id=f"run-{i:04d}",
                project=project,
                initiated_by=user,
                status=TaskRunStatus.RUNNING,
            )
            for i in range(200)
        ]
    )
    resp = admin_client.get("/api/v1/task-runs/active/")
    assert resp.status_code == 200
    assert len(resp.data["results"]) == 50  # PageNumberPagination default page_size
    assert resp.data["next"] is not None


# ---------------------------------------------------------------------------
# Auto-purge task test
# ---------------------------------------------------------------------------


@pytest.mark.django_db
def test_purge_task_run(project: Project, user: object) -> None:
    from django.utils import timezone

    from trueppm_api.apps.taskruns.tasks import purge_old_task_runs

    old_time = timezone.now() - timezone.timedelta(days=35)
    run = TaskRun.objects.create(
        task_name="old.task",
        celery_task_id="x",
        project=project,
        initiated_by=user,
        status=TaskRunStatus.SUCCESS,
    )
    TaskRun.objects.filter(pk=run.pk).update(completed_at=old_time)

    # Recent run should NOT be purged.
    recent = TaskRun.objects.create(
        task_name="recent.task",
        celery_task_id="y",
        project=project,
        initiated_by=user,
        status=TaskRunStatus.SUCCESS,
    )
    TaskRun.objects.filter(pk=recent.pk).update(
        completed_at=timezone.now() - timezone.timedelta(days=1)
    )

    result = purge_old_task_runs()
    assert result["deleted"] == 1
    assert not TaskRun.objects.filter(pk=run.pk).exists()
    assert TaskRun.objects.filter(pk=recent.pk).exists()


# ---------------------------------------------------------------------------
# Serializer exposure (#1726): no raw user PK, error_detail Admin+ only
# ---------------------------------------------------------------------------


@pytest.fixture
def failed_run(project: Project, user: object) -> TaskRun:
    return TaskRun.objects.create(
        task_name="scheduling.recalculate",
        celery_task_id="fake-celery-id-2",
        project=project,
        initiated_by=user,
        status=TaskRunStatus.FAILED,
        error_detail="Traceback: /srv/app/secret/path.py line 3",
    )


@pytest.mark.django_db
def test_viewer_sees_username_not_pk_and_no_error_detail(
    viewer_client: APIClient, project: Project, failed_run: TaskRun, user: object
) -> None:
    resp = viewer_client.get(f"/api/v1/projects/{project.pk}/task-runs/")
    assert resp.status_code == 200
    row = resp.data["results"][0]
    assert "initiated_by" not in row
    assert row["initiated_by_username"] == "tr_user"
    assert row["error_detail"] == ""


@pytest.mark.django_db
def test_viewer_retrieve_hides_error_detail(
    viewer_client: APIClient, project: Project, failed_run: TaskRun
) -> None:
    resp = viewer_client.get(f"/api/v1/projects/{project.pk}/task-runs/{failed_run.pk}/")
    assert resp.status_code == 200
    assert resp.data["error_detail"] == ""


@pytest.mark.django_db
def test_admin_sees_error_detail(
    admin_client: APIClient, project: Project, failed_run: TaskRun
) -> None:
    resp = admin_client.get(f"/api/v1/projects/{project.pk}/task-runs/")
    row = resp.data["results"][0]
    assert "secret/path.py" in row["error_detail"]
    assert row["initiated_by_username"] == "tr_user"
    assert "initiated_by" not in row


@pytest.mark.django_db
def test_global_viewset_redacts_per_project_role(
    viewer_client: APIClient, project: Project, failed_run: TaskRun
) -> None:
    """The cross-project endpoint resolves the role against each row's own project."""
    resp = viewer_client.get(f"/api/v1/task-runs/{failed_run.pk}/")
    assert resp.status_code == 200
    assert resp.data["error_detail"] == ""
    assert "initiated_by" not in resp.data


@pytest.mark.django_db
def test_scheduler_runs_viewer_error_detail_hidden(
    viewer_client: APIClient, project: Project, failed_run: TaskRun
) -> None:
    resp = viewer_client.get(f"/api/v1/projects/{project.pk}/scheduler-runs/")
    assert resp.status_code == 200
    assert resp.data["results"][0]["error_detail"] == ""


def _client_with_role(project: Project, role: int, name: str) -> APIClient:
    u = User.objects.create_user(username=name, password="pw")
    ProjectMembership.objects.create(project=project, user=u, role=role)
    c = APIClient()
    c.force_authenticate(user=u)
    return c


@pytest.mark.django_db
@pytest.mark.parametrize(
    ("role", "sees_detail"),
    [(Role.MEMBER, False), (Role.SCHEDULER, False), (Role.ADMIN, True), (Role.OWNER, True)],
)
def test_error_detail_cut_is_admin(
    project: Project, failed_run: TaskRun, role: int, sees_detail: bool
) -> None:
    client = _client_with_role(project, role, f"tr_role_{int(role)}")
    resp = client.get(f"/api/v1/projects/{project.pk}/task-runs/")
    assert resp.status_code == 200
    detail = resp.data["results"][0]["error_detail"]
    assert ("secret/path.py" in detail) is sees_detail
    if not sees_detail:
        assert detail == ""


@pytest.mark.django_db
def test_error_detail_fails_closed_without_request(failed_run: TaskRun) -> None:
    from trueppm_api.apps.taskruns.serializers import TaskRunSerializer

    data = TaskRunSerializer(failed_run, context={}).data
    assert data["error_detail"] == ""


@pytest.mark.django_db
def test_scheduler_runs_admin_sees_error_detail(
    admin_client: APIClient, project: Project, failed_run: TaskRun
) -> None:
    resp = admin_client.get(f"/api/v1/projects/{project.pk}/scheduler-runs/")
    assert resp.status_code == 200
    assert "secret/path.py" in resp.data["results"][0]["error_detail"]


@pytest.mark.django_db
def test_global_list_resolves_role_per_row(calendar: Calendar, user: object) -> None:
    """Admin on A, Viewer on B: A's row keeps error_detail, B's is redacted."""
    proj_a = Project.objects.create(name="A", start_date=date(2026, 1, 1), calendar=calendar)
    proj_b = Project.objects.create(name="B", start_date=date(2026, 1, 1), calendar=calendar)
    ProjectMembership.objects.create(project=proj_a, user=user, role=Role.ADMIN)
    ProjectMembership.objects.create(project=proj_b, user=user, role=Role.VIEWER)
    for proj, cid in ((proj_a, "ca"), (proj_b, "cb")):
        TaskRun.objects.create(
            task_name="scheduling.recalculate",
            celery_task_id=cid,
            project=proj,
            initiated_by=user,
            status=TaskRunStatus.FAILED,
            error_detail="boom-internal",
        )
    c = APIClient()
    c.force_authenticate(user=user)
    resp = c.get("/api/v1/task-runs/")
    assert resp.status_code == 200
    by_project = {str(r["project"]): r["error_detail"] for r in resp.data["results"]}
    assert by_project[str(proj_a.pk)] == "boom-internal"
    assert by_project[str(proj_b.pk)] == ""


@pytest.mark.django_db
def test_failed_broadcast_omits_exception_text(
    project: Project, django_capture_on_commit_callbacks: Any
) -> None:
    """#1726: task_run_failed fans out to Viewers, so it carries a generic message."""
    from trueppm_api.apps.taskruns.tracker import WS_FAILURE_MESSAGE, TaskRunTracker

    with (
        patch("trueppm_api.apps.taskruns.tracker.broadcast_board_event") as bcast,
        django_capture_on_commit_callbacks(execute=True),
        pytest.raises(ValueError),
        TaskRunTracker(_make_celery_task(), project_id=str(project.pk), task_name="test.failure"),
    ):
        raise ValueError("secret/path.py line 3")

    failed = [
        c.kwargs["payload"]
        for c in bcast.call_args_list
        if c.kwargs.get("event_type") == "task_run_failed"
    ]
    assert len(failed) == 1
    assert failed[0]["error_detail"] == WS_FAILURE_MESSAGE
    assert "secret/path.py" not in repr(failed[0])


@pytest.mark.django_db
def test_cancel_running_monte_carlo_returns_409(
    admin_client: APIClient, project: Project, user: object
) -> None:
    run = TaskRun.objects.create(
        task_name="scheduling.monte_carlo",
        celery_task_id="x",
        project=project,
        initiated_by=user,
        status=TaskRunStatus.RUNNING,
    )
    with patch("trueppm_api.core.valkey.client") as mock_client:
        resp = admin_client.post(f"/api/v1/projects/{project.pk}/task-runs/{run.pk}/cancel/")
    assert resp.status_code == 409
    assert "cannot be canceled" in resp.data["detail"]
    mock_client.assert_not_called()


@pytest.mark.django_db
def test_cancel_pending_monte_carlo_still_accepted(
    admin_client: APIClient, project: Project, user: object
) -> None:
    run = TaskRun.objects.create(
        task_name="scheduling.monte_carlo",
        celery_task_id="x",
        project=project,
        initiated_by=user,
        status=TaskRunStatus.PENDING,
    )
    with patch("trueppm_api.core.valkey.client"):
        resp = admin_client.post(f"/api/v1/projects/{project.pk}/task-runs/{run.pk}/cancel/")
    assert resp.status_code == 202


def _mc_run(project: Project, user: object) -> TaskRun:
    return TaskRun.objects.create(
        project=project,
        task_name="scheduling.monte_carlo",
        initiated_by=user,  # type: ignore[misc]
        status=TaskRunStatus.RUNNING,
    )


@pytest.mark.django_db
@pytest.mark.parametrize(
    ("audience", "named_roles"),
    [
        ("admin_owner", {Role.ADMIN, Role.OWNER}),
        ("scheduler_plus", {Role.SCHEDULER, Role.ADMIN, Role.OWNER}),
        ("none", set()),
    ],
)
def test_monte_carlo_runner_follows_the_attribution_audience(
    project: Project, audience: str, named_roles: set[int]
) -> None:
    Project.objects.filter(pk=project.pk).update(mc_history_attribution_audience=audience)
    runner = User.objects.create_user(username="runner", password="pw")
    run = _mc_run(project, runner)
    ProjectMembership.objects.create(project=project, user=runner, role=Role.SCHEDULER)
    urls = [
        f"/api/v1/projects/{project.pk}/task-runs/",
        f"/api/v1/projects/{project.pk}/task-runs/{run.pk}/",
        "/api/v1/task-runs/active/",
        f"/api/v1/task-runs/{run.pk}/",
    ]

    def names(user: object) -> set[str | None]:
        client = APIClient()
        client.force_authenticate(user=user)
        bodies = [client.get(url).json() for url in urls]
        return {
            (body["results"][0] if "results" in body else body)["initiated_by_username"]
            for body in bodies
        }

    for role in (Role.VIEWER, Role.MEMBER, Role.SCHEDULER, Role.ADMIN, Role.OWNER):
        reader = User.objects.create_user(username=f"reader-{role}", password="pw")
        ProjectMembership.objects.create(project=project, user=reader, role=role)
        assert names(reader) == ({"runner"} if role in named_roles else {None}), role
    # The person who started the run always sees their own name.
    assert names(runner) == {"runner"}
