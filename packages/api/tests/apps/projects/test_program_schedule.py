"""Tests for the program-scoped CPM read endpoint (#1117 / ADR-0120 D3 read side).

`GET /api/v1/programs/{id}/schedule/` merges every member project's tasks and
accepted cross-project edges into one engine graph and returns the program-true
critical path on read. Coverage: program-true criticality across a cross-project
edge, ADR-0120 D5 redaction of inaccessible member projects, exclusion of pending
(unconsented) edges, the IsProgramMember gate, the empty program, and the
too-large guard.
"""

from __future__ import annotations

from datetime import date
from unittest.mock import patch

import pytest
from django.contrib.auth import get_user_model
from django.db import connection
from django.utils import timezone
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import (
    ProgramMembership,
    ProjectMembership,
    Role,
)
from trueppm_api.apps.projects.models import (
    Calendar,
    Dependency,
    Program,
    Project,
    Task,
)

User = get_user_model()

# A Monday, so a standard Mon-Fri calendar starts work immediately. Projects
# pin their data date to their start: the program pass floors open work at each
# member's data date (#5178), and an unset one resolves to today.
START = date(2026, 3, 2)


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Standard")


def _program_with_cross_edge(
    calendar: Calendar,
    *,
    accepted: bool,
) -> tuple[Program, Project, Project, Task, Task]:
    """One program, two projects (A→B), a cross-project FS edge A1→B1.

    ``accepted`` toggles the edge between the consented state (modeled) and the
    pending state (inert). A1 has a 5-day duration so, when the edge is modeled,
    B1 is pushed well past project B's start date.
    """
    program = Program.objects.create(name="GA Launch")
    proj_a = Project.objects.create(
        name="Security", start_date=START, status_date=START, calendar=calendar, program=program
    )
    proj_b = Project.objects.create(
        name="Marketing", start_date=START, status_date=START, calendar=calendar, program=program
    )
    a1 = Task.objects.create(project=proj_a, name="Sign-off", duration=5)
    b1 = Task.objects.create(project=proj_b, name="Go-live", duration=2)
    Dependency.objects.create(
        predecessor=a1,
        successor=b1,
        dep_type="FS",
        lag=0,
        pending_acceptance=not accepted,
        accepted_by=None,
        accepted_at=timezone.now() if accepted else None,
    )
    return program, proj_a, proj_b, a1, b1


def _client(user: object) -> APIClient:
    c = APIClient()
    c.force_authenticate(user=user)
    return c


def _by_id(payload: dict[str, object]) -> dict[str, dict[str, object]]:
    return {t["id"]: t for t in payload["tasks"]}  # type: ignore[index,union-attr]


@pytest.mark.django_db
def test_schedule_computes_program_true_critical_path(calendar: Calendar) -> None:
    """An accepted cross-project edge pushes the successor and makes both tasks
    program-true critical."""
    program, proj_a, proj_b, a1, b1 = _program_with_cross_edge(calendar, accepted=True)
    user = User.objects.create_user(username="pm", password="pw")
    ProgramMembership.objects.create(program=program, user=user, role=Role.MEMBER)
    ProjectMembership.objects.create(project=proj_a, user=user, role=Role.MEMBER)
    ProjectMembership.objects.create(project=proj_b, user=user, role=Role.MEMBER)

    resp = _client(user).get(f"/api/v1/programs/{program.pk}/schedule/")
    assert resp.status_code == 200, resp.data

    tasks = _by_id(resp.data)
    a, b = tasks[str(a1.pk)], tasks[str(b1.pk)]
    # The FS edge means B can't start until A finishes — program-true.
    assert b["early_start"] > a["early_finish"]
    # The cross-project chain is the program critical path.
    assert a["is_critical"] is True
    assert b["is_critical"] is True
    assert str(a1.pk) in resp.data["critical_path"]
    assert str(b1.pk) in resp.data["critical_path"]
    # The edge is reported once, flagged cross-project.
    assert resp.data["cross_project_edge_count"] == 1
    cross = [link for link in resp.data["links"] if link["is_cross_project"]]
    assert len(cross) == 1
    assert cross[0]["predecessor_id"] == str(a1.pk)
    assert cross[0]["successor_id"] == str(b1.pk)
    # Both projects are accessible lanes, neither task redacted.
    assert a["is_external"] is False and b["is_external"] is False
    # Full tasks carry their own working-day duration (#3597) — the estimate,
    # not a derivation from the merged CPM dates.
    assert a["duration"] == 5
    assert b["duration"] == 2


