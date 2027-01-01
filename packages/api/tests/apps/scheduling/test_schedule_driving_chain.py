"""Tests for GET /api/v1/projects/<pk>/schedule/driving-chain/ (ADR-1381, #4891)."""

from __future__ import annotations

from collections.abc import Callable
from datetime import date, timedelta

import pytest
from django.contrib.auth import get_user_model
from django.core.cache import cache
from rest_framework.test import APIClient
from trueppm_scheduler.models import Calendar as SchedCalendar
from trueppm_scheduler.models import Project as SchedProject
from trueppm_scheduler.models import Task as SchedTask

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.models import (
    Calendar,
    CalendarException,
    Dependency,
    Program,
    Project,
    Sprint,
    SprintState,
    Task,
    TaskStatus,
    format_qualified_task_ref,
    format_short_id_display,
)
from trueppm_api.apps.scheduling.answer_stamp import canonical_input_hash
from trueppm_api.apps.scheduling.serializers import ScheduleDrivingChainSerializer
from trueppm_api.apps.workspace.models import Workspace

User = get_user_model()

FORBIDDEN_KEYS = {"assignee", "assignees", "assignments", "owners", "hours", "velocity"}


@pytest.fixture(autouse=True)
def clear_cache() -> object:
    cache.clear()
    yield
    cache.clear()


@pytest.fixture
def user(db: object) -> object:
    return User.objects.create_user(username="chain_user", password="pw")


@pytest.fixture
def project(db: object) -> Project:
    cal = Calendar.objects.create(name="Standard")
    # A fixed Monday data date keeps every computed date independent of today.
    return Project.objects.create(
        name="Chain", start_date=date(2026, 3, 2), status_date=date(2026, 3, 2), calendar=cal
    )


@pytest.fixture
def chain(project: Project) -> dict[str, Task]:
    """A→B→C→D finish-to-start, every link driving."""
    tasks = {n: Task.objects.create(project=project, name=n, duration=2) for n in "ABCD"}
    for p, s in ("AB", "BC", "CD"):
        Dependency.objects.create(predecessor=tasks[p], successor=tasks[s], dep_type="FS", lag=0)
    return tasks


def _client(user: object, project: Project, role: str) -> APIClient:
    ProjectMembership.objects.create(project=project, user=user, role=role)
    c = APIClient()
    c.force_authenticate(user=user)
    return c


@pytest.fixture
def viewer_client(user: object, project: Project) -> APIClient:
    return _client(user, project, Role.VIEWER)


def url(pk: object) -> str:
    return f"/api/v1/projects/{pk}/schedule/driving-chain/"


def _walk_keys(value: object) -> set[str]:
    if isinstance(value, dict):
        return set(value) | {k for v in value.values() for k in _walk_keys(v)}
    if isinstance(value, list):
        return {k for v in value for k in _walk_keys(v)}
    return set()


@pytest.mark.django_db
class TestDrivingChainAuth:
    def test_unauthenticated_returns_401(self, project: Project) -> None:
        assert APIClient().get(url(project.pk), {"task_id": "x"}).status_code == 401

    def test_non_member_refused(self, project: Project, chain: dict[str, Task]) -> None:
        outsider = User.objects.create_user(username="chain_out", password="pw")
        c = APIClient()
        c.force_authenticate(user=outsider)
        res = c.get(url(project.pk), {"task_id": str(chain["B"].pk)})
        # 403, same as the derivation view (test_schedule_derivation.py).
        assert res.status_code == 403

    @pytest.mark.parametrize("role", [Role.VIEWER, Role.MEMBER, Role.SCHEDULER, Role.OWNER])
    def test_every_member_role_reads(
        self, user: object, project: Project, chain: dict[str, Task], role: str
    ) -> None:
        res = _client(user, project, role).get(url(project.pk), {"task_id": str(chain["B"].pk)})
        assert res.status_code == 200

    def test_archived_project_stays_readable(
        self, viewer_client: APIClient, project: Project, chain: dict[str, Task]
    ) -> None:
        Project.objects.filter(pk=project.pk).update(is_archived=True)
        res = viewer_client.get(url(project.pk), {"task_id": str(chain["B"].pk)})
        assert res.status_code == 200


