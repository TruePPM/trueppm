"""Restamps never wait for a row lock while holding the project row, and stamp once.

A restamp gives a fresh sync cursor to a row its transaction did not write: the former
parent of a moved task, the sprint a task left. By then the transaction's own saves
hold the project row, while a concurrent ``save()`` of the restamped row holds that row
and waits for the project. Each race here is forced: the restamping request stops,
holding the project, until the other writer is observably blocked in Postgres.
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.db import OperationalError, connection, connections, transaction
from django.test.utils import CaptureQueriesContext
from psycopg.errors import DeadlockDetected
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects import services, views
from trueppm_api.apps.projects.models import (
    Project,
    Sprint,
    SprintState,
    Task,
    restamp_wbs_lineage,
)
from trueppm_api.apps.projects.services import restamp_for_sync_delta

User = get_user_model()

_TIMEOUT = 20.0


@pytest.fixture
def project(db: object) -> Project:
    return Project.objects.create(name="P", start_date=date(2026, 4, 1))


@pytest.fixture
def owner(project: Project) -> Any:
    user = User.objects.create_user(username="restamp_owner", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.OWNER)
    return user


@pytest.fixture
def client(owner: Any) -> APIClient:
    api = APIClient()
    api.force_authenticate(user=owner)
    return api


def _task(project: Project, path: str, **extra: Any) -> Task:
    return Task.objects.create(project=project, name=f"T{path}", duration=1, wbs_path=path, **extra)


def _sprint(project: Project, **extra: Any) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name="S1",
        start_date=date(2026, 4, 1),
        finish_date=date(2026, 4, 14),
        **{"state": SprintState.ACTIVE, **extra},
    )


def _head(project: Project) -> int:
    return int(Project.objects.values_list("last_sync_version", flat=True).get(pk=project.pk))


def _seq(row: Any) -> int:
    return int(type(row).objects.values_list("sync_seq", flat=True).get(pk=row.pk))


def _updated(client: APIClient, project: Project, since: int, key: str) -> dict[str, Any]:
    resp = client.get(f"/api/v1/projects/{project.pk}/sync/", {"since": str(since)})
    assert resp.status_code == 200, resp.content
    return {row["id"]: row for row in resp.data["changes"][key]["updated"]}


def _blocked_on_lock(pid: int) -> bool:
    """Wait until backend ``pid`` is waiting for a Postgres lock."""
    deadline = time.monotonic() + _TIMEOUT
    while time.monotonic() < deadline:
        with connection.cursor() as cur:
            cur.execute(
                "SELECT 1 FROM pg_stat_activity WHERE pid = %s AND wait_event_type = 'Lock'",
                [pid],
            )
            if cur.fetchone():
                return True
        time.sleep(0.02)
    return False


def _backend_pid() -> int:
    with connection.cursor() as cur:
        cur.execute("SELECT pg_backend_pid()")
        return int(cur.fetchone()[0])


class _Thread(threading.Thread):
    """Run ``work`` on its own connection and keep what it returned or raised."""

    def __init__(self, work: Callable[[], Any]) -> None:
        super().__init__(daemon=True)
        self.work = work
        self.pid = 0
        self.has_pid = threading.Event()
        self.result: Any = None

    def run(self) -> None:
        try:
            self.pid = _backend_pid()
            self.has_pid.set()
            self.result = self.work()
        except Exception as exc:
            self.result = exc
        finally:
            connections.close_all()


# --- Each write path that restamps: (request, the row it restamps but never wrote) ------

Case = tuple[Callable[[APIClient], Any], Any]


def _outdent(project: Project) -> Case:
    # The outermost ancestor: the outdent locks the task's own levels, not this one.
    outer = _task(project, "1")
    _task(project, "1.1")
    _task(project, "1.1.1")
    moved = _task(project, "1.1.1.1")
    return lambda c: c.post(f"/api/v1/projects/{project.pk}/tasks/{moved.pk}/outdent/"), outer


def _reparent(project: Project) -> Case:
    outer = _task(project, "1")
    _task(project, "1.1")
    moved = _task(project, "1.1.1")
    target = _task(project, "2")
    return (
        lambda c: c.post(
            f"/api/v1/projects/{project.pk}/tasks/{moved.pk}/reparent/",
            {"new_parent_id": str(target.pk)},
            format="json",
        ),
        outer,
    )


def _leave_sprint(project: Project) -> Case:
    sprint = _sprint(project)
    task = _task(project, "1", sprint=sprint)
    return lambda c: c.patch(f"/api/v1/tasks/{task.pk}/", {"sprint": None}, format="json"), sprint


def _retarget_sprint(project: Project) -> Case:
    old = _task(project, "1", is_milestone=True)
    new = _task(project, "2", is_milestone=True)
    sprint = _sprint(project, state=SprintState.PLANNED, target_milestone=old)
    return (
        lambda c: c.patch(
            f"/api/v1/sprints/{sprint.pk}/", {"target_milestone": str(new.pk)}, format="json"
        ),
        old,
    )


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("case", [_outdent, _reparent, _leave_sprint, _retarget_sprint])
def test_a_restamp_does_not_deadlock_with_a_concurrent_save_of_the_row(
    project: Project, client: APIClient, case: Callable[[Project], Case]
) -> None:
    request, contended = case(project)
    model = type(contended)
    since = _head(project)
    saver = _Thread(lambda: model.objects.get(pk=contended.pk).save())
    saver_blocked: list[bool] = []

    def gated(original: Callable[..., Any]) -> Callable[..., Any]:
        def call(*args: Any) -> Any:
            # The request's own saves hold the project row; let the other writer take
            # the contended row and queue behind us for the project.
            saver.start()
            assert saver.has_pid.wait(_TIMEOUT)
            saver_blocked.append(_blocked_on_lock(saver.pid))
            return original(*args)

        return call

    # ``_retarget_sprint`` and the restructures reach their helper by different names.
    with (
        patch.object(views, "restamp_wbs_lineage", gated(restamp_wbs_lineage)),
        patch.object(services, "restamp_for_sync_delta", gated(restamp_for_sync_delta)),
    ):
        response = request(client)
    saver.join(_TIMEOUT)

    assert saver_blocked == [True]
    assert response.status_code == 200, response.content
    assert saver.result is None, saver.result
    key = "sprints" if model is Sprint else "tasks"
    assert str(contended.pk) in _updated(client, project, since, key)


@pytest.mark.django_db(transaction=True)
def test_a_row_locked_by_a_transaction_that_never_stamps_it_is_stamped_after_commit(
    project: Project, client: APIClient
) -> None:
    """The lock holder writes nothing, so only the deferred stamp can re-serve the row.

    A client that pulls between the main commit and the deferred stamp holds the
    project's head as its cursor, and must still be sent the row afterwards.
    """
    request, contended = _outdent(project)
    main_pid = _backend_pid()
    locked = threading.Event()

    def hold() -> int:
        with transaction.atomic():
            Task.objects.select_for_update().get(pk=contended.pk)
            locked.set()
            if not _blocked_on_lock(main_pid):
                raise TimeoutError("the request never waited for the row")
            # The request waits here only once it has committed.
            return _head(project)

    holder = _Thread(hold)
    holder.start()
    assert locked.wait(_TIMEOUT)
    before = _head(project)
    response = request(client)
    holder.join(_TIMEOUT)

    assert response.status_code == 200, response.content
    pulled_at = holder.result
    assert isinstance(pulled_at, int), pulled_at
    assert pulled_at > before
    assert str(contended.pk) in _updated(client, project, pulled_at, "tasks")


# --- At most one stamp per row per transaction ------------------------------------------


@pytest.mark.django_db
def test_a_bulk_sprint_removal_stamps_the_sprint_once(project: Project, client: APIClient) -> None:
    sprint = _sprint(project)
    tasks = [_task(project, str(n), sprint=sprint) for n in range(1, 7)]
    since = _head(project)

    with CaptureQueriesContext(connection) as ctx:
        resp = client.post(
            f"/api/v1/projects/{project.pk}/tasks/bulk/",
            {
                "operations": [
                    {"op": "update", "id": str(t.pk), "data": {"sprint": None}} for t in tasks
                ]
            },
            format="json",
        )
    assert resp.status_code == 207, resp.content
    assert not Task.objects.filter(sprint=sprint).exists()

    stamps = [q["sql"] for q in ctx if q["sql"].startswith('UPDATE "projects_sprint"')]
    assert len(stamps) == 1, stamps
    assert str(sprint.pk) in _updated(client, project, since, "sprints")


@pytest.mark.django_db
def test_a_second_restamp_in_one_transaction_runs_no_query(project: Project) -> None:
    sprint = _sprint(project)
    with transaction.atomic():
        restamp_for_sync_delta(Sprint, [sprint.pk])
        first = _seq(sprint)
        # A sibling savepoint, as each row of a bulk request runs in its own.
        with CaptureQueriesContext(connection) as ctx, transaction.atomic():
            restamp_for_sync_delta(Sprint, [sprint.pk])
    assert [q["sql"] for q in ctx if "SAVEPOINT" not in q["sql"]] == []
    assert _seq(sprint) == first == _head(project)


@pytest.mark.django_db
def test_a_new_transaction_stamps_the_row_again(project: Project) -> None:
    sprint = _sprint(project)
    restamp_for_sync_delta(Sprint, [sprint.pk])
    first = _seq(sprint)
    restamp_for_sync_delta(Sprint, [sprint.pk])
    assert _seq(sprint) == _head(project) == first + 1


@pytest.mark.django_db
def test_a_stamp_rolled_back_with_its_savepoint_is_made_again(project: Project) -> None:
    """One row of a bulk request fails after its removal; the next row's must stamp."""
    sprint = _sprint(project)
    before = _seq(sprint)

    class Refused(Exception):
        pass

    with transaction.atomic():
        with pytest.raises(Refused), transaction.atomic():
            restamp_for_sync_delta(Sprint, [sprint.pk])
            raise Refused
        assert _seq(sprint) == before
        restamp_for_sync_delta(Sprint, [sprint.pk])
    assert _seq(sprint) == _head(project) > before