@pytest.mark.django_db
def test_schedule_redacts_inaccessible_project_tasks(calendar: Calendar) -> None:
    """A program member who cannot read project B sees B's task as the ADR-0120 D5
    ExternalTaskCard — title + program-true CPM dates only, no schedule internals."""
    program, proj_a, proj_b, a1, b1 = _program_with_cross_edge(calendar, accepted=True)
    user = User.objects.create_user(username="partial", password="pw")
    ProgramMembership.objects.create(program=program, user=user, role=Role.MEMBER)
    ProjectMembership.objects.create(project=proj_a, user=user, role=Role.MEMBER)
    # No ProjectMembership on B.

    resp = _client(user).get(f"/api/v1/programs/{program.pk}/schedule/")
    assert resp.status_code == 200, resp.data

    tasks = _by_id(resp.data)
    a, b = tasks[str(a1.pk)], tasks[str(b1.pk)]
    assert a["is_external"] is False
    assert "late_start" in a and "total_float_days" in a
    assert "duration" in a

    # B is redacted: card shape only.
    assert b["is_external"] is True
    assert b["title"] == "Go-live"
    assert b["project_name"] == "Marketing"
    # Internals are absent from the redacted card.
    assert "late_start" not in b
    assert "total_float_days" not in b
    assert "wbs_path" not in b
    # No server duration for a redacted card (#3597) — mirrors
    # ExternalTaskCardSerializer's field set, which has none either.
    assert "duration" not in b
    # But the program-true forecast IS visible (the point of the card).
    assert b["early_start"] is not None
    assert b["is_critical"] is True
    # Lane metadata marks B inaccessible.
    lanes = {lane["id"]: lane for lane in resp.data["projects"]}
    assert lanes[str(proj_a.pk)]["accessible"] is True
    assert lanes[str(proj_b.pk)]["accessible"] is False


@pytest.mark.django_db
def test_schedule_lanes_report_the_live_update_verdict(calendar: Calendar) -> None:
    """#4375: each lane carries ``can_subscribe_live`` from the socket's own predicate.

    The program page opens one project socket per lane; a lane where this is false
    (Viewer, or not a member) would be refused with 4003, so the client skips it.
    """
    from trueppm_api.apps.access.permissions import role_can_subscribe_live

    program, proj_a, proj_b, _a1, _b1 = _program_with_cross_edge(calendar, accepted=True)
    user = User.objects.create_user(username="live-lanes", password="pw")
    ProgramMembership.objects.create(program=program, user=user, role=Role.MEMBER)
    ProjectMembership.objects.create(project=proj_a, user=user, role=Role.VIEWER)
    # No ProjectMembership on B.

    resp = _client(user).get(f"/api/v1/programs/{program.pk}/schedule/")
    assert resp.status_code == 200, resp.data
    lanes = {lane["id"]: lane for lane in resp.data["projects"]}
    # A Viewer can READ project A (accessible) but its socket refuses them.
    assert lanes[str(proj_a.pk)]["accessible"] is True
    assert lanes[str(proj_a.pk)]["can_subscribe_live"] is role_can_subscribe_live(Role.VIEWER)
    assert lanes[str(proj_a.pk)]["can_subscribe_live"] is False
    assert lanes[str(proj_b.pk)]["can_subscribe_live"] is False

    ProjectMembership.objects.filter(project=proj_a, user=user).update(role=Role.MEMBER)
    resp = _client(user).get(f"/api/v1/programs/{program.pk}/schedule/")
    lanes = {lane["id"]: lane for lane in resp.data["projects"]}
    assert lanes[str(proj_a.pk)]["can_subscribe_live"] is True


