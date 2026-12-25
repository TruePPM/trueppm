"""Schedule what-if verdict, ``POST /projects/{id}/schedule/whatif/`` (ADR-1485 D2, D10.1).

Pins what the canvas and an agent both rely on:

- neither mode writes anything (no row, no outbox entry: no write SQL at all);
- the people-load figure is the Resources utilization figure for the same
  person-week, sums ``TaskResource.units`` plus the bare-assignee estimate (#4936), and covers
  only the moved tasks' people inside the caller's own readable projects;
- a caller without the ``capacity`` signal gets the count-only shape;
- ``commit_mode`` / ``review_reasons`` for each reason, and the recompute ceiling;
- each mode has its own throttle, and a 429 carries ``Retry-After``;
- an ``mcp:read`` token may call it although it is a POST.
"""

from __future__ import annotations

import itertools
import os
import secrets
import time
from datetime import date, timedelta
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.db import connection
from django.test import override_settings
from django.test.utils import CaptureQueriesContext
from django.utils import timezone
from rest_framework.test import APIClient
from rest_framework.throttling import ScopedRateThrottle

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects.authentication import TOKEN_PREFIX, sha256_hex
from trueppm_api.apps.projects.models import (
    SCOPE_MCP_READ,
    ApiToken,
    Calendar,
    CalendarException,
    Dependency,
    Program,
    Project,
    Sprint,
    SprintState,
    Task,
    format_qualified_task_ref,
)
from trueppm_api.apps.projects.schedule_whatif import cache_version as whatif_cache_version
from trueppm_api.apps.projects.utilization import aggregate_utilization_weekly
from trueppm_api.apps.resources.models import ProjectResource, Resource, TaskResource
from trueppm_api.apps.teams.models import Team, TeamMembership, TeamRole
from trueppm_api.apps.workspace.models import Workspace

User = get_user_model()

MONDAY = date(2026, 3, 2)
NEXT_MONDAY = MONDAY + timedelta(days=7)


#: Most queries a what-if cache hit may cost (see the hit query-count test).
HIT_QUERY_BOUND = 12


def _active_sprint(project: Project) -> Sprint:
    return Sprint.objects.create(
        project=project,
        name="S1",
        start_date=MONDAY,
        finish_date=MONDAY + timedelta(days=4),
        state=SprintState.ACTIVE,
    )


def _sprint_task(project: Project, sprint: Sprint) -> Task:
    return Task.objects.create(
        project=project,
        name="Committed",
        duration=3,
        early_start=MONDAY,
        early_finish=MONDAY + timedelta(days=2),
        sprint=sprint,
        planned_start=MONDAY,
        total_float=10,
    )


@pytest.fixture(autouse=True)
def _clear_cache() -> None:
    cache.clear()


@pytest.fixture
def cal(db: object) -> Calendar:
    return Calendar.objects.create(name="Std", working_days=31, hours_per_day=8.0)


@pytest.fixture
def viewer(db: object) -> Any:
    return User.objects.create_user(username="pm", password="pw")


@pytest.fixture
def client(viewer: Any) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=viewer)
    return c


def _project(cal: Calendar, viewer: Any | None, role: int = Role.SCHEDULER) -> Project:
    project = Project.objects.create(name="P", start_date=MONDAY, calendar=cal)
    if viewer is not None:
        ProjectMembership.objects.create(project=project, user=viewer, role=role)
    return project


def _task(project: Project, start: date, finish: date, duration: int = 5, **kw: Any) -> Task:
    return Task.objects.create(
        project=project,
        name=kw.pop("name", "T"),
        duration=duration,
        early_start=start,
        early_finish=finish,
        **kw,
    )


def _url(project: Project) -> str:
    return f"/api/v1/projects/{project.pk}/schedule/whatif/"


def _move(task: Task, start: date, finish: date) -> dict[str, str]:
    return {"task_id": str(task.pk), "start": start.isoformat(), "finish": finish.isoformat()}


def _post(client: APIClient, project: Project, moves: list[dict[str, str]], **body: Any) -> Any:
    return client.post(_url(project), {"moves": moves, **body}, format="json")


@pytest.mark.django_db
class TestNeverPersists:
    @pytest.mark.parametrize("mode", ["evaluate", "recompute"])
    def test_no_write_sql_at_all(
        self, client: APIClient, viewer: Any, cal: Calendar, mode: str
    ) -> None:
        """No INSERT/UPDATE/DELETE reaches the database, so no row and no outbox entry."""
        project = _project(cal, viewer)
        alice = Resource.objects.create(name="Alice", max_units="1.0", calendar=cal)
        task = _task(project, MONDAY, MONDAY + timedelta(days=4))
        TaskResource.objects.create(task=task, resource=alice, units="1.0")
        before = Task.objects.get(pk=task.pk)
        # Warm-up with other dates: the workspace singleton is created lazily on first
        # read, which is not this endpoint's write.
        _post(client, project, [_move(task, MONDAY, MONDAY)], mode=mode)

        with CaptureQueriesContext(connection) as ctx:
            resp = _post(
                client,
                project,
                [_move(task, NEXT_MONDAY, NEXT_MONDAY + timedelta(days=4))],
                mode=mode,
            )

        assert resp.status_code == 200, resp.content
        writes = [
            q["sql"]
            for q in ctx.captured_queries
            if q["sql"].lstrip().upper().startswith(("INSERT", "UPDATE", "DELETE"))
        ]
        assert writes == []
        after = Task.objects.get(pk=task.pk)
        assert (after.planned_start, after.early_start, after.server_version) == (
            before.planned_start,
            before.early_start,
            before.server_version,
        )


