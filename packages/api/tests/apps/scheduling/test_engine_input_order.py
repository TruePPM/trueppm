"""The engine document does not depend on the order Postgres returns rows (#5329).

``input_hash`` is derived from ``Project.to_dict()``, where list order counts. An
unordered SELECT follows physical row order, which any UPDATE changes, so an
unchanged plan could hash differently. The Monte Carlo seed (``_mc_input_seed``)
sorts tasks and dependencies itself; calendar exceptions and velocity inputs reach
it in the order read. The velocity summary and baseline preview stamp their own
lists, so those are held to the same rule.

Each test changes where rows sit and reads again: ``_move`` rewrites one row (a
real UPDATE, which usually moves its tuple) and ``_lay_out`` rewrites a whole table
in ``id`` order. The planner is pinned to sequential scans so that either is visible
to an unordered query whatever the table statistics say.
"""

from __future__ import annotations

import uuid
from datetime import date
from typing import Any

import pytest
import trueppm_scheduler.engine
from django.contrib.auth import get_user_model
from django.db import connection
from django.db.models import F
from rest_framework.test import APIClient

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.projects import schedule_whatif
from trueppm_api.apps.projects.baselines import preview
from trueppm_api.apps.projects.models import (
    Baseline,
    BaselineTask,
    Calendar,
    CalendarException,
    Dependency,
    Program,
    Project,
    ProjectCalendarLayer,
    Sprint,
    SprintState,
    Task,
)
from trueppm_api.apps.projects.program_schedule import gather_program_schedule
from trueppm_api.apps.projects.services import (
    velocity_bands_for_projects_unfiltered,
    velocity_summary_unfiltered,
)
from trueppm_api.apps.scheduling import tasks as sched_tasks
from trueppm_api.apps.scheduling.answer_stamp import canonical_input_hash
from trueppm_api.apps.scheduling.views import _build_cpm_sched_project

pytestmark = pytest.mark.django_db

START = date(2026, 3, 2)


@pytest.fixture(autouse=True)
def _sequential_scans() -> None:
    """Hash joins over sequential scans, for this test's transaction only."""
    with connection.cursor() as cursor:
        for setting in ("indexscan", "indexonlyscan", "bitmapscan", "nestloop", "mergejoin"):
            cursor.execute(f"SET LOCAL enable_{setting} = off")


def _move(row: Any, field: str = "id") -> None:
    """Rewrite ``row`` unchanged, which gives it a new place in the heap."""
    type(row).objects.filter(pk=row.pk).update(**{field: F(field)})


def _lay_out(model: Any, direction: str) -> None:
    """Rewrite ``model``'s table in ``id`` order, ``ASC`` or ``DESC``.

    Unlike :func:`_move`, this does not depend on where Postgres finds free space,
    so a query with no tie-break reads tied rows in opposite orders for the two.
    """
    table = connection.ops.quote_name(model._meta.db_table)
    with connection.cursor() as cursor:
        # CLUSTER refuses a table with deferred foreign key checks still pending.
        cursor.execute("SET CONSTRAINTS ALL IMMEDIATE")
        cursor.execute(f"CREATE INDEX engine_order_layout ON {table} (id {direction})")
        cursor.execute(f"CLUSTER {table} USING engine_order_layout")
        cursor.execute("DROP INDEX engine_order_layout")
        cursor.execute("SET CONSTRAINTS ALL DEFERRED")


def _id(n: int) -> uuid.UUID:
    return uuid.UUID(int=n)


def _project(**fields: Any) -> Project:
    fields.setdefault("name", "Order")
    return Project.objects.create(start_date=START, status_date=START, **fields)


def _task(project: Project, n: int, **fields: Any) -> Task:
    """A task tied with its siblings on ``wbs_path`` and name; only ``id`` differs."""
    fields.setdefault("duration", 1)
    return Task.objects.create(id=_id(n), project=project, name="Same", **fields)


def _document(project: Project) -> dict[str, Any]:
    fresh = Project.objects.get(pk=project.pk)
    return dict(_build_cpm_sched_project(fresh, str(fresh.pk)).to_dict())


def _chain(project: Project) -> tuple[list[Task], list[Dependency]]:
    """``A -> B -> C``, created so that insertion order is not id order."""
    a, b, c = (
        Task.objects.create(project=project, name=n, duration=1, wbs_path=str(i))
        for i, n in enumerate("ABC", start=1)
    )
    edges = [
        Dependency.objects.create(id=_id(2), predecessor=a, successor=b),
        Dependency.objects.create(id=_id(1), predecessor=b, successor=c),
    ]
    return [a, b, c], edges