@pytest.mark.django_db
def test_one_stamp_covers_a_change_made_later_in_the_same_transaction(
    project: Project, client: APIClient
) -> None:
    parent = _task(project, "1")
    child = _task(project, "1.1")
    since = _head(project)
    with transaction.atomic():
        restamp_wbs_lineage([parent.pk])
        # Bypasses save(), so nothing but the earlier stamp can carry the parent.
        Task.objects.filter(pk=child.pk).update(percent_complete=80)
        restamp_wbs_lineage([parent.pk])
    assert _updated(client, project, since, "tasks")[str(parent.pk)]["percent_complete"] == 80


# --- The deferred stamp's own failure handling ------------------------------------------


@pytest.fixture
def deferred_stamp(project: Project) -> Iterator[tuple[Sprint, Callable[[], None]]]:
    from trueppm_api.apps.sync import sequence

    sprint = _sprint(project)
    pks = {str(sprint.pk)}
    yield sprint, sequence._Restamp(Sprint, None, pks, pks, sequence._RestampBudget())


def _deadlock() -> OperationalError:
    """The error Django raises for a lost deadlock: the SQLSTATE is on the cause."""
    try:
        raise OperationalError("deadlock detected") from DeadlockDetected("deadlock detected")
    except OperationalError as exc:
        return exc


