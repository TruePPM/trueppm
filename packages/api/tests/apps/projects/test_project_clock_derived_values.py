"""User-facing derived values read the project clock; server artifacts do not (#5385).

The instant is pinned to 10:30 UTC on 2026-03-14, where three clocks give three dates:
Pago Pago (UTC-11) is still on the 13th, the server (UTC) is on the 14th and Kiritimati
(UTC+14) is already on the 15th. A site still reading the server's date fails in one
direction or the other.
"""

from __future__ import annotations

from collections.abc import Callable, Iterator
from datetime import UTC, date, datetime, time, timedelta
from types import SimpleNamespace
from typing import Any
from unittest.mock import MagicMock, patch

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects import services
from trueppm_api.apps.projects.expenses import project_expense_totals
from trueppm_api.apps.projects.models import (
    Expense,
    Program,
    Project,
    RecurrenceEndType,
    Sprint,
    SprintBurnSnapshot,
    SprintState,
    Task,
    TaskRecurrenceFrequency,
    TaskRecurrenceRule,
    TaskStatus,
)
from trueppm_api.apps.projects.program_rollup import (
    _milestone_health_by_project,
    compute_program_rollup,
    drift_counts_by_project,
    next_program_milestone,
    p80_completion_entry,
)
from trueppm_api.apps.projects.serializers import MeWorkActiveSprintSerializer, TaskSerializer
from trueppm_api.apps.projects.services import (
    _burndown_delta,
    compute_sprint_burn_status,
    flow_metrics,
    upsert_burndown_for_sprint,
)
from trueppm_api.apps.projects.standup import _last_working_day_start
from trueppm_api.apps.projects.status_update_services import _counts
from trueppm_api.apps.projects.tasks import update_sprint_burndown_snapshots
from trueppm_api.apps.projects.views import _retro_age_days
from trueppm_api.apps.scheduling.models import MonteCarloRun
from trueppm_api.apps.scheduling.risk_premium import run_age_days
from trueppm_api.apps.scheduling.services import project_todays, project_zone, workspace_clock
from trueppm_api.apps.timetracking.models import ActiveTimer, TimeEntry
from trueppm_api.apps.timetracking.services import log_time, stop_timer

pytestmark = pytest.mark.django_db

User = get_user_model()

_INSTANT = datetime(2026, 3, 14, 10, 30, tzinfo=UTC)
_WEST = date(2026, 3, 13)
_SERVER = date(2026, 3, 14)
_EAST = date(2026, 3, 15)


@pytest.fixture(autouse=True)
def _pinned_clock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(timezone, "now", lambda: _INSTANT)


@pytest.fixture(autouse=True)
def _mock_redis_lock() -> Iterator[None]:
    """Give each sweep its own lock: parallel test workers share the real one, and skip."""
    client = MagicMock()
    client.set.return_value = True
    client.register_script.return_value = MagicMock(return_value=1)
    with patch("trueppm_api.core.idempotent.valkey") as valkey:
        valkey.client.return_value = client
        yield


@pytest.fixture
def program() -> Program:
    return Program.objects.create(name="Prog")


def _project(program: Program | None, zone: str, name: str) -> Project:
    return Project.objects.create(
        name=name, start_date=date(2026, 3, 1), timezone=zone, program=program
    )


@pytest.fixture
def west(program: Program) -> Project:
    return _project(program, "Pacific/Pago_Pago", "West")


@pytest.fixture
def east(program: Program) -> Project:
    return _project(program, "Pacific/Kiritimati", "East")


def _task(project: Project, finish: date, **kw: Any) -> Task:
    return Task.objects.create(
        project=project, name=f"t-{finish}", duration=1, early_finish=finish, **kw
    )


def _sprint(project: Project) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name="S",
        start_date=date(2026, 3, 1),
        finish_date=date(2026, 3, 20),
        state=SprintState.ACTIVE,
        committed_points=10,
    )


def test_project_todays_gives_each_project_its_own_date(west: Project, east: Project) -> None:
    assert project_todays([west.pk, east.pk]) == {west.pk: _WEST, east.pk: _EAST}


