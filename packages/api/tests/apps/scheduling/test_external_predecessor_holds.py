"""Every single-project reader holds a task at its accepted cross-project predecessor.

Two projects in one program: B's only estimated task waits on a 40-day task in A. The
program pass stores B's dates with that link in the network. Each consumer that rebuilds
B alone must start from the same input: the Monte Carlo run and what-if, the schedule
what-if, the derivation, the driving chain, and the program P80 that reads the run.
Nothing may hold B while the link is still pending.
"""

from __future__ import annotations

import dataclasses
import random
import secrets
from datetime import date, timedelta
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.db import transaction
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import (
    SCOPE_MCP_READ,
    ApiToken,
    Calendar,
    Dependency,
    Program,
    Project,
    ProjectLifecycle,
    Task,
    TaskStatus,
)
from trueppm_api.apps.projects.program_rollup import p80_completion_entry
from trueppm_api.apps.projects.schedule_whatif import cache_version
from trueppm_api.apps.scheduling.calendars import compose_project_calendar
from trueppm_api.apps.scheduling.derivation_summary import finish_causes
from trueppm_api.apps.scheduling.models import MonteCarloRun
from trueppm_api.apps.scheduling.project_network import build_project_network
from trueppm_api.apps.scheduling.tasks import _run_program_schedule, _run_schedule
from trueppm_api.apps.scheduling.views import mc_latest_cache_key

User = get_user_model()
pytestmark = pytest.mark.django_db

START = date(2026, 3, 2)  # Monday
A1_FINISH = date(2026, 4, 24)  # 40 working days
B1_START, B1_FINISH = date(2026, 4, 27), date(2026, 5, 8)
#: Worlds per link type in the random comparison with the program pass.
RANDOM_WORLDS = 40
#: Days after START that a project may start: with the program, on the Monday two weeks
#: on, on a Wednesday, on the Saturday before a Monday, and after A1 is long finished.
START_OFFSETS = (0, 0, 14, 16, 12, 45)


@pytest.fixture(autouse=True)
def _clear_cache() -> None:
    cache.clear()


class World:
    """Projects A and B in one program, with B1 waiting on A1."""

    def __init__(self, *, pending: bool = False, dep_type: str = "FS", lag: int = 0) -> None:
        self.calendar = Calendar.objects.create(name="Standard")
        self.program = Program.objects.create(name="GA Launch")
        self.a = self.project("Security", "SEC")
        self.b = self.project("Marketing", "MKT")
        self.a1 = Task.objects.create(
            project=self.a, name="Security sign-off", duration=40, wbs_path="1"
        )
        self.b1 = Task.objects.create(
            project=self.b,
            name="Launch campaign",
            duration=10,
            wbs_path="1",
            optimistic_duration=8,
            most_likely_duration=10,
            pessimistic_duration=15,
        )
        self.link = self.connect(self.a1, self.b1, pending=pending, dep_type=dep_type, lag=lag)
        self.user = User.objects.create_user(username="pm", password="pw")
        ProjectMembership.objects.create(project=self.b, user=self.user, role=Role.SCHEDULER)
        self.client = APIClient()
        self.client.force_authenticate(self.user)

    def project(self, name: str, code: str, **extra: Any) -> Project:
        return Project.objects.create(
            name=name,
            code=code,
            start_date=START,
            status_date=START,
            calendar=self.calendar,
            program=self.program,
            **extra,
        )

    @staticmethod
    def connect(pred: Task, succ: Task, *, pending: bool = False, **extra: Any) -> Dependency:
        return Dependency.objects.create(
            predecessor=pred,
            successor=succ,
            pending_acceptance=pending,
            accepted_at=None if pending else timezone.now(),
            **extra,
        )

    def recalculate(self) -> World:
        """Store the dates the recompute would: merged when a link is accepted."""
        accepted = Dependency.live.filter(pending_acceptance=False).exclude(
            predecessor__project_id=self.b.pk, successor__project_id=self.b.pk
        )
        if accepted.exists():
            _run_program_schedule(str(self.program.pk))
        else:
            _run_schedule(str(self.a.pk))
            _run_schedule(str(self.b.pk))
        for obj in (self.a, self.b, self.a1, self.b1):
            obj.refresh_from_db()
        return self

    def url(self, path: str) -> str:
        return f"/api/v1/projects/{self.b.pk}/{path}"

    def get(self, path: str, **params: Any) -> Any:
        response = self.client.get(self.url(path), params)
        assert response.status_code == 200, response.data
        return response.data

    def forecast(self) -> Any:
        """Run and store B's forecast, then read it as every client does."""
        response = self.client.post(self.url("monte-carlo/"), {"n_simulations": 500})
        assert response.status_code in (200, 202), response.data
        return self.get("monte-carlo/latest/")

    def network(self) -> Any:
        rows = list(Task.committed.filter(project=self.b).select_related("sprint"))
        return build_project_network(self.b, rows, compose_project_calendar(self.b))


@pytest.fixture
def held() -> World:
    return World().recalculate()


@pytest.fixture
def pending() -> World:
    return World(pending=True).recalculate()


FIXED = {"links": 1, "links_without_dates": 0, "uncertainty_modeled": False}


def test_the_program_pass_stores_the_dates_these_tests_compare_with(held: World) -> None:
    assert (held.a1.early_finish, held.b1.early_start, held.b1.early_finish) == (
        A1_FINISH,
        B1_START,
        B1_FINISH,
    )


# --- Monte Carlo run --------------------------------------------------------


def test_forecast_is_never_before_the_stored_cpm_finish(held: World) -> None:
    data = held.forecast()
    assert data["cpm_finish"] == B1_FINISH.isoformat()
    assert B1_FINISH.isoformat() <= data["p50"] <= data["p80"] <= data["p95"]
    assert all(days >= 0 for days in data["delta_vs_cpm"].values())
    assert data["forecast_diagnostic"]["external_inputs"] == FIXED


def test_forecast_says_so_after_the_cache_entry_expires(held: World) -> None:
    held.forecast()
    cache.delete(mc_latest_cache_key(held.b.pk))
    data = held.get("monte-carlo/latest/")
    assert data["from_history"] is True
    assert data["forecast_diagnostic"]["external_inputs"] == FIXED
    why = held.get("schedule/derivation/", quantity="p80")
    assert why["external_inputs"] == FIXED


def test_a_pending_link_holds_nothing_in_the_forecast(pending: World) -> None:
    data = pending.forecast()
    assert data["cpm_finish"] == "2026-03-13"
    assert data["p95"] < "2026-04-01"
    assert data["forecast_diagnostic"]["external_inputs"] is None


# --- Monte Carlo what-if ----------------------------------------------------


def test_monte_carlo_whatif_starts_from_the_stored_schedule(held: World) -> None:
    data = held.get("monte-carlo/whatif/", task_id=str(held.b1.pk), duration_delta=5)
    assert data["current"]["cpm_finish"] == B1_FINISH.isoformat()
    assert data["whatif"]["cpm_finish"] == "2026-05-15"
    assert data["current"]["p50"] >= B1_FINISH.isoformat()
    assert data["external_inputs"] == FIXED


