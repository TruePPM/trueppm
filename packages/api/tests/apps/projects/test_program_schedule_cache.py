"""One merged CPM pass serves every reader of an unchanged program (#4094).

``GET /programs/{id}/schedule/`` shares its compute through
``program_schedule_cache``. These tests hold the two halves of that bargain: a repeat
read runs no pass, and nothing a reader may not see, and nothing out of date, is ever
served because a pass was skipped.
"""

from __future__ import annotations

from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import UTC, date, datetime, timedelta
from typing import Any
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.projects import program_schedule, program_schedule_cache
from trueppm_api.apps.projects.mcp_settings import mcp_opted_out_project_ids
from trueppm_api.apps.projects.models import (
    Calendar,
    CalendarException,
    Dependency,
    Program,
    Project,
    ProjectCalendarLayer,
    Sprint,
    Task,
)
from trueppm_api.apps.workspace.models import Workspace

pytestmark = pytest.mark.django_db

START = date(2026, 3, 2)  # A Monday.


class World:
    """One program, two member projects, an accepted cross-project FS edge, two users."""

    def __init__(self) -> None:
        self.calendar = Calendar.objects.create(name="Standard")
        self.program = Program.objects.create(name="Launch")
        self.a, self.b = (
            Project.objects.create(
                name=name,
                start_date=START,
                status_date=START,
                calendar=self.calendar,
                program=self.program,
            )
            for name in ("Security", "Marketing")
        )
        self.a1 = Task.objects.create(project=self.a, name="Sign-off", duration=5)
        self.b1 = Task.objects.create(project=self.b, name="Secret go-live", duration=2)
        self.edge = Dependency.objects.create(
            predecessor=self.a1, successor=self.b1, dep_type="FS", accepted_at=timezone.now()
        )
        self.owner = self._user("owner", self.a, self.b)
        self.partial = self._user("partial", self.a)

    def _user(self, name: str, *projects: Project) -> Any:
        user = get_user_model().objects.create_user(username=name, password="pw")
        ProgramMembership.objects.create(program=self.program, user=user, role=Role.MEMBER)
        for project in projects:
            ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)
        return user

    def get(self, user: Any | None = None) -> dict[str, Any]:
        client = APIClient()
        client.force_authenticate(user=user or self.owner)
        resp = client.get(f"/api/v1/programs/{self.program.pk}/schedule/")
        assert resp.status_code == 200, resp.content
        body: dict[str, Any] = resp.json()
        return body


@pytest.fixture(autouse=True)
def _empty_cache() -> Iterator[None]:
    cache.clear()
    yield
    cache.clear()


@pytest.fixture
def world() -> World:
    return World()


@pytest.fixture
def passes() -> Iterator[Any]:
    with patch.object(
        program_schedule,
        "gather_program_schedule",
        wraps=program_schedule.gather_program_schedule,
    ) as spy:
        yield spy


def test_two_reads_of_an_unchanged_program_run_one_pass(world: World, passes: Any) -> None:
    first = world.get()
    second = world.get()
    assert passes.call_count == 1
    assert first == second
    assert first["critical_path"] == [str(world.a1.pk), str(world.b1.pk)]


def _set(obj: Any, **values: Any) -> None:
    for name, value in values.items():
        setattr(obj, name, value)
    obj.save()


def _sprint_floor(w: World) -> None:
    sprint = Sprint.objects.create(
        project=w.a, name="S1", start_date=START, finish_date=START + timedelta(days=11)
    )
    _set(w.a1, sprint=sprint)
    w.get()
    _set(sprint, start_date=START + timedelta(days=1))


# Each entry changes ONE input of the pass. ``update()`` where the point is that the key
# reads the value itself rather than trusting a version bump.
CHANGES: dict[str, Callable[[World], Any]] = {
    "task duration": lambda w: _set(w.a1, duration=8),
    "task name": lambda w: _set(w.a1, name="Renamed"),
    "task deleted": lambda w: w.b1.soft_delete(),
    "task added": lambda w: Task.objects.create(project=w.b, name="New", duration=1),
    "sprint window": _sprint_floor,
    "dependency lag": lambda w: _set(w.edge, lag=3),
    "dependency removed": lambda w: w.edge.soft_delete(),
    "dependency sent back to pending": lambda w: _set(w.edge, pending_acceptance=True),
    "member added": lambda w: Project.objects.create(
        name="Third", start_date=START, status_date=START, program=w.program
    ),
    "member removed": lambda w: Project.objects.filter(pk=w.b.pk).update(program=None),
    "member becomes a draft": lambda w: Project.objects.filter(pk=w.b.pk).update(lifecycle="draft"),
    "project name": lambda w: Project.objects.filter(pk=w.a.pk).update(name="Renamed"),
    "project start": lambda w: Project.objects.filter(pk=w.a.pk).update(
        start_date=START + timedelta(days=7)
    ),
    "project data date": lambda w: Project.objects.filter(pk=w.a.pk).update(
        status_date=START + timedelta(days=7)
    ),
    "estimation mode": lambda w: Project.objects.filter(pk=w.a.pk).update(
        estimation_mode="suggest_approve"
    ),
    "recalculated": lambda w: Project.objects.filter(pk=w.a.pk).update(
        recalculated_at=timezone.now()
    ),
    "calendar working days": lambda w: Calendar.objects.filter(pk=w.calendar.pk).update(
        working_days=0b0001111
    ),
    "calendar holiday": lambda w: CalendarException.objects.create(
        calendar=w.calendar, exc_start=START, exc_end=START
    ),
    "calendar layer": lambda w: ProjectCalendarLayer.objects.create(
        project=w.a, calendar=Calendar.objects.create(name="Site", working_days=0b0000111)
    ),
}