def test_overdue_is_judged_on_each_rows_own_clock(west: Project, east: Project) -> None:
    # Due the 13th: not late in the west (server clock says late). Due the 14th: late
    # in the east (server clock says not).
    _task(west, _WEST)
    _task(east, _SERVER)
    counts = drift_counts_by_project([west.pk, east.pk])
    assert counts.get(west.pk, (0, 0))[0] == 0
    assert counts[east.pk][0] == 1


def test_milestone_health_and_next_milestone(west: Project, east: Project) -> None:
    _task(west, _WEST, is_milestone=True)
    _task(east, _SERVER, is_milestone=True)
    assert _milestone_health_by_project([west.pk, east.pk]) == {
        west.pk: "at_risk",
        east.pk: "critical",
    }
    nxt = next_program_milestone([west.pk, east.pk])
    assert nxt is not None
    assert (nxt["project_id"], nxt["date"]) == (str(west.pk), _WEST.isoformat())


def test_expense_to_date_uses_the_projects_date(west: Project, east: Project) -> None:
    for project, day in ((west, _SERVER), (east, _EAST)):
        Expense.objects.create(
            project=project, kind="one_time", category="other", amount=10, date=day
        )
    totals = project_expense_totals([west.pk, east.pk])
    assert totals[west.pk].to_date == 0
    assert totals[east.pk].to_date == 10


@pytest.mark.parametrize(("fixture", "today"), [("west", _WEST), ("east", _EAST)])
def test_sprint_days_remaining_and_burndown_date(
    request: pytest.FixtureRequest, fixture: str, today: date
) -> None:
    project: Project = request.getfixturevalue(fixture)
    sprint = _sprint(project)
    data = MeWorkActiveSprintSerializer(sprint, context={}).data
    assert data["days_remaining"] == (sprint.finish_date - today).days

    upsert_burndown_for_sprint(sprint)
    assert [s.snapshot_date for s in SprintBurnSnapshot.objects.filter(sprint=sprint)] == [today]
    assert flow_metrics(project.pk)["until"] == today.isoformat()


@pytest.mark.parametrize(("fixture", "today"), [("west", _WEST), ("east", _EAST)])
def test_beat_fills_the_projects_yesterday(
    request: pytest.FixtureRequest, fixture: str, today: date
) -> None:
    project: Project = request.getfixturevalue(fixture)
    sprint = _sprint(project)
    update_sprint_burndown_snapshots.run()
    row = SprintBurnSnapshot.objects.get(sprint=sprint)
    assert row.snapshot_date == today - timedelta(days=1)


def _sweep_at(monkeypatch: pytest.MonkeyPatch, instant: datetime) -> None:
    monkeypatch.setattr(timezone, "now", lambda: instant)
    update_sprint_burndown_snapshots.run()


def _add_points(sprint: Sprint, points: int) -> None:
    """Add scope the way an edit does: no status change, so no signal writes a row."""
    task = Task.objects.create(project=sprint.project, name=f"p{points}", duration=1)
    Task.objects.filter(pk=task.pk).update(sprint=sprint, story_points=points)


# Midnight that starts 2026-03-15 on each project's clock: no row for the 14th may be
# rewritten before it, and only the first run after it closes the 14th.
@pytest.mark.parametrize(
    ("fixture", "midnight"),
    [
        ("west", datetime(2026, 3, 15, 11, 0, tzinfo=UTC)),
        ("east", datetime(2026, 3, 14, 10, 0, tzinfo=UTC)),
    ],
)
def test_first_sweep_after_midnight_closes_the_day_once(
    request: pytest.FixtureRequest,
    monkeypatch: pytest.MonkeyPatch,
    fixture: str,
    midnight: datetime,
) -> None:
    project: Project = request.getfixturevalue(fixture)
    sprint = _sprint(project)
    day = date(2026, 3, 14)

    def row() -> int:
        return SprintBurnSnapshot.objects.get(sprint=sprint, snapshot_date=day).remaining_points

    # The day's last status change wrote its row; points were added after it.
    _add_points(sprint, 3)
    monkeypatch.setattr(timezone, "now", lambda: midnight - timedelta(hours=4))
    upsert_burndown_for_sprint(sprint)
    _add_points(sprint, 5)

    _sweep_at(monkeypatch, midnight - timedelta(minutes=55))
    assert row() == 3  # still that day: the sweep is closing the 13th
    _sweep_at(monkeypatch, midnight + timedelta(minutes=5))
    assert row() == 8

    # The new day's work must not leak back, in the catch-up window or after it.
    _add_points(sprint, 13)
    _sweep_at(monkeypatch, midnight + timedelta(hours=1, minutes=5))
    assert row() == 8
    _sweep_at(monkeypatch, midnight + timedelta(hours=9, minutes=5))
    assert row() == 8