def test_monte_carlo_whatif_ignores_a_pending_link(pending: World) -> None:
    data = pending.get("monte-carlo/whatif/", task_id=str(pending.b1.pk), duration_delta=5)
    assert data["current"]["cpm_finish"] == "2026-03-13"
    assert data["external_inputs"] is None


def test_whatif_on_a_finish_side_link_keeps_the_finish_it_requires() -> None:
    """FF constrains the finish: a longer task starts earlier and finishes the same day."""
    world = World(dep_type="FF").recalculate()
    assert world.b1.early_finish == A1_FINISH
    data = world.get("monte-carlo/whatif/", task_id=str(world.b1.pk), duration_delta=5)
    assert data["current"]["cpm_finish"] == A1_FINISH.isoformat()
    assert data["whatif"]["cpm_finish"] == A1_FINISH.isoformat()


# --- Schedule what-if -------------------------------------------------------


def _move(world: World, task: Task, start: str, finish: str) -> Any:
    response = world.client.post(
        world.url("schedule/whatif/"),
        {
            "mode": "recompute",
            "moves": [{"task_id": str(task.pk), "start": start, "finish": finish}],
        },
        format="json",
    )
    assert response.status_code == 200, response.data
    return response.data["verdict"]["recompute"]


def test_a_move_later_moves_the_finish_and_one_too_early_does_not(held: World) -> None:
    later = _move(held, held.b1, "2026-05-04", "2026-05-15")
    assert str(later["finish"]["current"]) == B1_FINISH.isoformat()
    assert str(later["finish"]["whatif"]) == "2026-05-15"
    assert later["external_inputs"] == FIXED
    # The hold is an input: the other project still has not finished in March.
    earlier = _move(held, held.b1, "2026-03-09", "2026-03-20")
    assert str(earlier["finish"]["whatif"]) == B1_FINISH.isoformat()
    assert earlier["tasks_moved"] == 0


def test_schedule_whatif_ignores_a_pending_link(pending: World) -> None:
    verdict = _move(pending, pending.b1, "2026-03-09", "2026-03-20")
    assert str(verdict["finish"]["current"]) == "2026-03-13"
    assert str(verdict["finish"]["whatif"]) == "2026-03-20"
    assert verdict["external_inputs"] is None


def test_pulling_in_the_internal_driver_moves_a_task_down_to_its_hold() -> None:
    """The hold is what the link imposes, not the task's stored start.

    B1 waits on B0 (to 15 May) and on A1 (to 24 April). Shortening B0 must let B1 move
    earlier, and stop at the date A1 allows.
    """
    world = World()
    b0 = Task.objects.create(project=world.b, name="Creative", duration=55, wbs_path="2")
    Dependency.objects.create(predecessor=b0, successor=world.b1, dep_type="FS", lag=0)
    world.recalculate()
    assert world.b1.early_start == date(2026, 5, 18)
    data = world.get("monte-carlo/whatif/", task_id=str(b0.pk), duration_delta=-40)
    assert data["current"]["cpm_finish"] == "2026-05-29"
    assert data["whatif"]["cpm_finish"] == B1_FINISH.isoformat()


def test_the_whatif_cache_key_reads_the_other_end_of_the_link(held: World) -> None:
    before = cache_version(held.b)
    Task.objects.filter(pk=held.a1.pk).update(early_finish=date(2026, 5, 1))
    moved = cache_version(held.b)
    Dependency.objects.filter(pk=held.link.pk).update(pending_acceptance=True)
    assert len({before, moved, cache_version(held.b)}) == 3


def test_the_whatif_cache_key_reads_start_to_finish_links_into_the_other_end(
    held: World,
) -> None:
    """One frees a closed milestone from the project start without touching its row."""
    before = cache_version(held.b)
    link = _start_to_finish_into(held, held.a1, "scheduled")
    linked = cache_version(held.b)
    Task.objects.filter(pk=link.predecessor_id).update(status=TaskStatus.BACKLOG)
    dropped = cache_version(held.b)
    assert len({before, linked, dropped}) == 3


def test_the_whatif_cache_key_reads_beneath_a_summary_predecessor(held: World) -> None:
    """The link fans out to the summary's leaves, so what decides theirs decides it."""
    summary = Task.objects.create(project=held.a, name="Phase", duration=1, wbs_path="7")
    Task.objects.filter(pk=held.a1.pk).update(wbs_path="7.1")
    Dependency.objects.filter(pk=held.link.pk).update(predecessor=summary)
    before = cache_version(held.b)
    _start_to_finish_into(held, held.a1, "scheduled")
    linked = cache_version(held.b)
    Task.objects.filter(pk=held.a1.pk).update(actual_finish=A1_FINISH)
    assert len({before, linked, cache_version(held.b)}) == 3


def test_the_whatif_cache_key_reads_the_earliest_member_start(held: World) -> None:
    """It decides where a held milestone sits, and any member of the program can set it."""
    other = held.project("Facilities", "FAC")
    before = cache_version(held.b)
    Project.objects.filter(pk=other.pk).update(start_date=date(2026, 2, 2))
    earlier = cache_version(held.b)
    assert earlier != before
    # A draft is not in the program pass, so its start is not either.
    Project.objects.filter(pk=other.pk).update(lifecycle=ProjectLifecycle.DRAFT)
    assert cache_version(held.b) == before


# --- Derivation -------------------------------------------------------------


@pytest.mark.parametrize("quantity", ["early_start", "early_finish", "scheduled_start"])
def test_derivation_returns_the_stored_value_and_names_the_predecessor(
    held: World, quantity: str
) -> None:
    data = held.get("schedule/derivation/", task_id=str(held.b1.pk), quantity=quantity)
    assert data["value"] == getattr(held.b1, quantity).isoformat()
    (external,) = data["external_predecessors"]
    assert external["predecessor"]["title"] == "Security sign-off"
    assert external["predecessor"]["project_name"] == "Security"
    assert external["predecessor_qualified_id"].startswith("SEC-")
    assert external["is_driving"] is True
    assert sum(c["is_binding"] for c in data["contributions"]) == 1


def test_derivation_binds_the_start_to_the_external_link(held: World) -> None:
    data = held.get("schedule/derivation/", task_id=str(held.b1.pk), quantity="early_start")
    binding = data["binding"]
    assert (binding["kind"], binding["source_task_id"]) == ("predecessor_fs", str(held.a1.pk))
    assert binding["source_task_name"] == "Security sign-off"
    assert binding["source_qualified_id"].startswith("SEC-")
    assert binding["imposed_date"] == B1_START.isoformat()
    # Nobody set a start-no-earlier-than, so none is reported.
    assert "planned_start_snet" not in {c["kind"] for c in data["contributions"]}


def test_derivation_ignores_a_pending_link(pending: World) -> None:
    data = pending.get("schedule/derivation/", task_id=str(pending.b1.pk), quantity="early_finish")
    assert data["value"] == "2026-03-13"
    assert data["external_predecessors"] == []


def _as_agent(world: World, **scope: str) -> APIClient:
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    token = ApiToken.objects.create(
        owner=world.user,
        created_by=world.user,
        name="agent",
        token_hash=sha256_hex(raw),
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        expires_at=timezone.now() + timedelta(days=30),
        scopes=[SCOPE_MCP_READ],
    )
    if scope:
        response = world.client.patch(
            f"/api/v1/agents/{token.pk}/scope/", {"scope": scope}, format="json"
        )
        assert response.status_code == 200, response.data
    agent = APIClient()
    agent.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")
    return agent