@pytest.mark.parametrize("change", CHANGES.values(), ids=CHANGES.keys())
def test_a_change_to_any_input_is_a_new_pass(
    world: World, passes: Any, change: Callable[[World], Any]
) -> None:
    world.get()
    change(world)
    passes.reset_mock()
    after = world.get()
    assert passes.call_count == 1
    # And what it served equals a compute that never saw a cache.
    cache.clear()
    assert world.get() == after


def test_an_inherited_workspace_calendar_is_part_of_the_key(world: World, passes: Any) -> None:
    """No row of the program changes, only the workspace default its projects inherit."""
    Project.objects.filter(program=world.program).update(calendar=None)
    before = world.get()
    workspace = Workspace.load()
    workspace.calendar = Calendar.objects.create(name="Four-day", working_days=0b0001111)
    workspace.save()
    after = world.get()
    assert passes.call_count == 2
    assert after["finish_date"] > before["finish_date"]


def test_midnight_is_a_new_pass_with_no_write(world: World, passes: Any) -> None:
    """An unset data date resolves to today, which moves on its own."""
    Project.objects.filter(program=world.program).update(status_date=None, timezone="UTC")
    with patch("django.utils.timezone.now") as now:
        now.return_value = datetime(2026, 3, 3, 23, 59, tzinfo=UTC)
        before = world.get()
        now.return_value = datetime(2026, 3, 4, 0, 1, tzinfo=UTC)
        after = world.get()
    assert passes.call_count == 2
    assert after["finish_date"] > before["finish_date"]


@pytest.mark.parametrize("full_viewer_first", [True, False])
def test_viewers_with_different_access_share_the_pass_but_never_the_payload(
    world: World, passes: Any, full_viewer_first: bool
) -> None:
    order = [world.owner, world.partial]
    if not full_viewer_first:
        order.reverse()
    seen = {user.username: world.get(user) for user in order}
    assert passes.call_count == 1

    def row(name: str) -> dict[str, Any]:
        return next(t for t in seen[name]["tasks"] if t["id"] == str(world.b1.pk))

    assert row("owner")["name"] == "Secret go-live"
    assert row("owner")["is_external"] is False
    # Exactly the ADR-0120 D5 card: no duration, late dates, float or WBS path.
    assert set(row("partial")) == {
        "id",
        "title",
        "hex_id",
        "project_id",
        "project_name",
        "is_milestone",
        "is_external",
        "early_start",
        "early_finish",
        "is_critical",
        "milestone_at_day_end",
    }
    assert row("partial")["is_external"] is True
    lanes = {p["id"]: p for p in seen["partial"]["projects"]}
    assert lanes[str(world.a.pk)]["accessible"] is True
    assert lanes[str(world.b.pk)]["accessible"] is False
    assert lanes[str(world.b.pk)]["can_subscribe_live"] is False


def test_losing_access_redacts_the_next_read_from_the_same_entry(world: World, passes: Any) -> None:
    world.get()
    ProjectMembership.objects.filter(project=world.b, user=world.owner).delete()
    body = world.get()
    assert passes.call_count == 1
    assert next(t for t in body["tasks"] if t["id"] == str(world.b1.pk))["is_external"] is True


def test_a_withheld_project_never_reaches_the_reader_it_is_withheld_from(world: World) -> None:
    """ADR-0678: an excluded project is absent, and its entry is a separate one."""
    allow = {"can_access_project": lambda _pid: True}
    full = program_schedule_cache.program_schedule_core(world.program, **allow)
    cut = program_schedule_cache.program_schedule_core(
        world.program, exclude_project_ids=[world.b.pk], **allow
    )
    assert {p["id"] for p in cut["projects"]} == {str(world.a.pk)}
    assert str(world.b1.pk) not in {t["id"] for t in cut["tasks"]}
    assert cut["links"] == []
    assert program_schedule_cache.program_schedule_core(world.program, **allow) == full


