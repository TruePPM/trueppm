"""Memory held by a full CPM recalculation stays bounded per task (#3831).

The Celery worker's memory limit, not time, is what caps the largest project or
program a recalculation can schedule, so a regression here is an OOM kill in
production rather than a slow test. The figures behind the bounds are in the
docstrings of ``_PEAK_KIB_PER_TASK`` and ``_PEAK_KIB_PER_TASK_LARGE``; the
measured process footprint is in ``administration/sizing.md``.

Both checks use ``tracemalloc`` (Python allocations), not RSS: RSS depends on the
allocator, the host and whatever ran earlier in the process, and would make the
bound flaky. Traced peak is deterministic enough to hold a generous bound.
"""

from __future__ import annotations

import tracemalloc
from datetime import date, timedelta
from typing import Any

import pytest
from django.contrib.auth import get_user_model
from django.utils import timezone

from trueppm_api.apps.access.models import ProjectMembership, Role
from trueppm_api.apps.notifications.models import Notification
from trueppm_api.apps.projects.models import (
    Calendar,
    CrossProjectSlipConflict,
    Dependency,
    Program,
    Project,
    Sprint,
    SprintState,
    Task,
    bulk_create_tasks,
)
from trueppm_api.apps.resources.models import Resource, TaskResource
from trueppm_api.apps.scheduling import tasks as sched_tasks

MONDAY = date(2026, 1, 5)

_N_TASKS = 2000
"""Big enough that the write-back runs four full batches, small enough to stay fast."""

_PEAK_KIB_PER_TASK = 17
"""Traced peak of a first-ever pass, per task, at 2,000 tasks. Measured 2026-12-30 on
macOS, Python 3.12.6 / 3.11.10: 12.1 to 12.3 / 12.4 to 12.6 KiB with the current
deferred columns, 14.8 / 15.2 with the whole task row loaded, and 21.1 / 21.6 with the
write-back unbatched (Django building every batch's ``CASE WHEN`` tree up front). The
bound is about 35% above the current figures, so unrelated growth has room and the
unbatched shape still fails. It does **not** catch a loader going back to the whole row;
the loader tests and the 10,000-task bound do. Per-task cost falls as the project grows
(fixed overhead amortizes): at 8,000 tasks it is 5.6 / 5.7 KiB narrowed against
8.3 / 8.5 with the whole row."""


class _RecordingManager:
    def __init__(self) -> None:
        self.calls: list[tuple[list[Any], list[str], int | None]] = []

    def bulk_update(self, objs: Any, fields: Any, batch_size: int | None = None) -> int:
        self.calls.append((list(objs), list(fields), batch_size))
        return len(objs)


def test_bulk_update_in_batches_hands_django_one_batch_per_call() -> None:
    """Each ``bulk_update`` call gets at most one batch, so Django never holds more.

    Passing ``batch_size`` alone is not enough: Django's ``bulk_update`` builds the
    expression tree for every batch before it executes the first one.
    """
    size = sched_tasks._WRITEBACK_BATCH_SIZE
    objs = list(range(2 * size + 7))
    manager = _RecordingManager()

    sched_tasks._bulk_update_in_batches(manager, objs, ("early_start", "is_critical"))

    assert [len(o) for o, _, _ in manager.calls] == [size, size, 7]
    assert [x for o, _, _ in manager.calls for x in o] == objs, "rows dropped or reordered"
    assert all(f == ["early_start", "is_critical"] for _, f, _ in manager.calls)
    assert all(bs == size for _, _, bs in manager.calls)


def test_bulk_update_in_batches_with_no_rows_issues_no_call() -> None:
    manager = _RecordingManager()
    sched_tasks._bulk_update_in_batches(manager, [], ["is_driving"])
    assert manager.calls == []


