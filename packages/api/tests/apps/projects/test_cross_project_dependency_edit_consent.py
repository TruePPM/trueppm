"""Editing an accepted cross-project dependency re-earns downstream consent (#5301).

Consent (ADR-0120 D2) is given to one edge on specific terms. A predecessor-side
Scheduler who changes ``lag`` or ``dep_type`` sends it back to pending; the
successor's archived state applies to the edit; and an update that takes the edge
off the old successor still recomputes and notifies that project.
"""

from __future__ import annotations

from collections.abc import Callable
from datetime import date
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import Calendar, Dependency, Program, Project, Task
from trueppm_api.apps.scheduling.models import ScheduleRequestReason
from trueppm_api.apps.scheduling.tasks import _run_program_schedule

# Far-future Monday: the data-date floor must not mask the unconstrained start.
START = date(2030, 3, 4)

CommitCapture = Callable[..., Any]


@pytest.fixture
def world(db: object) -> dict[str, Any]:
    """Program with A and B and an accepted A1 -> B1 edge.

    ``upstream`` is Scheduler on A with no role on B; ``both`` is Scheduler on both.
    """
    users = get_user_model().objects
    upstream = users.create_user(username="up5301", password="pw")
    both = users.create_user(username="both5301", password="pw")
    cal = Calendar.objects.create(name="Standard")
    program = Program.objects.create(name="GA Launch")
    a = Project.objects.create(name="A", start_date=START, calendar=cal, program=program)
    b = Project.objects.create(name="B", start_date=START, calendar=cal, program=program)
    ProjectMembership.objects.create(project=a, user=upstream, role=Role.SCHEDULER)
    for p in (a, b):
        ProjectMembership.objects.create(project=p, user=both, role=Role.SCHEDULER)
    a1 = Task.objects.create(project=a, name="A1", duration=5)
    a2 = Task.objects.create(project=a, name="A2", duration=1)
    b1 = Task.objects.create(project=b, name="B1", duration=2)
    edge = Dependency.objects.create(
        predecessor=a1,
        successor=b1,
        dep_type="FS",
        lag=0,
        pending_acceptance=False,
        accepted_by=both,
        accepted_at=timezone.now(),
    )
    return {
        "program": program,
        "upstream": upstream,
        "both": both,
        "a": a,
        "b": b,
        "a1": a1,
        "a2": a2,
        "b1": b1,
        "edge": edge,
        "url": f"/api/v1/dependencies/{edge.pk}/",
    }