def _read_token(owner: Any, scope: str = SCOPE_MCP_READ) -> str:
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    ApiToken.objects.create(
        owner=owner,
        name="agent",
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        created_by=owner,
        scopes=[scope],
        expires_at=timezone.now() + timedelta(days=30),
    )
    return raw


@pytest.mark.django_db
@pytest.mark.parametrize("mode", ["evaluate", "recompute"])
def test_a_token_call_writes_only_the_agent_read_audit_row(
    viewer: Any, cal: Calendar, mode: str
) -> None:
    """The token path: no domain row and no outbox entry, only the standard read audit."""
    from trueppm_api.apps.agents.models import AgentAction

    project = _project(cal, viewer, role=Role.OWNER)
    alice = Resource.objects.create(name="Alice", max_units="1.0", calendar=cal)
    task = _task(project, MONDAY, MONDAY + timedelta(days=4))
    TaskResource.objects.create(task=task, resource=alice, units="1.0")
    before = Task.objects.get(pk=task.pk)
    agent = APIClient()
    agent.credentials(HTTP_AUTHORIZATION=f"Bearer {_read_token(viewer)}")
    # Warm-up: the workspace singleton and the token's own bookkeeping are first-call.
    _post(agent, project, [_move(task, MONDAY, MONDAY)], mode=mode)
    audit_before = AgentAction.objects.count()

    with CaptureQueriesContext(connection) as ctx:
        resp = _post(
            agent, project, [_move(task, NEXT_MONDAY, NEXT_MONDAY + timedelta(days=4))], mode=mode
        )

    assert resp.status_code == 200, resp.content
    written = sorted(
        {
            q["sql"].split('"')[1]
            for q in ctx.captured_queries
            if q["sql"].lstrip().upper().startswith(("INSERT", "UPDATE", "DELETE"))
        }
    )
    # The audit row and its hash-chain head, plus the token's own last-used stamp:
    # credential bookkeeping, not a domain row. No task, booking or outbox table.
    assert "agents_agent_action" in written
    assert set(written) <= {
        "agents_agent_action",
        "agents_agent_action_chain_head",
        "projects_api_token",
    }, written
    assert AgentAction.objects.count() == audit_before + 1
    after = Task.objects.get(pk=task.pk)
    assert (after.planned_start, after.early_start, after.server_version) == (
        before.planned_start,
        before.early_start,
        before.server_version,
    )