def test_an_agent_is_not_told_about_a_project_closed_to_agents(held: World) -> None:
    Project.objects.filter(pk=held.a.pk).update(mcp_enabled=False)
    held.client = _as_agent(held)
    for path, params in (
        ("schedule/derivation/", {"quantity": "early_start"}),
        ("schedule/driving-chain/", {}),
    ):
        response = held.client.get(held.url(path), {"task_id": str(held.b1.pk), **params})
        assert response.status_code == 200, response.data
        body = response.content.decode()
        assert "Security" not in body and str(held.a1.pk) not in body and "SEC-" not in body
        (external,) = response.data["external_predecessors"]
        assert external["predecessor"] is None and external["is_driving"] is True


def test_an_agent_without_dependencies_keeps_the_caveat_and_loses_the_counts(held: World) -> None:
    held.forecast()
    held.client = _as_agent(held, dependencies="none")
    caveat = {"uncertainty_modeled": False}
    latest = held.get("monte-carlo/latest/")
    assert latest["forecast_diagnostic"]["external_inputs"] == caveat
    whatif = held.get("monte-carlo/whatif/", task_id=str(held.b1.pk), duration_delta=5)
    assert whatif["external_inputs"] == caveat
    # Twice: the second answer comes from the cache, which holds the whole payload.
    for _ in range(2):
        verdict = _move(held, held.b1, "2026-05-04", "2026-05-15")
        assert verdict["external_inputs"] == caveat


def test_the_finish_cause_does_not_call_the_hold_a_start_constraint(held: World) -> None:
    cause = finish_causes(held.b, {str(held.b1.pk): B1_FINISH})[str(held.b1.pk)]["cause"]
    assert cause is not None
    assert cause.startswith("Held by an accepted dependency from another project: 2026-04-27.")
    assert "Security" not in cause


# --- Driving chain ----------------------------------------------------------


def test_driving_chain_returns_stored_dates_and_names_the_predecessor(held: World) -> None:
    data = held.get("schedule/driving-chain/", task_id=str(held.b1.pk))
    (node,) = data["nodes"]
    assert (str(node["early_start"]), str(node["early_finish"])) == (
        B1_START.isoformat(),
        B1_FINISH.isoformat(),
    )
    (external,) = data["external_predecessors"]
    assert external["task_id"] == str(held.b1.pk)
    assert external["predecessor"]["id"] == str(held.a1.pk)
    assert (external["dep_type"], external["is_driving"]) == ("FS", True)


def test_driving_chain_ignores_a_pending_link(pending: World) -> None:
    data = pending.get("schedule/driving-chain/", task_id=str(pending.b1.pk))
    assert str(data["nodes"][0]["early_start"]) == START.isoformat()
    assert data["external_predecessors"] == []


# --- Program P80 ------------------------------------------------------------


def test_program_p80_is_not_before_the_member_cpm_finish(held: World) -> None:
    held.forecast()
    entry = p80_completion_entry([held.a.pk, held.b.pk])
    assert entry["value"] >= B1_FINISH.isoformat()
    assert entry["projects_ignoring_external_links"] == 0


@pytest.mark.parametrize("epoch", [None, 1])
def test_program_p80_names_a_run_that_ignored_the_link(held: World, epoch: int | None) -> None:
    held.forecast()
    MonteCarloRun.objects.update(engine_epoch=epoch)
    entry = p80_completion_entry([held.a.pk, held.b.pk])
    assert entry["projects_ignoring_external_links_ids"] == [str(held.b.pk)]
    # A project nobody holds is not at fault, however old its run is.
    Dependency.objects.filter(pk=held.link.pk).update(pending_acceptance=True)
    entry = p80_completion_entry([held.a.pk, held.b.pk])
    assert entry["projects_ignoring_external_links"] == 0


# --- What holds, and what does not ------------------------------------------


@pytest.mark.parametrize("dep_type", ["FS", "SS", "FF"])
@pytest.mark.parametrize("lag", [0, 3, -4])
def test_the_hold_reproduces_the_stored_dates(dep_type: str, lag: int) -> None:
    from trueppm_scheduler import schedule

    from trueppm_api.apps.scheduling.views import _build_cpm_sched_project

    world = World(dep_type=dep_type, lag=lag).recalculate()
    result = schedule(_build_cpm_sched_project(world.b, str(world.b.pk)))
    b1 = next(t for t in result.tasks if t.id == str(world.b1.pk))
    assert (b1.early_start, b1.early_finish) == (world.b1.early_start, world.b1.early_finish)


def test_the_later_of_the_tasks_own_constraint_and_the_hold_wins() -> None:
    world = World()
    Task.objects.filter(pk=world.b1.pk).update(planned_start=date(2026, 6, 1))
    world.recalculate()
    data = world.get("schedule/derivation/", task_id=str(world.b1.pk), quantity="early_start")
    assert data["value"] == "2026-06-01"
    assert data["binding"]["kind"] == "planned_start_snet"
    assert data["external_predecessors"][0]["is_driving"] is False


@pytest.mark.parametrize(
    "change",
    ["draft_predecessor", "trashed_predecessor", "backlog_predecessor", "deleted_link", "finished"],
)
def test_what_the_program_pass_leaves_out_holds_nothing(held: World, change: str) -> None:
    if change == "draft_predecessor":
        Project.objects.filter(pk=held.a.pk).update(lifecycle=ProjectLifecycle.DRAFT)
    elif change == "trashed_predecessor":
        Project.objects.filter(pk=held.a.pk).update(is_deleted=True)
    elif change == "backlog_predecessor":
        Task.objects.filter(pk=held.a1.pk).update(status=TaskStatus.BACKLOG)
    elif change == "deleted_link":
        Dependency.objects.filter(pk=held.link.pk).update(is_deleted=True)
    else:
        Task.objects.filter(pk=held.b1.pk).update(
            percent_complete=100, actual_start=START, actual_finish=date(2026, 3, 13)
        )
    (task,) = held.network().graph.tasks
    assert task.planned_start is None


@pytest.mark.parametrize("draft", [False, True])
def test_an_early_drop_is_saved_and_only_an_active_project_holds_it(
    held: World, draft: bool
) -> None:
    """The browser cannot see that a project is a draft, so it sends the drop either way."""
    if draft:
        Project.objects.filter(pk=held.a.pk).update(lifecycle=ProjectLifecycle.DRAFT)
    ProjectMembership.objects.filter(project=held.b, user=held.user).update(role=Role.ADMIN)
    drop = date(2026, 3, 16)
    response = held.client.patch(
        f"/api/v1/tasks/{held.b1.pk}/", {"planned_start": drop.isoformat()}, format="json"
    )
    assert response.status_code == 200, response.data
    if draft:
        _run_schedule(str(held.b.pk))
    else:
        _run_program_schedule(str(held.program.pk))
    held.b1.refresh_from_db()
    assert held.b1.planned_start == drop
    assert held.b1.early_start == (drop if draft else B1_START)


