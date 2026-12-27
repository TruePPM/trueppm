"""The Schedule bootstrap projection, ``GET /api/v1/schedule-tasks/`` (#3382).

The projection is only worth having if it draws the same schedule the full list
draws. So the core assertion here is parity: every key a slim row carries holds the
value the full ``GET /api/v1/tasks/`` row holds for the same task — including the
hierarchy and rolled-up percent the list computes with per-row SQL and the
bootstrap derives in one pass. The rest pins the contract: the exact field set,
list-equivalent access, the size ceiling, and a query count that does not grow
with the project.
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
from trueppm_api.apps.projects import views as project_views
from trueppm_api.apps.projects.models import Calendar, Project, Task

URL = "/api/v1/schedule-tasks/"
LIST_URL = "/api/v1/tasks/"

EXPECTED_FIELDS = {
    "id",
    "short_id",
    "short_id_display",
    "name",
    "wbs_path",
    "status",
    "status_source",
    "board_lane",
    "structure_role",
    "own_status",
    "own_estimate",
    "auto_container",
    "is_milestone",
    "milestone_at_day_end",
    "is_subtask",
    "is_summary",
    "is_phase",
    "parent_id",
    "recurrence_template_id",
    "duration",
    "duration_is_placeholder",
    "remaining_duration",
    "percent_complete",
    "planned_start",
    "deadline",
    "early_start",
    "early_finish",
    "scheduled_start",
    "late_finish",
    "total_float",
    "free_float",
    "is_critical",
    "actual_start",
    "actual_finish",
    "optimistic_duration",
    "most_likely_duration",
    "pessimistic_duration",
    "estimate_status",
    "sprint",
    "story_points",
    "remaining_points",
    "type",
    "governance_class",
    "delivery_mode",
    "executor_kind",
    "agent_state",
    "server_version",
    "effective_start_floor",
    "assignments",
    "labels",
}


@pytest.fixture
def owner(db: object) -> Any:
    return get_user_model().objects.create_user(username="sb-owner", password="pw")


@pytest.fixture
def project(db: object, owner: Any) -> Project:
    calendar = Calendar.objects.create(name="Default")
    project = Project.objects.create(
        name="Bootstrap", start_date=date(2026, 1, 5), calendar=calendar
    )
    ProjectMembership.objects.create(project=project, user=owner, role=Role.OWNER)
    return project


def _client(user: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def _tree(project: Project) -> dict[str, Task]:
    """A phase with two leaves, a leaf with a drawer subtask, a milestone, a root leaf."""
    made = {}
    specs: list[tuple[str, str, dict[str, Any]]] = [
        ("phase", "1", {}),
        ("a", "1.1", {"duration": 4, "percent_complete": 50.0}),
        ("b", "1.2", {"duration": 2, "percent_complete": 100.0}),
        ("b_sub", "1.2.1", {"duration": 1, "is_subtask": True, "percent_complete": 20.0}),
        ("ms", "2", {"duration": 0, "is_milestone": True}),
        ("leaf", "3", {"duration": 3, "early_start": date(2026, 1, 5)}),
    ]
    for key, wbs, extra in specs:
        made[key] = Task.objects.create(project=project, name=key, wbs_path=wbs, **extra)
    return made


def _full_rows(client: APIClient, project: Project) -> dict[str, dict[str, Any]]:
    resp = client.get(LIST_URL, {"project": str(project.pk), "page_size": "500"})
    assert resp.status_code == 200, resp.data
    return {row["id"]: row for row in resp.data["results"]}


def test_every_slim_value_matches_the_full_list_row(owner: Any, project: Project) -> None:
    _tree(project)
    client = _client(owner)
    resp = client.get(URL, {"project": str(project.pk)})
    assert resp.status_code == 200, resp.data
    full = _full_rows(client, project)
    assert resp.data["count"] == len(full) == len(resp.data["results"])
    for row in resp.data["results"]:
        reference = full[row["id"]]
        for key, value in row.items():
            assert reference[key] == value, f"{row['name']}.{key}: {value!r} != {reference[key]!r}"


def test_hierarchy_is_derived_the_way_the_list_annotates_it(owner: Any, project: Project) -> None:
    tasks = _tree(project)
    rows = {
        r["name"]: r for r in _client(owner).get(URL, {"project": str(project.pk)}).data["results"]
    }
    assert rows["phase"]["is_summary"] and rows["phase"]["is_phase"]
    # A leaf whose only child is a drawer subtask is a summary but not a phase (ADR-0293).
    assert rows["b"]["is_summary"] and not rows["b"]["is_phase"]
    assert rows["a"]["parent_id"] == str(tasks["phase"].pk)
    assert rows["b_sub"]["parent_id"] == str(tasks["b"].pk)
    assert rows["phase"]["parent_id"] is None
    assert not rows["leaf"]["is_summary"]


def test_field_set_is_exactly_the_projection(owner: Any, project: Project) -> None:
    _tree(project)
    rows = _client(owner).get(URL, {"project": str(project.pk)}).data["results"]
    for row in rows:
        assert set(row) == EXPECTED_FIELDS


def test_rows_come_in_the_list_order(owner: Any, project: Project) -> None:
    for wbs in ["10", "2", "1", "1.10", "1.2"]:
        Task.objects.create(project=project, name=f"t{wbs}", wbs_path=wbs)
    client = _client(owner)
    slim = [r["id"] for r in client.get(URL, {"project": str(project.pk)}).data["results"]]
    full = client.get(LIST_URL, {"project": str(project.pk), "page_size": "500"}).data["results"]
    assert slim == [r["id"] for r in full]


@pytest.mark.parametrize("role", [Role.VIEWER, Role.MEMBER])
def test_any_member_reads_it(project: Project, role: int) -> None:
    _tree(project)
    user = get_user_model().objects.create_user(username=f"sb-{role}", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=role)
    resp = _client(user).get(URL, {"project": str(project.pk)})
    assert resp.status_code == 200
    assert resp.data["count"] == 6


def test_non_member_gets_404_not_an_empty_schedule(project: Project) -> None:
    _tree(project)
    outsider = get_user_model().objects.create_user(username="sb-outsider", password="pw")
    assert _client(outsider).get(URL, {"project": str(project.pk)}).status_code == 404


def test_soft_deleted_membership_grants_nothing(project: Project) -> None:
    user = get_user_model().objects.create_user(username="sb-gone", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER, is_deleted=True)
    assert _client(user).get(URL, {"project": str(project.pk)}).status_code == 404


def test_anonymous_is_refused(project: Project) -> None:
    assert APIClient().get(URL, {"project": str(project.pk)}).status_code in (401, 403)


@pytest.mark.parametrize("params", [{}, {"project": "not-a-uuid"}])
def test_project_param_is_required(owner: Any, project: Project, params: dict[str, str]) -> None:
    resp = _client(owner).get(URL, params)
    assert resp.status_code == 400
    assert resp.data["code"] == "invalid_project"


def test_deleted_tasks_are_not_served(owner: Any, project: Project) -> None:
    tasks = _tree(project)
    Task.objects.filter(pk=tasks["leaf"].pk).update(is_deleted=True)
    rows = _client(owner).get(URL, {"project": str(project.pk)}).data["results"]
    assert str(tasks["leaf"].pk) not in {r["id"] for r in rows}


def test_a_project_past_the_ceiling_is_refused_with_a_clear_error(
    owner: Any, project: Project, monkeypatch: pytest.MonkeyPatch
) -> None:
    _tree(project)
    monkeypatch.setattr(project_views, "SCHEDULE_BOOTSTRAP_MAX_TASKS", 5)
    resp = _client(owner).get(URL, {"project": str(project.pk)})
    assert resp.status_code == 400
    assert resp.data["code"] == "schedule_too_large"
    assert resp.data["task_count"] == 6
    assert resp.data["limit"] == 5


def _query_count(client: APIClient, project: Project) -> int:
    with CaptureQueriesContext(connection) as ctx:
        resp = client.get(URL, {"project": str(project.pk)})
    assert resp.status_code == 200
    return len(ctx.captured_queries)


def test_query_count_does_not_grow_with_the_project(owner: Any, project: Project) -> None:
    from trueppm_api.apps.projects.models import Sprint

    _tree(project)
    client = _client(owner)
    small = _query_count(client, project)
    for i in range(4, 24):
        parent = Task.objects.create(project=project, name=f"p{i}", wbs_path=str(i))
        Task.objects.create(project=project, name=f"c{i}", wbs_path=f"{i}.1", duration=2)
        Task.objects.create(
            project=project, name=f"m{i}", wbs_path=f"{i}.2", duration=0, is_milestone=True
        )
        # Its own sprint per row: effective_start_floor reads the sprint (ADR-0168).
        Task.objects.create(
            project=project,
            name=f"s{i}",
            wbs_path=f"{i}.3",
            duration=1,
            sprint=Sprint.objects.create(
                project=project,
                name=f"S{i}",
                start_date=date(2026, 1, 5),
                finish_date=date(2026, 1, 16),
            ),
        )
        assert parent.pk
    assert _query_count(client, project) == small


def _rich_tree(project: Project) -> dict[str, Task]:
    """`_tree` plus the values the bare parity fixture never populated.

    Assignments (``units`` is a decimal on the wire), labels, story points, a sprint
    on two leaves, and that sprint targeting the milestone, so the milestone's
    percent comes from the batched sprint rollup (``_milestone_rollup`` →
    ``_schedule_percent``) rather than from the stored column.
    """
    from decimal import Decimal

    from trueppm_api.apps.projects.models import Label, Sprint, TaskLabel
    from trueppm_api.apps.resources.models import Resource, TaskResource

    tasks = _tree(project)
    sprint = Sprint.objects.create(
        project=project,
        name="S1",
        start_date=date(2026, 1, 5),
        finish_date=date(2026, 1, 16),
        state="ACTIVE",
        committed_points=8,
        committed_task_count=2,
        target_milestone=tasks["ms"],
    )
    Task.objects.filter(pk=tasks["a"].pk).update(sprint=sprint, story_points=5, status="COMPLETE")
    Task.objects.filter(pk=tasks["b"].pk).update(sprint=sprint, story_points=3)
    ana = Resource.objects.create(name="Ana")
    TaskResource.objects.create(task=tasks["a"], resource=ana, units=Decimal("0.50"))
    TaskResource.objects.create(task=tasks["leaf"], resource=ana, units=Decimal("1.00"))
    label = Label.objects.create(project=project, name="infra")
    TaskLabel.objects.create(task=tasks["a"], label=label)
    TaskLabel.objects.create(task=tasks["leaf"], label=label)
    return tasks


def test_parity_holds_with_assignments_labels_sprint_and_milestone_rollup(
    owner: Any, project: Project
) -> None:
    tasks = _rich_tree(project)
    client = _client(owner)
    resp = client.get(URL, {"project": str(project.pk)})
    assert resp.status_code == 200, resp.data
    full = _full_rows(client, project)
    rows = {r["id"]: r for r in resp.data["results"]}
    for task_id, row in rows.items():
        reference = full[task_id]
        for key, value in row.items():
            assert reference[key] == value, f"{row['name']}.{key}: {value!r} != {reference[key]!r}"

    a = rows[str(tasks["a"].pk)]
    assert a["assignments"][0]["units"] == "0.50"
    assert a["assignments"][0]["resource_name"] == "Ana"
    assert [lbl["name"] for lbl in a["labels"]] == ["infra"]
    assert a["story_points"] == 5
    assert a["sprint"] is not None
    # The milestone's percent is the sprint rollup (one of two sprint tasks done by
    # points or count), not its stored 0 — the branch is really exercised.
    ms = rows[str(tasks["ms"].pk)]
    assert ms["percent_complete"] not in (None, 0, 0.0)


@pytest.mark.django_db
def test_parity_holds_on_every_project_of_the_bundled_sample(owner: Any) -> None:
    """The sample the demo ships, not a hand-built fixture: bar geometry, WBS order
    and criticality must be the full list's, row for row, on every sample project."""
    from django.core.management import call_command

    call_command("load_sample_project")
    samples = list(Project.objects.filter(is_sample=True))
    assert samples
    client = _client(owner)
    checked = 0
    for sample in samples:
        ProjectMembership.objects.create(project=sample, user=owner, role=Role.OWNER)
        resp = client.get(URL, {"project": str(sample.pk)})
        assert resp.status_code == 200, resp.data
        full = _full_rows(client, sample)
        assert [r["id"] for r in resp.data["results"]] == [
            r["id"] for r in full.values() if r["id"] in {x["id"] for x in resp.data["results"]}
        ]
        assert resp.data["count"] == len(full)
        for row in resp.data["results"]:
            reference = full[row["id"]]
            for key, value in row.items():
                assert reference[key] == value, f"{sample.name}/{row['name']}.{key}"
            checked += 1
    assert checked > 20
