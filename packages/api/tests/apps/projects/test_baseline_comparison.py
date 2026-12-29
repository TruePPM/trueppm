"""``GET /projects/{id}/baselines/{from}/compare/{to}/`` (ADR-1756 Part B, #5609)."""

from __future__ import annotations

import secrets
import uuid
from datetime import date, timedelta
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.metric_provenance import METRIC_DEFINITIONS
from trueppm_api.apps.projects.models import (
    SCOPE_MCP_READ,
    ApiToken,
    Baseline,
    BaselineTask,
    Calendar,
    CalendarException,
    Project,
    Task,
)

User = get_user_model()

MON = date(2026, 3, 2)


def _d(offset: int) -> date:
    """``MON`` + ``offset`` calendar days."""
    return MON + timedelta(days=offset)


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Standard")


@pytest.fixture
def project(calendar: Calendar) -> Project:
    return Project.objects.create(name="Compare", start_date=MON, calendar=calendar)


def _client(project: Project, role: int | None = Role.VIEWER) -> APIClient:
    user = User.objects.create_user(username=f"u-{uuid.uuid4().hex[:8]}", password="pw")
    if role is not None:
        ProjectMembership.objects.create(project=project, user=user, role=role)
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def _baseline(project: Project, name: str, **extra: Any) -> Baseline:
    extra.setdefault("has_cpm_dates", True)
    return Baseline.objects.create(project=project, name=name, **extra)


def _task(project: Project, name: str, **extra: Any) -> Task:
    extra.setdefault("duration", 5)
    return Task.objects.create(project=project, name=name, **extra)


def _snap(
    baseline: Baseline,
    task: Task,
    start: date | None,
    finish: date | None,
    *,
    at_day_start: bool | None = False,
    name: str | None = None,
) -> None:
    BaselineTask.objects.create(
        baseline=baseline,
        task_id=task.pk,
        task_name=name or task.name,
        start=start,
        finish=finish,
        finish_at_day_start=at_day_start,
        duration=task.duration,
    )


def _url(project: Project, old: Baseline, new: Baseline, query: str = "") -> str:
    return f"/api/v1/projects/{project.pk}/baselines/{old.pk}/compare/{new.pk}/{query}"


@pytest.fixture
def plan(project: Project) -> dict[str, Any]:
    """v1 -> v2: one task slips, one pulls in, one is unmoved, one added, one removed."""
    v1, v2 = _baseline(project, "v1"), _baseline(project, "v2", is_active=True)
    slip, pull, same, gone, new = (
        _task(project, n) for n in ("Slip", "Pull", "Same", "Gone", "New")
    )
    _snap(v1, slip, _d(0), _d(4), name="Slip (old name)")
    _snap(v2, slip, _d(0), _d(7))  # Friday -> Monday is one working day
    _snap(v1, pull, _d(7), _d(11))
    _snap(v2, pull, _d(7), _d(9))
    _snap(v1, same, _d(0), _d(4))
    _snap(v2, same, _d(0), _d(4))
    _snap(v1, gone, _d(0), _d(2))
    _snap(v2, new, _d(0), _d(2))
    return {"v1": v1, "v2": v2, "slip": slip, "pull": pull, "gone": gone, "new": new}


def _get(project: Project, old: Baseline, new: Baseline, query: str = "") -> Any:
    response = _client(project).get(_url(project, old, new, query))
    assert response.status_code == 200, response.data
    return response.data


@pytest.mark.django_db
def test_rows_summary_and_both_sides(project: Project, plan: dict[str, Any]) -> None:
    data = _get(project, plan["v1"], plan["v2"])
    rows = {r["task_name"]: r for r in data["results"]}
    assert [r["task_name"] for r in data["results"]] == ["Slip", "Pull", "Gone", "New"]
    assert rows["Slip"]["finish_delta_working_days"] == 1
    assert rows["Slip"]["start_delta_working_days"] == 0
    assert rows["Slip"]["presence"] == "both"
    assert rows["Slip"]["task_qualified_id"]
    assert rows["Pull"]["finish_delta_working_days"] == -2
    assert rows["Gone"]["presence"] == "only_in_from"
    assert rows["Gone"]["to_finish"] is None
    assert rows["Gone"]["finish_delta_working_days"] is None
    assert rows["New"]["presence"] == "only_in_to"
    assert rows["New"]["from_start"] is None
    assert (data["only_in_from"], data["only_in_to"], data["count"]) == (1, 1, 4)
    assert data["from_baseline"]["name"] == "v1"
    assert data["to_baseline"]["is_active"] is True
    summary = data["summary"]
    assert summary["tasks_compared"] == 3
    assert summary["tasks_moved"] == 2
    assert summary["tasks_finishing_later"] == 1
    assert summary["tasks_finishing_earlier"] == 1
    assert summary["finish_slip_working_days_total"] == 1
    assert summary["top_slip"]["task_name"] == "Slip"
    assert summary["top_slip"]["to_finish"] == _d(7).isoformat()
    # Latest finish: v1 Fri Mar 13, v2 Wed Mar 11.
    assert summary["project_finish"] == {
        "from_finish": _d(11).isoformat(),
        "to_finish": _d(9).isoformat(),
        "delta_working_days": -2,
    }
    assert data["definitions"]["tasks_moved"] == METRIC_DEFINITIONS["comparison.tasks_moved"]
    assert data["as_of"]