@pytest.mark.django_db
def test_redacted_milestone_carries_its_day_edge(calendar: Calendar) -> None:
    """#4079: a redacted milestone that follows work reports ``milestone_at_day_end``.

    The card already discloses the milestone's day (``early_start``); the flag only
    says which edge of it the diamond sits on, so the program timeline can draw a
    redacted gate where the merged pass placed it instead of on its predecessor's
    last day. A redacted ordinary task carries False.
    """
    program, proj_a, proj_b, _a1, b1 = _program_with_cross_edge(calendar, accepted=True)
    b1.duration = 0
    b1.is_milestone = True
    b1.save(update_fields=["duration", "is_milestone"])
    b2 = Task.objects.create(project=proj_b, name="Hand-off", duration=2)
    user = User.objects.create_user(username="partial-ms", password="pw")
    ProgramMembership.objects.create(program=program, user=user, role=Role.MEMBER)
    ProjectMembership.objects.create(project=proj_a, user=user, role=Role.MEMBER)

    resp = _client(user).get(f"/api/v1/programs/{program.pk}/schedule/")
    assert resp.status_code == 200, resp.data
    tasks = _by_id(resp.data)
    gate = tasks[str(b1.pk)]
    assert gate["is_external"] is True
    # A1 runs Mon 03-02..Fri 03-06; the gate is shown Friday, at its END.
    assert gate["early_start"] == "2026-03-06"
    assert gate["milestone_at_day_end"] is True
    assert tasks[str(b2.pk)]["milestone_at_day_end"] is False


@pytest.mark.django_db
def test_schedule_excludes_pending_cross_edge(calendar: Calendar) -> None:
    """A pending (unconsented) cross edge is not a modeled constraint: it is absent
    from links and does not push the successor."""
    program, proj_a, proj_b, _a1, b1 = _program_with_cross_edge(calendar, accepted=False)
    user = User.objects.create_user(username="pm", password="pw")
    ProgramMembership.objects.create(program=program, user=user, role=Role.MEMBER)
    ProjectMembership.objects.create(project=proj_a, user=user, role=Role.MEMBER)
    ProjectMembership.objects.create(project=proj_b, user=user, role=Role.MEMBER)

    resp = _client(user).get(f"/api/v1/programs/{program.pk}/schedule/")
    assert resp.status_code == 200, resp.data

    assert resp.data["cross_project_edge_count"] == 0
    assert resp.data["links"] == []
    # B starts at its own project origin — unconstrained by the inert edge.
    b = _by_id(resp.data)[str(b1.pk)]
    assert b["early_start"] == START.isoformat()


@pytest.mark.django_db
def test_schedule_requires_program_membership(calendar: Calendar) -> None:
    """Project membership alone does not reach the program endpoint — program
    access is ProgramMembership-derived (matching rollup/export). The viewset
    queryset is membership-scoped, so a non-member gets 404 (existence is not
    leaked) rather than 403."""
    program, proj_a, _proj_b, _a1, _b1 = _program_with_cross_edge(calendar, accepted=True)
    user = User.objects.create_user(username="projonly", password="pw")
    ProjectMembership.objects.create(project=proj_a, user=user, role=Role.OWNER)
    # No ProgramMembership row.

    resp = _client(user).get(f"/api/v1/programs/{program.pk}/schedule/")
    assert resp.status_code == 404


@pytest.mark.django_db
def test_schedule_empty_program_returns_lanes_no_tasks(calendar: Calendar) -> None:
    """A program whose projects have no schedulable tasks returns lane metadata and
    an empty schedule rather than erroring."""
    program = Program.objects.create(name="Empty")
    Project.objects.create(
        name="Shell", start_date=START, status_date=START, calendar=calendar, program=program
    )
    user = User.objects.create_user(username="pm", password="pw")
    ProgramMembership.objects.create(program=program, user=user, role=Role.MEMBER)

    resp = _client(user).get(f"/api/v1/programs/{program.pk}/schedule/")
    assert resp.status_code == 200, resp.data
    assert resp.data["tasks"] == []
    assert resp.data["links"] == []
    assert resp.data["critical_path"] == []
    assert len(resp.data["projects"]) == 1
    # No scheduled task → lane duration falls back to 0 (#3597).
    assert resp.data["projects"][0]["duration"] == 0


