"""Baseline delete, rename and activate read their rows under the project lock (#5608).

Each test holds one request inside its transaction, starts the competing request on
a second connection, then lets the first one commit. Without the lock the second
request judges, and ``save()``s back, the values it read before that commit.
"""

from __future__ import annotations

import datetime
import threading
from collections.abc import Callable
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects import baselines, views
from trueppm_api.apps.projects.commit_moment import commit_project
from trueppm_api.apps.projects.models import Baseline, Calendar, Project, ProjectLifecycle

User = get_user_model()


@pytest.fixture
def owner(db: object) -> Any:
    return User.objects.create_user(username="bl-lock-owner", password="pw")


@pytest.fixture
def project(owner: Any) -> Project:
    project = Project.objects.create(
        name="Draft",
        start_date=datetime.date(2026, 1, 5),
        calendar=Calendar.objects.create(name="Standard"),
        lifecycle=ProjectLifecycle.DRAFT,
    )
    ProjectMembership.objects.create(project=project, user=owner, role=Role.OWNER)
    return project


def _client(user: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def _url(project: Project, baseline: Baseline, suffix: str = "") -> str:
    return f"/api/v1/projects/{project.pk}/baselines/{baseline.pk}/{suffix}"


def _race(target: Any, name: str, first: Callable[[], Any], second: Callable[[], Any]) -> list[Any]:
    """Run ``second`` while ``first`` is paused just after ``target.name``."""
    real = getattr(target, name)
    inside = threading.Event()
    release = threading.Event()
    results: list[Any] = [None, None]

    def _hold(*args: Any, **kwargs: Any) -> Any:
        value = real(*args, **kwargs)
        if threading.current_thread().name == "first":
            inside.set()
            assert release.wait(10)
        return value

    def _run(slot: int, call: Callable[[], Any]) -> None:
        try:
            results[slot] = call()
        except Exception as exc:  # surfaced to the assertions below
            results[slot] = exc
        finally:
            connection.close()

    with patch.object(target, name, _hold):
        one = threading.Thread(target=_run, args=(0, first), name="first")
        two = threading.Thread(target=_run, args=(1, second), name="second")
        one.start()
        assert inside.wait(10)
        two.start()
        two.join(1)  # blocked on the lock the first request still holds
        release.set()
        one.join(10)
        two.join(10)
    return results


@pytest.mark.django_db(transaction=True)
def test_delete_of_the_active_baseline_during_a_commit(owner: Any, project: Project) -> None:
    old = Baseline.objects.create(project=project, name="Draft cut", is_active=True)

    committed, deleted = _race(
        baselines,
        "snapshot_tasks",
        lambda: commit_project(project, user=owner),
        lambda: _client(owner).delete(_url(project, old)),
    )

    assert not isinstance(deleted, Exception), deleted
    assert deleted.status_code == 204
    old.refresh_from_db()
    assert (old.is_active, old.is_deleted) == (False, True)
    live = Baseline.objects.get(project=project, is_active=True, is_deleted=False)
    assert live.pk == committed.baseline.pk


@pytest.mark.django_db(transaction=True)
def test_delete_of_a_baseline_during_its_activation(owner: Any, project: Project) -> None:
    Baseline.objects.create(project=project, name="A", is_active=True)
    other = Baseline.objects.create(project=project, name="B")

    activated, deleted = _race(
        views,
        "BaselineSerializer",
        lambda: _client(owner).post(_url(project, other, "activate/")),
        lambda: _client(owner).delete(_url(project, other)),
    )

    assert activated.status_code == 200
    assert deleted.status_code == 204
    other.refresh_from_db()
    # The delete judged and saved the activated row, not the copy read before it.
    assert (other.is_active, other.is_deleted) == (True, True)


@pytest.mark.django_db(transaction=True)
def test_activation_of_a_baseline_during_its_delete(owner: Any, project: Project) -> None:
    live = Baseline.objects.create(project=project, name="A", is_active=True)
    other = Baseline.objects.create(project=project, name="B")

    deleted, activated = _race(
        Baseline,
        "soft_delete",
        lambda: _client(owner).delete(_url(project, other)),
        lambda: _client(owner).post(_url(project, other, "activate/")),
    )

    assert deleted.status_code == 204
    assert activated.status_code == 404
    live.refresh_from_db()
    other.refresh_from_db()
    assert (live.is_active, live.is_deleted) == (True, False)
    assert (other.is_active, other.is_deleted) == (False, True)


@pytest.mark.django_db(transaction=True)
def test_rename_of_a_baseline_during_its_activation(owner: Any, project: Project) -> None:
    Baseline.objects.create(project=project, name="A", is_active=True)
    other = Baseline.objects.create(project=project, name="B")

    activated, renamed = _race(
        views,
        "BaselineSerializer",
        lambda: _client(owner).post(_url(project, other, "activate/")),
        lambda: _client(owner).patch(_url(project, other), {"name": "B2"}, format="json"),
    )

    assert activated.status_code == 200
    assert renamed.status_code == 200
    other.refresh_from_db()
    assert (other.name, other.is_active) == ("B2", True)
