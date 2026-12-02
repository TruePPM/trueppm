"""Dates a recompute changes reach a client that resyncs through the delta pull.

The sync pull selects rows by ``sync_seq > since``. The CPM write-back persists with
``bulk_update``, which bypasses ``save()``, so before this was fixed a task whose only
change was cascaded dates, float or criticality kept its old ``sync_seq`` and a client
pulling after the recompute never received it. Live clients were covered by the
WebSocket delta; a reconnecting or offline client was not, and no client recomputes
CPM output itself.

On-commit callbacks do not run under a plain ``django_db`` test, so the recompute a
``save()`` enqueues never fires on its own: each test runs the pass explicitly, which is
exactly the "edit synced, recompute landed later" ordering a resyncing client sees.
"""

from __future__ import annotations

from datetime import date
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    Calendar,
    Dependency,
    Program,
    Project,
    Task,
    TaskStatus,
)
from trueppm_api.apps.scheduling import tasks as sched_tasks
from trueppm_api.apps.sync.sequence import stamp_rows_with_sync_seq

MONDAY = date(2026, 1, 5)
User = get_user_model()


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Standard")


def _project(calendar: Calendar, name: str, program: Program | None = None) -> Project:
    return Project.objects.create(
        name=name, start_date=MONDAY, status_date=MONDAY, calendar=calendar, program=program
    )


def _client_for(*projects: Project) -> APIClient:
    user = User.objects.create_user(username=f"u{Project.objects.count()}", password="pw")
    for project in projects:
        ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def _pull(client: APIClient, project: Project, since: int) -> dict[str, Any]:
    resp = client.get(f"/api/v1/projects/{project.pk}/sync/", {"since": str(since)})
    assert resp.status_code == 200
    return resp.data  # type: ignore[no-any-return]


def _updated(body: dict[str, Any]) -> dict[str, dict[str, Any]]:
    return {row["id"]: row for row in body["changes"]["tasks"]["updated"]}


def _chain(project: Project) -> tuple[Task, Task, Task]:
    """``c -> a -> b``: an edit to ``a`` moves ``b`` and leaves ``c`` exactly as it was.

    ``c`` is upstream and stays on the critical path, so neither its dates nor its zero
    float can move. An unlinked task would not do: its total float tracks the project
    finish, which the edit moves.
    """
    a = Task.objects.create(project=project, name="A", duration=2, wbs_path="1")
    b = Task.objects.create(project=project, name="B", duration=3, wbs_path="2")
    c = Task.objects.create(project=project, name="C", duration=4, wbs_path="3")
    Dependency.objects.create(predecessor=c, successor=a)
    Dependency.objects.create(predecessor=a, successor=b)
    return a, b, c


def _edit(task: Task, **fields: Any) -> None:
    """Save an edit the way a PATCH does: on the row as it is now, not a stale copy.

    A copy loaded before the recompute would write its pre-recompute CPM columns back.
    """
    task.refresh_from_db()
    for name, value in fields.items():
        setattr(task, name, value)
    task.save()