def test_a_missed_first_sweep_is_caught_up_within_the_window(
    monkeypatch: pytest.MonkeyPatch, east: Project
) -> None:
    midnight = datetime(2026, 3, 14, 10, 0, tzinfo=UTC)
    caught, late = _sprint(east), _sprint(_project(None, "Pacific/Kiritimati", "Late"))
    for sprint in (caught, late):
        upsert_burndown_for_sprint(sprint, snapshot_date=date(2026, 3, 14))
        _add_points(sprint, 5)
    Sprint.objects.filter(pk=late.pk).update(state=SprintState.PLANNED)

    def points(sprint: Sprint) -> int:
        return SprintBurnSnapshot.objects.get(
            sprint=sprint, snapshot_date=date(2026, 3, 14)
        ).remaining_points

    _sweep_at(monkeypatch, midnight + timedelta(hours=2, minutes=5))
    assert points(caught) == 5
    # First reached long after midnight: the state is today's, so the row stands.
    Sprint.objects.filter(pk=late.pk).update(state=SprintState.ACTIVE)
    _sweep_at(monkeypatch, midnight + timedelta(hours=3, minutes=5))
    assert points(late) == 0


# Each project's local 2026-03-15 starts at ``midnight``. The sprint is activated during
# that day, so the sweep must leave the 14th alone and still close the 15th.
@pytest.mark.parametrize(
    ("fixture", "midnight"),
    [
        ("west", datetime(2026, 3, 15, 11, 0, tzinfo=UTC)),
        ("east", datetime(2026, 3, 14, 10, 0, tzinfo=UTC)),
    ],
)
@pytest.mark.parametrize(
    "after_midnight",
    [timedelta(minutes=2), timedelta(hours=13)],
    ids=["just-after-midnight", "mid-day"],
)
def test_no_row_for_a_day_before_activation(
    request: pytest.FixtureRequest,
    monkeypatch: pytest.MonkeyPatch,
    fixture: str,
    midnight: datetime,
    after_midnight: timedelta,
) -> None:
    sprint = _sprint(request.getfixturevalue(fixture))
    Sprint.objects.filter(pk=sprint.pk).update(activated_at=midnight + after_midnight)
    sprint.refresh_from_db()
    _add_points(sprint, 5)

    def days() -> list[date]:
        rows = SprintBurnSnapshot.objects.filter(sprint=sprint).order_by("snapshot_date")
        return [row.snapshot_date for row in rows]

    _sweep_at(monkeypatch, midnight + after_midnight + timedelta(minutes=3))
    assert days() == []
    assert compute_sprint_burn_status(sprint, [])["burn_status_reason"] == "no_snapshots"

    # The first status change of the activation day is one point, not a swing.
    upsert_burndown_for_sprint(sprint)
    _sweep_at(monkeypatch, midnight + after_midnight + timedelta(hours=1))
    assert days() == [date(2026, 3, 15)]
    assert _burndown_delta(sprint) is None

    # The activation day itself is closed after the next midnight.
    _add_points(sprint, 3)
    _sweep_at(monkeypatch, midnight + timedelta(days=1, minutes=5))
    assert days() == [date(2026, 3, 15)]
    assert SprintBurnSnapshot.objects.get(sprint=sprint).remaining_points == 8


def test_activation_just_before_midnight_gets_its_day(
    monkeypatch: pytest.MonkeyPatch, east: Project
) -> None:
    midnight = datetime(2026, 3, 14, 10, 0, tzinfo=UTC)
    sprint = _sprint(east)
    Sprint.objects.filter(pk=sprint.pk).update(activated_at=midnight - timedelta(minutes=1))
    _sweep_at(monkeypatch, midnight + timedelta(minutes=5))
    assert SprintBurnSnapshot.objects.get(sprint=sprint).snapshot_date == _SERVER