def _flat_chain_project(n: int) -> Project:
    calendar = Calendar.objects.create(name="Standard")
    project = Project.objects.create(
        name="Memory", start_date=MONDAY, status_date=MONDAY, calendar=calendar
    )
    rows = bulk_create_tasks(
        [
            Task(
                project=project,
                name=f"T{i}",
                short_id=f"{i + 1:08X}",
                wbs_path=str(i + 1),
                duration=1 + i % 7,
            )
            for i in range(n)
        ],
        batch_size=1000,
    )
    Project.objects.filter(pk=project.pk).update(object_sequence=n)
    edges = [
        Dependency(predecessor=rows[i - 1], successor=rows[i], server_version=1)
        for i in range(1, n)
    ]
    # A side link every tenth row so the network is not a bare chain.
    edges += [
        Dependency(predecessor=rows[i - 5], successor=rows[i], dep_type="SS", server_version=1)
        for i in range(10, n, 10)
    ]
    Dependency.objects.bulk_create(edges, batch_size=1000)
    return project


def _traced_peak_bytes(project_id: str) -> int:
    tracemalloc.start()
    try:
        base, _ = tracemalloc.get_traced_memory()
        sched_tasks._run_schedule(project_id)
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    return peak - base


@pytest.fixture
def _no_deferred_task_reads(monkeypatch: pytest.MonkeyPatch) -> list[list[str]]:
    """Fail on any lazy load of a column the recalculation leaves out of its load.

    A deferred column read through a model instance is one query per task, so a
    recalculation that starts reading one of ``RECALC_DEFERRED_TASK_FIELDS`` turns a
    memory saving into an N+1 (#3831). Reads are recorded and raised.
    """
    from django.db.models import Model

    from trueppm_api.apps.scheduling.services import RECALC_DEFERRED_TASK_FIELDS

    deferred: set[str] = set()
    for name in RECALC_DEFERRED_TASK_FIELDS:
        model_field = Task._meta.get_field(name)
        deferred |= {model_field.name, getattr(model_field, "attname", name)}
    reads: list[list[str]] = []
    original = Model.refresh_from_db

    def guarded(self: Model, using: Any = None, fields: Any = None, **kwargs: Any) -> None:
        if isinstance(self, Task) and fields and deferred & set(fields):
            reads.append(list(fields))
            raise AssertionError(f"recalculation read a deferred Task column: {fields}")
        original(self, using=using, fields=fields, **kwargs)

    monkeypatch.setattr(Model, "refresh_from_db", guarded)
    return reads


def _deferred_attnames() -> set[str]:
    """The listed columns as a loaded instance names them in ``get_deferred_fields()``."""
    from trueppm_api.apps.scheduling.services import RECALC_DEFERRED_TASK_FIELDS

    return {
        getattr(Task._meta.get_field(name), "attname", name) for name in RECALC_DEFERRED_TASK_FIELDS
    }


def _add_summary_and_milestone(project: Project) -> list[Task]:
    """Give the project a summary phase over five tasks and a closing milestone.

    Returns the leaf rows in WBS order, the last of which is the milestone.
    """
    rows = list(Task.objects.filter(project=project).order_by("wbs_path"))
    Task.objects.create(
        project=project, name="Phase", short_id="000000FF", wbs_path="99", duration=1
    )
    for i, row in enumerate(rows[:5], start=1):
        Task.objects.filter(pk=row.pk).update(wbs_path=f"99.{i}")
    rows[-1].duration = 0
    rows[-1].is_milestone = True
    rows[-1].save()
    return rows


def _assign_person(project: Project, task: Task, name: str) -> Any:
    """Assign ``task`` to a new project member through a resource, the path that
    notices read (a bare ``Task.assignee`` receives none)."""
    user = get_user_model().objects.create_user(username=name, password="pw")
    ProjectMembership.objects.create(project=project, user=user, role=Role.MEMBER)
    resource = Resource.objects.create(name=name, user=user)
    TaskResource.objects.create(task=task, resource=resource, units="1.0")
    return user


def test_every_deferred_recalc_column_is_a_task_field() -> None:
    """A renamed or removed column must leave the list, or ``defer()`` raises at load."""
    from trueppm_api.apps.scheduling.services import RECALC_DEFERRED_TASK_FIELDS

    for name in RECALC_DEFERRED_TASK_FIELDS:
        model_field = Task._meta.get_field(name)
        assert model_field.concrete, name
        assert name != "id", "the primary key can never be deferred"