@contextmanager
def _between_key_and_pass(action: Callable[[], Any]) -> Iterator[None]:
    """Run ``action`` once, after the key is built and before the pass reads anything."""
    real_state = program_schedule_cache.program_schedule_state

    def state_then_act(*args: Any, **kwargs: Any) -> tuple[str, str]:
        state = real_state(*args, **kwargs)
        action()
        return state

    with patch.object(program_schedule_cache, "program_schedule_state", state_then_act):
        yield


def _agent_core(w: World) -> dict[str, Any]:
    """What an agent token's read computes: the opt-out queryset, passed lazy as the view does."""
    return program_schedule_cache.program_schedule_core(
        w.program,
        can_access_project=lambda _pid: True,
        exclude_project_ids=mcp_opted_out_project_ids(),
    )


def test_an_opt_out_toggled_mid_read_never_stores_a_withheld_project(world: World) -> None:
    """The key and the pass must withhold the same projects."""
    marketing = Project.objects.filter(pk=world.b.pk)
    marketing.update(mcp_enabled=False)
    with _between_key_and_pass(lambda: marketing.update(mcp_enabled=True)):
        during = _agent_core(world)
    assert {p["id"] for p in during["projects"]} == {str(world.a.pk)}

    marketing.update(mcp_enabled=False)
    after = _agent_core(world)
    assert {p["id"] for p in after["projects"]} == {str(world.a.pk)}
    assert str(world.b1.pk) not in {t["id"] for t in after["tasks"]}


def test_a_pass_over_other_members_than_its_key_names_is_not_stored(
    world: World, passes: Any
) -> None:
    """A project that joins between the key and the pass is served, not stored."""
    third = Project.objects.create(name="Third", start_date=START, status_date=START)
    in_program = Project.objects.filter(pk=third.pk)
    with _between_key_and_pass(lambda: in_program.update(program=world.program)):
        assert str(third.pk) in {p["id"] for p in world.get()["projects"]}

    # Back to the member set, and so the key and fingerprint, of the first read.
    in_program.update(program=None)
    assert {p["id"] for p in world.get()["projects"]} == {str(world.a.pk), str(world.b.pk)}
    assert passes.call_count == 2


def test_a_refusal_is_not_cached(world: World, passes: Any) -> None:
    with patch.object(program_schedule, "MAX_PROGRAM_TASKS", 1):
        client = APIClient()
        client.force_authenticate(user=world.owner)
        url = f"/api/v1/programs/{world.program.pk}/schedule/"
        assert client.get(url).status_code == 422
    world.get()
    assert passes.call_count == 2


class _BrokenCache:
    def get(self, *_a: Any, **_k: Any) -> Any:
        raise ConnectionError("valkey is down")

    set = get


@pytest.mark.parametrize("entry", [None, ("fp", b"not zlib"), "junk"])
def test_an_unusable_cache_computes(world: World, passes: Any, entry: Any) -> None:
    expected = world.get()
    if entry is None:
        with patch.object(program_schedule_cache, "cache", _BrokenCache()):
            assert world.get() == expected
    else:
        key, fingerprint = program_schedule_cache.program_schedule_state(world.program)
        cache.set(key, (fingerprint, entry[1]) if isinstance(entry, tuple) else entry)
        assert world.get() == expected
    assert passes.call_count == 2


def test_a_new_state_replaces_the_stored_one(world: World) -> None:
    """One entry per program, so an editing burst cannot pile up in the shared Valkey."""
    key, before = program_schedule_cache.program_schedule_state(world.program)
    world.get()
    _set(world.a1, duration=9)
    world.get()
    same_key, after = program_schedule_cache.program_schedule_state(world.program)
    assert key == same_key
    assert before != after
    assert cache.get(key)[0] == after


def test_a_request_that_queued_behind_the_first_compute_reuses_it(
    world: World, passes: Any
) -> None:
    """The look inside the slot: every viewer's page refetches at the same moment."""
    key, _ = program_schedule_cache.program_schedule_state(world.program)
    world.get()
    stored = cache.get(key)
    cache.delete(key)
    passes.reset_mock()

    from trueppm_api.apps.scheduling import cpm_admission

    real_slot = cpm_admission.cpm_slot

    def slot_after_a_peer_finished() -> Any:
        cache.set(key, stored)
        return real_slot()

    with patch.object(cpm_admission, "cpm_slot", slot_after_a_peer_finished):
        world.get()
    assert passes.call_count == 0