@pytest.mark.django_db
class TestDrivingChain:
    def test_each_node_carries_its_qualified_id(
        self, viewer_client: APIClient, project: Project, chain: dict[str, Task]
    ) -> None:
        # #3888: a node is citable as PLAT-T-10, the form /resolve/ accepts back,
        # so an MCP client quoting the chain need not quote a UUID.
        Project.objects.filter(pk=project.pk).update(code="PLAT")
        res = viewer_client.get(url(project.pk), {"task_id": str(chain["B"].pk)})
        assert res.status_code == 200
        by_name = {n["name"]: n for n in res.json()["nodes"]}
        for name, task in chain.items():
            task.refresh_from_db()
            expected = "PLAT-" + format_short_id_display(task.short_id, "T")
            assert by_name[name]["qualified_id"] == expected

    def test_qualified_id_falls_back_to_bare_form_without_a_key(
        self, viewer_client: APIClient, project: Project, chain: dict[str, Task]
    ) -> None:
        Project.objects.filter(pk=project.pk).update(code="")
        res = viewer_client.get(url(project.pk), {"task_id": str(chain["B"].pk)})
        node = next(n for n in res.json()["nodes"] if n["name"] == "B")
        chain["B"].refresh_from_db()
        assert node["qualified_id"] == format_short_id_display(chain["B"].short_id, "T")

    def test_walks_both_directions_with_provenance(
        self, viewer_client: APIClient, project: Project, chain: dict[str, Task]
    ) -> None:
        res = viewer_client.get(url(project.pk), {"task_id": str(chain["B"].pk)})
        assert res.status_code == 200
        data = res.json()
        assert data["computable"] is True
        assert data["truncated"] is False
        by_name = {n["name"]: n for n in data["nodes"]}
        assert by_name["B"]["direction"] == "self"
        assert by_name["A"]["direction"] == "upstream"
        assert {by_name["C"]["direction"], by_name["D"]["direction"]} == {"downstream"}
        assert by_name["D"]["hops"] == 2
        assert by_name["D"]["is_project_finish"] is True
        assert all(n["is_critical"] for n in data["nodes"])
        pairs = {(e["predecessor_id"], e["successor_id"]) for e in data["edges"]}
        ids = {k: str(t.pk) for k, t in chain.items()}
        assert pairs == {(ids["A"], ids["B"]), (ids["B"], ids["C"]), (ids["C"], ids["D"])}
        assert all(e["via_summary"] is None and e["is_driving"] for e in data["edges"])
        prov = data["_provenance"]
        assert prov["schema_version"] == 1
        assert prov["input_hash"].startswith("sha256:")
        assert set(prov) == {
            "schema_version",
            "engine_version",
            "api_version",
            "input_hash",
            "computed_at",
        }
        # Same inputs → same hash (ADR-0112 §2.2 idempotency).
        again = viewer_client.get(url(project.pk), {"task_id": str(chain["B"].pk)}).json()
        assert again["_provenance"]["input_hash"] == prov["input_hash"]

    def test_payload_matches_declared_schema_and_carries_no_team_internals(
        self, viewer_client: APIClient, project: Project, chain: dict[str, Task]
    ) -> None:
        sprint = Sprint.objects.create(
            project=project,
            name="S1",
            start_date=date(2026, 3, 2),
            finish_date=date(2026, 3, 13),
            state=SprintState.ACTIVE,
        )
        Task.objects.filter(pk=chain["A"].pk).update(sprint=sprint)
        data = viewer_client.get(url(project.pk), {"task_id": str(chain["B"].pk)}).json()
        assert set(data) == set(ScheduleDrivingChainSerializer().fields)
        a = next(n for n in data["nodes"] if n["name"] == "A")
        assert a["sprint"] == {
            "id": str(sprint.pk),
            "qualified_id": f"SP-{int(sprint.short_id, 16)}",
            "name": "S1",
            "finish_date": "2026-03-13",
        }
        b = next(n for n in data["nodes"] if n["name"] == "B")
        assert b["sprint"] is None
        assert not (_walk_keys(data) & FORBIDDEN_KEYS)

    def test_depth_truncates(
        self, viewer_client: APIClient, project: Project, chain: dict[str, Task]
    ) -> None:
        data = viewer_client.get(
            url(project.pk), {"task_id": str(chain["A"].pk), "depth": "1"}
        ).json()
        assert data["truncated"] is True
        assert data["truncated_reason"] == "depth"
        assert {n["name"] for n in data["nodes"]} == {"A", "B"}

    def test_node_cap_truncates(
        self,
        viewer_client: APIClient,
        project: Project,
        chain: dict[str, Task],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        from trueppm_api.apps.scheduling import driving_chain

        monkeypatch.setattr(driving_chain, "NODE_CAP", 2)
        data = viewer_client.get(url(project.pk), {"task_id": str(chain["B"].pk)}).json()
        assert data["truncated"] is True
        assert data["truncated_reason"] == "node_cap"
        assert data["node_cap"] == 2
        assert len(data["nodes"]) == 2
        # The cap's downstream half is reserved: the path toward the finish is kept.
        assert any(n["direction"] == "downstream" for n in data["nodes"])

    def test_fan_in_larger_than_cap_keeps_downstream_to_finish(
        self,
        viewer_client: APIClient,
        project: Project,
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        from trueppm_api.apps.scheduling import driving_chain

        monkeypatch.setattr(driving_chain, "NODE_CAP", 6)
        root = Task.objects.create(project=project, name="Root", duration=2)
        # Ten equal predecessors all drive Root: a fan-in larger than the cap.
        for i in range(10):
            p = Task.objects.create(project=project, name=f"P{i}", duration=2)
            Dependency.objects.create(predecessor=p, successor=root, dep_type="FS", lag=0)
        prev = root
        for name in ("S1", "S2", "S3"):
            nxt = Task.objects.create(project=project, name=name, duration=2)
            Dependency.objects.create(predecessor=prev, successor=nxt, dep_type="FS", lag=0)
            prev = nxt
        data = viewer_client.get(url(project.pk), {"task_id": str(root.pk)}).json()
        assert data["truncated_reason"] == "node_cap"
        assert len(data["nodes"]) == 6
        by_name = {n["name"]: n for n in data["nodes"]}
        assert {"S1", "S2", "S3"} <= set(by_name)
        assert by_name["S3"]["is_project_finish"] is True
        # Upstream still gets the slots downstream did not need.
        assert sum(n["direction"] == "upstream" for n in data["nodes"]) == 2

    def test_chain_is_cycle_free(
        self, viewer_client: APIClient, project: Project, chain: dict[str, Task]
    ) -> None:
        # A diamond re-converging on D: every task appears once, edges stay a DAG.
        Dependency.objects.create(
            predecessor=chain["A"], successor=chain["C"], dep_type="FS", lag=2
        )
        data = viewer_client.get(url(project.pk), {"task_id": str(chain["D"].pk)}).json()
        ids = [n["task_id"] for n in data["nodes"]]
        assert len(ids) == len(set(ids))
        assert all(e["predecessor_id"] != e["successor_id"] for e in data["edges"])

    def test_summary_gated_edge_is_expanded_server_side(
        self, viewer_client: APIClient, project: Project
    ) -> None:
        phase = Task.objects.create(project=project, name="Phase", duration=1, wbs_path="1")
        # Leaf runs Mon 03-02 to Thu 03-05, so the 1-day lag lands on Saturday and
        # After snaps to Monday: the link alone places After (the #4906 shape).
        leaf = Task.objects.create(project=project, name="Leaf", duration=4, wbs_path="1.1")
        after = Task.objects.create(project=project, name="After", duration=2, wbs_path="2")
        # The only stored link is Phase → After; the leaf edge exists only after expansion.
        Dependency.objects.create(predecessor=phase, successor=after, dep_type="FS", lag=1)
        data = viewer_client.get(url(project.pk), {"task_id": str(after.pk)}).json()
        assert data["computable"] is True
        after_node = next(n for n in data["nodes"] if n["task_id"] == str(after.pk))
        assert after_node["early_start"] == "2026-03-09"
        edge = next(e for e in data["edges"] if e["successor_id"] == str(after.pk))
        assert edge["predecessor_id"] == str(leaf.pk)
        phase.refresh_from_db()
        assert edge["via_summary"] == [
            {
                "task_id": str(phase.pk),
                "qualified_id": format_qualified_task_ref(phase),
                "name": "Phase",
            }
        ]
        # Lag is calendar days; float is working days. The unit travels with the value.
        assert edge["lag"] == {"value": 1, "unit": "calendar_days"}

    def test_durations_carry_units_and_payload_is_versioned(
        self, viewer_client: APIClient, project: Project, chain: dict[str, Task]
    ) -> None:
        data = viewer_client.get(url(project.pk), {"task_id": str(chain["B"].pk)}).json()
        assert data["schema_version"] == 1
        assert data["near_critical_threshold"] == {"value": 10, "unit": "working_days"}
        assert data["calendar_id"] == str(project.calendar_id)
        for n in data["nodes"]:
            assert n["total_float"] == {"value": 0, "unit": "working_days"}
            assert n["band"] == "critical"
        assert all(e["lag"]["unit"] == "calendar_days" for e in data["edges"])
        # No bare-number duration fields survive.
        assert not (_walk_keys(data) & {"total_float_days", "lag_days"})

    def test_total_links_exceeds_edges_exactly_when_truncated(
        self, viewer_client: APIClient, project: Project, chain: dict[str, Task]
    ) -> None:
        whole = viewer_client.get(url(project.pk), {"task_id": str(chain["B"].pk)}).json()
        assert whole["truncated"] is False
        assert whole["total_links"] == len(whole["edges"]) == 3
        cut = viewer_client.get(
            url(project.pk), {"task_id": str(chain["A"].pk), "depth": "1"}
        ).json()
        assert cut["truncated"] is True
        assert len(cut["edges"]) == 1
        assert cut["total_links"] == 3

    def test_band_follows_the_effective_threshold(
        self, viewer_client: APIClient, project: Project, chain: dict[str, Task]
    ) -> None:
        # A→E→D: E has slack because B→C is the longer path into D.
        e = Task.objects.create(project=project, name="E", duration=1)
        Dependency.objects.create(predecessor=chain["A"], successor=e, dep_type="FS", lag=0)
        Dependency.objects.create(predecessor=e, successor=chain["D"], dep_type="FS", lag=0)

        def band_of_e() -> tuple[dict[str, object], dict[str, object]]:
            data = viewer_client.get(url(project.pk), {"task_id": str(e.pk)}).json()
            return next(n for n in data["nodes"] if n["name"] == "E"), data

        node, data = band_of_e()
        float_wd = node["total_float"]["value"]
        assert float_wd >= 2, "fixture must give E real slack"
        # Default workspace threshold (10) comfortably covers it.
        assert data["near_critical_threshold"]["value"] == 10
        assert node["band"] == "near_critical"
        # The threshold itself is inside the band; one below it is not.
        Project.objects.filter(pk=project.pk).update(near_critical_threshold_days=float_wd)
        node, data = band_of_e()
        assert data["near_critical_threshold"]["value"] == float_wd
        assert node["band"] == "near_critical"
        Project.objects.filter(pk=project.pk).update(near_critical_threshold_days=float_wd - 1)
        node, _ = band_of_e()
        assert node["band"] == "ample"

    def test_band_follows_a_program_override_over_the_workspace_default(
        self, user: object, project: Project, chain: dict[str, Task]
    ) -> None:
        # The endpoint must use the RESOLVED threshold: program override beats the
        # workspace default when the project's own value is NULL.
        e = Task.objects.create(project=project, name="E", duration=1)
        Dependency.objects.create(predecessor=chain["A"], successor=e, dep_type="FS", lag=0)
        Dependency.objects.create(predecessor=e, successor=chain["D"], dep_type="FS", lag=0)
        program = Program.objects.create(name="Prog")
        Project.objects.filter(pk=project.pk).update(program=program)
        client = _client(user, project, Role.VIEWER)

        def band_of_e() -> tuple[dict[str, object], dict[str, object]]:
            data = client.get(url(project.pk), {"task_id": str(e.pk)}).json()
            return next(n for n in data["nodes"] if n["name"] == "E"), data

        node, data = band_of_e()
        float_wd = node["total_float"]["value"]
        assert float_wd >= 2, "fixture must give E real slack"
        assert node["band"] == "near_critical"  # workspace default 10 covers it
        Program.objects.filter(pk=program.pk).update(near_critical_threshold_days=float_wd - 1)
        node, data = band_of_e()
        assert data["near_critical_threshold"]["value"] == float_wd - 1
        assert node["band"] == "ample"

    def test_completed_task_gets_the_complete_band_not_critical(
        self, viewer_client: APIClient, project: Project, chain: dict[str, Task]
    ) -> None:
        Task.objects.filter(pk=chain["B"].pk).update(
            status=TaskStatus.COMPLETE, percent_complete=100
        )
        # Queried directly as the chain's own (self) node; a finished predecessor of a live
        # task can also appear upstream with this band, which this test does not pin.
        data = viewer_client.get(url(project.pk), {"task_id": str(chain["B"].pk)}).json()
        node = next(n for n in data["nodes"] if n["name"] == "B")
        assert node["is_critical"] is False
        assert node["total_float"]["value"] == 0
        assert node["band"] == "complete"

    def test_calendar_id_is_the_project_calendar_when_it_sets_one(
        self, viewer_client: APIClient, project: Project, chain: dict[str, Task]
    ) -> None:
        data = viewer_client.get(url(project.pk), {"task_id": str(chain["A"].pk)}).json()
        assert data["calendar_id"] == str(project.calendar_id)

    def test_calendar_id_is_inherited_from_the_program(
        self, user: object, project: Project, chain: dict[str, Task]
    ) -> None:
        prog_cal = Calendar.objects.create(name="Program cal")
        program = Program.objects.create(name="Prog", calendar=prog_cal)
        Project.objects.filter(pk=project.pk).update(program=program, calendar=None)
        client = _client(user, project, Role.VIEWER)
        data = client.get(url(project.pk), {"task_id": str(chain["A"].pk)}).json()
        assert data["calendar_id"] == str(prog_cal.pk)

    def test_calendar_id_is_inherited_from_the_workspace(
        self, user: object, project: Project, chain: dict[str, Task]
    ) -> None:
        ws_cal = Calendar.objects.create(name="Workspace cal")
        ws = Workspace.load()
        ws.calendar = ws_cal
        ws.save()
        Project.objects.filter(pk=project.pk).update(calendar=None)
        client = _client(user, project, Role.VIEWER)
        data = client.get(url(project.pk), {"task_id": str(chain["A"].pk)}).json()
        assert data["calendar_id"] == str(ws_cal.pk)

    def test_calendar_id_follows_the_workspace_when_overrides_are_locked(
        self, user: object, project: Project, chain: dict[str, Task]
    ) -> None:
        """INHERIT locks per-scope calendars: the workspace calendar wins over the project's."""
        from trueppm_api.apps.workspace.models import TermOverridePolicy

        ws_cal = Calendar.objects.create(name="Workspace cal")
        ws = Workspace.load()
        ws.calendar = ws_cal
        ws.calendar_override_policy = TermOverridePolicy.INHERIT
        ws.save()
        assert project.calendar_id is not None
        client = _client(user, project, Role.VIEWER)
        data = client.get(url(project.pk), {"task_id": str(chain["A"].pk)}).json()
        assert data["calendar_id"] == str(ws_cal.pk)

    def test_calendar_id_is_null_when_nothing_resolves(
        self, user: object, project: Project, chain: dict[str, Task]
    ) -> None:
        Project.objects.filter(pk=project.pk).update(calendar=None)
        client = _client(user, project, Role.VIEWER)
        data = client.get(url(project.pk), {"task_id": str(chain["A"].pk)}).json()
        assert data["calendar_id"] is None

    def test_non_driving_predecessors_are_counted_not_drawn(
        self, viewer_client: APIClient, project: Project, chain: dict[str, Task]
    ) -> None:
        e = Task.objects.create(project=project, name="E", duration=1)
        Dependency.objects.create(predecessor=chain["A"], successor=e, dep_type="FS", lag=0)
        Dependency.objects.create(predecessor=e, successor=chain["D"], dep_type="FS", lag=0)
        data = viewer_client.get(url(project.pk), {"task_id": str(chain["D"].pk)}).json()
        assert "E" not in {n["name"] for n in data["nodes"]}
        assert data["omitted_non_driving_count"] == 1

    def test_not_computable_response_keeps_the_same_shape(
        self, viewer_client: APIClient, project: Project
    ) -> None:
        backlog = Task.objects.create(
            project=project, name="B", duration=1, status=TaskStatus.BACKLOG
        )
        data = viewer_client.get(url(project.pk), {"task_id": str(backlog.pk)}).json()
        assert set(data) == set(ScheduleDrivingChainSerializer().fields)
        assert data["total_links"] == 0
        assert data["omitted_non_driving_count"] == 0

    def test_summary_task_is_not_computable(
        self, viewer_client: APIClient, project: Project
    ) -> None:
        phase = Task.objects.create(project=project, name="Phase", duration=1, wbs_path="1")
        Task.objects.create(project=project, name="Leaf", duration=4, wbs_path="1.1")
        data = viewer_client.get(url(project.pk), {"task_id": str(phase.pk)}).json()
        assert data["computable"] is False
        assert data["reason"] == "summary"

    def test_backlog_task_is_not_computable(
        self, viewer_client: APIClient, project: Project, chain: dict[str, Task]
    ) -> None:
        backlog = Task.objects.create(
            project=project, name="Someday", duration=2, status=TaskStatus.BACKLOG
        )
        res = viewer_client.get(url(project.pk), {"task_id": str(backlog.pk)})
        assert res.status_code == 200
        data = res.json()
        assert data["computable"] is False
        assert data["reason"] == "backlog"
        assert data["nodes"] == [] and data["edges"] == []
        assert "_provenance" in data

    @pytest.mark.parametrize("bad", ["0", "51", "x"])
    def test_invalid_depth_is_400(
        self, viewer_client: APIClient, project: Project, chain: dict[str, Task], bad: str
    ) -> None:
        res = viewer_client.get(url(project.pk), {"task_id": str(chain["A"].pk), "depth": bad})
        assert res.status_code == 400

    @pytest.mark.parametrize("task_id", ["not-a-uuid", "00000000-0000-0000-0000-000000000000"])
    def test_unknown_task_is_404(
        self, viewer_client: APIClient, project: Project, task_id: str
    ) -> None:
        assert viewer_client.get(url(project.pk), {"task_id": task_id}).status_code == 404

    def test_missing_task_id_is_400(self, viewer_client: APIClient, project: Project) -> None:
        assert viewer_client.get(url(project.pk)).status_code == 400


_SWEEP_MONDAY = date(2026, 3, 2)
# The seven weekdays as the data date, then no data date at all (resolved to a pinned
# "today"): the floor lands on a working day, on a weekend, and on the day the link lands.
_DATA_DATES = [_SWEEP_MONDAY + timedelta(days=i) for i in range(7)] + [None]
# A non-working day in the calendar: none, or the Monday a weekend-landing lag would
# otherwise snap to.
_EXCEPTION_DAYS = [None, date(2026, 3, 9)]


def _snap_to_working(day: date, exception: date | None) -> date:
    while day.weekday() >= 5 or day == exception:
        day += timedelta(days=1)
    return day


@pytest.mark.django_db
@pytest.mark.parametrize("exception", _EXCEPTION_DAYS, ids=lambda d: f"exc-{d}")
@pytest.mark.parametrize("data_date", _DATA_DATES, ids=lambda d: f"dd-{d}")
def test_builder_input_reports_every_link_that_alone_places_its_successor(
    project: Project,
    data_date: date | None,
    exception: date | None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A link whose calendar-day lag lands on a weekend still drives, via the API input (#4906).

    #4906 reported an empty ``driving_edges`` for ``Leaf(4d) -FS+1-> After`` built by
    ``_build_cpm_sched_inputs``. That shape was wrong in every release through 0.4.0
    (the #4537 fix is not in any tag) and is fixed on main; this sweeps the class
    through the real builder (calendar, data date, summary strip and expansion): every
    link type, lags whose landing day is a working day or a weekend, FS/FF out of a
    summary (SS/SF from a summary is refused, ADR-0024), the data date on each weekday
    or unset (``timezone.localdate`` pinned), and a calendar exception on the landing
    day. Whenever the successor starts after the data-date floor, nothing but the link
    placed it, so a driving edge into it must exist.
    """
    from django.utils import timezone
    from trueppm_scheduler import schedule

    from trueppm_api.apps.scheduling.views import _build_cpm_sched_project

    today = date(2026, 3, 7)  # a Saturday: an unset data date floors onto a weekend
    monkeypatch.setattr(timezone, "localdate", lambda *a, **k: today)
    project.status_date = data_date
    project.save(update_fields=["status_date"])
    if exception is not None:
        CalendarException.objects.create(
            calendar=project.calendar, exc_start=exception, exc_end=exception
        )

    floor = _snap_to_working(max(project.start_date, data_date or today), exception)
    checked = 0
    for via_summary in (False, True):
        for kind in ("FS", "SS", "FF", "SF"):
            if via_summary and kind in ("SS", "SF"):
                continue
            for leaf_days in (1, 4, 5):
                for lag in range(3):
                    Task.objects.filter(project=project).delete()
                    leaf = Task.objects.create(
                        project=project, name="Leaf", duration=leaf_days, wbs_path="1.1"
                    )
                    src = leaf
                    if via_summary:
                        src = Task.objects.create(
                            project=project, name="Phase", duration=1, wbs_path="1"
                        )
                    after = Task.objects.create(
                        project=project, name="After", duration=2, wbs_path="2"
                    )
                    Dependency.objects.create(
                        predecessor=src, successor=after, dep_type=kind, lag=lag
                    )
                    result = schedule(_build_cpm_sched_project(project, str(project.pk)))
                    placed = next(t for t in result.tasks if t.id == str(after.pk))
                    if placed.early_start <= floor:
                        continue
                    checked += 1
                    shape = (via_summary, kind, leaf_days, lag, placed.early_start)
                    assert any(
                        e.predecessor_id == str(leaf.pk) and e.successor_id == str(after.pk)
                        for e in result.driving_edges
                    ), shape
    # The sweep must reach the reported shape, not pass by skipping everything.
    assert checked >= 8


@pytest.mark.django_db
class TestDrivingChainThrottle:
    """One schedule() pass per call — throttled exactly like the derivation (#2839)."""

    def test_session_caller_is_throttled_by_cpm_on_read(
        self,
        viewer_client: APIClient,
        project: Project,
        chain: dict[str, Task],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        from rest_framework.throttling import ScopedRateThrottle

        monkeypatch.setitem(ScopedRateThrottle.THROTTLE_RATES, "cpm_on_read", "2/min")
        params = {"task_id": str(chain["B"].pk)}
        statuses = [viewer_client.get(url(project.pk), params).status_code for _ in range(3)]
        assert statuses == [200, 200, 429]

    def test_mcp_token_reads_and_is_throttled_by_compute_bucket(
        self,
        user: object,
        project: Project,
        chain: dict[str, Task],
        monkeypatch: pytest.MonkeyPatch,
    ) -> None:
        import secrets

        from rest_framework.throttling import ScopedRateThrottle

        from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
        from trueppm_api.apps.projects.models import SCOPE_MCP_READ, ApiToken

        ProjectMembership.objects.create(project=project, user=user, role=Role.VIEWER)
        raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
        ApiToken.objects.create(
            owner=user,
            name="mcp",
            scopes=[SCOPE_MCP_READ],
            token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
            token_hash=sha256_hex(raw),
            created_by=user,
        )
        monkeypatch.setitem(ScopedRateThrottle.THROTTLE_RATES, "mcp_read_compute", "1/min")
        client = APIClient()
        client.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
        params = {"task_id": str(chain["B"].pk)}
        statuses = [client.get(url(project.pk), params).status_code for _ in range(2)]
        assert statuses == [200, 429]


@pytest.mark.django_db
class TestInputHashLeavesVelocityOut:
    def test_changing_a_closed_sprints_points_keeps_the_hash(
        self, viewer_client: APIClient, project: Project, chain: dict[str, Task]
    ) -> None:
        sprint = Sprint.objects.create(
            project=project,
            name="Closed",
            start_date=date(2026, 2, 2),
            finish_date=date(2026, 2, 13),
            state=SprintState.COMPLETED,
            completed_points=21,
        )
        task_id = {"task_id": str(chain["B"].pk)}
        before = viewer_client.get(url(project.pk), task_id).json()["_provenance"]["input_hash"]

        sprint.completed_points = 34
        sprint.save(update_fields=["completed_points"])
        Task.objects.filter(pk=chain["C"].pk).update(story_points=8)
        cache.clear()
        after = viewer_client.get(url(project.pk), task_id).json()["_provenance"]["input_hash"]

        assert after == before

    def test_a_duration_change_still_moves_the_hash(
        self, viewer_client: APIClient, project: Project, chain: dict[str, Task]
    ) -> None:
        task_id = {"task_id": str(chain["B"].pk)}
        before = viewer_client.get(url(project.pk), task_id).json()["_provenance"]["input_hash"]

        Task.objects.filter(pk=chain["C"].pk).update(duration=5)
        cache.clear()
        after = viewer_client.get(url(project.pk), task_id).json()["_provenance"]["input_hash"]

        assert after != before


@pytest.mark.parametrize("wrap", [lambda doc: doc, lambda doc: {"mode": "x", "project": doc}])
def test_the_hash_leaves_velocity_out_of_every_document_shape(
    wrap: Callable[[object], dict],
) -> None:
    """The rule lives in the hash itself, so every ``stamp_answer`` call gets it."""

    def doc(samples: list[float] | None, points: int | None, days: int = 2) -> dict:
        return SchedProject(
            id="p",
            name="P",
            start_date=date(2026, 1, 5),
            calendar=SchedCalendar(),
            tasks=[SchedTask(id="t", name="T", duration=timedelta(days=days), story_points=points)],
            dependencies=[],
            velocity_samples=samples,
            sprint_length_days=10 if samples else None,
        ).to_dict()

    plain = canonical_input_hash(wrap(doc(None, None)))
    assert canonical_input_hash(wrap(doc([21.0, 34.0], 5))) == plain
    assert canonical_input_hash(wrap(doc(None, None, days=3))) != plain