@pytest.mark.django_db
def test_single_project_loader_defers_the_listed_columns(monkeypatch: pytest.MonkeyPatch) -> None:
    """The tasks ``_run_schedule`` loads arrive without the columns it never reads.

    The tasks are taken where the loader hands them to the engine feed, so a loader
    that goes back to a plain ``tasks`` prefetch fails here, which neither the
    column-read guard nor the memory bound would notice.
    """
    from trueppm_api.apps.scheduling import services

    loaded: list[Task] = []
    real = services.build_sched_tasks

    def spy(db_tasks: list[Any], **kwargs: Any) -> list[Any]:
        loaded.extend(db_tasks)
        return real(db_tasks, **kwargs)

    monkeypatch.setattr(services, "build_sched_tasks", spy)
    project = _flat_chain_project(20)

    sched_tasks._run_schedule(str(project.pk))

    assert len(loaded) == 20
    for task in loaded:
        assert _deferred_attnames() <= task.get_deferred_fields(), task.name


@pytest.mark.django_db
def test_program_loader_defers_the_listed_columns(monkeypatch: pytest.MonkeyPatch) -> None:
    """The tasks the program pass loads for every member arrive narrowed as well."""
    from trueppm_api.apps.projects import program_schedule

    graphs: list[Any] = []
    real = program_schedule.gather_program_schedule

    def spy(*args: Any, **kwargs: Any) -> Any:
        graph = real(*args, **kwargs)
        graphs.append(graph)
        return graph

    monkeypatch.setattr(program_schedule, "gather_program_schedule", spy)
    program, _, _ = _linked_program(20)

    sched_tasks._run_program_schedule(str(program.pk))

    (graph,) = graphs
    assert len(graph.db_task_by_id) == 40
    for task in graph.db_task_by_id.values():
        assert _deferred_attnames() <= task.get_deferred_fields(), task.name


@pytest.mark.django_db
def test_recalc_reads_no_deferred_task_column(_no_deferred_task_reads: list[list[str]]) -> None:
    """Both a first pass and a re-dating pass (notices, shift events, delta) stay
    inside the narrowed load, on a project with a summary and a milestone.

    Two people are assigned along the chain, so the re-dating pass writes slip and
    became-critical notices: the notice code is a reader of loaded tasks too.
    """
    project = _flat_chain_project(40)
    rows = _add_summary_and_milestone(project)
    person = _assign_person(project, rows[8], "chain_a")
    _assign_person(project, rows[20], "chain_b")

    sched_tasks._run_schedule(str(project.pk))
    Task.objects.filter(pk=rows[0].pk).update(duration=9)
    sched_tasks._run_schedule(str(project.pk))

    assert _no_deferred_task_reads == []
    assert Task.objects.filter(project=project, early_start__isnull=True).count() == 0
    assert Notification.objects.filter(recipient=person).exists(), (
        "fixture premise: the re-dating pass writes a notice"
    )


def _linked_program(n: int) -> tuple[Program, Project, Project]:
    """Two projects of ``n`` tasks in one program, joined by an accepted link.

    The link is what makes the program pass the writer of both projects' dates.
    """
    program = Program.objects.create(name="Memory program")
    first = _flat_chain_project(n)
    second = _flat_chain_project(n)
    Project.objects.filter(pk__in=[first.pk, second.pk]).update(program=program)
    tail = Task.objects.get(project=first, short_id=f"{n:08X}")
    head = Task.objects.get(project=second, short_id=f"{1:08X}")
    Dependency.objects.create(
        predecessor=tail,
        successor=head,
        dep_type="FS",
        lag=0,
        pending_acceptance=False,
        accepted_at=timezone.now(),
    )
    return program, first, second