@pytest.mark.django_db
class TestPeopleLoad:
    def test_figure_equals_utilization_for_the_same_person_week(
        self, client: APIClient, viewer: Any, cal: Calendar
    ) -> None:
        project = _project(cal, viewer)
        bob = Resource.objects.create(name="Bob", max_units="1.0", calendar=cal)
        ProjectResource.objects.create(project=project, resource=bob)
        stay = _task(project, NEXT_MONDAY, NEXT_MONDAY + timedelta(days=4))
        TaskResource.objects.create(task=stay, resource=bob, units="0.5")
        moved = _task(project, MONDAY, MONDAY + timedelta(days=4))
        TaskResource.objects.create(task=moved, resource=bob, units="0.4")

        body = _post(
            client, project, [_move(moved, NEXT_MONDAY, NEXT_MONDAY + timedelta(days=4))]
        ).json()
        load = body["verdict"]["people_load"]
        whatif = {item["week"]: item["load_pct"] for item in load["items"]}

        # Apply the same move for real, then read the Resources utilization owner.
        Task.objects.filter(pk=moved.pk).update(
            early_start=NEXT_MONDAY, early_finish=NEXT_MONDAY + timedelta(days=4)
        )
        weekly = aggregate_utilization_weekly(project, MONDAY, 2)
        assert load["visibility"] == "full"
        assert whatif == {MONDAY.isoformat(): 0, NEXT_MONDAY.isoformat(): 90}
        assert [whatif[MONDAY.isoformat()], whatif[NEXT_MONDAY.isoformat()]] == weekly["resources"][
            0
        ]["util"]

    def test_a_bare_assignee_with_no_linked_resource_carries_no_load(
        self, client: APIClient, viewer: Any, cal: Calendar
    ) -> None:
        project = _project(cal, viewer)
        moved = _task(project, MONDAY, MONDAY + timedelta(days=4), assignee=viewer)

        body = _post(client, project, [_move(moved, NEXT_MONDAY, NEXT_MONDAY)]).json()

        assert body["verdict"]["people_load"] == {
            "visibility": "full",
            "over_allocated_count": 0,
            "items": [],
        }

    def test_a_bare_assignee_linked_to_a_resource_is_checked_as_an_estimate(
        self, client: APIClient, viewer: Any, cal: Calendar
    ) -> None:
        """#4936: the what-if reads the same estimate as the heat map."""
        project = _project(cal, viewer)
        Resource.objects.create(name="Vic", max_units="1.0", calendar=cal, user=viewer)
        moved = _task(project, MONDAY, MONDAY + timedelta(days=4), assignee=viewer)

        body = _post(
            client, project, [_move(moved, NEXT_MONDAY, NEXT_MONDAY + timedelta(days=4))]
        ).json()

        items = {i["week"]: i["load_pct"] for i in body["verdict"]["people_load"]["items"]}
        assert items == {MONDAY.isoformat(): 0, NEXT_MONDAY.isoformat(): 100}

    def test_no_leak_beyond_the_callers_projects_or_the_moved_people(
        self, client: APIClient, viewer: Any, cal: Calendar
    ) -> None:
        project = _project(cal, viewer)
        hidden = _project(cal, None)  # the viewer holds no role here
        alice = Resource.objects.create(name="Alice", max_units="1.0", calendar=cal)
        carol = Resource.objects.create(name="Carol", max_units="1.0", calendar=cal)
        ProjectResource.objects.create(project=project, resource=carol)
        moved = _task(project, MONDAY, MONDAY + timedelta(days=4))
        TaskResource.objects.create(task=moved, resource=alice, units="0.5")
        elsewhere = _task(hidden, NEXT_MONDAY, NEXT_MONDAY + timedelta(days=4))
        TaskResource.objects.create(task=elsewhere, resource=alice, units="1.0")
        other = _task(project, MONDAY, MONDAY + timedelta(days=4))
        TaskResource.objects.create(task=other, resource=carol, units="1.0")

        body = _post(
            client, project, [_move(moved, NEXT_MONDAY, NEXT_MONDAY + timedelta(days=4))]
        ).json()
        load = body["verdict"]["people_load"]

        assert {i["resource_name"] for i in load["items"]} == {"Alice"}
        assert {i["week"]: i["load_pct"] for i in load["items"]}[NEXT_MONDAY.isoformat()] == 50
        assert load["over_allocated_count"] == 0

    def test_a_move_past_the_horizon_is_flagged_unchecked(
        self, client: APIClient, viewer: Any, cal: Calendar
    ) -> None:
        """Weeks beyond the 26-week horizon are not read, so the verdict cannot be apply."""
        project = _project(cal, viewer)
        alice = Resource.objects.create(name="Alice", max_units="1.0", calendar=cal)
        far = MONDAY + timedelta(weeks=30)
        busy = _task(project, far, far + timedelta(days=4))
        TaskResource.objects.create(task=busy, resource=alice, units="1.0")
        moved = _task(project, MONDAY, MONDAY + timedelta(days=4))
        TaskResource.objects.create(task=moved, resource=alice, units="1.0")

        verdict = _post(client, project, [_move(moved, far, far + timedelta(days=4))]).json()[
            "verdict"
        ]

        assert verdict["people_load"]["visibility"] == "full"
        assert verdict["commit_mode"] == "review"
        assert "people_load_unchecked" in verdict["review_reasons"]

    def test_a_move_inside_the_horizon_is_not_flagged(
        self, client: APIClient, viewer: Any, cal: Calendar
    ) -> None:
        project = _project(cal, viewer)
        alice = Resource.objects.create(name="Alice", max_units="1.0", calendar=cal)
        moved = _task(project, MONDAY, MONDAY + timedelta(days=4))
        TaskResource.objects.create(task=moved, resource=alice, units="0.5")
        near = MONDAY + timedelta(weeks=24)

        verdict = _post(client, project, [_move(moved, near, near + timedelta(days=4))]).json()[
            "verdict"
        ]

        assert "people_load_unchecked" not in verdict["review_reasons"]

    def test_count_only_without_the_capacity_signal(
        self, client: APIClient, viewer: Any, cal: Calendar
    ) -> None:
        """An Admin reads the capacity signal's default TEAM audience as outside it."""
        project = _project(cal, viewer, role=Role.ADMIN)
        alice = Resource.objects.create(name="Alice", max_units="1.0", calendar=cal)
        busy = _task(project, NEXT_MONDAY, NEXT_MONDAY + timedelta(days=4))
        TaskResource.objects.create(task=busy, resource=alice, units="1.0")
        moved = _task(project, MONDAY, MONDAY + timedelta(days=4))
        TaskResource.objects.create(task=moved, resource=alice, units="1.0")

        body = _post(
            client, project, [_move(moved, NEXT_MONDAY, NEXT_MONDAY + timedelta(days=4))]
        ).json()
        verdict = body["verdict"]

        assert verdict["people_load"] == {
            "visibility": "count_only",
            "over_allocated_count": 1,
            "items": [],
        }
        assert verdict["commit_mode"] == "review"
        assert "people_load_unchecked" in verdict["review_reasons"]