def test_a_cache_outage_still_closes_the_day(
    monkeypatch: pytest.MonkeyPatch, east: Project
) -> None:
    from trueppm_api.apps.projects import tasks as project_tasks

    class _DownCache:
        def get(self, *_: Any, **__: Any) -> Any:
            raise ConnectionError("cache down")

        set = get

    sprint = _sprint(east)
    upsert_burndown_for_sprint(sprint, snapshot_date=_SERVER)
    _add_points(sprint, 5)
    monkeypatch.setattr(project_tasks, "cache", _DownCache())
    update_sprint_burndown_snapshots.run()
    row = SprintBurnSnapshot.objects.get(sprint=sprint, snapshot_date=_SERVER)
    assert row.remaining_points == 5


@pytest.mark.parametrize("chart_type", ["burndown", "burnup", "combined"])
@pytest.mark.parametrize(
    ("fixture", "today", "edited_at", "day_before"),
    [
        # 23:15 on the 13th in the west is 10:15 on the 14th on the server.
        ("west", _WEST, datetime(2026, 3, 14, 10, 15, tzinfo=UTC), date(2026, 3, 12)),
        # 00:15 on the 15th in the east is 10:15 on the 14th on the server.
        ("east", _EAST, datetime(2026, 3, 14, 10, 15, tzinfo=UTC), _SERVER),
    ],
)
def test_project_burn_buckets_days_on_the_projects_clock(
    request: pytest.FixtureRequest,
    fixture: str,
    today: date,
    edited_at: datetime,
    day_before: date,
    chart_type: str,
) -> None:
    project: Project = request.getfixturevalue(fixture)
    user = User.objects.create_user(username="burn-member", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)
    task = _task(project, date(2026, 3, 30))
    task.history.update(history_date=edited_at)

    client = APIClient()
    client.force_authenticate(user=user)
    res = client.get(f"/api/v1/projects/{project.pk}/burn/", {"chart_type": chart_type})
    assert res.status_code == 200, res.data
    assert res.data["until"] == today.isoformat()
    scope_key = "total" if chart_type == "combined" else "scope"
    scope = {p["date"]: p[scope_key] for p in res.data["series"]}
    assert scope[today.isoformat()] == 1
    assert scope[day_before.isoformat()] == 0


@pytest.mark.parametrize(
    ("fixture", "today", "last_fresh"),
    [
        # The last instant dated 7 days before "today" / the first dated 8 days before.
        ("west", _WEST, datetime(2026, 3, 6, 11, 0, tzinfo=UTC)),
        ("east", _EAST, datetime(2026, 3, 7, 10, 0, tzinfo=UTC)),
    ],
)
def test_forecast_age_is_measured_on_one_clock(
    request: pytest.FixtureRequest, fixture: str, today: date, last_fresh: datetime
) -> None:
    project: Project = request.getfixturevalue(fixture)
    zone = project_zone(project)
    assert run_age_days(last_fresh, today=today, zone=zone) == 7
    assert run_age_days(last_fresh - timedelta(minutes=1), today=today, zone=zone) == 8

    user = User.objects.create_user(username="mc-member", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)
    client = APIClient()
    client.force_authenticate(user=user)
    project.refresh_from_db()  # the plan version the run is stamped with
    run = MonteCarloRun.objects.create(
        project=project,
        n_simulations=1000,
        p50=date(2026, 4, 1),
        p80=date(2026, 4, 5),
        p95=date(2026, 4, 9),
        cpm_finish=date(2026, 3, 31),
        plan_version=project.last_sync_version,
    )
    for taken_at, stale in ((last_fresh, False), (last_fresh - timedelta(minutes=1), True)):
        MonteCarloRun.objects.filter(pk=run.pk).update(taken_at=taken_at)
        for url in ("monte-carlo/latest", "overview"):
            data = client.get(f"/api/v1/projects/{project.pk}/{url}/").data
            assert data["forecast_staleness"] == ("aged" if stale else "current"), (url, taken_at)
            assert (data["risk_premium_state"] == "stale") is stale, (url, taken_at)
        entry = p80_completion_entry([project.pk])
        assert entry["projects_with_stale_forecast"] == int(stale), taken_at