@pytest.mark.django_db
def test_the_deferred_stamp_retries_a_lost_deadlock(
    project: Project, deferred_stamp: tuple[Sprint, Callable[[], None]]
) -> None:
    from trueppm_api.apps.sync import sequence

    sprint, run = deferred_stamp
    before = _seq(sprint)
    real = sequence.stamp_rows_with_sync_seq
    with patch.object(
        sequence, "stamp_rows_with_sync_seq", side_effect=[_deadlock(), None]
    ) as stamp:
        run()
    assert stamp.call_count == 2
    assert _seq(sprint) == before
    with patch.object(sequence, "stamp_rows_with_sync_seq", wraps=real):
        run()
    assert _seq(sprint) == _head(project) > before


@pytest.mark.django_db
def test_a_deferred_stamp_that_keeps_failing_is_logged_not_raised(
    deferred_stamp: tuple[Sprint, Callable[[], None]], caplog: pytest.LogCaptureFixture
) -> None:
    """The write has committed, so the request must not turn into an error."""
    from trueppm_api.apps.sync import sequence

    sprint, run = deferred_stamp
    with patch.object(sequence, "stamp_rows_with_sync_seq", side_effect=_deadlock()) as stamp:
        run()
    assert stamp.call_count == sequence._DEFERRED_RESTAMP_ATTEMPTS
    assert str(sprint.pk) in caplog.text