@pytest.mark.django_db
class TestCachePerCaller:
    def test_a_second_caller_never_receives_the_firsts_per_person_rows(
        self, client: APIClient, viewer: Any, cal: Calendar
    ) -> None:
        """Same moves, same schedule version: the cache must still not cross callers."""
        project = _project(cal, viewer)  # viewer: Scheduler, inside the capacity audience
        outsider = User.objects.create_user(username="admin", password="pw")
        ProjectMembership.objects.create(project=project, user=outsider, role=Role.ADMIN)
        alice = Resource.objects.create(name="Alice", max_units="1.0", calendar=cal)
        moved = _task(project, MONDAY, MONDAY + timedelta(days=4))
        TaskResource.objects.create(task=moved, resource=alice, units="1.0")
        moves = [_move(moved, NEXT_MONDAY, NEXT_MONDAY + timedelta(days=4))]

        first = _post(client, project, moves).json()["verdict"]["people_load"]
        other = APIClient()
        other.force_authenticate(user=outsider)
        second = _post(other, project, moves).json()["verdict"]["people_load"]

        assert first["visibility"] == "full"
        assert first["items"]
        assert second["visibility"] == "count_only"
        assert second["items"] == []

    def test_a_demoted_caller_is_not_served_the_cached_full_verdict(
        self, client: APIClient, viewer: Any, cal: Calendar
    ) -> None:
        """Losing the role inside the cache lifetime loses the per-person rows at once."""
        project = _project(cal, viewer)
        alice = Resource.objects.create(name="Alice", max_units="1.0", calendar=cal)
        moved = _task(project, MONDAY, MONDAY + timedelta(days=4))
        TaskResource.objects.create(task=moved, resource=alice, units="1.0")
        moves = [_move(moved, NEXT_MONDAY, NEXT_MONDAY + timedelta(days=4))]
        assert _post(client, project, moves).json()["verdict"]["people_load"]["items"]

        ProjectMembership.objects.filter(project=project, user=viewer).update(role=Role.MEMBER)
        load = _post(client, project, moves).json()["verdict"]["people_load"]

        assert load["visibility"] == "count_only"
        assert load["items"] == []

    def test_a_booking_change_is_seen_inside_the_cache_lifetime(
        self, client: APIClient, viewer: Any, cal: Calendar
    ) -> None:
        project = _project(cal, viewer)
        alice = Resource.objects.create(name="Alice", max_units="1.0", calendar=cal)
        moved = _task(project, MONDAY, MONDAY + timedelta(days=4))
        booking = TaskResource.objects.create(task=moved, resource=alice, units="0.5")
        moves = [_move(moved, NEXT_MONDAY, NEXT_MONDAY + timedelta(days=4))]
        before = _post(client, project, moves).json()["verdict"]["people_load"]["items"]

        TaskResource.objects.filter(pk=booking.pk).update(units="1.5")
        after = _post(client, project, moves).json()["verdict"]

        week = NEXT_MONDAY.isoformat()
        assert {i["week"]: i["load_pct"] for i in before}[week] == 50
        assert {i["week"]: i["load_pct"] for i in after["people_load"]["items"]}[week] == 150
        assert "over_allocation" in after["review_reasons"]

    def test_a_sprint_date_change_is_seen_inside_the_cache_lifetime(
        self, viewer: Any, cal: Calendar
    ) -> None:
        # Same sprint, same count: only its ``server_version`` moves, so this pins the
        # high-water mark half of the version, not the row count.
        project = _project(cal, viewer, role=Role.OWNER)
        owner = APIClient()
        owner.force_authenticate(user=viewer)
        sprint = _active_sprint(project)
        task = _sprint_task(project, sprint)
        moves = [_move(task, MONDAY + timedelta(days=3), NEXT_MONDAY)]
        before = _post(owner, project, moves).json()["verdict"]

        sprint.finish_date = NEXT_MONDAY + timedelta(days=4)
        sprint.save()
        after = _post(owner, project, moves).json()["verdict"]

        assert before["review_reasons"] == ["commitment_slip"]
        assert after["review_reasons"] == []
        assert after["sprint_commitment"]["slips"] == []

    def test_a_new_sprint_is_seen_inside_the_cache_lifetime(
        self, client: APIClient, viewer: Any, cal: Calendar
    ) -> None:
        project = _project(cal, viewer)
        moved = _task(project, MONDAY, MONDAY + timedelta(days=4))
        moves = [_move(moved, NEXT_MONDAY, NEXT_MONDAY + timedelta(days=4))]
        _post(client, project, moves)
        version_before = whatif_cache_version(project)

        Sprint.objects.create(
            project=project, name="S1", start_date=MONDAY, finish_date=MONDAY + timedelta(days=4)
        )

        assert whatif_cache_version(project) != version_before

    def test_project_scheduling_fields_are_in_the_version(self, viewer: Any, cal: Calendar) -> None:
        # ``update()`` skips the ``server_version`` bump, so the fields themselves count.
        project = _project(cal, viewer)
        version = whatif_cache_version(project)
        for change in (
            {"status_date": MONDAY},
            {"start_date": NEXT_MONDAY},
            {"estimation_mode": "suggest_approve"},
            {"calendar": Calendar.objects.create(name="Alt", working_days=63)},
        ):
            Project.objects.filter(pk=project.pk).update(**change)
            changed = whatif_cache_version(project)
            assert changed != version, change
            version = changed

    def test_calendar_and_exception_edits_are_in_the_version(
        self, viewer: Any, cal: Calendar
    ) -> None:
        project = _project(cal, viewer)
        version = whatif_cache_version(project)

        holiday = CalendarException.objects.create(
            calendar=cal, exc_start=NEXT_MONDAY, exc_end=NEXT_MONDAY
        )
        added = whatif_cache_version(project)
        # Same row count, different dates: the digest, not the count, must move.
        CalendarException.objects.filter(pk=holiday.pk).update(
            exc_start=NEXT_MONDAY + timedelta(days=1), exc_end=NEXT_MONDAY + timedelta(days=1)
        )
        moved = whatif_cache_version(project)
        cal.working_days = 63
        cal.save()
        mask = whatif_cache_version(project)

        assert len({version, added, moved, mask}) == 4

    def test_resource_capacity_and_roster_edits_are_in_the_version(
        self, viewer: Any, cal: Calendar
    ) -> None:
        # The people-load figure reads capacity and the roster; ``update()`` skips the
        # version bump, so the columns themselves must count.
        project = _project(cal, viewer)
        bob = Resource.objects.create(name="Bob", max_units="1.0", calendar=cal)
        version = whatif_cache_version(project)

        Resource.objects.filter(pk=bob.pk).update(max_units="0.5")
        capacity = whatif_cache_version(project)
        Resource.objects.filter(pk=bob.pk).update(calendar=None)
        calendar = whatif_cache_version(project)
        seat = ProjectResource.objects.create(project=project, resource=bob)
        rostered = whatif_cache_version(project)
        ProjectResource.objects.filter(pk=seat.pk).update(is_deleted=True)
        removed = whatif_cache_version(project)

        assert len({version, capacity, calendar, rostered, removed}) == 5

    def test_an_availability_baseline_edit_is_in_the_version(
        self, viewer: Any, cal: Calendar
    ) -> None:
        from trueppm_api.apps.workspace.models import Workspace, WorkspaceMembership

        project = _project(cal, viewer)
        user = User.objects.create_user(username="part_time", password="pw")
        row = WorkspaceMembership.objects.create(workspace=Workspace.load(), user=user)
        member = WorkspaceMembership.objects.filter(pk=row.pk)
        versions = [whatif_cache_version(project)]
        for change in (
            {"availability_percent": 80},
            {"availability_effective_from": date(2026, 7, 1)},
            {"availability_effective_to": date(2026, 9, 30)},
            {"is_deleted": True},
        ):
            member.update(**change)
            versions.append(whatif_cache_version(project))
        assert len(set(versions)) == 5

    def test_a_lost_product_owner_facet_is_seen_inside_the_cache_lifetime(
        self, viewer: Any, cal: Calendar
    ) -> None:
        project = _project(cal, viewer, role=Role.MEMBER)
        team = Team.objects.create(
            project=project, is_default=True, name="Default", short_id="T01", server_version=1
        )
        facet = TeamMembership.objects.create(
            team=team, user=viewer, role=TeamRole.MEMBER, is_product_owner=True
        )
        member = APIClient()
        member.force_authenticate(user=viewer)
        sprint = _active_sprint(project)
        task = _sprint_task(project, sprint)
        moves = [_move(task, MONDAY + timedelta(days=3), NEXT_MONDAY)]
        before = _post(member, project, moves).json()["verdict"]["sprint_commitment"]

        facet.is_product_owner = False
        facet.save()
        after = _post(member, project, moves).json()["verdict"]["sprint_commitment"]

        assert before["accept_authority"] is True
        assert after["accept_authority"] is False

    def test_a_cache_hit_costs_a_bounded_number_of_queries(
        self, client: APIClient, viewer: Any, cal: Calendar, django_assert_max_num_queries: Any
    ) -> None:
        # Bound, as measured: the request's SAVEPOINT/RELEASE pair, four reads the
        # permission classes and the project fetch make, the people-load scope
        # (memberships, then the ``capacity`` signal policy), the accept-authority gate
        # (role, then the facet because a Scheduler is below Admin) and ONE version
        # query: 12. Bookings are digested in SQL, so it does not grow with them; a
        # miss adds the verdict's own reads on top and repeats none of these.
        project = _project(cal, viewer)
        alice = Resource.objects.create(name="Alice", max_units="1.0", calendar=cal)
        moved = _task(project, MONDAY, MONDAY + timedelta(days=4))
        for i in range(30):
            other = _task(project, MONDAY, MONDAY + timedelta(days=4), name=f"O{i}")
            TaskResource.objects.create(task=other, resource=alice, units="0.1")
        moves = [_move(moved, NEXT_MONDAY, NEXT_MONDAY + timedelta(days=4))]
        # The first verdict creates the workspace singleton (``Workspace.load``), which
        # the version reads; a live install already has it, so warm up past that.
        Workspace.load()
        _post(client, project, moves)

        with django_assert_max_num_queries(HIT_QUERY_BOUND):
            hit = _post(client, project, moves)

        assert hit.status_code == 200