@pytest.mark.django_db
def test_schedule_too_large_program_returns_422(calendar: Calendar) -> None:
    """The on-read CPM is bounded: a program over the task guard fails loud (422)
    rather than serving a slow request."""
    program, _a, _b, _a1, _b1 = _program_with_cross_edge(calendar, accepted=True)
    user = User.objects.create_user(username="pm", password="pw")
    ProgramMembership.objects.create(program=program, user=user, role=Role.MEMBER)

    with patch("trueppm_api.apps.projects.program_schedule.MAX_PROGRAM_TASKS", 1):
        resp = _client(user).get(f"/api/v1/programs/{program.pk}/schedule/")
    assert resp.status_code == 422
    assert resp.json()["code"] == "program_schedule_too_large"


def _drop_estimate_ordering_constraint() -> None:
    """Drop the #2005 ordering CheckConstraint for the rest of this test transaction.

    Simulates a database that predates the constraint, so a *legacy* mis-ordered
    triple can be written. Must be called before any ``projects_task`` INSERT in the
    transaction — Postgres rejects ``ALTER TABLE`` once a command has left pending
    trigger events on the table. The DDL is transactional and rolls back with the
    test, restoring the constraint."""
    with connection.cursor() as cur:
        cur.execute("ALTER TABLE projects_task DROP CONSTRAINT task_three_point_estimate_ordered")


def _program_with_invalid_task(
    calendar: Calendar,
) -> tuple[Program, Project, Task]:
    """One program, a good project + a "Migration Tooling" project holding a task
    with an invalid three-point triple (opt=1, ml=5, pess=0) — a legacy row that
    predates the #2005 ordering constraint; the engine's #1069 ordering guard
    rejects it at compute time. The constraint is dropped before any task INSERT so
    the legacy row can be written."""
    _drop_estimate_ordering_constraint()
    program = Program.objects.create(name="Atlas Platform Launch")
    good = Project.objects.create(
        name="Core API", start_date=START, status_date=START, calendar=calendar, program=program
    )
    bad = Project.objects.create(
        name="Migration Tooling",
        start_date=START,
        status_date=START,
        calendar=calendar,
        program=program,
    )
    Task.objects.create(project=good, name="Ship", duration=3)
    offending = Task.objects.create(
        project=bad,
        name="Something",
        duration=2,
        optimistic_duration=1,
        most_likely_duration=5,
        pessimistic_duration=0,
    )
    return program, bad, offending


@pytest.mark.django_db
def test_schedule_invalid_task_data_returns_structured_422_not_500(calendar: Calendar) -> None:
    """A single member-project task the CPM rejects (invalid three-point estimate)
    must not 500 the whole program view (#1981): the endpoint returns a structured
    422 naming the offending project and task, not an unhandled 500 or a blank
    retry loop. Here the requester can read the offending project, so the raw engine
    reason (which carries the estimate values) is included."""
    program, bad, offending = _program_with_invalid_task(calendar)
    user = User.objects.create_user(username="pm", password="pw")
    ProgramMembership.objects.create(program=program, user=user, role=Role.MEMBER)
    # Full read access to the offending project → reason is disclosed.
    ProjectMembership.objects.create(project=bad, user=user, role=Role.MEMBER)

    resp = _client(user).get(f"/api/v1/programs/{program.pk}/schedule/")

    assert resp.status_code == 422, resp.data
    assert resp.data["code"] == "program_schedule_invalid_input"
    assert resp.data["project"]["id"] == str(bad.pk)
    assert resp.data["project"]["name"] == "Migration Tooling"
    assert resp.data["task"]["id"] == str(offending.pk)
    assert resp.data["task"]["name"] == "Something"
    # The raw engine reason is carried through for debugging when the requester can
    # read the offending project.
    assert "optimistic <= most_likely <= pessimistic" in resp.data["reason"]