def test_changes_since_monday_starts_at_the_projects_midnight(west: Project) -> None:
    user = User.objects.create_user(username="ov-member", password="pw")
    ProjectMembership.objects.create(project=west, user=user, role=Role.MEMBER)
    client = APIClient()
    client.force_authenticate(user=user)
    data = client.get(f"/api/v1/projects/{west.pk}/overview/").data
    since = datetime.fromisoformat(str(data["changes_since"]))
    assert since == datetime(2026, 3, 9, 11, 0, tzinfo=UTC)


def test_overview_resolves_the_clocks_once(program: Program, west: Project, east: Project) -> None:
    user = User.objects.create_user(username="po", password="pw")
    ProgramMembership.objects.create(program=program, user=user, role=Role.VIEWER)
    for project in (west, east):
        ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)
        _task(project, _EAST, is_milestone=True)
    client = APIClient()
    client.force_authenticate(user=user)
    with CaptureQueriesContext(connection) as ctx:
        res = client.get(f"/api/v1/programs/{program.pk}/rollup/")
    assert res.status_code == 200, res.data
    assert res.data["next_milestone"] is not None
    reads = [q["sql"] for q in ctx if 'FROM "workspace_workspace"' in q["sql"]]
    assert len(reads) == 1, reads


@pytest.mark.parametrize(("fixture", "today"), [("west", _WEST), ("east", _EAST)])
def test_time_entry_default_date_and_my_work(
    request: pytest.FixtureRequest, fixture: str, today: date
) -> None:
    project: Project = request.getfixturevalue(fixture)
    user = User.objects.create_user(username="clock-member", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)
    task = _task(
        project,
        date(2026, 3, 30),
        assignee=user,
        status=TaskStatus.NOT_STARTED,
        planned_start=today,
    )

    entry = log_time(user=user, task=task, minutes=30)
    assert entry.entry_date == today

    client = APIClient()
    client.force_authenticate(user=user)
    me = client.get("/api/v1/me/work/")
    assert me.status_code == 200, me.data
    assert me.data["due_today_count"] == 1
    assert me.data["results"][0]["group"] == "today"

    week = client.get("/api/v1/me/time-entries/")
    assert week.status_code == 200, week.data
    assert week.data["totals"]["today_minutes"] == 30


def _rollup_queries(program: Program) -> int:
    with CaptureQueriesContext(connection) as ctx:
        compute_program_rollup(Program.objects.get(pk=program.pk))
    return len(ctx.captured_queries)


def test_rollup_query_count_does_not_grow_with_projects(
    program: Program, west: Project, east: Project
) -> None:
    # One project per distinct date to start with: grouped SPI reads run once per date
    # (at most three exist), never once per project.
    for project in (west, east, _project(program, "UTC", "server")):
        _task(project, _SERVER, is_milestone=True)
    three = _rollup_queries(program)
    for i, zone in enumerate(["Pacific/Pago_Pago", "Pacific/Kiritimati", "", "UTC"]):
        _task(_project(program, zone, f"more-{i}"), _SERVER, is_milestone=True)
    assert _rollup_queries(program) == three


def test_no_project_falls_back_to_the_workspace_clock(monkeypatch: pytest.MonkeyPatch) -> None:
    from trueppm_api.apps.notifications import services as notification_services
    from trueppm_api.apps.scheduling.services import project_today

    monkeypatch.setattr(
        notification_services,
        "_workspace_timezone_name",
        lambda workspace=None: "Pacific/Kiritimati",
    )
    assert project_today(None) == _EAST
    assert project_today(SimpleNamespace(timezone="")) == _EAST


