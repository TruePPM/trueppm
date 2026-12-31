"""One milestone forecast shape on three reads (#1103, ADR-1724).

``/forecast/`` (``milestone_confidence``), the overview's ``next_milestone.forecast`` and a
sprint's ``target_milestone_detail.forecast`` must agree, say why when there is no band,
say when the band is stale, and never carry a velocity figure.
"""

from __future__ import annotations

import json
from datetime import date, timedelta
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.milestone_confidence import milestone_confidence
from trueppm_api.apps.projects.models import (
    Calendar,
    ForecastBasis,
    ForecastConfidence,
    ForecastSnapshot,
    Project,
    Sprint,
    SprintState,
    Task,
)

User = get_user_model()
pytestmark = pytest.mark.django_db

FINISH = date(2099, 5, 1)  # a Friday, far enough out to stay "next milestone"
KEYS = {
    "status",
    "reason",
    "p50",
    "p80",
    "p80_delta_days",
    "confidence",
    "basis",
    "as_of",
    "as_of_sprint_name",
    "age_days",
    "is_stale",
    "stale_reason",
    "definition",
}


@pytest.fixture
def project() -> Project:
    calendar = Calendar.objects.create(name="Standard")
    return Project.objects.create(name="Alpha", start_date=date(2026, 4, 1), calendar=calendar)


def _client(project: Project, role: int, name: str) -> APIClient:
    user = User.objects.create_user(username=name, password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=role)
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def _milestone(project: Project, n: int = 1, finish: date | None = FINISH) -> Task:
    return Task.objects.create(
        project=project,
        name=f"Gate {n}",
        duration=0,
        is_milestone=True,
        early_finish=finish,
        milestone_at_day_end=True,
        wbs_path=str(n),
    )


def _bind(
    project: Project, milestone: Task, state: str = SprintState.PLANNED, days: int = 14
) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name="Bound",
        start_date=date(2026, 4, 1),
        finish_date=date(2026, 4, 1) + timedelta(days=days - 1),
        state=state,
        target_milestone=milestone,
    )


def _snap(milestone: Task, *, days_ago: int = 0, **over: Any) -> ForecastSnapshot:
    fields: dict[str, Any] = {
        "project_id": milestone.project_id,
        "milestone": milestone,
        "basis": ForecastBasis.VELOCITY_BAND,
        "cpm_finish": FINISH,
        "cpm_finish_at_day_start": False,
        "p50": FINISH,
        "p80": FINISH + timedelta(days=9),
        "velocity_low": 7331,
        "velocity_high": 8442,
        "confidence": ForecastConfidence.MEDIUM,
        **over,
    }
    snap = ForecastSnapshot.objects.create(**fields)
    if days_ago:
        ForecastSnapshot.objects.filter(pk=snap.pk).update(
            taken_at=timezone.now() - timedelta(days=days_ago)
        )
    return snap


def _reads(client: APIClient, project: Project) -> dict[str, Any]:
    """The forecast of the project's one milestone, as each of the three reads serves it."""
    base = f"/api/v1/projects/{project.pk}"
    forecast = client.get(f"{base}/forecast/").json()["milestone_confidence"]
    overview = client.get(f"{base}/overview/").json()["next_milestone"]
    listed = client.get(f"{base}/sprints/").json()
    rows = listed["results"] if isinstance(listed, dict) else listed
    bound = next(r for r in rows if r["target_milestone_detail"])
    detail = client.get(f"/api/v1/sprints/{bound['id']}/").json()
    return {
        "forecast": forecast[0]["forecast"],
        "overview": overview["forecast"],
        "sprint_list": bound["target_milestone_detail"]["forecast"],
        "sprint_detail": detail["target_milestone_detail"]["forecast"],
    }


def _one(milestone: Task) -> dict[str, Any]:
    milestone.refresh_from_db()
    return milestone_confidence([milestone])[milestone.pk]


def test_every_read_serves_the_same_band(project: Project) -> None:
    milestone = _milestone(project)
    _bind(project, milestone)
    Sprint.objects.create(
        project=project,
        name="Sprint 6",
        start_date=date(2026, 3, 1),
        finish_date=date(2026, 3, 14),
        state=SprintState.COMPLETED,
        closed_at=timezone.now() - timedelta(minutes=5),
    )
    _snap(milestone)

    reads = _reads(_client(project, Role.VIEWER, "viewer"), project)

    for name, body in reads.items():
        assert body == reads["forecast"], name
    body = reads["forecast"]
    assert set(body) == KEYS
    assert (body["status"], body["reason"]) == ("computed", None)
    assert (body["p50"], body["p80"]) == ("2099-05-01", "2099-05-10")
    # P80 is the forecast finish (a Friday) plus 9 calendar days, weekends included.
    assert body["p80_delta_days"] == 9
    assert (body["confidence"], body["basis"]) == ("medium", "velocity_band")
    assert body["as_of_sprint_name"] == "Sprint 6"
    assert body["age_days"] == 0
    assert body["is_stale"] is False
    assert "not the probability" in body["definition"]