@pytest.mark.django_db
class TestCommitClassification:
    def test_clean_drop_applies(self, client: APIClient, viewer: Any, cal: Calendar) -> None:
        project = _project(cal, viewer)
        task = _task(project, MONDAY, MONDAY + timedelta(days=4), total_float=10)

        body = _post(
            client, project, [_move(task, MONDAY + timedelta(days=1), MONDAY + timedelta(days=7))]
        ).json()

        assert body["mode"] == "evaluate"
        assert body["reason"] is None
        assert body["verdict"]["commit_mode"] == "apply"
        assert body["verdict"]["review_reasons"] == []
        assert body["verdict"]["recompute"] is None
        assert body["verdict"]["constraints_added"] == [
            {
                "task_id": str(task.pk),
                "qualified_id": format_qualified_task_ref(task),
                "type": "start_no_earlier_than",
                "date": (MONDAY + timedelta(days=1)).isoformat(),
                "previous_date": None,
            }
        ]
        assert set(body["_provenance"]) >= {"engine_version", "input_hash", "computed_at"}

    def test_over_allocation(self, client: APIClient, viewer: Any, cal: Calendar) -> None:
        project = _project(cal, viewer)
        alice = Resource.objects.create(name="Alice", max_units="1.0", calendar=cal)
        busy = _task(project, NEXT_MONDAY, NEXT_MONDAY + timedelta(days=4), total_float=10)
        TaskResource.objects.create(task=busy, resource=alice, units="1.0")
        moved = _task(project, MONDAY, MONDAY + timedelta(days=4), total_float=10)
        TaskResource.objects.create(task=moved, resource=alice, units="1.0")

        body = _post(
            client, project, [_move(moved, NEXT_MONDAY, NEXT_MONDAY + timedelta(days=4))]
        ).json()

        assert body["verdict"]["review_reasons"] == ["over_allocation"]
        assert body["verdict"]["people_load"]["over_allocated_count"] == 1

    def test_commitment_slip(self, viewer: Any, cal: Calendar) -> None:
        project = _project(cal, viewer, role=Role.OWNER)
        owner = APIClient()
        owner.force_authenticate(user=viewer)
        sprint = Sprint.objects.create(
            project=project,
            name="S1",
            start_date=MONDAY,
            finish_date=MONDAY + timedelta(days=4),
            state=SprintState.ACTIVE,
        )
        task = _task(
            project,
            MONDAY,
            MONDAY + timedelta(days=2),
            duration=3,
            sprint=sprint,
            planned_start=MONDAY,
            total_float=10,
        )

        body = _post(owner, project, [_move(task, MONDAY + timedelta(days=3), NEXT_MONDAY)]).json()
        verdict = body["verdict"]

        assert verdict["review_reasons"] == ["commitment_slip"]
        slip = verdict["sprint_commitment"]["slips"][0]
        assert slip["task_id"] == str(task.pk)
        assert slip["qualified_id"] == format_qualified_task_ref(task)
        assert slip["sprint_finish"] == (MONDAY + timedelta(days=4)).isoformat()
        assert slip["proposed_finish"] == NEXT_MONDAY.isoformat()
        assert verdict["sprint_commitment"]["accept_authority"] is True

    def test_critical_path_change_on_evaluate_and_recompute(
        self, client: APIClient, viewer: Any, cal: Calendar
    ) -> None:
        project = _project(cal, viewer)
        # Pin the data date: a null one floors CPM at today, which would move every
        # task of this fixed-date fixture and hide the change under test.
        Project.objects.filter(pk=project.pk).update(status_date=MONDAY)
        project.refresh_from_db()
        a = _task(
            project, MONDAY, MONDAY + timedelta(days=4), name="A", is_critical=True, total_float=0
        )
        b = _task(project, MONDAY, MONDAY + timedelta(days=1), duration=2, name="B", total_float=3)
        Dependency.objects.create(predecessor=a, successor=b)
        side = _task(
            project, MONDAY, MONDAY + timedelta(days=1), duration=2, name="C", total_float=5
        )

        moves = [_move(side, NEXT_MONDAY + timedelta(days=7), NEXT_MONDAY + timedelta(days=8))]
        evaluate = _post(client, project, moves).json()["verdict"]
        recompute = _post(client, project, moves, mode="recompute").json()["verdict"]

        assert evaluate["review_reasons"] == ["critical_path_change"]
        assert recompute["review_reasons"] == ["critical_path_change"]
        assert recompute["recompute"]["critical_path"]["joins"] == [str(side.pk)]
        assert set(recompute["recompute"]["critical_path"]["leaves"]) == {str(a.pk), str(b.pk)}
        assert recompute["recompute"]["finish"]["delta_working_days"] > 0
        assert str(side.pk) in recompute["recompute"]["moved_task_ids"]
        result = recompute["recompute"]
        assert result["critical_path"]["joins_qualified_ids"] == [format_qualified_task_ref(side)]
        assert set(result["critical_path"]["leaves_qualified_ids"]) == {
            format_qualified_task_ref(a),
            format_qualified_task_ref(b),
        }
        assert len(result["moved_task_qualified_ids"]) == len(result["moved_task_ids"])
        assert all(result["moved_task_qualified_ids"])

    @override_settings(WHATIF_RECOMPUTE_MAX_TASKS=1)
    def test_recompute_ceiling(self, client: APIClient, viewer: Any, cal: Calendar) -> None:
        project = _project(cal, viewer)
        task = _task(project, MONDAY, MONDAY + timedelta(days=4))
        _task(project, MONDAY, MONDAY + timedelta(days=4))

        body = _post(
            client, project, [_move(task, NEXT_MONDAY, NEXT_MONDAY)], mode="recompute"
        ).json()

        assert body["verdict"] is None
        assert body["reason"] == "project_above_live_preview_ceiling"
        assert "_provenance" in body