@pytest.mark.parametrize(
    ("fixture", "spi"),
    # Baseline 12th-22nd, 30% done: 1, 2 or 3 of 10 days elapsed on the three clocks.
    [("west", 3.0), ("east", 1.0)],
)
def test_task_spi_counts_elapsed_days_on_the_projects_clock(
    request: pytest.FixtureRequest, fixture: str, spi: float
) -> None:
    task = Task(
        project=request.getfixturevalue(fixture), name="T", duration=10, percent_complete=30
    )
    task.baseline_start = date(2026, 3, 12)  # type: ignore[attr-defined]
    task.baseline_finish = date(2026, 3, 22)  # type: ignore[attr-defined]
    assert TaskSerializer().get_spi(task) == spi


# Instants chosen so the previous working day differs between project and server: a
# Saturday, Sunday and Monday all reach back to the same Friday.
@pytest.mark.parametrize(
    ("fixture", "now", "since"),
    [
        # Monday the 16th in the west (Tuesday on the server): Friday the 13th.
        ("west", datetime(2026, 3, 17, 10, 30, tzinfo=UTC), datetime(2026, 3, 13, 11, 0)),
        # Tuesday the 17th in the east (Monday on the server): Monday the 16th.
        ("east", datetime(2026, 3, 16, 10, 30, tzinfo=UTC), datetime(2026, 3, 15, 10, 0)),
    ],
)
def test_standup_window_opens_at_the_projects_previous_working_day(
    request: pytest.FixtureRequest, fixture: str, now: datetime, since: datetime
) -> None:
    project: Project = request.getfixturevalue(fixture)
    sprint = _sprint(project)
    sprint.activated_at = None
    assert _last_working_day_start(project, sprint, now) == since.replace(tzinfo=UTC)


@pytest.mark.parametrize(("fixture", "today"), [("west", _WEST), ("east", _EAST)])
def test_stopped_timer_is_dated_on_the_projects_clock(
    request: pytest.FixtureRequest, fixture: str, today: date
) -> None:
    project: Project = request.getfixturevalue(fixture)
    user = User.objects.create_user(username="timer-member", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)
    ActiveTimer.objects.create(
        user=user, task=_task(project, date(2026, 3, 30)), started_at=_INSTANT
    )

    entry = stop_timer(user=user)
    assert isinstance(entry, TimeEntry)
    assert entry.entry_date == today


@pytest.mark.parametrize(
    ("fixture", "created_at", "age"),
    [
        # 00:30 on the 13th in the west (today there); the 13th on the server (age 1).
        ("west", datetime(2026, 3, 13, 11, 30, tzinfo=UTC), 0),
        # 23:30 on the 13th in the east (two days ago there); age 1 on the server.
        ("east", datetime(2026, 3, 13, 9, 30, tzinfo=UTC), 2),
    ],
)
def test_retro_age_is_counted_on_the_projects_clock(
    request: pytest.FixtureRequest, fixture: str, created_at: datetime, age: int
) -> None:
    project: Project = request.getfixturevalue(fixture)
    assert _retro_age_days(project, created_at, workspace_clock()) == age


@pytest.mark.parametrize(
    ("fixture", "finished", "counted"),
    [
        # Posted at 10:30 UTC on the 13th: still the 12th in the west.
        ("west", date(2026, 3, 12), 1),
        # Already the 14th in the east, so work finished on the 13th came before it.
        ("east", date(2026, 3, 13), 0),
    ],
)
def test_status_update_since_is_a_date_on_the_projects_clock(
    request: pytest.FixtureRequest, fixture: str, finished: date, counted: int
) -> None:
    project: Project = request.getfixturevalue(fixture)
    _task(project, finished, status=TaskStatus.COMPLETE, actual_finish=finished)
    previous = SimpleNamespace(posted_at=datetime(2026, 3, 13, 10, 30, tzinfo=UTC), snapshot={})
    counts = _counts(project, previous, [], lambda: None, _SERVER.isoformat())  # type: ignore[arg-type]
    assert counts["completed_since_previous"]["value"] == counted


# The remaining sites, one smoke check each. The instants put a week boundary between
# the project and the server: Sunday the 15th in the west while the server is on Monday
# the 16th, and Monday the 16th in the east while the server is on Sunday the 15th.