@pytest.mark.django_db
def test_program_recalc_reads_no_deferred_task_column(
    _no_deferred_task_reads: list[list[str]],
) -> None:
    """The program pass, its write-back and the on-read program view stay inside the
    narrowed load: a first pass, a re-dating pass that writes notices and shift
    events, and the two other callers of ``gather_program_schedule`` (the on-read
    program view and the commit moment's merged-date overlay)."""
    from trueppm_api.apps.projects.commit_moment import _use_merged_dates
    from trueppm_api.apps.projects.program_schedule import compute_program_schedule_core

    program, first, second = _linked_program(40)
    first_rows = _add_summary_and_milestone(first)
    second_rows = _add_summary_and_milestone(second)
    # Work downstream of the cross-project link, committed to a sprint that ends
    # before it can: the slip-conflict pass reads those loaded tasks.
    sprint = Sprint.objects.create(
        project=second,
        name="Too short",
        start_date=MONDAY,
        finish_date=MONDAY + timedelta(days=1),
        state=SprintState.ACTIVE,
    )
    Task.objects.filter(pk__in=[row.pk for row in second_rows[8:12]]).update(sprint=sprint)
    person = _assign_person(second, second_rows[8], "program_a")
    _assign_person(first, first_rows[20], "program_b")

    sched_tasks._run_program_schedule(str(program.pk))
    Task.objects.filter(pk=first_rows[0].pk).update(duration=9)
    sched_tasks._run_program_schedule(str(program.pk))
    core = compute_program_schedule_core(program)
    overlay: list[dict[str, Any]] = [{"id": str(row.pk)} for row in first_rows]
    _use_merged_dates(overlay, program.pk)

    assert _no_deferred_task_reads == []
    assert len(core["tasks"]) > 0
    assert CrossProjectSlipConflict.objects.filter(sprint=sprint).exists(), (
        "fixture premise: the slip-conflict pass examined a sprint task"
    )
    assert all("early_start" in row for row in overlay), "fixture premise: the overlay ran"
    scheduled = Task.objects.filter(project__program=program, early_start__isnull=True)
    assert scheduled.count() == 0
    assert Notification.objects.filter(recipient=person).exists(), (
        "fixture premise: the re-dating pass writes a notice"
    )


@pytest.mark.django_db
def test_first_pass_recalc_peak_per_task_is_bounded() -> None:
    """A first-ever pass moves every row, the write-back's worst case."""
    project = _flat_chain_project(_N_TASKS)
    assert Task.objects.filter(project=project, early_start__isnull=False).count() == 0

    peak = _traced_peak_bytes(str(project.pk))

    written = Task.objects.filter(project=project, early_start__isnull=False).count()
    assert written == _N_TASKS, "fixture premise: the pass writes every row"
    per_task_kib = peak / _N_TASKS / 1024
    assert per_task_kib < _PEAK_KIB_PER_TASK, (
        f"full recalc traced peak is {per_task_kib:.1f} KiB/task at {_N_TASKS} tasks; "
        f"bound is {_PEAK_KIB_PER_TASK}. Something on the recalc path now holds O(N) "
        "memory it did not before — see #3831 for how to profile it."
    )


_N_TASKS_LARGE = 10_000

_PEAK_KIB_PER_TASK_LARGE = 5.8
"""Traced peak of a first-ever pass, per task, at 10,000 tasks (#3831). Measured
2026-12-30 on macOS, Python 3.12.6 / 3.11.10 (CI runs 3.11): 5.15 / 5.28 KiB with the
current deferred columns and 7.83 / 8.00 with the whole task row loaded. Earlier, on
3.12 only: 7.04 while the engine's input and output instances lived through the
write-back, and 5.95 without the last nine deferred columns. The bound is about 10%
above the 3.11 figure and below 5.95, so unlike the 2,000-task bound it fails when a
loader goes back to loading more columns."""


@pytest.mark.django_db
@pytest.mark.timeout(600)  # tracemalloc plus coverage slows a 10k pass several-fold
def test_first_pass_recalc_peak_per_task_is_bounded_at_10k() -> None:
    """The bound tight enough to catch a whole-row load or retained engine instances."""
    project = _flat_chain_project(_N_TASKS_LARGE)

    peak = _traced_peak_bytes(str(project.pk))

    written = Task.objects.filter(project=project, early_start__isnull=False).count()
    assert written == _N_TASKS_LARGE, "fixture premise: the pass writes every row"
    per_task_kib = peak / _N_TASKS_LARGE / 1024
    assert per_task_kib < _PEAK_KIB_PER_TASK_LARGE, (
        f"full recalc traced peak is {per_task_kib:.2f} KiB/task at {_N_TASKS_LARGE} tasks; "
        f"bound is {_PEAK_KIB_PER_TASK_LARGE}. Check the task load (recalc_tasks_prefetch) "
        "and what stays referenced after the engine call (#3831)."
    )