@pytest.mark.django_db
class TestSingleProjectRecompute:
    def test_cascaded_dates_are_returned_to_a_client_holding_the_old_cursor(
        self, calendar: Calendar
    ) -> None:
        project = _project(calendar, "Cascade")
        a, b, c = _chain(project)
        sched_tasks._run_schedule(str(project.pk), tracker=None)
        client = _client_for(project)
        b.refresh_from_db()
        assert b.early_start is not None
        old_start = b.early_start
        version_before = b.server_version

        # The edit syncs first; the recompute it enqueues lands after the client pulled.
        _edit(a, duration=6)
        cursor = _pull(client, project, 0)["timestamp"]
        sched_tasks._run_schedule(str(project.pk), tracker=None)

        body = _pull(client, project, cursor)
        rows = _updated(body)
        b.refresh_from_db()
        assert b.early_start != old_start, "premise: the recompute must move B"
        assert str(b.pk) in rows
        assert rows[str(b.pk)]["early_start"] == b.early_start.isoformat()
        # Untouched by the recompute, so not redelivered.
        assert str(c.pk) not in rows
        # The cursor moves, server_version does not: a version step with no history row
        # behind it would make the ADR-0217 merge refuse the user's next edit of B.
        assert b.server_version == version_before
        assert b.sync_seq <= body["timestamp"]

    def test_a_recompute_that_moves_nothing_draws_no_cursor_value(self, calendar: Calendar) -> None:
        project = _project(calendar, "Idle")
        _chain(project)
        sched_tasks._run_schedule(str(project.pk), tracker=None)
        project.refresh_from_db()
        head = project.last_sync_version

        sched_tasks._run_schedule(str(project.pk), tracker=None)

        project.refresh_from_db()
        assert project.last_sync_version == head

    def test_dates_cleared_from_a_groomed_card_are_returned(self, calendar: Calendar) -> None:
        project = _project(calendar, "Groom")
        _a, b, _c = _chain(project)
        sched_tasks._run_schedule(str(project.pk), tracker=None)
        client = _client_for(project)

        _edit(b, status=TaskStatus.BACKLOG)
        assert b.early_start is not None, "premise: the edit alone leaves the dates"
        cursor = _pull(client, project, 0)["timestamp"]
        sched_tasks._run_schedule(str(project.pk), tracker=None)

        rows = _updated(_pull(client, project, cursor))
        assert str(b.pk) in rows
        assert rows[str(b.pk)]["early_start"] is None

    def test_dates_cleared_when_every_committed_card_is_groomed_are_returned(
        self, calendar: Calendar
    ) -> None:
        """The recompute returns before its write-back when nothing is left to schedule,
        and clears the residue on that early path instead."""
        project = _project(calendar, "Emptied")
        chain = _chain(project)
        sched_tasks._run_schedule(str(project.pk), tracker=None)
        client = _client_for(project)

        for task in chain:
            _edit(task, status=TaskStatus.BACKLOG)
        cursor = _pull(client, project, 0)["timestamp"]
        sched_tasks._run_schedule(str(project.pk), tracker=None)

        rows = _updated(_pull(client, project, cursor))
        for task in chain:
            assert str(task.pk) in rows
            assert rows[str(task.pk)]["early_start"] is None

    def test_the_cursor_draw_comes_after_every_task_row_write(self, calendar: Calendar) -> None:
        """The draw locks the project row until commit, and ``save()`` takes the task row
        first and the project row second. A draw followed by another task-row write (the
        clear, the phase rollup) can deadlock with a concurrent edit, and holds every edit
        in the project for the rest of the write-back. Moved and cleared rows also share
        the one draw."""
        project = _project(calendar, "Order")
        a, _b, c = _chain(project)
        sched_tasks._run_schedule(str(project.pk), tracker=None)
        _edit(a, duration=6)
        _edit(c, status=TaskStatus.BACKLOG)
        a_seq_after_edit = a.sync_seq

        with CaptureQueriesContext(connection) as ctx:
            sched_tasks._run_schedule(str(project.pk), tracker=None)

        sqls = [q["sql"] for q in ctx.captured_queries]
        draws = [
            i
            for i, sql in enumerate(sqls)
            if sql.startswith('UPDATE "projects_project"') and "last_sync_version" in sql
        ]
        assert len(draws) == 1, "moved and cleared rows share one draw per project"
        task_writes_after = [
            sql
            for sql in sqls[draws[0] + 1 :]
            if sql.startswith(('UPDATE "projects_task"', 'INSERT INTO "projects_task"'))
            and not sql.startswith('UPDATE "projects_task" SET "sync_seq"')
        ]
        assert task_writes_after == []
        stamped = sum(1 for sql in sqls if sql.startswith('UPDATE "projects_task" SET "sync_seq"'))
        assert stamped == 1, "one row UPDATE for both the moved and the cleared rows"
        a.refresh_from_db()
        c.refresh_from_db()
        assert c.early_start is None, "premise: the recompute clears the groomed card"
        assert a.sync_seq > a_seq_after_edit, "premise: the recompute moves A"
        assert a.sync_seq == c.sync_seq


@pytest.mark.django_db
def test_program_pass_stamps_each_member_from_its_own_sequence(calendar: Calendar) -> None:
    program = Program.objects.create(name="Prog")
    first = _project(calendar, "First", program)
    second = _project(calendar, "Second", program)
    a1, b1, _ = _chain(first)
    a2, b2, c2 = _chain(second)
    sched_tasks._run_program_schedule(str(program.pk))
    client = _client_for(first, second)

    for a in (a1, a2):
        _edit(a, duration=7)
    # The program pass clears a groomed card itself (escalation makes it the sole
    # writer), so the clear's rows need a cursor value from this pass too.
    _edit(c2, status=TaskStatus.BACKLOG)
    cursors = {p.pk: _pull(client, p, 0)["timestamp"] for p in (first, second)}
    sched_tasks._run_program_schedule(str(program.pk))

    for project, b in ((first, b1), (second, b2)):
        body = _pull(client, project, cursors[project.pk])
        assert str(b.pk) in _updated(body)
        b.refresh_from_db()
        project.refresh_from_db()
        # Drawn from the row's own project: never above that project's checkpoint,
        # or the row would be redelivered on every pull.
        assert b.sync_seq <= project.last_sync_version

    groomed = _updated(_pull(client, second, cursors[second.pk]))
    assert str(c2.pk) in groomed
    assert groomed[str(c2.pk)]["early_start"] is None


@pytest.mark.django_db
def test_stamp_is_one_draw_per_project_and_one_update_per_batch(calendar: Calendar) -> None:
    """A large cascade must not become a per-row write storm."""
    project = _project(calendar, "Big")
    rows = [(Task.objects.create(project=project, name=f"T{i}").pk, project.pk) for i in range(7)]

    with CaptureQueriesContext(connection) as ctx:
        seqs = stamp_rows_with_sync_seq(Task, rows, batch_size=3)

    # One allocator UPDATE, then ceil(7 / 3) row UPDATEs.
    assert len(ctx.captured_queries) == 4
    seq = seqs[project.pk]
    assert set(Task.objects.filter(project=project).values_list("sync_seq", flat=True)) == {seq}
    project.refresh_from_db()
    assert project.last_sync_version == seq
