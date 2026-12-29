"""``?include_sprint_state=true`` on GET /api/v1/projects/health-summary/."""

from __future__ import annotations

import datetime
import json
from typing import Any
from unittest import mock

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    Methodology,
    Program,
    Project,
    ProjectSignalPrivacyPolicy,
    ScopeChangeKind,
    ScopeChangeStatus,
    SignalAudience,
    Sprint,
    SprintScopeChange,
    SprintState,
    Task,
)
from trueppm_api.apps.projects.services import sprint_scope_change_payload
from trueppm_api.apps.projects.sprint_state import scope_change_effect, sprint_days_left

User = get_user_model()
pytestmark = pytest.mark.django_db

URL = "/api/v1/projects/health-summary/"
#: 03:00 UTC on 15 June: already the 15th in Auckland, still the 14th in New York.
NOW = datetime.datetime(2026, 6, 15, 3, 0, tzinfo=datetime.UTC)


@pytest.fixture(autouse=True)
def _frozen_now() -> Any:
    with mock.patch("django.utils.timezone.now", return_value=NOW):
        yield


@pytest.fixture
def user() -> Any:
    return User.objects.create_user(username="pm", password="pw")


@pytest.fixture
def client(user: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _project(name: str, user: Any | None, *, role: int = Role.ADMIN, **kwargs: Any) -> Project:
    kwargs.setdefault("methodology", Methodology.AGILE)
    kwargs.setdefault("timezone", "UTC")
    project = Project.objects.create(name=name, start_date=datetime.date(2026, 6, 1), **kwargs)
    if user is not None:
        ProjectMembership.objects.create(project=project, user=user, role=role)
    return project


def _sprint(project: Project, *, finish: str = "2026-06-18", **kwargs: Any) -> Sprint:
    kwargs.setdefault("name", "Sprint 7")
    kwargs.setdefault("state", SprintState.ACTIVE)
    return Sprint.objects.create(
        project=project,
        start_date=datetime.date(2026, 6, 1),
        finish_date=datetime.date.fromisoformat(finish),
        **kwargs,
    )


def _change(sprint: Sprint, kind: str, status: str) -> None:
    task = Task.objects.create(project=sprint.project, name="t", duration=1)
    SprintScopeChange.objects.create(
        sprint=sprint, task=task, subtask_name="t", kind=kind, status=status
    )


def _states(client: APIClient, **params: str) -> dict[str, Any]:
    resp = client.get(URL, {"include_sprint_state": "true", **params})
    assert resp.status_code == 200, resp.content
    return {row["name"]: row["sprint_state"] for row in resp.json()}


def _only(client: APIClient, name: str = "A") -> dict[str, Any]:
    sprints: list[dict[str, Any]] = _states(client)[name]["active_sprints"]
    assert len(sprints) == 1
    return sprints[0]


def test_the_facts_are_exactly_these(client: APIClient, user: Any) -> None:
    """An exact key set: velocity, points or completion added here must fail a test."""
    project = _project("A", user)
    sprint = _sprint(project, goal="Ship checkout", committed_points=21, capacity_points=30)
    assert _states(client)["A"] == {
        "iteration_label": "Sprint",
        "active_sprints": [
            {
                "id": str(sprint.pk),
                "name": "Sprint 7",
                "goal": "Ship checkout",
                "finish_date": "2026-06-18",
                "days_left": 3,
                "ended_not_closed": False,
                "added_after_start": 0,
                "pending_additions": 0,
            }
        ],
    }


def test_methodology_decides_whether_sprints_are_mentioned(client: APIClient, user: Any) -> None:
    """Waterfall is null even with an active sprint row; none running is an empty list."""
    for name, methodology in (
        ("Agile", Methodology.AGILE),
        ("Hybrid", Methodology.HYBRID),
        ("Waterfall", Methodology.WATERFALL),
    ):
        _sprint(_project(name, user, methodology=methodology))
    idle = _project("Idle", user, iteration_label="Cycle")
    _sprint(idle, state=SprintState.PLANNED)
    _sprint(idle, state=SprintState.COMPLETED, name="done")
    _sprint(idle, name="deleted", is_deleted=True)
    states = _states(client)
    assert states["Waterfall"] is None
    assert len(states["Agile"]["active_sprints"]) == len(states["Hybrid"]["active_sprints"]) == 1
    assert states["Idle"] == {"iteration_label": "Cycle", "active_sprints": []}


def test_an_overdue_sprint_ended_and_is_still_open(client: APIClient, user: Any) -> None:
    _sprint(_project("A", user), finish="2026-06-12")
    sprint = _only(client)
    assert (sprint["days_left"], sprint["ended_not_closed"]) == (None, True)
    assert sprint["finish_date"] == "2026-06-12"


@pytest.mark.parametrize(
    ("zone", "days_left"),
    [("America/New_York", 0), ("UTC", None), ("Pacific/Auckland", None)],
)
def test_days_left_reads_the_projects_own_clock(
    client: APIClient, user: Any, zone: str, days_left: int | None
) -> None:
    _sprint(_project("A", user, timezone=zone), finish="2026-06-14")
    assert _only(client)["days_left"] == days_left


def test_days_left_is_never_negative() -> None:
    day = datetime.date(2026, 6, 15)
    got = [sprint_days_left(day + datetime.timedelta(days=d), day) for d in (2, 0, -1)]
    assert got == [2, 0, None]


def test_only_accepted_additions_count_and_pending_is_apart(client: APIClient, user: Any) -> None:
    sprint = _sprint(_project("A", user))
    injection = ScopeChangeKind.INJECTION
    for kind, status in (
        (injection, ScopeChangeStatus.ACCEPTED),
        (injection, ScopeChangeStatus.ACCEPTED),
        (injection, ScopeChangeStatus.PENDING),
        (injection, ScopeChangeStatus.REJECTED),
        (injection, ScopeChangeStatus.REVERTED),
        (ScopeChangeKind.REMOVAL, ScopeChangeStatus.RECORDED),
        (ScopeChangeKind.REMOVAL, ScopeChangeStatus.REVERTED),
        (ScopeChangeKind.SLIP, ScopeChangeStatus.PENDING),
        (ScopeChangeKind.SLIP, ScopeChangeStatus.ACCEPTED),
    ):
        _change(sprint, kind, status)
    got = _only(client)
    assert (got["added_after_start"], got["pending_additions"]) == (2, 1)
    # The sprint's own audit read classifies the same rows by the same rule.
    summary = sprint_scope_change_payload(sprint)["summary"]
    assert summary["added_mid_sprint_count"] == 3


def test_scope_change_effect_covers_every_kind_and_status() -> None:
    got = {
        (kind, status): scope_change_effect(kind, status)
        for kind in ScopeChangeKind.values
        for status in ScopeChangeStatus.values
    }
    assert {k[1]: v for k, v in got.items() if k[0] == ScopeChangeKind.INJECTION} == {
        "pending": "pending",
        "accepted": "added",
        "rejected": "rejected",
        "recorded": "added",
        "reverted": None,
    }
    assert {v for k, v in got.items() if k[0] == ScopeChangeKind.SLIP} == {None}
    assert got[(ScopeChangeKind.REMOVAL, ScopeChangeStatus.RECORDED)] == "removed"
    assert got[(ScopeChangeKind.REMOVAL, ScopeChangeStatus.REVERTED)] is None


def test_two_active_sprints_are_both_listed(client: APIClient, user: Any) -> None:
    project = _project("A", user)
    _sprint(project, name="B side")
    _sprint(project, name="A side", finish="2026-06-10")
    names = [s["name"] for s in _states(client)["A"]["active_sprints"]]
    assert names == ["A side", "B side"]


def test_the_label_is_inherited_from_the_program(client: APIClient, user: Any) -> None:
    program = Program.objects.create(name="P", iteration_label="PI")
    _project("A", user, program=program)
    assert _states(client)["A"]["iteration_label"] == "PI"


def test_a_program_member_reads_nothing_of_a_project_they_are_not_on(
    client: APIClient, user: Any
) -> None:
    """The program roster shows such a project; its sprint goal must not follow."""
    program = Program.objects.create(name="P")
    ProgramMembership.objects.create(program=program, user=user, role=Role.OWNER)
    _sprint(_project("Theirs", None, program=program), goal="SECRET-GOAL")
    left = _project("Left", user, program=program)
    _sprint(left, goal="SECRET-GOAL")
    ProjectMembership.objects.filter(project=left).update(is_deleted=True)
    assert _states(client) == {}
    roster = client.get(f"/api/v1/programs/{program.pk}/projects/")
    assert roster.status_code == 200
    assert "SECRET-GOAL" not in json.dumps(roster.json())


@pytest.mark.parametrize("role", [Role.VIEWER, Role.ADMIN])
def test_reads_match_the_sprints_own_endpoints(client: APIClient, user: Any, role: int) -> None:
    """No ADR-0104 signal governs goal or scope change, so the strictest posture hides neither.

    The same reader gets both from the sprint list and its scope-changes read.
    """
    project = _project("A", user, role=role)
    sprint = _sprint(project, goal="Ship checkout")
    ProjectSignalPrivacyPolicy.objects.create(
        project=project,
        signal_visibility={
            key: {"audience": SignalAudience.TEAM, "ceiling": SignalAudience.TEAM}
            for key in ("velocity", "throughput_rollup", "pulse", "flow_metrics", "capacity")
        },
    )
    assert _only(client)["goal"] == "Ship checkout"
    listed = client.get(f"/api/v1/projects/{project.pk}/sprints/").json()["results"]
    assert listed[0]["goal"] == "Ship checkout"
    assert client.get(f"/api/v1/sprints/{sprint.pk}/scope-changes/").status_code == 200


def test_rows_stay_in_name_order(client: APIClient, user: Any) -> None:
    """Never ranked by sprint: the most overdue team is not moved to the top."""
    _sprint(_project("Alpha", user), finish="2026-06-30")
    _sprint(_project("Beta", user), finish="2026-06-02")
    assert list(_states(client)) == ["Alpha", "Beta"]


def test_sprint_state_is_absent_unless_asked_for(client: APIClient, user: Any) -> None:
    _sprint(_project("A", user))
    for params in ({}, {"include_sprint_state": "false"}):
        (row,) = client.get(URL, params).json()
        assert "sprint_state" not in row


def _queries(client: APIClient, params: dict[str, str]) -> int:
    with CaptureQueriesContext(
        connection,
    ) as captured:
        assert client.get(URL, params).status_code == 200
    return len(captured)


def test_query_count_does_not_grow_with_projects(client: APIClient, user: Any) -> None:
    program = Program.objects.create(name="P", iteration_label="PI")

    def add(n: int) -> None:
        sprint = _sprint(_project(f"P{n}", user, program=program, timezone=""))
        _change(sprint, ScopeChangeKind.INJECTION, ScopeChangeStatus.ACCEPTED)

    asked = {"include_sprint_state": "true"}
    add(0)
    client.get(URL, asked)  # settle one-off reads
    one = _queries(client, asked)
    base = _queries(client, {})
    for n in range(1, 6):
        add(n)
    assert _queries(client, asked) == one
    assert one - base <= 3