def _assert_unmoved(before: dict[str, Any], after: dict[str, Any]) -> None:
    assert after == before
    assert canonical_input_hash(after) == canonical_input_hash(before)


def test_dependency_rows_moving_keeps_the_document() -> None:
    project = _project()
    _, edges = _chain(project)
    before = _document(project)
    for edge in edges:
        _move(edge)
        _assert_unmoved(before, _document(project))


def test_tasks_tied_on_wbs_path_and_name_keep_the_document() -> None:
    project = _project()
    rows = [
        Task.objects.create(id=_id(n), project=project, name="Same", duration=n) for n in (2, 1)
    ]
    before = _document(project)
    for row in rows:
        _move(row)
        _assert_unmoved(before, _document(project))


def test_calendar_exception_rows_moving_keeps_the_document() -> None:
    calendar = Calendar.objects.create(name="Holidays")
    rows = [
        CalendarException.objects.create(
            calendar=calendar, exc_start=date(2026, 4, day), exc_end=date(2026, 4, day)
        )
        for day in (10, 3)
    ]
    project = _project(calendar=calendar)
    _chain(project)
    before = _document(project)
    for row in rows:
        _move(row)
        _assert_unmoved(before, _document(project))


def test_overlay_layers_tied_on_sort_order_keep_the_document() -> None:
    project = _project()
    _chain(project)
    layers = [
        ProjectCalendarLayer.objects.create(
            id=_id(n),
            project=project,
            calendar=Calendar.objects.create(name=f"L{n}", hours_per_day=float(n + 5)),
        )
        for n in (2, 1)
    ]
    before = _document(project)
    for layer in layers:
        _move(layer)
        _assert_unmoved(before, _document(project))


def test_sprint_rows_tied_on_their_sort_keys_keep_the_document() -> None:
    """Velocity samples (no ``closed_at``) and the pacing sprint (same start date)."""
    project = _project()
    _chain(project)
    sprints = [
        Sprint.objects.create(
            id=_id(n),
            project=project,
            name=f"S{n}",
            start_date=START,
            finish_date=date(2026, 3, finish),
            state=SprintState.COMPLETED,
            completed_points=points,
        )
        for n, finish, points in ((2, 13, 20), (1, 27, 30))
    ]
    before = _document(project)
    assert before["velocity_samples"]
    for sprint in sprints:
        _move(sprint)
        _assert_unmoved(before, _document(project))


def _engine_inputs(monkeypatch: pytest.MonkeyPatch) -> list[dict[str, Any]]:
    """Record the document of every CPM pass from here on."""
    seen: list[dict[str, Any]] = []
    real = trueppm_scheduler.engine.schedule

    def _spy(project: Any, *args: Any, **kwargs: Any) -> Any:
        seen.append(project.to_dict())
        return real(project, *args, **kwargs)

    monkeypatch.setattr(trueppm_scheduler.engine, "schedule", _spy)
    return seen