@pytest.mark.django_db
def test_swapping_the_ids_negates_every_delta(project: Project, plan: dict[str, Any]) -> None:
    forward = _get(project, plan["v1"], plan["v2"], "?min_days=0")
    back = _get(project, plan["v2"], plan["v1"], "?min_days=0")
    negated = {r["task_id"]: r["finish_delta_working_days"] for r in back["results"]}
    for row in forward["results"]:
        delta = row["finish_delta_working_days"]
        assert negated[row["task_id"]] == (None if delta is None else -delta)
    assert (back["only_in_from"], back["only_in_to"]) == (1, 1)
    assert back["summary"]["project_finish"]["delta_working_days"] == 2


@pytest.mark.django_db
def test_min_days_filters_shared_tasks_only(project: Project, plan: dict[str, Any]) -> None:
    everything = _get(project, plan["v1"], plan["v2"], "?min_days=0")
    # Largest slip, unmoved, pulled in, then the rows with nothing to compare.
    assert [r["task_name"] for r in everything["results"]] == [
        "Slip",
        "Same",
        "Pull",
        "Gone",
        "New",
    ]
    strict = _get(project, plan["v1"], plan["v2"], "?min_days=5")
    assert [r["task_name"] for r in strict["results"]] == ["Gone", "New"]
    assert strict["summary"]["tasks_moved"] == 0
    assert strict["summary"]["tasks_compared"] == 3


@pytest.mark.django_db
def test_calendar_is_todays_and_a_change_is_flagged(
    project: Project, calendar: Calendar, plan: dict[str, Any]
) -> None:
    v1, v2 = plan["v1"], plan["v2"]
    Baseline.objects.filter(pk=v1.pk).update(
        calendar_id_at_capture=calendar.pk, calendar_working_days=calendar.working_days
    )
    Baseline.objects.filter(pk=v2.pk).update(
        calendar_id_at_capture=calendar.pk, calendar_working_days=127
    )
    CalendarException.objects.create(calendar=calendar, exc_start=_d(7), exc_end=_d(7))
    data = _get(project, v1, v2, "?min_days=0")
    assert data["from_baseline"]["calendar_matches_capture"] is True
    assert data["to_baseline"]["calendar_matches_capture"] is False
    assert data["calendar"] == {
        "calendars": [{"id": str(calendar.pk), "name": "Standard"}],
        "working_days": calendar.working_days,
    }
    # The Monday the slip landed on is now a holiday.
    slip = next(r for r in data["results"] if r["task_name"] == "Slip")
    assert slip["finish_delta_working_days"] == 0


@pytest.mark.django_db
def test_nothing_recorded_and_no_calendar(project: Project, plan: dict[str, Any]) -> None:
    Project.objects.filter(pk=project.pk).update(calendar=None)
    data = _get(project, plan["v1"], plan["v2"])
    assert data["from_baseline"]["calendar_matches_capture"] is None
    assert data["calendar"]["calendars"] == []


@pytest.mark.django_db
def test_a_side_without_cpm_dates_has_no_project_finish(
    project: Project, plan: dict[str, Any]
) -> None:
    Baseline.objects.filter(pk=plan["v1"].pk).update(has_cpm_dates=False)
    finish = _get(project, plan["v1"], plan["v2"])["summary"]["project_finish"]
    assert finish["from_finish"] is None
    assert finish["to_finish"] == _d(9).isoformat()
    assert finish["delta_working_days"] is None


@pytest.mark.django_db
def test_summaries_are_listed_but_not_counted_and_deleted_tasks_keep_their_facts(
    project: Project,
) -> None:
    v1, v2 = _baseline(project, "v1"), _baseline(project, "v2")
    phase = _task(project, "Phase", wbs_path="1")
    leaf = _task(project, "Leaf", wbs_path="1.1")
    stone = _task(project, "Stone", duration=0, is_milestone=True)
    purged = _task(project, "Purged", duration=0, is_milestone=True)
    for task in (phase, leaf, stone, purged):
        _snap(v1, task, _d(0), _d(4))
        _snap(v2, task, _d(0), _d(8))
    Task.objects.filter(pk=stone.pk).update(is_deleted=True)
    Task.objects.filter(pk=purged.pk).delete()
    data = _get(project, v1, v2)
    rows = {r["task_name"]: r for r in data["results"]}
    assert rows["Phase"]["is_summary"] is True
    assert rows["Leaf"]["is_summary"] is False
    assert rows["Stone"]["is_milestone"] is True
    assert rows["Stone"]["task_qualified_id"]
    assert rows["Purged"]["is_milestone"] is True
    assert rows["Purged"]["task_qualified_id"] is None
    assert data["summary"]["tasks_compared"] == 3
    assert data["summary"]["tasks_moved"] == 3


