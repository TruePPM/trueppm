"""The ``hidden_views`` fan-out racing a hard delete of one of the caller's projects (#5257).

``fan_out_hidden_views`` pins each project with ``FOR KEY SHARE`` before it inserts
``ProjectViewState`` rows. That only protects it if the hard delete locks the project
before Django's collector removes the project's children: otherwise the fan-out can
pin the project after the collector deleted the caller's view-state row and before
it deletes the project, and the two transactions deadlock (an existing row) or the
delete fails its deferred FK check at COMMIT (a new row).

The race is forced, not hoped for: the deleter pauses right after the collector
removed the view-state rows (a ``post_delete`` receiver, which fires before the
project row goes) until the fan-out is observably waiting on a Postgres lock. The
negative control removes the deleter's lock and asserts the deadlock.
"""

from __future__ import annotations

import threading
import time
from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.db import OperationalError, connection, connections
from django.db.models.signals import post_delete
from django.test.utils import CaptureQueriesContext

from trueppm_api.apps.access import services as access_services
from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.profiles import services as profile_services
from trueppm_api.apps.profiles.models import ProjectViewState
from trueppm_api.apps.projects.models import Calendar, Project

User = get_user_model()

_TIMEOUT = 30.0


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


def _race(project: Project, user: Any, gate_on: type[Any] = ProjectViewState) -> dict[str, Any]:
    """Hard-delete ``project`` while the fan-out for ``user`` contends, interleaved.

    The deleter pauses after its first ``gate_on`` row is deleted. ``ProjectViewState``
    is the window the race needs (after the collector removed the view-state rows,
    before the project row); with no view-state row to delete, the membership purge is
    the earliest point after the deleter's project lock.
    """
    contender_pid: list[int] = []
    contender_ready = threading.Event()
    holder_holds = threading.Event()
    gated = threading.Event()
    results: dict[str, Any] = {}

    def gate(sender: Any, **kwargs: Any) -> None:
        # Only the deleter's thread deletes these rows; pause it once.
        if gated.is_set():
            return
        gated.set()
        holder_holds.set()
        assert contender_ready.wait(_TIMEOUT)
        results["contender_blocked"] = _wait_until_blocked_on_lock(contender_pid[0])

    def run_holder() -> None:
        try:
            results["holder"] = access_services.hard_delete_projects([project.pk])
        except Exception as exc:
            results["holder"] = exc
        finally:
            holder_holds.set()
            connections.close_all()

    def run_contender() -> None:
        try:
            with connection.cursor() as cur:
                cur.execute("SELECT pg_backend_pid()")
                contender_pid.append(cur.fetchone()[0])
            if not holder_holds.wait(_TIMEOUT):
                raise TimeoutError("deleter never reached its gate")
            contender_ready.set()
            profile_services.fan_out_hidden_views(user, ["board"])
            results["contender"] = "ok"
        except Exception as exc:
            results["contender"] = exc
        finally:
            connections.close_all()

    post_delete.connect(gate, sender=gate_on, weak=False, dispatch_uid="race-5257")
    try:
        threads = [threading.Thread(target=run_holder), threading.Thread(target=run_contender)]
        for t in threads:
            t.start()
        for t in threads:
            t.join(_TIMEOUT * 2)
    finally:
        post_delete.disconnect(sender=gate_on, dispatch_uid="race-5257")
    return results


@pytest.fixture
def member_project(db: object) -> tuple[Project, Any]:
    project = Project.objects.create(
        name="P", start_date=date(2026, 4, 1), calendar=Calendar.objects.create(name="Std")
    )
    user = User.objects.create_user(username="m", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)
    return project, user


@pytest.mark.django_db(transaction=True)
@pytest.mark.parametrize("existing_row", [True, False], ids=["existing-row", "new-row"])
def test_fan_out_waits_for_a_hard_delete_and_skips_the_project(
    member_project: tuple[Project, Any], existing_row: bool
) -> None:
    project, user = member_project
    if existing_row:
        ProjectViewState.objects.create(user=user, project=project)

    results = _race(project, user, ProjectViewState if existing_row else ProjectMembership)

    assert results.get("contender_blocked") is True, results
    assert results["holder"] == 1, results
    assert results["contender"] == "ok", results
    assert not Project.objects.filter(pk=project.pk).exists()
    assert not ProjectViewState.objects.filter(project_id=project.pk).exists()


@pytest.mark.django_db(transaction=True)
def test_negative_control_delete_without_the_project_lock_deadlocks(
    member_project: tuple[Project, Any],
) -> None:
    """With the deleter's lock removed, the same interleaving closes a lock cycle."""
    project, user = member_project
    ProjectViewState.objects.create(user=user, project=project)

    with patch.object(access_services, "lock_projects_for_delete", lambda _qs: None):
        results = _race(project, user)

    deadlocks = [
        v
        for v in (results.get("holder"), results.get("contender"))
        if isinstance(v, OperationalError) and "deadlock" in str(v)
    ]
    assert deadlocks, f"expected a Postgres deadlock, got {results}"


@pytest.mark.django_db
def test_hard_delete_locks_the_projects_before_removing_any_row(
    member_project: tuple[Project, Any],
) -> None:
    project, _user = member_project
    with CaptureQueriesContext(connection) as ctx:
        access_services.hard_delete_projects([project.pk])
    sqls = [q["sql"] for q in ctx.captured_queries]
    lock = next(
        i for i, s in enumerate(sqls) if 'FROM "projects_project"' in s and "FOR UPDATE" in s
    )
    first_delete = next(i for i, s in enumerate(sqls) if s.startswith("DELETE"))
    assert lock < first_delete, sqls[: first_delete + 1]
    assert " ORDER BY " in sqls[lock]
