"""Lock order for retro writers against task soft-delete and sprint state changes (#4628).

The global order is: carryover target sprint row, then the project row (the sync
cursor draw), then ``RetroActionItem`` rows. A Task soft-delete takes the project
lock first and then updates items through ``reset_promoted_task_on_delete``; retro
save and carryover used to lock items first, so they could deadlock against it.
Activate, cancel and ``close_sprint`` lock a sprint and then draw a cursor, so
carryover must lock its target sprint before the project too.

Each race is forced, not hoped for: the holder thread takes its first locks and
refuses to take the rest until the contender is observably blocked in Postgres on a
lock. Under a wrong order the contender holds a lock the holder then needs, the
cycle closes, and Postgres aborts one side; every fix test has a negative control
that patches the old order back in and asserts exactly that deadlock.

Promote is not raced here: ``promote_retro_action_item`` calls
``lock_project_before_items`` before it locks the item, and the soft-delete also
locks the project and then items, so the two already share one order.

``_cancel_holder`` and ``_close_carry_holder`` model the lock sequence of the real
activate/cancel and ``close_sprint`` paths; they do not drive that code. A future
Task ``post_save`` receiver that UPDATEs the target Sprint row would reintroduce the
close deadlock while these tests stay green. The project soft-delete cascade locks the
project's sprints before it draws its cursor, so it runs in the same order (#4959).

One race does drive real code: the cancel action against a task write that holds the
project and then takes FOR KEY SHARE on the sprint, the deadlock the nightly fuzz hit
before the sprint-state lockers moved to FOR NO KEY UPDATE (#5257).
"""

from __future__ import annotations

import threading
import time
import uuid
from collections.abc import Callable
from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.core.exceptions import ValidationError
from django.db import OperationalError, connection, connections, transaction
from django.db.models import QuerySet
from django.db.transaction import TransactionManagementError
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects import retro_services
from trueppm_api.apps.projects.models import (
    Calendar,
    Project,
    RetroActionItem,
    Sprint,
    SprintRetro,
    SprintState,
    Task,
    _lock_project_sprints,
    cascade_project_children_restore,
    cascade_project_children_soft_delete,
)

User = get_user_model()

_TIMEOUT = 30.0

# Fixed sprint pks, source below target. The project cascade locks a project's sprints
# in pk order, and the carryover/cascade cycle (#4959) only closes when the cascade
# takes the source sprint before it blocks on the target: with random uuid4 pks a
# regression showed up in about half the runs.
SOURCE_SPRINT_PK = uuid.UUID("00000000-0000-4000-8000-000000000001")
TARGET_SPRINT_PK = uuid.UUID("00000000-0000-4000-8000-000000000002")


def _wait_until_blocked_on_lock(pid: int) -> bool:
    """Poll pg_stat_activity until backend ``pid`` waits on a heavyweight lock."""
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