@pytest.mark.django_db
def test_a_phase_closed_by_a_start_of_day_milestone_does_not_slip(project: Project) -> None:
    """#5442: the older capture stored the phase as end of day."""
    v1, v2 = _baseline(project, "v1"), _baseline(project, "v2")
    phase = _task(project, "Phase", wbs_path="1")
    stone = _task(project, "Stone", duration=0, is_milestone=True, wbs_path="1.1")
    _snap(v1, phase, _d(0), _d(4))
    _snap(v1, stone, _d(4), _d(4))
    # The same instant, read as the start of the next Monday.
    _snap(v2, phase, _d(0), _d(7), at_day_start=False)
    _snap(v2, stone, _d(7), _d(7), at_day_start=True)
    rows = _get(project, v1, v2, "?min_days=0")["results"]
    assert {r["task_name"]: r["finish_delta_working_days"] for r in rows} == {
        "Phase": 0,
        "Stone": 0,
    }


@pytest.mark.django_db
def test_same_baseline_and_bad_min_days_are_400(project: Project, plan: dict[str, Any]) -> None:
    client = _client(project)
    same = client.get(_url(project, plan["v1"], plan["v1"]))
    assert same.status_code == 400
    assert same.data["code"] == "same_baseline"
    for bad in ("-1", "x", "1.5"):
        response = client.get(_url(project, plan["v1"], plan["v2"], f"?min_days={bad}"))
        assert response.status_code == 400, bad


@pytest.mark.django_db
def test_pages(project: Project) -> None:
    v1, v2 = _baseline(project, "v1"), _baseline(project, "v2")
    for index in range(51):
        task = _task(project, f"T{index:02d}")
        _snap(v1, task, _d(0), _d(0))
        _snap(v2, task, _d(0), _d(1))
    data = _get(project, v1, v2, "?page=2")
    assert (data["count"], len(data["results"]), data["next"]) == (51, 1, None)
    assert data["summary"]["tasks_moved"] == 51
    assert _client(project).get(_url(project, v1, v2, "?page=3")).status_code == 404


@pytest.mark.django_db
@pytest.mark.parametrize("side", ["from", "to"])
def test_a_foreign_deleted_or_unknown_baseline_is_404_on_either_side(
    project: Project, plan: dict[str, Any], side: str
) -> None:
    other = Project.objects.create(name="Other", start_date=MON)
    foreign = _baseline(other, "theirs")
    deleted = _baseline(project, "deleted", is_deleted=True)
    client = _client(project)
    for bad in (foreign.pk, deleted.pk, uuid.uuid4(), "not-a-uuid"):
        ids = [plan["v1"].pk, plan["v2"].pk]
        ids[0 if side == "from" else 1] = bad
        url = f"/api/v1/projects/{project.pk}/baselines/{ids[0]}/compare/{ids[1]}/"
        assert client.get(url).status_code == 404, bad


def _agent(project: Project) -> APIClient:
    user = User.objects.create_user(username="agent-owner", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.ADMIN)
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    ApiToken.objects.create(
        owner=user,
        name="agent",
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        scopes=[SCOPE_MCP_READ],
    )
    client = APIClient()
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return client


@pytest.mark.django_db
def test_access(project: Project, plan: dict[str, Any]) -> None:
    url = _url(project, plan["v1"], plan["v2"])
    assert APIClient().get(url).status_code == 401
    assert _client(project, role=None).get(url).status_code == 403
    agent = _agent(project)
    assert agent.get(url).status_code == 200
    other = Project.objects.create(name="Other", start_date=MON)
    foreign = _baseline(other, "theirs")
    assert agent.get(_url(project, plan["v1"], foreign)).status_code == 404
    project.mcp_enabled = False
    project.save(update_fields=["mcp_enabled"])
    assert agent.get(url).status_code == 403


@pytest.mark.django_db
def test_query_count_does_not_grow_with_the_tasks(project: Project) -> None:
    client = _client(project)
    counts = []
    for size in (2, 20):
        v1, v2 = _baseline(project, f"a{size}"), _baseline(project, f"b{size}")
        for index in range(size):
            stone = _task(
                project,
                f"{size}-{index}",
                duration=0,
                is_milestone=True,
                wbs_path=str(size * 100 + index + 1),
            )
            _snap(v1, stone, _d(4), _d(4), at_day_start=True)
            _snap(v2, stone, _d(7), _d(7), at_day_start=True)
        client.get(_url(project, v1, v2))  # warm the session and singleton reads
        with CaptureQueriesContext(connection) as queries:
            assert client.get(_url(project, v1, v2)).status_code == 200
        counts.append(len(queries))
    assert counts[0] == counts[1]