@pytest.mark.django_db
def test_the_deferred_stamp_does_not_retry_a_lost_connection(
    deferred_stamp: tuple[Sprint, Callable[[], None]], caplog: pytest.LogCaptureFixture
) -> None:
    from trueppm_api.apps.sync import sequence

    sprint, run = deferred_stamp
    lost = OperationalError("server closed the connection unexpectedly")
    with patch.object(sequence, "stamp_rows_with_sync_seq", side_effect=lost) as stamp:
        run()
    assert stamp.call_count == 1
    assert str(sprint.pk) in caplog.text


@pytest.mark.django_db(transaction=True)
def test_the_deferred_stamp_gives_up_on_a_lock_timeout_without_retrying(
    project: Project,
    deferred_stamp: tuple[Sprint, Callable[[], None]],
    caplog: pytest.LogCaptureFixture,
) -> None:
    """A real lock timeout: another connection keeps the row for the whole call."""
    from trueppm_api.apps.sync import sequence

    sprint, run = deferred_stamp
    before = _seq(sprint)
    locked, release = threading.Event(), threading.Event()

    def hold() -> None:
        with transaction.atomic():
            Sprint.objects.select_for_update().get(pk=sprint.pk)
            locked.set()
            release.wait(_TIMEOUT)

    holder = _Thread(hold)
    holder.start()
    assert locked.wait(_TIMEOUT)
    try:
        with (
            patch.object(sequence, "_DEFERRED_RESTAMP_BUDGET_MS", 200),
            CaptureQueriesContext(connection) as ctx,
        ):
            run()
    finally:
        release.set()
        holder.join(_TIMEOUT)

    waits = [q["sql"] for q in ctx if "FOR NO KEY UPDATE" in q["sql"]]
    assert len(waits) == 1, waits
    assert "LockNotAvailable" in caplog.text
    assert str(sprint.pk) in caplog.text
    assert _seq(sprint) == before
    # Transaction-local: the connection goes back to its own settings.
    with connection.cursor() as cur:
        cur.execute("SHOW lock_timeout")
        assert cur.fetchone()[0] == "0"
        cur.execute("SHOW statement_timeout")
        assert cur.fetchone()[0] == "0"


@pytest.mark.django_db
def test_a_failed_deferred_stamp_logs_a_capped_id_list(caplog: pytest.LogCaptureFixture) -> None:
    from trueppm_api.apps.sync import sequence

    pks = {f"pk-{n:04d}" for n in range(500)}
    with patch.object(sequence, "bound_transaction_waits", side_effect=RuntimeError("boom")):
        sequence._Restamp(Sprint, None, pks, pks, sequence._RestampBudget())()
    message = caplog.records[-1].getMessage()
    assert "500 Sprint rows" in message
    assert "pk-0019" in message
    assert "pk-0020" not in message


# --- One wait budget for the whole transaction --------------------------------------------


@contextmanager
def _held(*rows: Any) -> Iterator[None]:
    """Another connection keeps every row locked for the length of the block."""
    locked, release = threading.Event(), threading.Event()

    def hold() -> None:
        with transaction.atomic():
            for row in rows:
                type(row).objects.select_for_update().get(pk=row.pk)
            locked.set()
            release.wait(_TIMEOUT)

    holder = _Thread(hold)
    holder.start()
    assert locked.wait(_TIMEOUT)
    try:
        yield
    finally:
        release.set()
        holder.join(_TIMEOUT)


def _restamps() -> list[Any]:
    from trueppm_api.apps.sync import sequence

    return [func for _, func, *_ in connection.run_on_commit if isinstance(func, sequence._Restamp)]