def _check_heatmap(project: Project, user: Any, today: date, _: pytest.MonkeyPatch) -> None:
    _task(project, today, early_start=today)
    res = _client(user).get(f"/api/v1/projects/{project.pk}/resources/heatmap/")
    assert res.status_code == 200, res.data
    year, week, _day = today.isocalendar()
    assert res.data["weeks"][0] == f"{year}-W{week:02d}"


def _check_my_tasks(project: Project, user: Any, today: date, _: pytest.MonkeyPatch) -> None:
    task = _task(project, today, assignee=user)
    res = _client(user).get(f"/api/v1/projects/{project.pk}/my-tasks/")
    assert [t["id"] for t in res.data["tasks"]] == [str(task.pk)]


def _check_attention(project: Project, user: Any, today: date, _: pytest.MonkeyPatch) -> None:
    # Due the 15th: late only once the project reaches the 16th.
    task = _task(project, date(2026, 3, 15), is_critical=True)
    res = _client(user).get(f"/api/v1/projects/{project.pk}/attention/")
    assert res.status_code == 200, res.data
    assert (str(task.pk) in str(res.data["items"])) is (today > date(2026, 3, 15))


def _check_weekly_throughput(
    project: Project, user: Any, today: date, _: pytest.MonkeyPatch
) -> None:
    _series, since = services._project_weekly_throughput(project.pk, window_days=90)
    assert since == today - timedelta(days=89)


def _check_throughput_forecast(
    project: Project, user: Any, today: date, patcher: pytest.MonkeyPatch
) -> None:
    patcher.setattr(services, "MIN_THROUGHPUT_WEEKS", 1)
    _task(project, today, status=TaskStatus.COMPLETE)
    _task(project, today + timedelta(days=1))
    forecast = services.throughput_forecast(project.pk)
    assert forecast is not None
    # One item left at one item a week.
    assert forecast["p50_date"] == (today + timedelta(days=7)).isoformat()


def _check_sprint_forecast(
    project: Project, user: Any, today: date, patcher: pytest.MonkeyPatch
) -> None:
    history = {"velocity": {"sprints": [{"completed_points": 5}] * 2}}
    patcher.setattr(
        services, "project_forecast", lambda _pk: {**history, "remaining_committed_points": 5}
    )
    patcher.setattr(services, "_typical_sprint_length_days", lambda _pk: 14)
    patcher.setattr(services, "_prefers_throughput_forecast", lambda *_, **__: False)
    forecast = services.sprint_forecast(project.pk)
    assert forecast["p50_date"] == (today + timedelta(days=14)).isoformat()


def _check_recurrence(project: Project, user: Any, today: date, _: pytest.MonkeyPatch) -> None:
    template = _task(project, today)
    rule = TaskRecurrenceRule.objects.create(
        task=template,
        frequency=TaskRecurrenceFrequency.DAILY,
        end_type=RecurrenceEndType.NEVER,
        time_of_day=time(9, 0),
    )
    created = services._generate_due_occurrences(rule, horizon_days=0)
    assert [t.recurrence_occurrence_date for t in created] == [today]


def _client(user: Any) -> APIClient:
    client = APIClient()
    client.force_authenticate(user=user)
    return client


@pytest.mark.parametrize(
    ("fixture", "now", "today"),
    [
        ("west", datetime(2026, 3, 16, 10, 30, tzinfo=UTC), date(2026, 3, 15)),
        ("east", datetime(2026, 3, 15, 10, 30, tzinfo=UTC), date(2026, 3, 16)),
    ],
)
@pytest.mark.parametrize(
    "check",
    [
        _check_heatmap,
        _check_my_tasks,
        _check_attention,
        _check_weekly_throughput,
        _check_throughput_forecast,
        _check_sprint_forecast,
        _check_recurrence,
    ],
)
def test_site_reads_the_projects_date(
    request: pytest.FixtureRequest,
    monkeypatch: pytest.MonkeyPatch,
    check: Callable[[Project, Any, date, pytest.MonkeyPatch], None],
    fixture: str,
    now: datetime,
    today: date,
) -> None:
    monkeypatch.setattr(timezone, "now", lambda: now)
    project: Project = request.getfixturevalue(fixture)
    user = User.objects.create_user(username="smoke-member", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.ADMIN)
    check(project, user, today, monkeypatch)