@pytest.mark.django_db
class TestEngineRefusalsAre400:
    """An input the engine refuses answers 400 with its message, never 500 (#5446)."""

    @pytest.mark.parametrize(
        ("row", "mode", "needle"),
        [
            ("completed_task_resized", "recompute", "completed task"),
            ("duration_over_span_cap", "recompute", None),
            ("finish_year_9999", "evaluate", None),
            ("finish_year_9999", "recompute", None),
            ("engine_refuses_project", "recompute", "refused"),
            ("external_links_unschedulable", "recompute", "another project"),
        ],
    )
    def test_each_row_is_400(
        self,
        client: APIClient,
        viewer: Any,
        cal: Calendar,
        monkeypatch: pytest.MonkeyPatch,
        row: str,
        mode: str,
        needle: str | None,
    ) -> None:
        from trueppm_scheduler.engine import InvalidScheduleInput

        from trueppm_api.apps.scheduling import project_network

        if row == "duration_over_span_cap":
            cal = Calendar.objects.create(name="Every day", working_days=127, hours_per_day=8.0)
        project = _project(cal, viewer)
        task = _task(project, MONDAY, MONDAY + timedelta(days=4))
        if row == "completed_task_resized":
            task.percent_complete = 100
            task.actual_start = MONDAY
            task.actual_finish = MONDAY + timedelta(days=4)
            task.save()
            moves = [_move(task, MONDAY, MONDAY + timedelta(days=6))]
        elif row == "duration_over_span_cap":
            moves = [_move(task, date(1970, 1, 1), date(2100, 12, 31))]
        elif row == "finish_year_9999":
            moves = [_move(task, MONDAY, date(9999, 12, 31))]
        else:
            detail = (
                project_network.EXTERNAL_LINKS_REFUSED_DETAIL
                if row == "external_links_unschedulable"
                else "The engine refused this project."
            )

            def refuse(*args: Any, **kwargs: Any) -> Any:
                raise InvalidScheduleInput(detail)

            monkeypatch.setattr(project_network, "build_project_network", refuse)
            moves = [_move(task, NEXT_MONDAY, NEXT_MONDAY + timedelta(days=4))]

        resp = _post(client, project, moves, mode=mode)

        assert resp.status_code == 400, resp.content
        assert resp.json()
        if needle is not None:
            assert needle in str(resp.json()).lower() or needle in str(resp.json())
        if row == "external_links_unschedulable":
            assert str(project.pk) not in str(resp.json())

    def test_completed_task_is_fine_on_evaluate(
        self, client: APIClient, viewer: Any, cal: Calendar
    ) -> None:
        project = _project(cal, viewer)
        task = _task(project, MONDAY, MONDAY + timedelta(days=4), percent_complete=100)

        resp = _post(client, project, [_move(task, NEXT_MONDAY, NEXT_MONDAY + timedelta(days=4))])

        assert resp.status_code == 200