@pytest.mark.django_db
def test_schedule_invalid_task_redacts_reason_for_inaccessible_project(
    calendar: Calendar,
) -> None:
    """When the offending task sits in a member project the requester cannot read,
    the 422 still names the project/task (already public via lane metadata + the
    ExternalTaskCard) but redacts the engine ``reason`` — it embeds the task's
    estimate day-values, which ADR-0120 D5 withholds for inaccessible projects."""
    program, _bad, offending = _program_with_invalid_task(calendar)
    user = User.objects.create_user(username="viewer", password="pw")
    # Program member, but NOT a member of the offending project → no full read.
    ProgramMembership.objects.create(program=program, user=user, role=Role.MEMBER)

    resp = _client(user).get(f"/api/v1/programs/{program.pk}/schedule/")

    assert resp.status_code == 422, resp.data
    assert resp.data["code"] == "program_schedule_invalid_input"
    # Identity is still surfaced (D5-public), so the user knows where to look.
    assert resp.data["project"]["name"] == "Migration Tooling"
    assert resp.data["task"]["id"] == str(offending.pk)
    # The withheld part: the reason (which embeds estimate values) is absent.
    assert "reason" not in resp.data


@pytest.mark.django_db
def test_schedule_summary_expansion_conflict_returns_422_not_500(calendar: Calendar) -> None:
    """Summary expansion raising on member-project data must reach the structured 422.

    ``A -FF-> C`` plus ``S(A, B) -FS+7d-> C`` both resolve to the leaf pair A → C with
    different types, which ``expand_summary_dependencies`` rejects (#4434). The
    expansion used to run outside the ``SchedulerError`` → 422 mapping, so this
    ordinary data shape 500'd the whole program view.
    """
    program = Program.objects.create(name="Atlas Platform Launch")
    proj = Project.objects.create(
        name="Core API", start_date=START, status_date=START, calendar=calendar, program=program
    )
    summary = Task.objects.create(project=proj, name="Build", duration=3, wbs_path="1")
    a = Task.objects.create(project=proj, name="Backend", duration=2, wbs_path="1.1")
    Task.objects.create(project=proj, name="Frontend", duration=1, wbs_path="1.2")
    c = Task.objects.create(project=proj, name="Release", duration=1, wbs_path="2")
    Dependency.objects.create(predecessor=a, successor=c, dep_type="FF", lag=0)
    Dependency.objects.create(predecessor=summary, successor=c, dep_type="FS", lag=7)
    user = User.objects.create_user(username="pm", password="pw")
    ProgramMembership.objects.create(program=program, user=user, role=Role.MEMBER)
    ProjectMembership.objects.create(project=proj, user=user, role=Role.MEMBER)

    resp = _client(user).get(f"/api/v1/programs/{program.pk}/schedule/")

    assert resp.status_code == 422, resp.data
    assert resp.data["code"] == "program_schedule_invalid_input"


@pytest.mark.django_db
def test_gather_background_path_reraises_raw_scheduler_error(calendar: Calendar) -> None:
    """The persisted background pass (``enforce_max=False``) must let the raw
    ``SchedulerError`` propagate to its TaskRunTracker (which marks the run FAILED)
    — it must NOT be converted into the on-read DRF 422, which is meaningless in a
    Celery context and would corrupt run telemetry (#1981)."""
    from trueppm_scheduler.engine import InvalidScheduleInput

    from trueppm_api.apps.projects.program_schedule import gather_program_schedule

    _drop_estimate_ordering_constraint()
    program = Program.objects.create(name="Atlas Platform Launch")
    proj = Project.objects.create(
        name="Migration Tooling",
        start_date=START,
        status_date=START,
        calendar=calendar,
        program=program,
    )
    Task.objects.create(
        project=proj,
        name="Something",
        duration=2,
        optimistic_duration=1,
        most_likely_duration=5,
        pessimistic_duration=0,
    )

    with pytest.raises(InvalidScheduleInput):
        gather_program_schedule(program, enforce_max=False)