def test_the_recalculation_schedules_the_same_document_after_rows_move(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    project = _project()
    _, edges = _chain(project)
    for n in (4, 3):  # tied on WBS path and name
        _task(project, n)
    # The first run writes the outputs and the driving flags.
    sched_tasks._run_schedule(str(project.pk))
    seen = _engine_inputs(monkeypatch)
    sched_tasks._run_schedule(str(project.pk))
    for row in edges:
        _move(row)
        sched_tasks._run_schedule(str(project.pk))
    for direction in ("ASC", "DESC"):
        _lay_out(Task, direction)
        sched_tasks._run_schedule(str(project.pk))
    assert len(seen) == 5
    for after in seen[1:]:
        _assert_unmoved(seen[0], after)


def test_the_program_pass_merges_the_same_document_after_rows_move(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    program = Program.objects.create(name="P")
    members = [_project(id=_id(n), name="Twin", program=program) for n in (200, 100)]
    _, edges = _chain(members[0])
    for n in (4, 3):  # tied on WBS path and name
        _task(members[1], n)
    seen = _engine_inputs(monkeypatch)
    gather_program_schedule(program)
    for row in (*members, *edges):
        _move(row)
        gather_program_schedule(program)
    for direction in ("ASC", "DESC"):
        _lay_out(Task, direction)
        gather_program_schedule(program)
    assert len(seen) == 7
    for after in seen[1:]:
        _assert_unmoved(seen[0], after)


@pytest.mark.parametrize(
    ("path", "body"),
    [("monte-carlo/", {}), ("monte-carlo/whatif/", {"duration_delta": 1})],
)
def test_the_forecasts_simulate_the_same_document_after_rows_move(
    path: str, body: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    project = _project()
    user = get_user_model().objects.create_user(username="order", password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.SCHEDULER)
    client = APIClient()
    client.force_authenticate(user=user)
    tied = [
        Task.objects.create(id=_id(n), project=project, name="Same", duration=n) for n in (4, 3)
    ]
    if "duration_delta" in body:
        body = {**body, "task_id": str(tied[0].pk)}
    seen: list[dict[str, Any]] = []
    real = trueppm_scheduler.engine.monte_carlo

    def _spy(network: Any, *args: Any, **kwargs: Any) -> Any:
        seen.append(network.to_dict())
        return real(network, *args, **kwargs)

    monkeypatch.setattr(trueppm_scheduler.engine, "monte_carlo", _spy)

    def _simulate() -> dict[str, Any]:
        seen.clear()
        url = f"/api/v1/projects/{project.pk}/{path}"
        if "duration_delta" in body:  # the what-if is a read
            response = client.get(url, body)
        else:
            response = client.post(url, body, format="json")
        assert response.status_code == 200, response.content
        return seen[0]

    before = _simulate()
    for row in tied:
        _move(row)
        _assert_unmoved(before, _simulate())


def test_the_what_if_recompute_keeps_its_document_after_rows_move() -> None:
    project = _project()
    tied = [
        Task.objects.create(id=_id(n), project=project, name="Same", duration=1) for n in (4, 3)
    ]

    def _recompute() -> dict[str, Any]:
        fresh = Project.objects.get(pk=project.pk)
        verdict = schedule_whatif.recompute(fresh, {}, [], {})
        assert verdict is not None
        return dict(verdict["_engine_inputs"])

    before = _recompute()
    for row in tied:
        _move(row)
        _assert_unmoved(before, _recompute())


def test_tied_external_predecessors_keep_the_pass_over_them(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    program = Program.objects.create(name="P")
    project, other = _project(program=program), _project(name="Other", program=program)
    held = Task.objects.create(project=project, name="Held", duration=1, wbs_path="1")
    preds = [
        Task.objects.create(id=_id(n), project=other, name="Same", duration=1, early_start=START)
        for n in (4, 3)
    ]
    for pred in preds:
        Dependency.objects.create(predecessor=pred, successor=held)
    seen = _engine_inputs(monkeypatch)

    def _passes() -> list[dict[str, Any]]:
        seen.clear()
        _document(project)
        assert seen, "the external links were not scheduled"
        return list(seen)

    before = _passes()
    for row in preds:
        _move(row)
        assert _passes() == before


def test_sprints_tied_on_closed_at_keep_the_velocity_summary_and_bands() -> None:
    """Nine tied sprints, so the eight-sprint window has to leave one out."""
    project = _project()
    for n in range(1, 10):
        Sprint.objects.create(
            id=_id(n),
            project=project,
            name=f"S{n}",
            start_date=START,
            finish_date=date(2026, 3, 13),
            state=SprintState.COMPLETED,
            completed_points=n * n,
        )

    def _read() -> tuple[dict[str, Any], dict[str, Any]]:
        # velocity-unfiltered-ok: row order is under test, not the audience gate.
        summary = velocity_summary_unfiltered(project.pk)
        return summary, velocity_bands_for_projects_unfiltered([project.pk])

    reads = []
    for direction in ("ASC", "DESC"):
        _lay_out(Sprint, direction)
        reads.append(_read())
    (summary, bands), (summary_after, bands_after) = reads
    assert len(summary["sprints"]) == 8
    assert summary_after == summary
    assert bands_after == bands
    assert bands[str(project.pk)]["rolling_avg_points"] == summary["rolling_avg_points"]


def test_milestones_tied_on_wbs_path_and_name_keep_the_baseline_preview() -> None:
    project = _project()
    baseline = Baseline.objects.create(project=project, name="v1", is_active=True)
    for n in (2, 1):
        row = _task(
            project, n, duration=0, is_milestone=True, early_start=START, early_finish=START
        )
        BaselineTask.objects.create(
            baseline=baseline,
            task_id=row.pk,
            start=date(2026, 2, 2),
            finish=date(2026, 2, 2),
            duration=0,
        )
    reads = []
    for direction in ("ASC", "DESC"):
        _lay_out(Task, direction)
        reads.append(preview(project, baseline, commitment_moved=False).as_dict())
    assert len(reads[0]["milestones_moved"]) == 2
    _assert_unmoved(reads[0], reads[1])