def test_a_summary_link_holds_the_leaves_and_cites_the_linked_task() -> None:
    world = World()
    # A1 becomes a phase over one leaf, B1 a phase over two.
    leaf = Task.objects.create(project=world.a, name="Pen test", duration=40, wbs_path="1.1")
    kids = [
        Task.objects.create(project=world.b, name=f"Ad {i}", duration=5, wbs_path=f"1.{i}")
        for i in (1, 2)
    ]
    world.recalculate()
    floors = {t.id: t.planned_start for t in world.network().graph.tasks}
    assert floors == {str(k.pk): B1_START for k in kids}
    data = world.get("schedule/derivation/", task_id=str(kids[0].pk), quantity="early_start")
    assert data["binding"]["source_task_id"] == str(world.a1.pk)
    # The leaf is the other project's detail; only the linked task is on the card.
    assert leaf.name not in str(data)


def test_a_held_milestone_keeps_its_stored_day_and_its_successor_starts_after_it() -> None:
    world = World()
    Task.objects.filter(pk=world.b1.pk).update(is_milestone=True, duration=0)
    after = Task.objects.create(project=world.b, name="Report", duration=3, wbs_path="2")
    Dependency.objects.create(predecessor=world.b1, successor=after, dep_type="FS", lag=0)
    world.recalculate()
    after.refresh_from_db()
    assert (world.b1.early_finish, after.early_start) == (A1_FINISH, B1_START)
    gate = world.get("schedule/derivation/", task_id=str(world.b1.pk), quantity="early_finish")
    assert gate["value"] == A1_FINISH.isoformat()
    assert gate["binding"]["source_task_id"] == str(world.a1.pk)
    report = world.get("schedule/derivation/", task_id=str(after.pk), quantity="early_start")
    assert report["value"] == B1_START.isoformat()


def test_a_predecessor_with_no_dates_is_reported_not_guessed() -> None:
    world = World()
    _run_schedule_solo(world.b)
    network = world.network()
    assert network.external_inputs == {
        "links": 1,
        "links_without_dates": 1,
        "uncertainty_modeled": False,
    }
    assert network.graph.tasks[0].planned_start is None


def _run_schedule_solo(project: Project) -> None:
    """Leave every date as created: neither project has been scheduled yet."""
    assert not Task.objects.filter(project=project, early_start__isnull=False).exists()


def test_a_project_outside_a_program_costs_no_extra_query(
    held: World, django_assert_num_queries: Any
) -> None:
    from trueppm_api.apps.scheduling.project_network import accepted_external_links

    held.b.program = None
    with django_assert_num_queries(0):
        assert accepted_external_links(held.b) == []


def _extra_links(world: World, count: int) -> None:
    """``count`` more B tasks, each waiting on its own A task, then the stored dates."""
    for i in range(count):
        pred = Task.objects.create(project=world.a, name=f"A-{i}", duration=3, wbs_path=f"{i + 2}")
        succ = Task.objects.create(project=world.b, name=f"B-{i}", duration=2, wbs_path=f"{i + 2}")
        world.connect(pred, succ)
    world.recalculate()


def _query_count(world: World, path: str, **params: Any) -> int:
    from django.db import connection
    from django.test.utils import CaptureQueriesContext

    cache.clear()
    world.get(path, **params)  # warm one-off lookups (workspace singleton, content types)
    cache.clear()
    with CaptureQueriesContext(connection) as ctx:
        world.get(path, **params)
    return len(ctx.captured_queries)


@pytest.mark.parametrize("path", ["schedule/derivation/", "schedule/driving-chain/"])
def test_reading_external_links_costs_no_query_per_link(held: World, path: str) -> None:
    """Query count must not grow with the number of accepted links (no N+1)."""
    params: dict[str, Any] = {"task_id": str(held.b1.pk)}
    if "derivation" in path:
        params["quantity"] = "early_start"
    base = _query_count(held, path, **params)
    _extra_links(held, 8)
    assert _query_count(held, path, **params) <= base + 2


def test_a_viewer_of_b_without_a_membership_sees_only_the_shared_card(held: World) -> None:
    """The predecessor appears as the ADR-0120 D5 card and nothing else of project A."""
    viewer = User.objects.create_user(username="viewer-b", password="pw")
    ProjectMembership.objects.create(project=held.b, user=viewer, role=Role.VIEWER)
    held.client.force_authenticate(viewer)
    data = held.get("schedule/derivation/", task_id=str(held.b1.pk), quantity="early_start")
    (external,) = data["external_predecessors"]
    assert set(external["predecessor"]) <= {
        "id",
        "title",
        "hex_id",
        "project_id",
        "project_name",
        "is_milestone",
        "early_start",
        "early_finish",
        "is_critical",
        "milestone_at_day_end",
    }
    assert "description" not in str(data) and "assignee" not in str(external)


# --- Every link type, against the stored row ---------------------------------


def _readings(world: World) -> dict[str, Any]:
    """B1's dates as each reader reports them, plus B's finish, as ISO strings."""
    chain = world.get("schedule/driving-chain/", task_id=str(world.b1.pk))
    (node,) = [n for n in chain["nodes"] if n["task_id"] == str(world.b1.pk)]
    derived = {
        q: world.get("schedule/derivation/", task_id=str(world.b1.pk), quantity=q)
        for q in ("early_start", "early_finish")
    }
    mc = world.get("monte-carlo/latest/")
    # A move to where the task already is, so both sides are the stored schedule.
    same = _move(
        world, world.b1, world.b1.early_start.isoformat(), world.b1.early_finish.isoformat()
    )
    return {
        "chain": (str(node["early_start"]), str(node["early_finish"])),
        "chain_finish": str(chain["project_finish"]),
        "derivation": tuple(d["value"] for d in derived.values()),
        "driving": {
            *(d["external_predecessors"][0]["is_driving"] for d in derived.values()),
            chain["external_predecessors"][0]["is_driving"],
        },
        "nodes": [n["task_id"] for n in chain["nodes"]],
        "critical": same["critical_path"],
        "whatif_finish": str(same["finish"]["current"]),
        "cpm_finish": mc["cpm_finish"],
        "p50": mc["p50"],
        "p95": mc["p95"],
        "delta_vs_cpm": mc["delta_vs_cpm"],
    }


@pytest.mark.parametrize("dep_type", ["FS", "SS", "FF", "SF"])
@pytest.mark.parametrize("milestone", [False, True], ids=["work", "milestone"])
def test_every_reader_reports_the_stored_dates(dep_type: str, milestone: bool) -> None:
    world = World(dep_type=dep_type, lag=4)
    fixed = {f"{p}_duration": None for p in ("optimistic", "most_likely", "pessimistic")}
    Task.objects.filter(pk=world.b1.pk).update(
        **fixed, **({"is_milestone": True, "duration": 0} if milestone else {})
    )
    world.recalculate()
    world.forecast()
    stored = (world.b1.early_start.isoformat(), world.b1.early_finish.isoformat())
    got = _readings(world)
    assert got["chain"] == got["derivation"] == stored
    finish = {got[k] for k in ("chain_finish", "whatif_finish", "cpm_finish", "p50", "p95")}
    # Nothing in B varies, so the forecast is the stored finish as well.
    assert finish == {stored[1]}
    assert got["delta_vs_cpm"] == {"p50": 0, "p80": 0, "p95": 0}
    assert got["driving"] == {True}
    # The anchor that holds B1 is engine input, never a task anyone is shown.
    assert got["nodes"] == [str(world.b1.pk)]
    assert got["critical"]["joins"] == got["critical"]["leaves"] == []