@pytest.mark.django_db
class TestRefusals:
    def test_task_outside_the_project_is_400(
        self, client: APIClient, viewer: Any, cal: Calendar
    ) -> None:
        project = _project(cal, viewer)
        other = _task(_project(cal, None), MONDAY, MONDAY)

        resp = _post(client, project, [_move(other, MONDAY, MONDAY)])

        assert resp.status_code == 400

    def test_more_than_500_moves_is_400(
        self, client: APIClient, viewer: Any, cal: Calendar
    ) -> None:
        project = _project(cal, viewer)
        task = _task(project, MONDAY, MONDAY)
        resp = _post(client, project, [_move(task, MONDAY, MONDAY)] * 501)
        assert resp.status_code == 400

    def test_non_member_is_refused(self, client: APIClient, cal: Calendar) -> None:
        project = _project(cal, None)
        task = _task(project, MONDAY, MONDAY)
        assert _post(client, project, [_move(task, MONDAY, MONDAY)]).status_code in (403, 404)

    def test_recompute_throttle_429_carries_retry_after(
        self, client: APIClient, viewer: Any, cal: Calendar, monkeypatch: pytest.MonkeyPatch
    ) -> None:
        monkeypatch.setattr(
            ScopedRateThrottle,
            "THROTTLE_RATES",
            {"schedule_whatif_recompute": "1/min", "schedule_whatif_evaluate": "120/min"},
        )
        project = _project(cal, viewer)
        task = _task(project, MONDAY, MONDAY + timedelta(days=4))
        moves = [_move(task, NEXT_MONDAY, NEXT_MONDAY)]

        assert _post(client, project, moves, mode="recompute").status_code == 200
        throttled = _post(client, project, moves, mode="recompute")
        # The evaluate bucket is separate, so the canvas keeps its verdict.
        assert _post(client, project, moves).status_code == 200

        assert throttled.status_code == 429
        assert int(throttled["Retry-After"]) > 0


@pytest.mark.django_db
def test_an_mcp_read_token_may_post(viewer: Any, cal: Calendar) -> None:
    project = _project(cal, viewer, role=Role.OWNER)
    task = _task(project, MONDAY, MONDAY + timedelta(days=4))
    raw = f"{TOKEN_PREFIX}{secrets.token_hex(32)}"
    ApiToken.objects.create(
        owner=viewer,
        name="agent",
        token_prefix=raw[len(TOKEN_PREFIX) : len(TOKEN_PREFIX) + 8],
        token_hash=sha256_hex(raw),
        created_by=viewer,
        scopes=[SCOPE_MCP_READ],
        expires_at=timezone.now() + timedelta(days=30),
    )
    agent = APIClient()
    agent.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")

    resp = _post(agent, project, [_move(task, NEXT_MONDAY, NEXT_MONDAY)], mode="recompute")

    assert resp.status_code == 200, resp.content
    assert resp.json()["verdict"]["sprint_commitment"]["accept_authority"] is False


@pytest.mark.django_db
@pytest.mark.parametrize("mode", ["evaluate", "recompute"])
def test_p95_latency(client: APIClient, viewer: Any, cal: Calendar, mode: str) -> None:
    """Measured, not asserted tightly: prints p95 for a chain with 50 moves.

    ``WHATIF_PERF_TASKS`` sizes the chain (default 300, to keep the suite quick); the
    MR records the figure at the 800-task recompute ceiling.
    """
    size = int(os.environ.get("WHATIF_PERF_TASKS", "300"))
    project = _project(cal, viewer)
    alice = Resource.objects.create(name="Alice", max_units="1.0", calendar=cal)
    tasks = [_task(project, MONDAY, MONDAY + timedelta(days=4), name=f"T{i}") for i in range(size)]
    TaskResource.objects.bulk_create(  # safe-bulk-create: test fixture rows
        [TaskResource(task=t, resource=alice, units="0.1") for t in tasks[:50]]
    )
    Dependency.objects.bulk_create(  # safe-bulk-create: test fixture rows
        [
            Dependency(predecessor=a, successor=b, server_version=1)
            for a, b in itertools.pairwise(tasks)
        ]
    )
    samples = []
    for i in range(20):
        cache.clear()
        moves = [
            _move(t, NEXT_MONDAY + timedelta(days=i % 3), NEXT_MONDAY + timedelta(days=4 + i % 3))
            for t in tasks[:50]
        ]
        began = time.perf_counter()
        resp = _post(client, project, moves, mode=mode)
        samples.append((time.perf_counter() - began) * 1000)
        assert resp.status_code == 200, resp.content
    samples.sort()
    p95 = samples[int(len(samples) * 0.95) - 1]
    print(
        f"schedule whatif {mode} p95={p95:.0f}ms over {len(samples)} runs ({size} tasks, 50 moves)"
    )
    assert p95 < 5000


@pytest.mark.django_db
@pytest.mark.parametrize("dependencies", ["read", "none"])
def test_input_hash_follows_the_dependencies_scope(
    client: APIClient, viewer: Any, cal: Calendar, dependencies: str
) -> None:
    project = _project(cal, viewer)
    task = _task(project, date(2026, 3, 2), date(2026, 3, 6))
    moves = [_move(task, date(2026, 3, 9), date(2026, 3, 13))]
    raw = _read_token(viewer)
    token = ApiToken.objects.get(owner=viewer)
    patched = client.patch(
        f"/api/v1/agents/{token.pk}/scope/",
        {"scope": {"dependencies": dependencies}},
        format="json",
    )
    assert patched.status_code == 200, patched.data
    agent = APIClient()
    agent.credentials(HTTP_AUTHORIZATION=f"Bearer {raw}")

    # Twice: the second answer comes from the cache, which holds the whole payload.
    for _ in range(2):
        resp = _post(agent, project, moves, mode="recompute")
        assert resp.status_code == 200, resp.content
        assert ("input_hash" in resp.data["_provenance"]) == (dependencies == "read")


