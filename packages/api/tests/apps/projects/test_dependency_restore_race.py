"""A restore racing a create of the same edge never surfaces a 500 (#5172).

``unique_dependency`` covers live rows only (#4901), and the revival's ``NOT EXISTS``
reads a snapshot, so a live twin committed after that read but before the UPDATE's
index write is refused by the index. The race is forced, not hoped for: the holder
inserts the live twin and keeps it uncommitted until the contender is observably
blocked in Postgres on the index entry, then commits. Each fix test has a negative
control that runs the pre-fix statement and asserts the ``IntegrityError``.
"""

from __future__ import annotations

import threading
import time
from collections.abc import Callable
from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.db import IntegrityError, connection, connections, transaction
from django.db.models import Exists, OuterRef
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    Calendar,
    Dependency,
    Project,
    Task,
    revive_dependency_tombstones,
)
from trueppm_api.apps.projects.serializers import DependencySerializer

User = get_user_model()
_TIMEOUT = 30.0


def _blocked(pid: int) -> bool:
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


def _race(a: Task, b: Task, contender: Callable[[], Any]) -> dict[str, Any]:
    """Holder inserts a live (a, b, FS) edge uncommitted; contender runs; holder commits
    only once the contender is blocked."""
    res: dict[str, Any] = {}
    holding, ready, pid = threading.Event(), threading.Event(), []

    def holder() -> None:
        try:
            with transaction.atomic():
                Dependency.objects.create(predecessor=a, successor=b, dep_type="FS")
                holding.set()
                if not ready.wait(_TIMEOUT):
                    raise TimeoutError("contender never became blocked")
                res["blocked"] = _blocked(pid[0])
            res["holder"] = "ok"
        except Exception as exc:
            res["holder"] = exc
        finally:
            connections.close_all()

    def run_contender() -> None:
        try:
            with connection.cursor() as cur:
                cur.execute("SELECT pg_backend_pid()")
                pid.append(cur.fetchone()[0])
            if not holding.wait(_TIMEOUT):
                raise TimeoutError("holder never inserted")
            ready.set()
            res["contender"] = contender()
        except Exception as exc:
            res["contender"] = exc
        finally:
            connections.close_all()

    threads = [threading.Thread(target=holder), threading.Thread(target=run_contender)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(_TIMEOUT * 2)
    return res


@pytest.fixture
def scenario(db: object) -> tuple[Task, Task, Dependency, Any]:
    user = User.objects.create_user(username="racer", password="pw")
    p = Project.objects.create(
        name="Race", start_date=date(2026, 4, 1), calendar=Calendar.objects.create(name="c")
    )
    ProjectMembership.objects.create(project=p, user=user, role=Role.OWNER)
    a = Task.objects.create(project=p, name="A", duration=1, wbs_path="1")
    b = Task.objects.create(project=p, name="B", duration=1, wbs_path="2")
    tomb = Dependency.objects.create(predecessor=a, successor=b, dep_type="FS")
    tomb.soft_delete()
    return a, b, tomb, user


def _revive(tomb: Dependency) -> Callable[[], str]:
    def contender() -> str:
        with transaction.atomic():
            revive_dependency_tombstones(Dependency.objects.filter(pk=tomb.pk), 1)
        return "ok"

    return contender


@pytest.mark.django_db(transaction=True)
def test_restore_skips_an_edge_created_concurrently(
    scenario: tuple[Task, Task, Dependency, Any],
) -> None:
    a, b, tomb, _user = scenario
    res = _race(a, b, _revive(tomb))
    assert res["blocked"] is True
    assert res["holder"] == "ok"
    assert res["contender"] == "ok", res
    assert Dependency.live.filter(predecessor=a, successor=b, dep_type="FS").count() == 1
    assert Dependency.objects.get(pk=tomb.pk).is_deleted is True


@pytest.mark.django_db(transaction=True)
def test_negative_control_single_statement_revive_hits_the_index(
    scenario: tuple[Task, Task, Dependency, Any],
) -> None:
    """The pre-fix statement (no retry) raises in the same race."""
    a, b, tomb, _user = scenario

    def old_revive() -> str:
        twin = Dependency.objects.filter(
            is_deleted=False,
            predecessor=OuterRef("predecessor"),
            successor=OuterRef("successor"),
            dep_type=OuterRef("dep_type"),
        )
        with transaction.atomic():
            Dependency.objects.filter(pk=tomb.pk, is_deleted=True).exclude(Exists(twin)).update(
                is_deleted=False, deleted_version=None
            )
        return "ok"

    res = _race(a, b, old_revive)
    assert isinstance(res["contender"], IntegrityError), res


@pytest.mark.django_db(transaction=True)
def test_create_losing_the_race_is_a_400(
    scenario: tuple[Task, Task, Dependency, Any],
) -> None:
    """The twin is committed and the serializer's duplicate check is blind to it.

    That is the state a request is in when the twin commits after validation. It is not
    forced through a second thread: the request locks the task rows early, so a real
    concurrent writer serializes behind it, and a test thread only deadlocks with it.
    The violation is still raised by Postgres's index, not simulated.
    """
    a, b, _tomb, user = scenario
    Dependency.objects.create(predecessor=a, successor=b, dep_type="FS")

    client = APIClient()
    client.force_authenticate(user=user)
    body = {"predecessor": str(a.pk), "successor": str(b.pk), "dep_type": "FS"}
    with patch.object(DependencySerializer, "_check_no_type_collision", lambda *a, **k: None):
        resp = client.post("/api/v1/dependencies/", body, format="json")
    assert resp.status_code == 400, resp.content
    assert "already links" in resp.json()["non_field_errors"][0]
    assert Dependency.live.filter(predecessor=a, successor=b, dep_type="FS").count() == 1


@pytest.mark.django_db(transaction=True)
def test_negative_control_bare_insert_hits_the_index(
    scenario: tuple[Task, Task, Dependency, Any],
) -> None:
    a, b, _tomb, _user = scenario
    res = _race(a, b, lambda: Dependency.objects.create(predecessor=a, successor=b, dep_type="FS"))
    assert isinstance(res["contender"], IntegrityError), res


@pytest.mark.django_db(transaction=True)
def test_structural_undo_restore_skips_an_edge_created_concurrently(
    scenario: tuple[Task, Task, Dependency, Any],
) -> None:
    """The undo's own restore loop (not ``revive_dependency_tombstones``) survives the race.

    The twin is committed and the loop's collision check is blinded, which is the state
    the loop is in when the twin commits after that check. A true two-thread race is not
    usable here: ``dep.restore()`` bumps the project row the holder's insert also
    touches, so the threads deadlock on ``projects_project`` instead of meeting at the
    index (observed). The violation is still raised by Postgres's partial unique index.
    Negative control: with the savepoint/``IntegrityError`` handling removed from
    ``_restore_dependencies`` this fails with the ``IntegrityError``.
    """
    from types import SimpleNamespace

    from trueppm_api.apps.projects.structural_operation_services import _restore_dependencies

    a, b, tomb, _user = scenario
    Dependency.objects.create(predecessor=a, successor=b, dep_type="FS")
    locked = SimpleNamespace(removed_dependency_ids=[tomb.pk], project_id=a.project_id)

    class _BlindCollisionManager:
        """Real manager, except the collision lookup (keyed on ``predecessor_id``)."""

        def __getattr__(self, name: str) -> Any:
            return getattr(Dependency.objects, name)

        def filter(self, *args: Any, **kwargs: Any) -> Any:
            if "predecessor_id" in kwargs:
                return Dependency.objects.none()
            return Dependency.objects.filter(*args, **kwargs)

    blind = SimpleNamespace(objects=_BlindCollisionManager())
    with transaction.atomic():
        restored, skipped = _restore_dependencies(locked, Task, blind)
    assert (len(restored), skipped) == (0, 1)
    assert Dependency.live.filter(predecessor=a, successor=b, dep_type="FS").count() == 1
    assert Dependency.objects.get(pk=tomb.pk).is_deleted is True