def test_a_milestone_waiting_on_finished_work_is_not_forecast_a_day_late() -> None:
    """The end of Friday stays the end of Friday in every reader, not the start of Monday."""
    world = World()
    Task.objects.filter(pk=world.b1.pk).update(
        is_milestone=True,
        duration=0,
        optimistic_duration=None,
        most_likely_duration=None,
        pessimistic_duration=None,
    )
    world.recalculate()
    data = world.forecast()
    assert world.b1.milestone_at_day_end is True
    assert {data[k] for k in ("cpm_finish", "p50", "p80", "p95")} == {A1_FINISH.isoformat()}
    assert data["cpm_finish_at_day_start"] is data["p50_at_day_start"] is False
    whatif = _move(world, world.b1, "2026-05-04", "2026-05-04")
    assert str(whatif["finish"]["current"]) == A1_FINISH.isoformat()
    assert str(whatif["finish"]["whatif"]) == "2026-05-04"


def test_a_start_to_finish_link_places_work_before_the_project_start() -> None:
    """The engine lifts the project start off an SF successor, so the hold must too."""
    world = World(dep_type="SF").recalculate()
    assert (world.b1.early_start, world.b1.early_finish) == (date(2026, 2, 16), date(2026, 2, 27))
    data = world.get("schedule/derivation/", task_id=str(world.b1.pk), quantity="early_finish")
    assert data["value"] == "2026-02-27"
    assert data["binding"]["source_task_id"] == str(world.a1.pk)
    assert data["binding"]["dep_type"] == "SF"
    # Longer work still finishes on the day the link requires: it starts earlier.
    whatif = world.get("monte-carlo/whatif/", task_id=str(world.b1.pk), duration_delta=5)
    assert whatif["current"]["cpm_finish"] == whatif["whatif"]["cpm_finish"] == "2026-02-27"
    assert whatif["current"]["critical_path"] == [str(world.b1.pk)]


def test_a_short_sample_on_a_finish_side_link_does_not_finish_before_the_link() -> None:
    """The bound is on the finish, so no simulated run of shorter work beats it."""
    world = World(dep_type="FF")
    Task.objects.filter(pk=world.b1.pk).update(optimistic_duration=2, most_likely_duration=8)
    world.recalculate()
    data = world.forecast()
    assert data["cpm_finish"] == A1_FINISH.isoformat()
    assert {data["p50"], data["p80"], data["p95"]} == {A1_FINISH.isoformat()}


def test_the_anchor_does_not_count_toward_the_simulation_cap(settings: Any) -> None:
    """A project at the cap is not refused because another project holds one of its tasks."""
    settings.MC_TASK_CAP = 1
    world = World(dep_type="FF").recalculate()
    assert len(world.network().graph.tasks) == 2
    assert world.forecast()["p50"] == A1_FINISH.isoformat()
    assert MonteCarloRun.objects.get(project=world.b).task_count == 1
    whatif = world.get("monte-carlo/whatif/", task_id=str(world.b1.pk), duration_delta=1)
    assert whatif["whatif"]["cpm_finish"] == A1_FINISH.isoformat()


def test_the_bug_report_file_reproduces_a_held_date_and_names_nobody() -> None:
    from trueppm_scheduler import schedule
    from trueppm_scheduler.models import Project as SchedProject

    from trueppm_api.apps.scheduling.bug_report import redact_engine_input
    from trueppm_api.apps.scheduling.views import _build_cpm_sched_project

    world = World(dep_type="SF").recalculate()
    exported = redact_engine_input(_build_cpm_sched_project(world.b, str(world.b.pk)).to_dict())
    placed = {t.id: t.early_finish for t in schedule(SchedProject.from_dict(exported)).tasks}
    assert placed[str(world.b1.pk)] == world.b1.early_finish
    assert "Security" not in str(exported) and str(world.a1.pk) not in str(exported)


@pytest.fixture
def unschedulable() -> World:
    """B1 became a phase after its finish-to-finish link was accepted: the engine refuses it."""
    world = World().recalculate()
    Task.objects.create(project=world.b, name="Copy", duration=5, wbs_path="1.1")
    Dependency.objects.filter(pk=world.link.pk).update(dep_type="FF")
    return world


def test_a_refused_external_link_does_not_hide_a_loop_in_this_project(
    unschedulable: World,
) -> None:
    world = unschedulable
    clean = world.get("schedule/feasibility/")
    assert (clean["computable"], clean["code"]) == (True, None)
    x, y = (
        Task.objects.create(project=world.b, name=name, duration=5, wbs_path=path)
        for name, path in (("X", "2"), ("Y", "3"))
    )
    for pred, succ in ((x, y), (y, x)):
        Dependency.objects.create(predecessor=pred, successor=succ, dep_type="FS", lag=0)
    data = world.get("schedule/feasibility/")
    assert (data["computable"], data["code"]) == (False, "cyclic_dependency")
    assert {t["name"] for t in data["cycle"]} == {"X", "Y"}


def test_the_bug_report_file_says_when_it_leaves_external_links_out(unschedulable: World) -> None:
    data = unschedulable.get("schedule/bug-report-export/")
    assert data["external_links_omitted"] is True
    (task,) = data["engine_input"]["tasks"]
    assert task["planned_start"] is None
    # Its own network at fault: still a 400, not a file blaming the other project.
    x = Task.objects.create(project=unschedulable.b, name="X", duration=1, wbs_path="2")
    Dependency.objects.create(predecessor=unschedulable.b1, successor=x, dep_type="SF", lag=0)
    refused = unschedulable.client.get(unschedulable.url("schedule/bug-report-export/"))
    assert refused.status_code == 400


def test_the_bug_report_file_with_a_hold_leaves_nothing_out(held: World) -> None:
    data = held.get("schedule/bug-report-export/")
    assert data["external_links_omitted"] is False
    assert data["engine_input"]["tasks"][0]["planned_start"] == B1_START.isoformat()


def test_two_links_of_different_sides_hold_both_ends() -> None:
    """One link bounds B1's start and the other its finish; each keeps its own bound."""
    world = World(dep_type="SS", lag=7)
    other = Task.objects.create(project=world.a, name="Audit", duration=45, wbs_path="2")
    world.connect(other, world.b1, dep_type="FF")
    world.recalculate()
    _compare_with_the_program_pass(world, 0)
    data = world.get("schedule/driving-chain/", task_id=str(world.b1.pk))
    driving = {e["dep_type"]: e["is_driving"] for e in data["external_predecessors"]}
    assert driving == {"FF": True, "SS": False}