@pytest.mark.django_db
def test_schedule_task_duration_is_working_days_not_calendar_span(calendar: Calendar) -> None:
    """A task's `duration` on the program schedule (#3597) must be its
    working-day estimate — matching what the project schedule shows for the same
    task — never the raw calendar-day span between its CPM dates.

    Before #3597 the endpoint emitted no `duration` field at all and the client
    derived one from `early_start`/`early_finish` as an inclusive CALENDAR-day
    count. A task whose span crosses a weekend is exactly where the two units
    disagree: this task is a 5-working-day estimate starting on a Thursday, so
    the engine finishes it the following Wednesday — 5 working days, but 7
    calendar days inclusive (Thu..Wed spans a Sat/Sun the estimate never
    counted). This test fails on the pre-#3597 build because `duration` is
    simply absent from the response.
    """
    program = Program.objects.create(name="GA Launch")
    thursday = date(2026, 3, 5)  # A Thursday (START, 2026-03-02, is the Monday before it).
    proj = Project.objects.create(
        name="Security",
        start_date=thursday,
        status_date=thursday,
        calendar=calendar,
        program=program,
    )
    task = Task.objects.create(project=proj, name="Sign-off", duration=5)
    user = User.objects.create_user(username="pm", password="pw")
    ProgramMembership.objects.create(program=program, user=user, role=Role.MEMBER)
    ProjectMembership.objects.create(project=proj, user=user, role=Role.MEMBER)

    resp = _client(user).get(f"/api/v1/programs/{program.pk}/schedule/")
    assert resp.status_code == 200, resp.data

    row = _by_id(resp.data)[str(task.pk)]
    assert row["early_start"] == thursday.isoformat()
    # Thu, Fri, Mon, Tue, Wed — 5 working days, skipping the weekend.
    assert row["early_finish"] == "2026-03-11"
    assert row["duration"] == 5


@pytest.mark.django_db
def test_schedule_lane_duration_is_working_days_across_its_span(calendar: Calendar) -> None:
    """A project lane's rolled-up `duration` (#3597) must be the working-day span
    across all of its own tasks, not an inclusive calendar-day count.

    Two back-to-back tasks in one project: a 3-day task starting Thursday (Thu,
    Fri, Mon — the CPM engine schedules the third day past the weekend), then a
    2-day task immediately following (Tue, Wed). The lane's span is
    Thu 2026-03-05..Wed 2026-03-11 — 5 working days, but 7 calendar days
    inclusive (the same disagreement as the leaf-task case, one level up).
    """
    program = Program.objects.create(name="GA Launch")
    thursday = date(2026, 3, 5)
    proj = Project.objects.create(
        name="Security",
        start_date=thursday,
        status_date=thursday,
        calendar=calendar,
        program=program,
    )
    t1 = Task.objects.create(project=proj, name="Draft", duration=3)
    t2 = Task.objects.create(project=proj, name="Sign-off", duration=2)
    Dependency.objects.create(
        predecessor=t1,
        successor=t2,
        dep_type="FS",
        lag=0,
        pending_acceptance=False,
        accepted_by=None,
        accepted_at=timezone.now(),
    )
    user = User.objects.create_user(username="pm", password="pw")
    ProgramMembership.objects.create(program=program, user=user, role=Role.MEMBER)
    ProjectMembership.objects.create(project=proj, user=user, role=Role.MEMBER)

    resp = _client(user).get(f"/api/v1/programs/{program.pk}/schedule/")
    assert resp.status_code == 200, resp.data

    tasks = _by_id(resp.data)
    assert tasks[str(t1.pk)]["early_start"] == thursday.isoformat()
    assert tasks[str(t2.pk)]["early_finish"] == "2026-03-11"

    lanes = {lane["id"]: lane for lane in resp.data["projects"]}
    assert lanes[str(proj.pk)]["duration"] == 5


@pytest.mark.django_db
def test_schedule_is_throttled_per_account(
    calendar: Calendar, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Each read runs a merged CPM pass, so a human caller has a dedicated bucket (#2839).

    The rate is patched on the shared ``THROTTLE_RATES`` dict (DRF binds it at
    import, so a settings override never reaches it); the cache holds the history.
    """
    from django.core.cache import cache
    from rest_framework.throttling import SimpleRateThrottle

    program, *_ = _program_with_cross_edge(calendar, accepted=True)
    user = User.objects.create_user(username="pm_throttle", password="pw")
    ProgramMembership.objects.create(program=program, user=user, role=Role.MEMBER)
    monkeypatch.setitem(SimpleRateThrottle.THROTTLE_RATES, "program_schedule", "2/min")
    cache.clear()
    try:
        client = _client(user)
        url = f"/api/v1/programs/{program.pk}/schedule/"
        statuses = [client.get(url).status_code for _ in range(3)]
        assert statuses == [200, 200, 429]
        # The bucket is the schedule action's alone: a plain program read is unaffected.
        assert client.get(f"/api/v1/programs/{program.pk}/").status_code == 200
    finally:
        cache.clear()