@pytest.mark.django_db(transaction=True)
def test_the_deferred_stamps_of_one_transaction_share_one_wait(
    project: Project, caplog: pytest.LogCaptureFixture
) -> None:
    """A bulk write restamps once per task; N held rows must not cost N full waits."""
    from trueppm_api.apps.sync import sequence

    held: list[Any] = [_task(project, str(n)) for n in range(1, 6)]
    held.append(_sprint(project))
    free = _task(project, "9")
    before = _seq(free)

    with patch.object(sequence, "_DEFERRED_RESTAMP_BUDGET_MS", 500), _held(*held):
        with transaction.atomic():
            for row in held:
                # A savepoint per row, as each row of a bulk request runs in its own.
                with transaction.atomic():
                    restamp_for_sync_delta(type(row), [row.pk])
            # A row that was held when the call ran and is free when its turn comes.
            pks = {str(free.pk)}
            budget = _restamps()[0].budget
            transaction.on_commit(sequence._Restamp(Task, None, pks, pks, budget))
            assert len(_restamps()) == len(held) + 1
            committing = time.monotonic()
        waited = time.monotonic() - committing

    # Six full waits would take three seconds.
    assert 0.4 < waited < 1.5
    failures = [r.getMessage() for r in caplog.records if "deferred sync restamp" in r.message]
    assert len(failures) == len(held)
    for row in held:
        assert any(str(row.pk) in message for message in failures)
    # A spent budget costs the held rows only.
    assert _seq(free) > before


@pytest.mark.django_db(transaction=True)
def test_each_wait_and_retry_gets_only_what_the_earlier_ones_left(
    deferred_stamp: tuple[Sprint, Callable[[], None]],
) -> None:
    """``lock_timeout`` starts again for every lock, so it is lowered before each wait."""
    from trueppm_api.apps.sync import sequence

    _sprint_row, run = deferred_stamp
    bounds: list[dict[str, int]] = []
    real = sequence.bound_transaction_waits

    def record(**kwargs: int) -> None:
        bounds.append(kwargs)
        real(**kwargs)
        time.sleep(0.15)

    with (
        patch.object(sequence, "_DEFERRED_RESTAMP_BUDGET_MS", 250),
        patch.object(sequence, "bound_transaction_waits", record),
        patch.object(sequence, "stamp_rows_with_sync_seq", side_effect=[_deadlock(), None]),
    ):
        run()

    locks = [b["lock_ms"] for b in bounds]
    assert locks[0] > 200
    assert 1 < locks[1] <= 100
    assert locks[2:] == [1, 1]
    assert all(b["statement_ms"] == b["lock_ms"] + 1_000 for b in bounds)


@pytest.mark.django_db(transaction=True)
def test_a_rolled_back_savepoint_leaves_no_id_and_no_budget_behind(project: Project) -> None:
    undone, kept, other = (_task(project, str(n)) for n in range(1, 4))
    sprint = _sprint(project)
    rows = (undone, kept, other, sprint)
    before = {row.pk: _seq(row) for row in rows}

    class Refused(Exception):
        pass

    with transaction.atomic(), _held(*rows):
        with pytest.raises(Refused), transaction.atomic():
            restamp_for_sync_delta(Task, [undone.pk])
            gone = _restamps()[0].budget
            raise Refused
        assert _restamps() == []
        restamp_for_sync_delta(Task, [kept.pk])
        with pytest.raises(Refused), transaction.atomic():
            restamp_for_sync_delta(Task, [undone.pk])
            raise Refused
        restamp_for_sync_delta(Task, [other.pk])
        restamp_for_sync_delta(Sprint, [sprint.pk])
        survivors = _restamps()
        assert [r.deferred for r in survivors] == [
            {str(kept.pk)},
            {str(other.pk)},
            {str(sprint.pk)},
        ]
        assert len({id(r.budget) for r in survivors}) == 1
        assert survivors[0].budget is not gone
        # Every row is free again when the callbacks run; only the survivors are stamped.
    assert [row for row in rows if _seq(row) > before[row.pk]] == [kept, other, sprint]


@pytest.mark.django_db(transaction=True)
def test_the_next_transaction_on_the_connection_gets_a_fresh_budget(project: Project) -> None:
    sprint = _sprint(project)
    budgets = []
    for _ in range(2):
        with transaction.atomic():
            restamp_for_sync_delta(Sprint, [sprint.pk])
            budgets.append(_restamps()[0].budget)
    assert budgets[0] is not budgets[1]