@pytest.mark.parametrize("dep_type", ["FS", "SS", "FF", "SF"])
def test_a_milestone_linked_to_before_the_project_start_hands_on_the_same_instant(
    dep_type: str,
) -> None:
    """A lead puts the instant before 2 March, where the engine drops a start floor."""
    world = World(dep_type=dep_type, lag=-5)
    Task.objects.filter(pk=world.a1.pk).update(duration=1)
    Task.objects.filter(pk=world.b1.pk).update(is_milestone=True, duration=0)
    after = Task.objects.create(project=world.b, name="Report", duration=3, wbs_path="2")
    Dependency.objects.create(predecessor=world.b1, successor=after, dep_type="FS", lag=9)
    _compare_with_the_program_pass(world.recalculate(), 0)


def _gate_behind_a_milestone_the_start_holds(
    dep_type: str, lag: int, start: date, *, gate_in_a: bool, second: bool = False
) -> tuple[World, Task]:
    """``(world, held)``: ``held`` is shown on the program's first day and links from
    before it. The gate behind it has a start-to-finish link in, so no project start
    holds it, and it reads that earlier point and which edge of a day it is on."""
    world = World(dep_type=dep_type, lag=0 if gate_in_a else lag)
    Project.objects.filter(program=world.program).update(start_date=start, status_date=start)
    held, lead = (world.a1, lag) if gate_in_a else (world.b1, 0)
    fixed = {f"{p}_duration": None for p in ("optimistic", "most_likely", "pessimistic")}
    Task.objects.filter(pk__in=[world.a1.pk, world.b1.pk]).update(
        is_milestone=True, duration=0, planned_start=None, **fixed
    )
    if gate_in_a:
        first = Task.objects.create(
            project=world.a, name="Kickoff", duration=0, is_milestone=True, wbs_path="2"
        )
        Dependency.objects.create(predecessor=first, successor=held, dep_type="FS", lag=lead)
    aside = Task.objects.create(project=world.b, name="Aside", duration=1, wbs_path="3")
    gate = world.b1
    if not gate_in_a:
        gate = Task.objects.create(
            project=world.b, name="Gate", duration=0, is_milestone=True, wbs_path="2"
        )
        Dependency.objects.create(predecessor=held, successor=gate, dep_type="FS")
    Dependency.objects.create(predecessor=aside, successor=gate, dep_type="SF", lag=-10)
    if second:
        # Its lead makes the external-only pass start well before the program does.
        other = Task.objects.create(project=world.a, name="Other", duration=2, wbs_path="4")
        behind = Task.objects.create(project=world.b, name="Behind", duration=2, wbs_path="5")
        world.connect(other, behind, dep_type="FS", lag=-5)
    return world.recalculate(), held


def _close_on_its_shown_day(world: World, milestone: Task, days_after: int = 0) -> None:
    """Sign ``milestone`` off on the day it is shown, or near it, and recalculate."""
    milestone.refresh_from_db()
    day = milestone.early_start + timedelta(days=days_after)
    Task.objects.filter(pk=milestone.pk).update(
        percent_complete=100, actual_start=day, actual_finish=day
    )
    world.recalculate()


def _shown(world: World) -> dict[str, tuple[Any, ...]]:
    rows = Task.objects.filter(project__program=world.program)
    return {t.name: (t.early_start, t.early_finish, t.milestone_at_day_end) for t in rows}


#: A Wednesday, where a two-day lead reaches back to a Monday, and a Monday, where it
#: reaches back over the weekend.
HELD_STARTS = [date(2026, 3, 4), START]


@pytest.mark.parametrize("dep_type", ["FS", "SS", "FF", "SF"])
@pytest.mark.parametrize("lag", [-2, -1, 0])
@pytest.mark.parametrize("start", HELD_STARTS, ids=["wednesday", "monday"])
def test_a_milestone_the_program_start_holds_hands_on_the_edge_it_links_from(
    dep_type: str, lag: int, start: date
) -> None:
    world, _ = _gate_behind_a_milestone_the_start_holds(dep_type, lag, start, gate_in_a=False)
    _compare_with_the_program_pass(world, 0)


@pytest.mark.parametrize("dep_type", ["FS", "SS", "FF", "SF"])
@pytest.mark.parametrize("lag", [-2, -1, 0])
@pytest.mark.parametrize("start", HELD_STARTS, ids=["wednesday", "monday"])
@pytest.mark.parametrize("second", [False, True], ids=["one-link", "two-links"])
def test_a_held_milestone_in_the_other_project_hands_on_its_edge_open_and_closed(
    dep_type: str, lag: int, start: date, second: bool
) -> None:
    """Signing it off on the day it is shown moves nothing, for any reader."""
    world, held = _gate_behind_a_milestone_the_start_holds(
        dep_type, lag, start, gate_in_a=True, second=second
    )
    _compare_with_the_program_pass(world, 0)
    before = _shown(world)
    _close_on_its_shown_day(world, held)
    assert _shown(world) == before
    _compare_with_the_program_pass(world, 1)


def _start_to_finish_into(world: World, held: Task, source: str) -> Dependency:
    """A start-to-finish link into ``held``, from a task the program pass may leave out."""
    project = world.a
    if source not in ("scheduled", "backlog"):
        project = world.project("Facilities", "FAC")
    pred = Task.objects.create(project=project, name="Dropped", duration=1, wbs_path="9")
    changes: dict[str, dict[str, Any]] = {
        "draft": {"lifecycle": ProjectLifecycle.DRAFT},
        "trashed": {"is_deleted": True},
        "other-program": {"program": Program.objects.create(name="Elsewhere")},
    }
    if source == "backlog":
        Task.objects.filter(pk=pred.pk).update(status=TaskStatus.BACKLOG)
    elif source in changes:
        Project.objects.filter(pk=project.pk).update(**changes[source])
    return world.connect(pred, held, dep_type="SF", lag=-10)


@pytest.mark.parametrize("source", ["backlog", "draft", "trashed", "other-program", "scheduled"])
@pytest.mark.parametrize("dep_type", ["FS", "SS"])
@pytest.mark.parametrize("start", HELD_STARTS, ids=["wednesday", "monday"])
def test_only_a_scheduled_start_to_finish_link_frees_a_closed_milestone(
    source: str, dep_type: str, start: date
) -> None:
    """The program pass drops a link from a task it does not schedule, so the project
    start still holds the milestone and it still hands on the edge from before that."""
    world, held = _gate_behind_a_milestone_the_start_holds(dep_type, -2, start, gate_in_a=True)
    _start_to_finish_into(world, held, source)
    world.recalculate()
    _close_on_its_shown_day(world, held)
    _compare_with_the_program_pass(world, 0)


@pytest.mark.parametrize("lag", [-2, -1, 0])
@pytest.mark.parametrize("start", HELD_STARTS, ids=["wednesday", "monday"])
@pytest.mark.parametrize("days_after", [-2, 1, 3, 5])
def test_a_milestone_closed_on_another_day_hands_on_that_day(
    lag: int, start: date, days_after: int
) -> None:
    """Its stored midnight is still the one from before it was closed, so a reader that
    takes it at its word puts the successor back where it was."""
    world, held = _gate_behind_a_milestone_the_start_holds("FS", lag, start, gate_in_a=True)
    before = _shown(world)
    _close_on_its_shown_day(world, held, days_after)
    assert _shown(world) != before
    _compare_with_the_program_pass(world, 0)


