"""A shared-calendar write must not hold a lock on the projects that use it.

A calendar's ``sync_seq`` used to be drawn from every project sharing it, each draw
an ``UPDATE projects_project`` whose row lock lasts until commit. An editor adding
one holiday to a calendar shared by N projects therefore blocked every synced write
in all N for the rest of that request's transaction. The calendar now rides its own
cursor and touches no project row.

These run with ``transaction=True`` because the property is about two real
transactions contending: the calendar write is held open on the test's connection
while a task save runs on a second connection (its own thread) under a short
``lock_timeout``. A blocked save fails with a lock-timeout error instead of hanging.
"""

from __future__ import annotations

import threading
from datetime import date

import pytest
from django.db import OperationalError, connection, transaction

from trueppm_api.apps.projects.models import Calendar, CalendarException, Project, Task

pytestmark = pytest.mark.django_db(transaction=True)


def _save_task_elsewhere(task_pk: object) -> BaseException | None:
    """Save the task on a fresh connection with a short lock wait; return any error."""
    outcome: list[BaseException | None] = [None]

    def run() -> None:
        try:
            with transaction.atomic():
                with connection.cursor() as cur:
                    cur.execute("SET LOCAL lock_timeout = '500ms'")
                task = Task.objects.get(pk=task_pk)
                task.name = f"{task.name} (edited)"
                task.save()
        except BaseException as err:
            outcome[0] = err
        finally:
            connection.close()

    worker = threading.Thread(target=run)
    worker.start()
    worker.join(timeout=30)
    assert not worker.is_alive(), "the task save hung past the lock timeout"
    return outcome[0]


@pytest.fixture
def shared() -> tuple[Calendar, list[Project], Task]:
    calendar = Calendar.objects.create(name="Shared")
    projects = [
        Project.objects.create(name=f"P{i}", start_date=date(2026, 1, 1), calendar=calendar)
        for i in range(3)
    ]
    task = Task.objects.create(project=projects[1], name="T", duration=1)
    return calendar, projects, task


def test_open_calendar_exception_write_does_not_block_a_task_save(
    shared: tuple[Calendar, list[Project], Task],
) -> None:
    calendar, _, task = shared
    with transaction.atomic():
        # What CalendarExceptionViewSet.perform_create does inside the request:
        # insert the exception, then save the aggregate root so it re-syncs.
        CalendarException.objects.create(
            calendar=calendar,
            exc_start=date(2026, 12, 25),
            exc_end=date(2026, 12, 25),
            description="Holiday",
        )
        calendar.save()

        error = _save_task_elsewhere(task.pk)

    assert error is None, f"a task save in a co-owning project was blocked: {error!r}"


def test_the_probe_detects_a_held_project_lock(
    shared: tuple[Calendar, list[Project], Task],
) -> None:
    """Sensitivity control: the probe above fails when the project row IS locked.

    Holding the project row the way the old per-owner draw did makes the same
    task save time out, so a passing test above means no lock, not a blind probe.
    """
    _, projects, task = shared
    with transaction.atomic():
        Project.objects.select_for_update().get(pk=projects[1].pk)
        error = _save_task_elsewhere(task.pk)

    assert isinstance(error, OperationalError)
    assert "lock timeout" in str(error)