def _hold_and_contend(
    holder: Callable[[Callable[[], None]], Any], contender: Callable[[], Any]
) -> dict[str, Any]:
    """Run ``holder`` and ``contender`` on two connections with a forced interleaving.

    ``holder`` takes its first locks and then calls ``gate()``, which does not return
    until the contender's backend is observably waiting on a Postgres lock. Only then
    does the holder take its remaining locks, so a lock-order cycle is closed every
    run rather than by luck.
    """
    contender_pid: list[int] = []
    contender_ready = threading.Event()
    holder_holds = threading.Event()
    results: dict[str, Any] = {}

    def gate() -> None:
        holder_holds.set()
        assert contender_ready.wait(_TIMEOUT)
        results["contender_blocked"] = _wait_until_blocked_on_lock(contender_pid[0])

    def run_holder() -> None:
        try:
            results["holder"] = holder(gate)
        except Exception as exc:
            results["holder"] = exc
        finally:
            connections.close_all()

    def run_contender() -> None:
        try:
            with connection.cursor() as cur:
                cur.execute("SELECT pg_backend_pid()")
                contender_pid.append(cur.fetchone()[0])
            # An explicit raise, not `assert`: this try catches Exception, so an assert here
            # would be swallowed into `results` by design (S5779).
            if not holder_holds.wait(_TIMEOUT):
                raise TimeoutError("holder never reached its lock gate")
            contender_ready.set()
            results["contender"] = contender()
        except Exception as exc:
            results["contender"] = exc
        finally:
            connections.close_all()

    threads = [threading.Thread(target=run_holder), threading.Thread(target=run_contender)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(_TIMEOUT * 2)
    return results


def _soft_delete_holder(task: Task) -> Callable[[Callable[[], None]], str]:
    """Soft-delete ``task``, pausing while it holds the project and task row locks."""

    def holder(gate: Callable[[], None]) -> str:
        original = retro_services.reset_promoted_task_on_delete

        def gated_reset(task_id: str) -> None:
            # Reached only after Task.save() drew its cursor, i.e. holding the project lock.
            gate()
            original(task_id)

        with (
            patch.object(retro_services, "reset_promoted_task_on_delete", gated_reset),
            transaction.atomic(),
        ):
            Task.objects.get(pk=task.pk).soft_delete()
        return "ok"

    return holder


def _retro_save(sprint: Sprint, item: RetroActionItem, user: Any) -> Callable[[], int]:
    def contender() -> int:
        client = APIClient()
        client.force_authenticate(user=user)
        resp = client.post(
            f"/api/v1/sprints/{sprint.pk}/retro/",
            {"notes": "n", "action_items": [{"id": str(item.pk), "text": "edited"}]},
            format="json",
        )
        return resp.status_code

    return contender


def _carryover(item: RetroActionItem, target: Sprint, user: Any) -> Callable[[], Task]:
    def contender() -> Task:
        return retro_services.pull_carryover_item_to_sprint(
            RetroActionItem.objects.get(pk=item.pk), Sprint.objects.get(pk=target.pk), user
        )

    return contender


def _deadlocked(
    results: dict[str, Any], caplog: pytest.LogCaptureFixture | None = None
) -> list[Exception]:
    """The exceptions showing Postgres broke a lock cycle, whichever side it picked.

    A real ``OperationalError`` naming a deadlock counts on either side. Pass
    ``caplog`` only for controls where the soft-delete thread can be the victim:
    the receiver wraps ``reset_promoted_task_on_delete`` in ``except Exception`` and
    swallows the ``DeadlockDetected``, so the delete surfaces it as a
    ``TransactionManagementError`` from the next receiver. That alone proves nothing
    (any swallowed error would do it), so it counts only when the swallowed
    exception that was logged is itself a deadlock.
    """
    swallowed_deadlock = caplog is not None and any(
        r.exc_info and "deadlock detected" in str(r.exc_info[1]) for r in caplog.records
    )
    found: list[Exception] = []
    for key in ("holder", "contender"):
        v = results.get(key)
        if (isinstance(v, OperationalError) and "deadlock" in str(v)) or (
            key == "holder" and isinstance(v, TransactionManagementError) and swallowed_deadlock
        ):
            found.append(v)
    # A contender that goes through the API no longer sees the OperationalError: the
    # exception handler turns a deadlock abort into a retryable 409 (#4911). Nothing
    # else in these scenarios can 409 the retro save, and the positive controls assert
    # 200, so a 409 here is the deadlock arriving as its wire answer.
    if results.get("contender") == 409:
        found.append(OperationalError("deadlock detected (surfaced as HTTP 409)"))
    return found


@pytest.fixture
def scenario(db: object) -> tuple[Project, Sprint, Task, RetroActionItem, Any]:
    """A completed sprint whose retro item was promoted to ``task``, plus a PLANNED sprint."""
    cal = Calendar.objects.create(name="Std")
    project = Project.objects.create(name="P", start_date=date(2026, 4, 1), calendar=cal)
    user = User.objects.create_user(username="m", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)
    sprint = Sprint.objects.create(
        pk=SOURCE_SPRINT_PK,
        project=project,
        name="S1",
        start_date=date(2026, 4, 1),
        finish_date=date(2026, 4, 14),
        state=SprintState.COMPLETED,
    )
    retro = SprintRetro.objects.create(sprint=sprint, notes="r")
    task = Task.objects.create(project=project, name="T", duration=1)
    item = RetroActionItem.objects.create(retro=retro, text="x", promoted_task_id=task.pk)
    Sprint.objects.create(
        pk=TARGET_SPRINT_PK,
        project=project,
        name="S2",
        start_date=date(2026, 4, 15),
        finish_date=date(2026, 4, 28),
        state=SprintState.PLANNED,
    )
    return project, sprint, task, item, user


def _planned(project: Project) -> Sprint:
    return Sprint.objects.get(project=project, state=SprintState.PLANNED)


@pytest.mark.django_db(transaction=True)
def test_retro_save_and_promoted_task_soft_delete_do_not_deadlock(
    scenario: tuple[Project, Sprint, Task, RetroActionItem, Any],
) -> None:
    _project, sprint, task, item, user = scenario
    results = _hold_and_contend(_soft_delete_holder(task), _retro_save(sprint, item, user))
    assert results["contender_blocked"] is True
    assert results["holder"] == "ok"
    assert results["contender"] == 200
    assert RetroActionItem.objects.get(pk=item.pk).promoted_task_id is None


@pytest.mark.django_db(transaction=True)
def test_negative_control_item_first_order_deadlocks(
    scenario: tuple[Project, Sprint, Task, RetroActionItem, Any],
    caplog: pytest.LogCaptureFixture,
) -> None:
    """With the project lock step removed (the old order) the same race deadlocks."""
    _project, sprint, task, item, user = scenario
    with patch.object(retro_services, "lock_project_before_items", lambda _pid: None):
        results = _hold_and_contend(_soft_delete_holder(task), _retro_save(sprint, item, user))
    assert _deadlocked(results, caplog), f"expected a Postgres deadlock, got {results}"


@pytest.mark.django_db(transaction=True)
def test_carryover_and_promoted_task_soft_delete_do_not_deadlock(
    scenario: tuple[Project, Sprint, Task, RetroActionItem, Any],
) -> None:
    project, _sprint, task, item, user = scenario
    target = _planned(project)
    results = _hold_and_contend(_soft_delete_holder(task), _carryover(item, target, user))
    assert results["contender_blocked"] is True
    assert results["holder"] == "ok"
    # The delete freed the item first, so the carryover promoted it afresh.
    moved = results["contender"]
    assert isinstance(moved, Task), results
    assert moved.pk != task.pk
    assert moved.sprint_id == target.pk


@pytest.mark.django_db(transaction=True)
def test_negative_control_carryover_item_first_order_deadlocks(
    scenario: tuple[Project, Sprint, Task, RetroActionItem, Any],
    caplog: pytest.LogCaptureFixture,
) -> None:
    project, _sprint, task, item, user = scenario
    target = _planned(project)
    with patch.object(retro_services, "lock_project_before_items", lambda _pid: None):
        results = _hold_and_contend(_soft_delete_holder(task), _carryover(item, target, user))
    assert _deadlocked(results, caplog), f"expected a Postgres deadlock, got {results}"


def _cancel_holder(target: Sprint) -> Callable[[Callable[[], None]], str]:
    """The cancel action's lock sequence: sprint row (FOR NO KEY UPDATE, #5257), then
    its save's cursor draw."""

    def holder(gate: Callable[[], None]) -> str:
        with transaction.atomic():
            sprint = Sprint.objects.select_for_update(no_key=True, of=("self",)).get(pk=target.pk)
            gate()
            sprint.state = SprintState.CANCELLED
            sprint.save(update_fields=["state"])
        return "ok"

    return holder


@pytest.mark.django_db(transaction=True)
def test_carryover_and_target_sprint_cancel_do_not_deadlock(
    scenario: tuple[Project, Sprint, Task, RetroActionItem, Any],
) -> None:
    """Cancel (and activate) lock a PLANNED sprint, then draw a project cursor."""
    project, _sprint, _task, item, user = scenario
    target = _planned(project)
    results = _hold_and_contend(_cancel_holder(target), _carryover(item, target, user))
    assert results["contender_blocked"] is True
    assert results["holder"] == "ok"
    assert isinstance(results["contender"], ValidationError), results


@pytest.mark.django_db(transaction=True)
def test_negative_control_carryover_project_before_sprint_deadlocks(
    scenario: tuple[Project, Sprint, Task, RetroActionItem, Any],
) -> None:
    """Project lock first, sprint second (the order of the first #4628 fix) deadlocks."""
    project, _sprint, _task, item, user = scenario
    target = _planned(project)

    def project_then_sprint(pk: Any) -> Sprint:
        retro_services.lock_project_before_items(project.pk)
        return Sprint.objects.select_for_update().get(pk=pk)

    with patch.object(retro_services, "_lock_carryover_target_sprint", project_then_sprint):
        results = _hold_and_contend(_cancel_holder(target), _carryover(item, target, user))
    assert _deadlocked(results), f"expected a Postgres deadlock, got {results}"


def _task_write_into_sprint_holder(
    task: Task, target: Sprint
) -> Callable[[Callable[[], None]], str]:
    """A task write: its cursor draw locks the project, then its sprint FK takes FOR KEY
    SHARE on ``target``. The first half of the ABBA pair the nightly fuzz hit (#5257)."""

    def holder(gate: Callable[[], None]) -> str:
        with transaction.atomic():
            row = Task.objects.get(pk=task.pk)
            row.save()
            gate()
            row.sprint_id = target.pk
            row.save()
        return "ok"

    return holder


@pytest.mark.django_db(transaction=True)
def test_real_cancel_does_not_deadlock_with_a_task_write_into_its_sprint(
    scenario: tuple[Project, Sprint, Task, RetroActionItem, Any],
) -> None:
    """Drives the real cancel action, not a model of it (#5257).

    The task write holds the project; cancel locks the sprint and blocks on the
    project at its cursor draw; the task write then takes FOR KEY SHARE on the
    sprint. Under the old FOR UPDATE that wait closed the cycle.
    """
    project = scenario[0]
    target = _planned(project)
    task = Task.objects.create(project=project, name="W", duration=1)
    owner = User.objects.create_user(username="lock5257-owner", password="pw")
    ProjectMembership.objects.create(project=project, user=owner, role=Role.OWNER)

    def cancel() -> int:
        client = APIClient()
        client.force_authenticate(user=owner)
        return client.post(f"/api/v1/sprints/{target.pk}/cancel/", {}, format="json").status_code

    results = _hold_and_contend(_task_write_into_sprint_holder(task, target), cancel)
    assert results["contender_blocked"] is True
    assert results["holder"] == "ok", results
    assert results["contender"] == 200, results


@pytest.mark.django_db(transaction=True)
def test_negative_control_for_update_cancel_deadlocks_with_a_task_write(
    scenario: tuple[Project, Sprint, Task, RetroActionItem, Any],
) -> None:
    project = scenario[0]
    target = _planned(project)
    task = Task.objects.create(project=project, name="W", duration=1)

    def old_cancel() -> str:
        with transaction.atomic():
            sprint = Sprint.objects.select_for_update().get(pk=target.pk)
            sprint.state = SprintState.CANCELLED
            sprint.save(update_fields=["state"])
        return "ok"

    results = _hold_and_contend(_task_write_into_sprint_holder(task, target), old_cancel)
    assert _deadlocked(results), f"expected a Postgres deadlock, got {results}"


def _close_carry_holder(
    active: Sprint, carried: Task, target: Sprint
) -> Callable[[Callable[[], None]], str]:
    """close_sprint's sequence: active sprint row (FOR NO KEY UPDATE, #5257), its
    save's cursor, then move a task into ``carry_over_to`` (whose foreign key takes
    FOR KEY SHARE on the target)."""

    def holder(gate: Callable[[], None]) -> str:
        with transaction.atomic():
            sprint = Sprint.objects.select_for_update(no_key=True, of=("self",)).get(pk=active.pk)
            sprint.save()
            gate()
            moved = Task.objects.get(pk=carried.pk)
            moved.sprint_id = target.pk
            moved.save()
        return "ok"

    return holder


@pytest.fixture
def closing(
    scenario: tuple[Project, Sprint, Task, RetroActionItem, Any],
) -> tuple[Sprint, Task]:
    project = scenario[0]
    active = Sprint.objects.create(
        project=project,
        name="S1b",
        start_date=date(2026, 4, 1),
        finish_date=date(2026, 4, 14),
        state=SprintState.ACTIVE,
    )
    carried = Task.objects.create(project=project, name="C", duration=1, sprint=active)
    return active, carried


@pytest.mark.django_db(transaction=True)
def test_carryover_and_close_carrying_into_same_sprint_do_not_deadlock(
    scenario: tuple[Project, Sprint, Task, RetroActionItem, Any],
    closing: tuple[Sprint, Task],
) -> None:
    """Why the target lock is FOR NO KEY UPDATE: close moves tasks into it under the
    project lock, and their FK key-share must not wait on the carryover."""
    project, _sprint, _task, item, user = scenario
    active, carried = closing
    target = _planned(project)
    results = _hold_and_contend(
        _close_carry_holder(active, carried, target), _carryover(item, target, user)
    )
    assert results["contender_blocked"] is True
    assert results["holder"] == "ok"
    assert isinstance(results["contender"], Task), results


@pytest.mark.django_db(transaction=True)
def test_negative_control_carryover_for_update_target_deadlocks_with_close(
    scenario: tuple[Project, Sprint, Task, RetroActionItem, Any],
    closing: tuple[Sprint, Task],
) -> None:
    project, _sprint, _task, item, user = scenario
    active, carried = closing
    target = _planned(project)
    with patch.object(
        retro_services,
        "_lock_carryover_target_sprint",
        lambda pk: Sprint.objects.select_for_update().get(pk=pk),
    ):
        results = _hold_and_contend(
            _close_carry_holder(active, carried, target), _carryover(item, target, user)
        )
    assert _deadlocked(results), f"expected a Postgres deadlock, got {results}"


def _carryover_gated_before_project(
    item: RetroActionItem, target: Sprint, user: Any
) -> Callable[[Callable[[], None]], Task]:
    """The real carryover, paused after it locked the target sprint and before the project."""

    def holder(gate: Callable[[], None]) -> Task:
        original = retro_services.lock_project_before_items

        def gated(project_id: Any) -> None:
            gate()
            original(project_id)

        with patch.object(retro_services, "lock_project_before_items", gated):
            return retro_services.pull_carryover_item_to_sprint(
                RetroActionItem.objects.get(pk=item.pk), Sprint.objects.get(pk=target.pk), user
            )

    return holder


def _cascade(project: Project) -> Callable[[], str]:
    def contender() -> str:
        cascade_project_children_soft_delete(project.pk)
        return "ok"

    return contender


@pytest.mark.django_db(transaction=True)
def test_project_cascade_and_carryover_do_not_deadlock(
    scenario: tuple[Project, Sprint, Task, RetroActionItem, Any],
) -> None:
    """#4959: the cascade waits for the carryover's sprint lock instead of taking the
    project row first, so the carryover commits and the cascade then tombstones it."""
    project, _sprint, _task, item, user = scenario
    target = _planned(project)
    results = _hold_and_contend(
        _carryover_gated_before_project(item, target, user), _cascade(project)
    )
    assert results["contender_blocked"] is True
    assert results["contender"] == "ok", results
    assert isinstance(results["holder"], Task), results
    assert Sprint.objects.filter(project=project, is_deleted=False).count() == 0


@pytest.mark.django_db(transaction=True)
def test_negative_control_carryover_bare_for_update_deadlocks_with_cascade(
    scenario: tuple[Project, Sprint, Task, RetroActionItem, Any],
) -> None:
    """A bare FOR UPDATE on the item also locks the joined source sprint, after the
    project; the cascade holds that sprint (lower pk) and waits on the target."""
    project, sprint, _task, item, user = scenario
    target = _planned(project)
    assert (sprint.pk, target.pk) == (SOURCE_SPRINT_PK, TARGET_SPRINT_PK)
    original = QuerySet.select_for_update

    def bare(self: QuerySet[Any], *args: Any, **kwargs: Any) -> QuerySet[Any]:
        if self.model is RetroActionItem:
            kwargs.pop("of", None)
        return original(self, *args, **kwargs)

    with patch.object(QuerySet, "select_for_update", bare):
        results = _hold_and_contend(
            _carryover_gated_before_project(item, target, user), _cascade(project)
        )
    assert _deadlocked(results), f"expected a Postgres deadlock, got {results}"


@pytest.mark.django_db(transaction=True)
def test_project_cascade_and_promote_do_not_deadlock(
    scenario: tuple[Project, Sprint, Task, RetroActionItem, Any],
) -> None:
    """Promote holds the project row; the cascade holds the source sprint and waits for it.

    Promote must not then ask for that sprint, which a bare lock on the item would do
    through its join.
    """
    project, sprint, _task, _item, user = scenario
    item = RetroActionItem.objects.create(retro=sprint.retro, text="fresh")
    original = retro_services.lock_project_before_items

    def holder(gate: Callable[[], None]) -> Task:
        def gated_lock(project_id: Any) -> None:
            original(project_id)
            gate()

        with patch.object(retro_services, "lock_project_before_items", gated_lock):
            return retro_services.promote_retro_action_item(item, user)

    results = _hold_and_contend(holder, _cascade(project))
    assert results["contender_blocked"] is True
    assert isinstance(results["holder"], Task), results
    assert results["contender"] == "ok", results


@pytest.mark.django_db(transaction=True)
def test_negative_control_cascade_project_before_sprint_deadlocks(
    scenario: tuple[Project, Sprint, Task, RetroActionItem, Any],
) -> None:
    """Without the sprint lock the cascade takes the project row first and cycles."""
    project, _sprint, _task, item, user = scenario
    target = _planned(project)
    with patch("trueppm_api.apps.projects.models._lock_project_sprints", lambda *a, **k: None):
        results = _hold_and_contend(
            _carryover_gated_before_project(item, target, user), _cascade(project)
        )
    assert _deadlocked(results), f"expected a Postgres deadlock, got {results}"


@pytest.mark.django_db(transaction=True)
def test_project_restore_and_carryover_into_a_tombstoned_sprint_do_not_deadlock(
    scenario: tuple[Project, Sprint, Task, RetroActionItem, Any],
) -> None:
    project, _sprint, _task, item, user = scenario
    target = _planned(project)
    cascade_project_children_soft_delete(project.pk)
    Project.objects.get(pk=project.pk).soft_delete()

    def restore() -> str:
        # The order ``ProjectViewSet.restore`` runs: sprints locked, then the project
        # row (``project.restore()`` draws its cursor), then the cascade. Calling the
        # cascade alone would not model that path.
        with transaction.atomic():
            _lock_project_sprints(project.pk, deleted=True)
            Project.objects.get(pk=project.pk).restore()
            cascade_project_children_restore(project.pk)
        return "ok"

    results = _hold_and_contend(_carryover_gated_before_project(item, target, user), restore)
    assert results["contender_blocked"] is True
    assert results["contender"] == "ok", results
    assert not _deadlocked(results)