@pytest.mark.parametrize("second", [False, True], ids=["one-link", "two-links"])
def test_the_readers_answer_behind_a_closed_milestone_the_start_holds(second: bool) -> None:
    """The derivation and the driving chain, over HTTP: both failed with a 500."""
    world, held = _gate_behind_a_milestone_the_start_holds(
        "FS", -2, START, gate_in_a=True, second=second
    )
    _close_on_its_shown_day(world, held)
    stored = world.b1.early_start.isoformat()
    assert stored == "2026-02-27"
    why = world.get("schedule/derivation/", task_id=str(world.b1.pk), quantity="early_start")
    assert (why["value"], why["binding"]["source_task_id"]) == (stored, str(held.pk))
    chain = world.get("schedule/driving-chain/", task_id=str(world.b1.pk))
    assert [str(n["early_start"]) for n in chain["nodes"]] == [stored]


def test_a_held_date_nothing_explains_names_no_cause() -> None:
    """When the external-only pass disagrees and no term of this project's own gives the
    date, the derivation keeps the value and says nothing binds it. It never cites the
    anchor, credits the link with a date it did not give, or raises."""
    from trueppm_api.apps.scheduling.views import _build_cpm_sched_project

    world, _ = _gate_behind_a_milestone_the_start_holds("FS", -2, START, gate_in_a=True)
    network = world.network()
    outside = network.imposed.result
    moved = [
        dataclasses.replace(
            t, early_start=t.early_start - timedelta(days=7), early_finish=t.early_finish
        )
        if t.id == str(world.b1.pk)
        else t
        for t in outside.tasks
    ]
    network = dataclasses.replace(
        network,
        imposed=dataclasses.replace(
            network.imposed, result=dataclasses.replace(outside, tasks=moved)
        ),
    )
    derived = network.derive(
        _build_cpm_sched_project(world.b, str(world.b.pk)), str(world.b1.pk), "early_start"
    )
    assert derived.value == world.b1.early_start.isoformat()
    assert derived.binding is None
    assert not any(c.is_binding for c in derived.contributions)
    assert not {c.source_task_id for c in derived.contributions} & network.anchor_ids


#: (B's start, A1's duration, the lag after B1, the stored start of the work after it)
LATER_STARTS = [
    pytest.param(date(2026, 4, 16), 5, 14, date(2026, 4, 30), id="midweek"),
    # The weekend before a Monday start is part of it: the lag counts from Saturday.
    pytest.param(date(2026, 3, 16), 5, 10, date(2026, 3, 24), id="monday"),
    pytest.param(date(2026, 3, 14), 5, 10, date(2026, 3, 24), id="saturday"),
]


def _milestone_in_a_later_project(
    dep_type: str, start: date, lead_duration: int, lag: int
) -> tuple[World, Task]:
    """B1 is a gate in a project that starts after A1, its only predecessor, is done."""
    world = World(dep_type=dep_type)
    Project.objects.filter(pk=world.b.pk).update(start_date=start)
    Task.objects.filter(pk=world.a1.pk).update(duration=lead_duration)
    Task.objects.filter(pk=world.b1.pk).update(
        is_milestone=True,
        duration=0,
        optimistic_duration=None,
        most_likely_duration=None,
        pessimistic_duration=None,
    )
    after = Task.objects.create(project=world.b, name="Report", duration=10, wbs_path="2")
    Dependency.objects.create(predecessor=world.b1, successor=after, dep_type="FS", lag=lag)
    world.recalculate()
    after.refresh_from_db()
    return world, after


@pytest.mark.parametrize("dep_type", ["FS", "SS", "FF"])
@pytest.mark.parametrize(("start", "lead_duration", "lag", "after_start"), LATER_STARTS)
def test_a_held_milestone_does_not_hand_on_an_instant_before_its_project_starts(
    dep_type: str, start: date, lead_duration: int, lag: int, after_start: date
) -> None:
    """The program pass holds the gate at its own project's start; so must every reader."""
    world, after = _milestone_in_a_later_project(dep_type, start, lead_duration, lag)
    assert after.early_start == after_start
    stored = after.early_finish.isoformat()
    data = world.forecast()
    assert {data[k] for k in ("cpm_finish", "p50", "p80", "p95")} == {stored}
    assert data["delta_vs_cpm"] == {"p50": 0, "p80": 0, "p95": 0}
    assert p80_completion_entry([world.a.pk, world.b.pk])["value"] == stored
    for quantity in ("early_start", "early_finish"):
        why = world.get("schedule/derivation/", task_id=str(after.pk), quantity=quantity)
        assert why["value"] == getattr(after, quantity).isoformat()
    chain = world.get("schedule/driving-chain/", task_id=str(after.pk))
    assert str(chain["project_finish"]) == stored
    whatif = world.get("monte-carlo/whatif/", task_id=str(after.pk), duration_delta=1)
    assert whatif["current"]["cpm_finish"] == whatif["current"]["p95"] == stored
    same = _move(world, after, after.early_start.isoformat(), stored)
    assert str(same["finish"]["current"]) == str(same["finish"]["whatif"]) == stored


def test_a_gate_whose_project_starts_after_its_predecessor_is_bound_by_that_start() -> None:
    """The other project is long done, so the derivation must not say it drives the gate."""
    world, _ = _milestone_in_a_later_project("FS", date(2026, 3, 16), 5, 2)
    data = world.get("schedule/derivation/", task_id=str(world.b1.pk), quantity="early_start")
    assert data["value"] == "2026-03-16"
    assert data["binding"]["kind"] == "project_start"
    assert sum(c["is_binding"] for c in data["contributions"]) == 1
    (external,) = data["external_predecessors"]
    assert external["is_driving"] is False


def test_a_gate_with_a_start_to_finish_link_inside_a_later_project_may_precede_its_start() -> None:
    """Such a link takes the project start off the gate, in the program pass as well."""
    world, _ = _milestone_in_a_later_project("FS", date(2026, 4, 16), 5, 14)
    inside = Task.objects.create(project=world.b, name="Handover", duration=3, wbs_path="3")
    Dependency.objects.create(predecessor=inside, successor=world.b1, dep_type="SF", lag=0)
    world.recalculate()
    assert world.b1.early_finish == date(2026, 4, 15)
    _compare_with_the_program_pass(world, 0)


def test_a_started_gate_on_the_project_start_keeps_the_link_not_its_recorded_start() -> None:
    """On a Wednesday: the day before is worked, so no weekend hides the difference."""
    world = World(dep_type="SS")
    Project.objects.filter(program=world.program).update(start_date=date(2026, 3, 4))
    Task.objects.filter(pk=world.b1.pk).update(
        is_milestone=True, duration=0, actual_start=date(2026, 2, 26)
    )
    after = Task.objects.create(project=world.b, name="Report", duration=3, wbs_path="2")
    Dependency.objects.create(predecessor=world.b1, successor=after, dep_type="FS", lag=2)
    world.recalculate()
    after.refresh_from_db()
    assert after.early_start == date(2026, 3, 6)
    _compare_with_the_program_pass(world, 0)