@pytest.mark.parametrize("role", [Role.ADMIN, Role.OWNER])
def test_withheld_reader_gets_the_band_and_no_velocity_figure(project: Project, role: int) -> None:
    """ADR-0104: dates and the tier are readable, the velocity behind them is not.

    7331 and 8442 are the stored range; neither they nor a velocity key may appear in
    any of the bodies that carry the new shape.
    """
    milestone = _milestone(project)
    _bind(project, milestone)
    _snap(milestone)
    client = _client(project, role, "withheld")
    base = f"/api/v1/projects/{project.pk}"

    full = client.get(f"{base}/forecast/").json()
    assert full["velocity"]["velocity_suppressed"] is True  # the premise
    for name, body in _reads(client, project).items():
        assert body["p50"] and body["p80"] and body["confidence"] == "medium", name
        assert not [key for key in body if "velocity" in key or "points" in key], name
    for path in ("forecast", "overview", "sprints"):
        raw = json.dumps(client.get(f"{base}/{path}/").json())
        assert "7331" not in raw and "8442" not in raw, path


def test_in_audience_reader_gets_the_same_shape(project: Project) -> None:
    """The shape has no per-caller branch: the range is absent for everyone."""
    milestone = _milestone(project)
    _bind(project, milestone)
    _snap(milestone)
    for body in _reads(_client(project, Role.SCHEDULER, "sched"), project).values():
        assert set(body) == KEYS


@pytest.mark.parametrize(
    ("bind_state", "snapshot", "reason"),
    [
        (None, None, "no_sprint_bound"),
        (SprintState.CANCELLED, {}, "no_sprint_bound"),
        (SprintState.PLANNED, None, "no_forecast_yet"),
        (SprintState.PLANNED, {"p50": None, "p80": None}, "no_computed_finish"),
        (
            SprintState.PLANNED,
            {"p80": FINISH, "velocity_low": None, "velocity_high": None, "confidence": "low"},
            "no_range",
        ),
    ],
)
def test_no_band_is_stated_with_a_reason(
    project: Project, bind_state: str | None, snapshot: dict[str, Any] | None, reason: str
) -> None:
    milestone = _milestone(project)
    if bind_state is not None:
        _bind(project, milestone, bind_state)
    if snapshot is not None:
        _snap(milestone, **snapshot)

    body = _one(milestone)

    assert (body["status"], body["reason"]) == ("not_computed", reason)
    empty = KEYS - {"status", "reason", "is_stale", "definition"}
    assert {key: body[key] for key in empty} == dict.fromkeys(empty)


def test_zero_width_velocity_band_with_a_real_range_is_computed(project: Project) -> None:
    milestone = _milestone(project)
    _bind(project, milestone)
    _snap(milestone, p80=FINISH)
    assert _one(milestone)["status"] == "computed"


def test_moved_finish_marks_the_forecast_stale(project: Project) -> None:
    milestone = _milestone(project)
    _bind(project, milestone)
    _snap(milestone)
    assert _one(milestone)["stale_reason"] is None

    Task.objects.filter(pk=milestone.pk).update(early_finish=date(2099, 5, 6))
    body = _one(milestone)
    assert (body["is_stale"], body["stale_reason"]) == (True, "finish_moved")
    assert body["p50"] == FINISH  # still served, marked


def test_weekend_hop_is_not_a_move(project: Project) -> None:
    """End of Friday and start of Monday are one position in working time (#4178)."""
    milestone = _milestone(project)
    _bind(project, milestone)
    _snap(milestone)
    Task.objects.filter(pk=milestone.pk).update(
        early_finish=date(2099, 5, 4), milestone_at_day_end=False
    )
    assert _one(milestone)["is_stale"] is False


@pytest.mark.parametrize(
    ("sprint_length", "days", "stale"),
    [
        (14, 8, None),
        (14, 14, None),
        (14, 15, "aged"),
        (28, 28, None),
        (28, 29, "aged"),
        (5, 7, None),  # never aged within a week, however short the sprint
        (5, 8, "aged"),
    ],
)
def test_age_marks_the_forecast_stale(
    project: Project, sprint_length: int, days: int, stale: str | None
) -> None:
    milestone = _milestone(project)
    _bind(project, milestone, days=sprint_length)
    _snap(milestone, days_ago=days)
    body = _one(milestone)
    assert body["age_days"] == days
    assert body["stale_reason"] == stale


