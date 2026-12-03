"""``critical_project`` and ``next_milestone`` on ``GET /programs/{id}/rollup/`` (#4855).

The two facts Program Overview states in its no-KPI state beside the program health.
Pins:

- both are served with no KPI enabled, and each is ``null`` when there is nothing to
  name (empty program, no band, no milestone due);
- ``critical_project`` is the worst SPI band, tie-broken by open critical leaf tasks,
  the same ranking the weekly digest uses (``top_contributing_project``);
- ``next_milestone`` is the soonest milestone due today or later, the earliest of the
  per-project Overview ``next_milestone`` values;
- program roles do not cascade (ADR-1324 §4): a project the caller is not a member of
  is never named, neither as the critical project nor as the next milestone's owner;
- drafts, soft-deleted tasks and MCP-opted-out projects (ADR-0678) are left out;
- a non-member of the program gets a 404, not the facts.
"""

from __future__ import annotations

import datetime
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.core.cache import cache
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProgramMembership, ProjectMembership, Role
from trueppm_api.apps.access.services import create_program
from trueppm_api.apps.projects.models import (
    Calendar,
    Methodology,
    Program,
    Project,
    ProjectLifecycle,
    Task,
    TaskStatus,
)

User = get_user_model()


@pytest.fixture(autouse=True)
def _clear_cache() -> Any:
    cache.clear()
    yield
    cache.clear()


@pytest.fixture
def pm(db: object) -> Any:
    return User.objects.create_user(username="pm", password="pw")


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Standard")


@pytest.fixture
def program(pm: Any) -> Program:
    program = create_program(
        name="Atlas", description="", methodology=Methodology.HYBRID, created_by=pm
    )
    # The no-KPI state the facts exist for.
    program.rollup_enabled_kpis = []
    program.save(update_fields=["rollup_enabled_kpis"])
    return program


def _project(program: Program, calendar: Calendar, name: str, *members: Any) -> Project:
    project = Project.objects.create(
        name=name, start_date=datetime.date(2026, 1, 1), calendar=calendar, program=program
    )
    for user in members:
        ProjectMembership.objects.create(project=project, user=user, role=Role.ADMIN)
    return project


def _today() -> datetime.date:
    return timezone.localdate()


def _days(n: int) -> datetime.date:
    return _today() + datetime.timedelta(days=n)  # engine-boundary-ok: test fixture dates


def _behind(project: Project) -> None:
    """Planned work past due and not done: the SPI proxy reads critical."""
    Task.objects.create(
        project=project,
        name="late work",
        duration=5,
        early_start=_days(-20),
        early_finish=_days(-10),
        percent_complete=0,
        is_critical=True,
    )


def _on_track(project: Project) -> None:
    Task.objects.create(
        project=project,
        name="done work",
        duration=5,
        early_start=_days(-20),
        early_finish=_days(-10),
        percent_complete=100,
        status=TaskStatus.COMPLETE,
    )


def _milestone(project: Project, name: str, due: datetime.date, **extra: Any) -> Task:
    return Task.objects.create(
        project=project,
        name=name,
        duration=0,
        is_milestone=True,
        early_start=due,
        early_finish=due,
        **extra,
    )


def _get(user: Any, program: Program, status: int = 200) -> dict[str, Any]:
    client = APIClient()
    client.force_authenticate(user=user)
    resp = client.get(f"/api/v1/programs/{program.pk}/rollup/")
    assert resp.status_code == status, resp.content
    data: dict[str, Any] = resp.json() if status == 200 else {}
    return data


@pytest.mark.django_db
def test_empty_program_serves_both_as_null(pm: Any, program: Program) -> None:
    data = _get(pm, program)
    assert data["kpis"] == {}
    assert data["critical_project"] is None
    assert data["next_milestone"] is None


@pytest.mark.django_db
def test_no_kpis_enabled_still_names_the_worst_project_and_next_milestone(
    pm: Any, program: Program, calendar: Calendar
) -> None:
    fine = _project(program, calendar, "Alpha", pm)
    behind = _project(program, calendar, "Bravo", pm)
    _on_track(fine)
    _behind(behind)
    _milestone(fine, "Pilot", _days(30))
    _milestone(behind, "Design freeze", _days(12))
    _milestone(behind, "Kickoff", _days(-3))  # passed: not "next"

    data = _get(pm, program)

    assert data["kpis"] == {}
    assert data["critical_project"] == {
        "id": str(behind.pk),
        "name": "Bravo",
        "health": data["projects"][[r["name"] for r in data["projects"]].index("Bravo")][
            "schedule_health"
        ],
    }
    assert data["critical_project"]["health"] in {"critical", "at_risk"}
    ms = data["next_milestone"]
    assert ms["name"] == "Design freeze"
    assert ms["date"] == _days(12).isoformat()
    assert ms["project_id"] == str(behind.pk)
    assert ms["project_name"] == "Bravo"
    assert data["definitions"]["critical_project"]
    assert data["definitions"]["next_milestone"]


@pytest.mark.django_db
def test_next_milestone_matches_the_project_overview(
    pm: Any, program: Program, calendar: Calendar
) -> None:
    """The program figure is the earliest of the per-project Overview values."""
    a = _project(program, calendar, "Alpha", pm)
    b = _project(program, calendar, "Bravo", pm)
    _milestone(a, "Gate A", _days(20))
    _milestone(b, "Gate B", _days(5))
    _milestone(b, "Today gate", _today())
    client = APIClient()
    client.force_authenticate(user=pm)
    own = client.get(f"/api/v1/projects/{b.pk}/overview/").json()["next_milestone"]

    ms = _get(pm, program)["next_milestone"]

    assert ms["id"] == own["id"]
    assert ms["date"] == own["date"] == _today().isoformat()