def _random_world(rnd: random.Random, dep_type: str) -> World:
    """A B1 waiting on A1, with random progress, lags, project starts and calendars.

    Some worlds add a second accepted link, or work inside B that B1 also waits on. That
    work is never a milestone: one with no accepted link of its own, in a project that
    starts after the program, is placed differently by the program pass, link or no link.
    """
    world = World(dep_type=dep_type, lag=rnd.choice([0, 0, 1, 2, 5, -3]))
    for project in (world.a, world.b):
        Project.objects.filter(pk=project.pk).update(
            start_date=START + timedelta(days=rnd.choice(START_OFFSETS))
        )
    if rnd.random() < 0.3:
        six_days = Calendar.objects.create(name="Six days", working_days=63)
        Project.objects.filter(pk=world.a.pk).update(calendar=six_days)
    if rnd.random() < 0.3:
        Project.objects.filter(pk=world.b.pk).update(
            status_date=START + timedelta(days=rnd.choice([2, 12, 30]))
        )
    if rnd.random() < 0.3:
        second = Task.objects.create(
            project=world.a, name="A2", duration=rnd.randint(1, 20), wbs_path="2"
        )
        world.connect(second, world.b1, dep_type=rnd.choice(["FS", "SS", "FF", "SF"]))
    if rnd.random() < 0.3:
        inside = Task.objects.create(
            project=world.b, name="B0", duration=rnd.randint(1, 20), wbs_path="3"
        )
        Dependency.objects.create(
            predecessor=inside,
            successor=world.b1,
            dep_type=rnd.choice(["FS", "SS", "FF", "SF"]),
            lag=rnd.choice([0, 2, -3]),
        )
    for task in (world.a1, world.b1):
        change: dict[str, Any] = {"duration": rnd.randint(1, 25)}
        roll = rnd.random()
        if roll < 0.25:
            change = {"duration": 0, "is_milestone": True}
            if rnd.random() < 0.2:
                change["actual_start"] = START - timedelta(days=3)
        elif roll < 0.5:
            change["actual_start"] = START - timedelta(days=rnd.choice([3, 7, 10]))
            change["percent_complete"] = rnd.choice([20, 50, 80])
        Task.objects.filter(pk=task.pk).update(
            optimistic_duration=None, most_likely_duration=None, pessimistic_duration=None, **change
        )
    # Work behind B1, so what B1 hands on is compared too.
    after = Task.objects.create(project=world.b, name="After", duration=3, wbs_path="2")
    Dependency.objects.create(
        predecessor=world.b1,
        successor=after,
        dep_type=rnd.choice(["FS", "SS", "FF"]),
        lag=rnd.choice([0, 2, 14]),
    )
    # A gate right behind B1 that no project start holds (it has a start-to-finish link in),
    # so when B1 is a milestone the edge of the day its links read is compared as well.
    aside = Task.objects.create(project=world.b, name="Aside", duration=1, wbs_path="4")
    gate = Task.objects.create(
        project=world.b, name="Gate", duration=0, is_milestone=True, wbs_path="5"
    )
    Dependency.objects.create(predecessor=world.b1, successor=gate, dep_type="FS")
    Dependency.objects.create(predecessor=aside, successor=gate, dep_type="SF", lag=-60)
    return world.recalculate()


@pytest.mark.parametrize("dep_type", ["FS", "SS", "FF", "SF"])
def test_random_worlds_match_the_program_pass(dep_type: str) -> None:
    """Same dates, day edge and forecast as the merged pass stored, for every type, and
    again once a predecessor milestone is signed off on the day it is shown or near it."""
    from trueppm_scheduler import monte_carlo

    from trueppm_api.apps.scheduling.views import _build_cpm_sched_project

    rnd = random.Random(f"5432-{dep_type}")
    # Its own stream, so that closing A1 does not change which worlds are drawn.
    closing = random.Random(f"5535-{dep_type}")
    closed = 0
    for n in range(RANDOM_WORLDS):
        with transaction.atomic():
            world = _random_world(rnd, dep_type)
            _compare_with_the_program_pass(world, n)
            if world.a1.duration == 0:
                # Behind a milestone with a lead, so it can link from before its shown day.
                first = Task.objects.create(
                    project=world.a, name="A0", duration=0, is_milestone=True, wbs_path="6"
                )
                Dependency.objects.create(
                    predecessor=first,
                    successor=world.a1,
                    dep_type="FS",
                    lag=closing.choice([-2, -1]),
                )
                # And B1 a gate no project start holds, so its shown day is A1's edge.
                Task.objects.filter(pk=world.b1.pk).update(
                    is_milestone=True, duration=0, percent_complete=0, actual_start=None
                )
                Dependency.objects.create(
                    predecessor=Task.objects.get(project=world.b, name="Aside"),
                    successor=world.b1,
                    dep_type="SF",
                    lag=-60,
                )
                _compare_with_the_program_pass(world.recalculate(), n)
                _close_on_its_shown_day(world, world.a1, closing.choice([0, 0, -3, 1, 4]))
                _compare_with_the_program_pass(world, n)
                closed += 1
            # Nothing varies in these worlds, so every percentile is the stored finish.
            forecast = monte_carlo(
                _build_cpm_sched_project(world.b, str(world.b.pk)), runs=10, seed=1
            )
            stored = max(t.early_finish for t in Task.objects.filter(project=world.b))
            assert forecast.p50 == forecast.p95 == stored, (n, world.link.lag)
            transaction.set_rollback(True)
    assert closed, "no world closed its predecessor milestone"


def _facts(task: Task) -> dict[str, Any]:
    names = ("duration", "percent_complete", "actual_start", "early_start", "early_finish")
    return {n: str(getattr(task, n)) for n in names}


def _compare_with_the_program_pass(world: World, n: int) -> None:
    from trueppm_scheduler import schedule

    from trueppm_api.apps.scheduling.views import _build_cpm_sched_project

    rows = {str(t.pk): t for t in Task.objects.filter(project=world.b)}
    result = schedule(_build_cpm_sched_project(world.b, str(world.b.pk)))
    dates = {
        t.id: (
            t.early_start,
            t.early_finish,
            t.milestone_at_day_end,
            t.milestone_link_on,
            t.milestone_link_at_day_end,
        )
        for t in result.tasks
        if t.id in rows
    }
    assert dates == {
        pk: (
            t.early_start,
            t.early_finish,
            t.milestone_at_day_end,
            t.milestone_link_on,
            t.milestone_link_at_day_end,
        )
        for pk, t in rows.items()
    }, (n, world.link.dep_type, world.link.lag, _facts(world.a1), _facts(world.b1))
    network = world.network()
    for quantity in ("early_start", "early_finish"):
        derived = network.derive(
            _build_cpm_sched_project(world.b, str(world.b.pk)), str(world.b1.pk), quantity
        )
        assert not {c.source_task_id for c in derived.contributions} & network.anchor_ids
        assert derived.value == getattr(world.b1, quantity).isoformat()
        assert sum(c.is_binding for c in derived.contributions) == 1
    assert result.project_finish == max(t.early_finish for t in rows.values())


@pytest.mark.parametrize("schedule", ["read", "none"])
def test_the_driving_chain_input_hash_follows_the_schedule_scope(
    held: World, schedule: str
) -> None:
    held.client = _as_agent(held, schedule=schedule)
    body = held.get("schedule/driving-chain/", task_id=str(held.b1.pk))
    assert body["computable"] is True
    assert ("input_hash" in body["_provenance"]) == (schedule == "read")
