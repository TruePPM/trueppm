"""Bulk-written task history carries the ADR-1549 checkpoint stamp (#2499).

simple-history sends ``pre_create_historical_record`` only from its per-row path, so
the receiver that stamps ``history_sync_seq`` / ``history_server_version`` never saw
a row written by ``bulk_history_create``. ``SyncCheckpointHistoryManager`` stamps
those rows instead. Each test drives one of the four bulk writers (or the exact
simple-history call it makes) and then asks the conflict-base resolver for the
checkpoint a client holding the bulk write would send: the anchor must be the bulk
write's own version, not an older row, and never "ambiguous".
"""

from __future__ import annotations

from datetime import date
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from rest_framework.test import APIClient
from simple_history.utils import (
    bulk_create_with_history,
    get_history_manager_for_model,
)

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Project, Sprint, SprintState, Task
from trueppm_api.apps.projects.tasks import _clear_sprint_ranks
from trueppm_api.apps.sync.conflict import resolve_checkpoint_base
from trueppm_api.apps.sync.sequence import allocate_for_projects


@pytest.fixture
def owner(db: object) -> Any:
    return get_user_model().objects.create_user(username="bulk-hist-owner", password="pw")


@pytest.fixture
def project(owner: Any) -> Project:
    cal = Calendar.objects.create(name="Standard")
    p = Project.objects.create(name="P", start_date=date(2026, 4, 1), calendar=cal)
    ProjectMembership.objects.create(project=p, user=owner, role=Role.OWNER)
    return p


def _latest(task: Task) -> Any:
    row = task.history.order_by("-history_id").first()
    assert row is not None
    return row


def _assert_resolves_to_bulk_write(task: Task) -> None:
    """The bulk history row is stamped, and a later concurrent save does not make
    a client that pulled the bulk write ambiguous: its base is that write."""
    task.refresh_from_db()
    bulk_row = _latest(task)
    assert bulk_row.history_sync_seq == task.sync_seq
    assert bulk_row.history_server_version == task.server_version
    checkpoint, bulk_version = task.sync_seq, task.server_version

    task.notes = "someone else, concurrently"
    task.save()
    task.refresh_from_db()
    assert task.sync_seq > checkpoint

    assert resolve_checkpoint_base(task, checkpoint) == (bulk_version, False)


@pytest.mark.django_db
def test_seed_importer_shape_bulk_create_with_history_is_stamped(project: Project) -> None:
    """The seed importer's ``bulk_create_with_history``: a seeded task has no per-row
    history at all, so before the stamp it was ambiguous on every concurrent edit."""
    task = Task(
        project=project,
        name="Seeded",
        duration=1,
        wbs_path="7",
        server_version=1,
        sync_seq=allocate_for_projects([project.pk]),
    )
    bulk_create_with_history([task], Task)
    assert task.history.count() == 1
    _assert_resolves_to_bulk_write(task)


@pytest.mark.django_db
def test_sprint_close_clear_ranks_is_stamped(project: Project) -> None:
    """``_clear_sprint_ranks`` sets ``server_version`` to an ``F()`` expression, so the
    stamp must come from the row as written, not from the in-memory instance."""
    sprint = Sprint.objects.create(
        project=project,
        name="S",
        start_date=date(2026, 4, 1),
        finish_date=date(2026, 4, 14),
        state=SprintState.ACTIVE,
    )
    task = Task.objects.create(project=project, name="T", duration=1, sprint=sprint, sprint_rank=1)
    _clear_sprint_ranks(sprint)
    _assert_resolves_to_bulk_write(task)


@pytest.mark.django_db
def test_inbound_sync_shape_bulk_history_create_is_stamped(project: Project) -> None:
    """``inbound_sync`` updates with ``.update()``, refreshes, then calls
    ``bulk_history_create(update=True)`` directly — the exact call made here."""
    from django.db.models import F

    task = Task.objects.create(project=project, name="T", duration=1)
    Task.objects.filter(pk=task.pk).update(
        name="from jira",
        server_version=F("server_version") + 1,
        sync_seq=allocate_for_projects([project.pk]),
    )
    task.refresh_from_db()
    get_history_manager_for_model(Task).bulk_history_create(
        [task], update=True, default_change_reason="inbound sync: jira"
    )
    _assert_resolves_to_bulk_write(task)


@pytest.mark.django_db
def test_phase_reorder_is_stamped(project: Project, owner: Any) -> None:
    """``PATCH /projects/{pk}/phases/reorder/`` writes through ``bulk_update_with_history``."""
    a = Task.objects.create(project=project, name="A", duration=1, wbs_path="1")
    b = Task.objects.create(project=project, name="B", duration=1, wbs_path="2")
    a.refresh_from_db()
    b.refresh_from_db()
    client = APIClient()
    client.force_authenticate(owner)
    resp = client.patch(
        f"/api/v1/projects/{project.pk}/phases/reorder/",
        {
            "phases": [
                {"id": str(b.pk), "server_version": b.server_version},
                {"id": str(a.pk), "server_version": a.server_version},
            ]
        },
        format="json",
    )
    assert resp.status_code == 200, resp.content
    _assert_resolves_to_bulk_write(b)


@pytest.mark.django_db
def test_disabled_history_returns_nothing_and_does_not_raise(
    project: Project, settings: Any
) -> None:
    settings.SIMPLE_HISTORY_ENABLED = False
    task = Task.objects.create(project=project, name="T", duration=1)
    assert get_history_manager_for_model(Task).bulk_history_create([task]) is None