def test_forecast_lists_bound_milestones_without_a_band(project: Project) -> None:
    with_band, without, unbound = (_milestone(project, n) for n in (1, 2, 3))
    _bind(project, with_band)
    _bind(project, without)
    _snap(with_band)

    client = _client(project, Role.MEMBER, "member")
    rows = client.get(f"/api/v1/projects/{project.pk}/forecast/").json()["milestone_confidence"]

    assert [(r["milestone_id"], r["forecast"]["reason"]) for r in rows] == [
        (str(with_band.pk), None),
        (str(without.pk), "no_forecast_yet"),
    ]
    assert str(unbound.pk) not in json.dumps(rows)


def test_query_count_does_not_grow_with_milestones(project: Project) -> None:
    def measure(count: int, start: int) -> int:
        milestones = []
        for n in range(start, start + count):
            milestone = _milestone(project, n)
            _bind(project, milestone)
            _snap(milestone, cpm_finish=date(2099, 4, 1))  # moved: the calendar path too
            milestones.append(milestone)
        with CaptureQueriesContext(connection) as ctx:
            assert len(milestone_confidence(milestones)) == count
        return len(ctx.captured_queries)

    measure(1, 1)  # warm the per-process caches the first read fills
    assert measure(1, 2) == measure(5, 10)


def test_overview_filter_pair_returns_the_counted_tasks(project: Project) -> None:
    """The Today chips link to the leaf-only filters; the sets must be the counted ones (#1298)."""
    past = timezone.localdate() - timedelta(days=3)

    def add(path: str, **over: Any) -> Task:
        fields = {"is_critical": True, "early_finish": past, "duration": 2, **over}
        return Task.objects.create(project=project, name=path, wbs_path=path, **fields)

    add("1")  # a phase over the next row: its values are a rollup
    leaf = add("1.1")
    add("1.1.1", is_subtask=True)
    add("2", is_critical=False)
    add("3", early_finish=timezone.localdate() + timedelta(days=30))
    client = _client(project, Role.VIEWER, "viewer")
    overview = client.get(f"/api/v1/projects/{project.pk}/overview/").json()

    for params, count_key in (
        ({"due": "overdue"}, "tasks_late_count"),
        ({"critical": "1"}, "critical_task_count"),
    ):
        query = {"project": str(project.pk), "ids_only": "1", **params}
        leaf_only = {"is_cpm_rollup": "false", "is_subtask": "false"}
        every = client.get("/api/v1/tasks/", query).json()
        counted = client.get("/api/v1/tasks/", {**query, **leaf_only}).json()
        assert counted["count"] == overview[count_key] == 2, count_key
        assert str(leaf.pk) in counted["ids"]
        # The plain filter also returns the phase and the drawer subtask, which is why
        # the links carry the pair.
        assert every["count"] == 4, count_key


@pytest.mark.parametrize(
    ("p80", "expected"),
    [
        (FINISH, 0),
        (FINISH + timedelta(days=13), 13),  # Friday to the Thursday after next
        (FINISH - timedelta(days=1), -1),  # P80 earlier than the scheduled finish
    ],
)
def test_p80_delta_is_signed_days_from_the_scheduled_finish(
    project: Project, p80: date, expected: int
) -> None:
    milestone = _milestone(project)
    _bind(project, milestone)
    _snap(milestone, p80=p80)

    assert milestone_confidence([milestone])[milestone.pk]["p80_delta_days"] == expected


def test_p80_delta_is_null_without_a_scheduled_finish(project: Project) -> None:
    milestone = _milestone(project, finish=None)
    _bind(project, milestone)
    _snap(milestone)

    assert milestone_confidence([milestone])[milestone.pk]["p80_delta_days"] is None


@pytest.mark.parametrize("offset", [0, 1])
def test_p80_delta_of_a_start_of_day_milestone_is_the_band_offset(
    project: Project, offset: int
) -> None:
    monday = FINISH + timedelta(days=3)
    milestone = _milestone(project, finish=monday)
    milestone.milestone_at_day_end = False
    milestone.save(update_fields=["milestone_at_day_end"])
    _bind(project, milestone)
    _snap(
        milestone,
        cpm_finish=monday,
        cpm_finish_at_day_start=True,
        p50=monday,
        p80=monday + timedelta(days=offset),
    )

    assert _one(milestone)["p80_delta_days"] == offset


def test_p80_delta_counts_a_finish_that_moved_since_the_forecast(project: Project) -> None:
    # Forecast on Friday with a P80 nine days out; the milestone now ends the next Tuesday.
    milestone = _milestone(project, finish=FINISH + timedelta(days=4))
    _bind(project, milestone)
    _snap(milestone)

    assert _one(milestone)["p80_delta_days"] == 5