def _bearer(owner: Any, scope: str = SCOPE_MCP_READ) -> APIClient:
    c = APIClient()
    c.credentials(HTTP_AUTHORIZATION=f"Bearer {_read_token(owner, scope)}")
    return c


@pytest.mark.django_db
class TestPeopleLoadScopeForAgents:
    """An agent's load figures cover only the projects open to agent reads (ADR-0678)."""

    def _world(self, viewer: Any, cal: Calendar) -> tuple[Project, Project, Task]:
        home = _project(cal, viewer)
        other = _project(cal, viewer)
        alice = Resource.objects.create(name="Alice", max_units="1.0", calendar=cal)
        moved = _task(home, MONDAY, MONDAY + timedelta(days=4))
        TaskResource.objects.create(task=moved, resource=alice, units="1.0")
        booked = _task(other, NEXT_MONDAY, NEXT_MONDAY + timedelta(days=4))
        TaskResource.objects.create(task=booked, resource=alice, units="1.0")
        return home, other, moved

    def _verdict(self, client: APIClient, home: Project, moved: Task) -> tuple[Any, int, list[str]]:
        move = _move(moved, NEXT_MONDAY, NEXT_MONDAY + timedelta(days=4))
        resp = _post(client, home, [move])
        assert resp.status_code == 200, resp.content
        verdict = resp.json()["verdict"]
        load = verdict["people_load"]
        week = {i["week"]: i["load_pct"] for i in load["items"]}[NEXT_MONDAY.isoformat()]
        reasons = verdict["review_reasons"]
        assert verdict["commit_mode"] == ("review" if reasons else "apply")
        return week, load["over_allocated_count"], reasons

    @pytest.mark.parametrize("denied_at", ["project", "program"])
    def test_a_project_closed_to_agents_is_not_counted_for_an_agent(
        self, client: APIClient, viewer: Any, cal: Calendar, denied_at: str
    ) -> None:
        home, other, moved = self._world(viewer, cal)
        if denied_at == "project":
            Project.objects.filter(pk=other.pk).update(mcp_enabled=False)
        else:
            closed = Program.objects.create(name="Closed", mcp_enabled=False)
            Project.objects.filter(pk=other.pk).update(program=closed)

        # The person's own session first, so a cache shared across the two would show.
        human = self._verdict(client, home, moved)
        agent = self._verdict(_bearer(viewer), home, moved)

        assert human[:2] == (200, 1)
        assert "over_allocation" in human[2]
        assert agent[:2] == (100, 0)
        assert "over_allocation" not in agent[2]
        assert "people_load_unchecked" not in human[2]
        assert agent[2] == ["people_load_unchecked"]
        # A full-access personal token is the person's own credential, not an agent.
        assert self._verdict(_bearer(viewer, "api:full"), home, moved) == human

    def test_closing_a_project_outside_the_capacity_scope_is_not_served_from_cache(
        self, viewer: Any, cal: Calendar
    ) -> None:
        """Its team hides ``capacity`` from the caller, so the load scope is the same
        before and after closing it; only the narrowed flag tells the two apart."""
        home = _project(cal, viewer)
        other = _project(cal, viewer, role=Role.ADMIN)
        alice = Resource.objects.create(name="Alice", max_units="1.0", calendar=cal)
        moved = _task(home, MONDAY, MONDAY + timedelta(days=4))
        TaskResource.objects.create(task=moved, resource=alice, units="1.0")
        agent = _bearer(viewer)

        assert "people_load_unchecked" not in self._verdict(agent, home, moved)[2]
        Project.objects.filter(pk=other.pk).update(mcp_enabled=False)
        assert "people_load_unchecked" in self._verdict(agent, home, moved)[2]
        full = _bearer(viewer, "api:full")
        assert "people_load_unchecked" not in self._verdict(full, home, moved)[2]

    def test_an_open_project_still_counts_for_an_agent(self, viewer: Any, cal: Calendar) -> None:
        home, _other, moved = self._world(viewer, cal)

        assert self._verdict(_bearer(viewer), home, moved)[:2] == (200, 1)

    def test_a_closed_project_of_someone_else_does_not_flag_the_load(
        self, viewer: Any, cal: Calendar
    ) -> None:
        from trueppm_api.apps.agents.models import AgentAction

        home, _other, moved = self._world(viewer, cal)
        stranger = _project(cal, None)
        Project.objects.filter(pk=stranger.pk).update(mcp_enabled=False)

        week, over, reasons = self._verdict(_bearer(viewer), home, moved)

        assert (week, over) == (200, 1)
        assert "people_load_unchecked" not in reasons
        # The read is still recorded as consent-scoped.
        assert "consent-scoped" in AgentAction.objects.get().summary

    def test_the_audit_row_says_the_read_was_consent_scoped(
        self, viewer: Any, cal: Calendar
    ) -> None:
        from trueppm_api.apps.agents.models import AgentAction

        home, other, moved = self._world(viewer, cal)
        Project.objects.filter(pk=other.pk).update(mcp_enabled=False)

        self._verdict(_bearer(viewer), home, moved)

        assert "consent-scoped" in AgentAction.objects.get().summary

    @pytest.mark.parametrize("denied_at", ["project", "workspace"])
    def test_an_agent_is_refused_when_the_asked_project_is_closed(
        self, viewer: Any, cal: Calendar, denied_at: str
    ) -> None:
        home, _other, moved = self._world(viewer, cal)
        if denied_at == "project":
            Project.objects.filter(pk=home.pk).update(mcp_enabled=False)
        else:
            workspace = Workspace.load()
            workspace.mcp_enabled = False
            workspace.save()

        resp = _post(_bearer(viewer), home, [_move(moved, NEXT_MONDAY, NEXT_MONDAY)])

        assert resp.status_code == 403, resp.content