@pytest.mark.django_db
def test_deleted_draft_and_opted_out_projects_are_left_out(
    pm: Any, program: Program, calendar: Calendar, monkeypatch: pytest.MonkeyPatch
) -> None:
    from trueppm_api.apps.projects import mcp_settings

    kept = _project(program, calendar, "Kept", pm)
    draft = _project(program, calendar, "Draft", pm)
    opted_out = _project(program, calendar, "OptedOut", pm)
    Project.objects.filter(pk=draft.pk).update(lifecycle=ProjectLifecycle.DRAFT)
    _on_track(kept)
    _behind(draft)
    _behind(opted_out)
    _milestone(kept, "Later", _days(40))
    _milestone(kept, "Trashed", _days(1), is_deleted=True)
    _milestone(draft, "Draft gate", _days(2))
    _milestone(opted_out, "Opted gate", _days(3))
    monkeypatch.setattr(mcp_settings, "mcp_excluded_project_ids", lambda request: [opted_out.pk])

    data = _get(pm, program)

    assert data["critical_project"]["name"] == "Kept"
    assert data["next_milestone"]["name"] == "Later"


@pytest.mark.django_db
@pytest.mark.parametrize("program_role", [Role.ADMIN, Role.MEMBER, Role.VIEWER])
def test_a_project_the_caller_is_not_a_member_of_is_never_named(
    pm: Any, program: Program, calendar: Calendar, program_role: int
) -> None:
    """Program roles do not cascade (ADR-1324 §4): only the caller's own projects count."""
    caller = User.objects.create_user(username=f"caller{program_role}", password="pw")
    ProgramMembership.objects.create(program=program, user=caller, role=program_role)
    mine = _project(program, calendar, "Mine", pm, caller)
    hidden = _project(program, calendar, "Hidden", pm)
    _on_track(mine)
    _behind(hidden)
    _milestone(mine, "My gate", _days(30))
    _milestone(hidden, "Secret gate", _days(2))

    # The PM sees the whole program.
    full = _get(pm, program)
    assert full["critical_project"]["name"] == "Hidden"
    assert full["next_milestone"]["name"] == "Secret gate"

    data = _get(caller, program)
    assert data["critical_project"]["name"] == "Mine"
    assert data["next_milestone"]["name"] == "My gate"
    assert "Hidden" not in str(data["critical_project"]) + str(data["next_milestone"])


@pytest.mark.django_db
def test_a_program_member_on_no_project_gets_nulls(
    pm: Any, program: Program, calendar: Calendar
) -> None:
    caller = User.objects.create_user(username="onlyprogram", password="pw")
    ProgramMembership.objects.create(program=program, user=caller, role=Role.MEMBER)
    hidden = _project(program, calendar, "Hidden", pm)
    _behind(hidden)
    _milestone(hidden, "Secret gate", _days(2))

    data = _get(caller, program)

    assert data["critical_project"] is None
    assert data["next_milestone"] is None


@pytest.mark.django_db
def test_a_non_member_of_the_program_is_refused(
    pm: Any, program: Program, calendar: Calendar
) -> None:
    outsider = User.objects.create_user(username="outsider", password="pw")
    _milestone(_project(program, calendar, "P", pm), "Gate", _days(2))
    _get(outsider, program, status=404)


@pytest.mark.django_db
def test_no_band_and_no_future_milestone_serve_null(
    pm: Any, program: Program, calendar: Calendar
) -> None:
    """A project with nothing planned yet has no band and no milestone to name."""
    project = _project(program, calendar, "Unplanned", pm)
    # Work not planned to start until next month: no planned value by today, no band.
    Task.objects.create(
        project=project, name="later", duration=5, early_start=_days(30), early_finish=_days(35)
    )

    data = _get(pm, program)

    assert data["critical_project"] is None
    assert data["next_milestone"] is None


@pytest.mark.django_db
def test_critical_project_ties_break_on_open_critical_tasks(
    pm: Any, program: Program, calendar: Calendar
) -> None:
    """Same band: the project with more open critical-path leaf tasks is named."""
    one = _project(program, calendar, "Alpha", pm)
    two = _project(program, calendar, "Bravo", pm)
    _behind(one)
    _behind(two)
    _behind(two)

    assert _get(pm, program)["critical_project"]["name"] == "Bravo"


@pytest.mark.django_db
def test_facts_add_a_fixed_number_of_queries(pm: Any, program: Program, calendar: Calendar) -> None:
    """Grouped reads: more projects add no per-project query for these two facts."""
    from django.db import connection
    from django.test.utils import CaptureQueriesContext

    for n in range(2):
        p = _project(program, calendar, f"P{n}", pm)
        _behind(p)
        _milestone(p, f"M{n}", _days(5 + n))
    _get(pm, program)
    with CaptureQueriesContext(connection) as few:
        _get(pm, program)
    for n in range(2, 6):
        p = _project(program, calendar, f"P{n}", pm)
        _behind(p)
        _milestone(p, f"M{n}", _days(5 + n))
    with CaptureQueriesContext(connection) as many:
        _get(pm, program)

    # Measured: 21 queries for 2 projects, 25 for 6, so 4 extra projects add exactly 4
    # queries, one each. That one-per-project query is the overview rows' commitment
    # read (bounded by test_program_overview_rows); worst_project and
    # next_program_milestone are grouped reads and must add nothing on top of it, so a
    # per-project query in either fact makes the delta exceed 4.
    assert len(many) - len(few) == 4