def _client(user: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _recalcs(enqueue: Any) -> dict[str, Any]:
    return {str(c.args[0]): c.kwargs["reason"] for c in enqueue.call_args_list}


def _b1_start(world: dict[str, Any]) -> date:
    _run_program_schedule(str(world["program"].pk))
    world["b1"].refresh_from_db()
    return world["b1"].early_start


@pytest.mark.django_db
@pytest.mark.parametrize("change", [{"lag": 30}, {"dep_type": "SS"}])
def test_upstream_only_edit_of_terms_returns_edge_to_pending(
    world: dict[str, Any],
    django_capture_on_commit_callbacks: CommitCapture,
    change: dict[str, Any],
) -> None:
    with (
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"),
        patch("trueppm_api.apps.projects.views._enqueue_recalculate") as enqueue,
        django_capture_on_commit_callbacks(execute=True),
    ):
        r = _client(world["upstream"]).patch(world["url"], change, format="json")
    assert r.status_code == 200, r.data
    edge = Dependency.objects.get(pk=world["edge"].pk)
    assert edge.pending_acceptance is True
    assert edge.accepted_by is None
    assert edge.accepted_at is None
    for field, value in change.items():
        assert getattr(edge, field) == value
    # B stopped being constrained, so it must recompute.
    assert _recalcs(enqueue) == {
        str(p.pk): ScheduleRequestReason.CROSS_PROJECT_DEPENDENCY for p in (world["a"], world["b"])
    }


@pytest.mark.django_db
def test_new_lag_does_not_move_the_successor_without_consent(world: dict[str, Any]) -> None:
    Dependency.objects.filter(pk=world["edge"].pk).update(pending_acceptance=True)
    unconstrained = _b1_start(world)
    Dependency.objects.filter(pk=world["edge"].pk).update(pending_acceptance=False)

    # Positive control: while accepted, a lag on this edge does move B1.
    Dependency.objects.filter(pk=world["edge"].pk).update(lag=10)
    assert _b1_start(world) > unconstrained

    r = _client(world["upstream"]).patch(world["url"], {"lag": 30}, format="json")

    assert r.status_code == 200, r.data
    assert _b1_start(world) == unconstrained


@pytest.mark.django_db
def test_scheduler_on_both_sides_keeps_the_edge_accepted(world: dict[str, Any]) -> None:
    r = _client(world["both"]).patch(world["url"], {"lag": 3}, format="json")
    assert r.status_code == 200, r.data
    assert r.data["pending_acceptance"] is False
    assert str(r.data["accepted_by"]) == str(world["both"].pk)


@pytest.mark.django_db
def test_resending_the_stored_terms_keeps_acceptance(world: dict[str, Any]) -> None:
    body = {
        "predecessor": str(world["a1"].pk),
        "successor": str(world["b1"].pk),
        "dep_type": "FS",
        "lag": 0,
    }
    r = _client(world["upstream"]).put(world["url"], body, format="json")
    assert r.status_code == 200, r.data
    edge = Dependency.objects.get(pk=world["edge"].pk)
    assert edge.pending_acceptance is False
    assert edge.accepted_by == world["both"]


@pytest.mark.django_db
@pytest.mark.parametrize("who", ["upstream", "both"])
def test_archived_successor_refuses_the_edit(world: dict[str, Any], who: str) -> None:
    Project.objects.filter(pk=world["b"].pk).update(is_archived=True)
    client = _client(world[who])
    for change in ({"lag": 30}, {"successor": str(world["a2"].pk)}):
        r = client.patch(world["url"], change, format="json")
        assert r.status_code == 403, r.data
    edge = Dependency.objects.get(pk=world["edge"].pk)
    assert (edge.lag, edge.successor_id, edge.pending_acceptance) == (0, world["b1"].pk, False)


@pytest.mark.django_db
def test_repoint_inside_the_predecessor_project_updates_the_old_successor(
    world: dict[str, Any], django_capture_on_commit_callbacks: CommitCapture
) -> None:
    with (
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as broadcast,
        patch("trueppm_api.apps.projects.views._enqueue_recalculate") as enqueue,
        django_capture_on_commit_callbacks(execute=True),
    ):
        r = _client(world["upstream"]).patch(
            world["url"], {"successor": str(world["a2"].pk)}, format="json"
        )
    assert r.status_code == 200, r.data
    both_projects = {str(world["a"].pk), str(world["b"].pk)}
    assert set(_recalcs(enqueue)) == both_projects
    assert {
        str(c.args[0]) for c in broadcast.call_args_list if c.args[1] == "dependency_updated"
    } == both_projects


@pytest.mark.django_db
def test_repoint_of_the_predecessor_updates_the_old_predecessor(
    world: dict[str, Any], django_capture_on_commit_callbacks: CommitCapture
) -> None:
    b2 = Task.objects.create(project=world["b"], name="B2", duration=1)
    with (
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as broadcast,
        patch("trueppm_api.apps.projects.views._enqueue_recalculate") as enqueue,
        django_capture_on_commit_callbacks(execute=True),
    ):
        r = _client(world["both"]).patch(world["url"], {"predecessor": str(b2.pk)}, format="json")
    assert r.status_code == 200, r.data
    both_projects = sorted(str(world[k].pk) for k in ("a", "b"))
    assert sorted(str(c.args[0]) for c in enqueue.call_args_list) == both_projects
    notified = [c.args[0] for c in broadcast.call_args_list if c.args[1] == "dependency_updated"]
    assert sorted(map(str, notified)) == both_projects


@pytest.mark.django_db
def test_repoint_of_a_pending_edge_notifies_the_old_predecessor(
    world: dict[str, Any], django_capture_on_commit_callbacks: CommitCapture
) -> None:
    Dependency.objects.filter(pk=world["edge"].pk).update(
        pending_acceptance=True, accepted_by=None, accepted_at=None
    )
    c = Project.objects.create(
        name="C", start_date=START, calendar=world["a"].calendar, program=world["program"]
    )
    ProjectMembership.objects.create(project=c, user=world["upstream"], role=Role.SCHEDULER)
    # Read access to B without the right to accept there, so the edge stays pending.
    ProjectMembership.objects.create(project=world["b"], user=world["upstream"], role=Role.VIEWER)
    c1 = Task.objects.create(project=c, name="C1", duration=1)
    with (
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as broadcast,
        patch("trueppm_api.apps.projects.views._enqueue_recalculate") as enqueue,
        django_capture_on_commit_callbacks(execute=True),
    ):
        r = _client(world["upstream"]).patch(
            world["url"], {"predecessor": str(c1.pk)}, format="json"
        )
    assert r.status_code == 200, r.data
    assert r.data["pending_acceptance"] is True
    notified = [c_.args[0] for c_ in broadcast.call_args_list if c_.args[1] == "dependency_updated"]
    assert sorted(map(str, notified)) == sorted(str(p.pk) for p in (world["a"], world["b"], c))
    # The edge never constrained A, so A is told but not recalculated.
    assert set(_recalcs(enqueue)) == {str(c.pk)}


@pytest.mark.django_db
def test_editing_terms_does_not_accept_a_pending_edge(world: dict[str, Any]) -> None:
    Dependency.objects.filter(pk=world["edge"].pk).update(
        pending_acceptance=True, accepted_by=None, accepted_at=None
    )

    r = _client(world["both"]).patch(world["url"], {"lag": 3}, format="json")

    assert r.status_code == 200, r.data
    edge = Dependency.objects.get(pk=world["edge"].pk)
    assert edge.lag == 3
    assert edge.pending_acceptance is True
    assert edge.accepted_by is None
    assert edge.accepted_at is None


@pytest.mark.django_db
def test_upstream_only_delete_is_still_allowed_and_recalculates_both(
    world: dict[str, Any],
) -> None:
    with patch("trueppm_api.apps.projects.views._enqueue_recalculate") as enqueue:
        r = _client(world["upstream"]).delete(world["url"])
    assert r.status_code == 204
    assert set(_recalcs(enqueue)) == {str(world["a"].pk), str(world["b"].pk)}
