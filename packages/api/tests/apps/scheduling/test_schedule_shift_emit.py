"""Integration guard: a real CPM recompute writes TaskActivityEvent rows (ADR-0207).

The builder is unit-tested in ``test_schedule_shift_events.py``; this exercises the
whole emit path through ``_run_schedule`` so the snapshot-before-overwrite ordering
and the in-atomic-block bulk_create are regression-guarded end to end. If the date
snapshot were ever moved below the writeback overwrite, moved-detection would go
silently false and these tests would fail.
"""

from __future__ import annotations

from datetime import date
from itertools import pairwise
from unittest.mock import patch

import pytest

from trueppm_api.apps.projects.models import (
    Baseline,
    BaselineTask,
    Calendar,
    Dependency,
    Project,
    Task,
    TaskActivityEvent,
)
from trueppm_api.apps.scheduling.tasks import _run_schedule


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="StdShift")


@pytest.fixture
def project(calendar: Calendar) -> Project:
    return Project.objects.create(name="ShiftProj", start_date=date(2026, 1, 5), calendar=calendar)


@pytest.fixture
def chain(project: Project) -> tuple[Task, Task, Task]:
    """A → B → C, all FS, duration 2."""
    a = Task.objects.create(project=project, name="A", duration=2)
    b = Task.objects.create(project=project, name="B", duration=2)
    c = Task.objects.create(project=project, name="C", duration=2)
    Dependency.objects.create(predecessor=a, successor=b, dep_type="FS")
    Dependency.objects.create(predecessor=b, successor=c, dep_type="FS")
    return a, b, c


def _run(project: Project) -> None:
    with (
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event"),
        patch("trueppm_api.apps.webhooks.dispatch.dispatch_webhooks"),
    ):
        _run_schedule(str(project.pk))


@pytest.mark.django_db
def test_run_schedule_writes_cpm_recalculated_with_null_actor(
    project: Project, chain: tuple[Task, Task, Task]
) -> None:
    a, _, _ = chain
    _run(project)  # first schedule: every task transitions null -> computed

    events = TaskActivityEvent.objects.filter(event_type="cpm_recalculated")
    assert events.count() == 3, "expected one cpm_recalculated per newly-scheduled task"
    # System events carry a null actor and record the from/to date delta.
    ev = events.filter(task=a).first()
    assert ev is not None
    assert ev.actor_id is None
    assert ev.detail["early_start"]["from"] is None
    assert ev.detail["early_start"]["to"] is not None

    # A stable re-run moves nothing, so no new rows are written.
    _run(project)
    assert TaskActivityEvent.objects.filter(event_type="cpm_recalculated").count() == 3

    # Lengthening the head moves A's own finish AND pushes B and C -> three new rows.
    Task.objects.filter(pk=a.pk).update(duration=6)
    _run(project)
    assert TaskActivityEvent.objects.filter(event_type="cpm_recalculated").count() == 6


@pytest.mark.django_db
def test_run_schedule_stamps_per_project_recalc_summary(
    project: Project, chain: tuple[Task, Task, Task]
) -> None:
    """A real recompute denormalizes the per-project recalc summary (#1948)."""
    a, _, _ = chain
    _run(project)  # first schedule: all three tasks transition null -> computed

    events = TaskActivityEvent.objects.filter(event_type="cpm_recalculated")
    assert events.count() == 3
    ev = events.filter(task=a).first()
    assert ev is not None
    # First recalc: every task moved, so count == 3; finish is set; delta is null
    # because no task had a prior early_finish.
    assert ev.detail["recalc_moved_count"] == 3
    assert ev.detail["recalc_finish"] is not None
    assert ev.detail["recalc_finish_delta_days"] is None

    # Lengthen the head so the chain finish slips later -> positive delta.
    Task.objects.filter(pk=a.pk).update(duration=6)
    _run(project)
    latest = (
        TaskActivityEvent.objects.filter(event_type="cpm_recalculated", task=a)
        .order_by("-created_at")
        .first()
    )
    assert latest is not None
    assert latest.detail["recalc_moved_count"] >= 1
    assert latest.detail["recalc_finish_delta_days"] is not None
    assert latest.detail["recalc_finish_delta_days"] > 0


@pytest.mark.django_db
def test_run_schedule_emits_baseline_drift_only_on_crossing(
    project: Project, chain: tuple[Task, Task, Task]
) -> None:
    a, b, c = chain
    _run(project)  # establish CPM dates

    # Capture an active baseline snapshotting the current (within-plan) finishes.
    baseline = Baseline.objects.create(
        project=project, name="B1", is_active=True, has_cpm_dates=True
    )
    for t in (a, b, c):
        t.refresh_from_db()
        BaselineTask.objects.create(
            baseline=baseline,
            task_id=t.id,
            task_name=t.name,
            start=t.early_start,
            finish=t.early_finish,
            duration=t.duration,
        )

    # A stable re-run: nothing drifts past the baseline it was just captured from.
    _run(project)
    assert not TaskActivityEvent.objects.filter(event_type="baseline_drift_detected").exists()

    # Lengthen the head so downstream finishes slip past the baseline -> crossings.
    Task.objects.filter(pk=a.pk).update(duration=8)
    _run(project)
    drift = TaskActivityEvent.objects.filter(event_type="baseline_drift_detected")
    assert drift.exists(), "expected a baseline_drift_detected crossing after the slip"
    ev = drift.first()
    assert ev is not None
    assert ev.actor_id is None
    assert ev.detail["drift_days"] > 0
    assert ev.detail["baseline_id"] == str(baseline.pk)


@pytest.mark.django_db
def test_run_schedule_caps_rows_and_ignores_late_only_movers(
    project: Project, monkeypatch: pytest.MonkeyPatch
) -> None:
    """End to end: the row cap holds, the count is the full early-date movers (#4295).

    A -> B -> C -> D -> E is the critical path; Y -> E is a short side branch. Lengthening
    A moves the early dates of A..E, but Y's early dates are fixed (nothing precedes it)
    and only its late dates slide with E, so Y must get no row and must not be counted.
    """
    names = ["A", "B", "C", "D", "E"]
    t = {n: Task.objects.create(project=project, name=n, duration=2) for n in names}
    y = Task.objects.create(project=project, name="Y", duration=1)
    for pred, succ in pairwise(names):
        Dependency.objects.create(predecessor=t[pred], successor=t[succ], dep_type="FS")
    Dependency.objects.create(predecessor=y, successor=t["E"], dep_type="FS")
    _run(project)  # first schedule: every task transitions null -> computed
    TaskActivityEvent.objects.filter(event_type="cpm_recalculated").delete()

    # Phase 1: a generous cap, so only moved-detection decides who gets a row.
    monkeypatch.setattr("trueppm_api.apps.scheduling.tasks.CPM_ACTIVITY_EVENT_CAP", 50)
    Task.objects.filter(pk=t["A"].pk).update(duration=6)
    _run(project)
    events = TaskActivityEvent.objects.filter(event_type="cpm_recalculated")
    assert {e.task_id for e in events} == {t[n].pk for n in names}
    assert not events.filter(task=y).exists(), "a late-dates-only mover gets no row"
    assert all(e.detail["recalc_moved_count"] == 5 for e in events)

    # Phase 2: a tight cap bounds the rows but not the reported count.
    TaskActivityEvent.objects.filter(event_type="cpm_recalculated").delete()
    monkeypatch.setattr("trueppm_api.apps.scheduling.tasks.CPM_ACTIVITY_EVENT_CAP", 2)
    Task.objects.filter(pk=t["A"].pk).update(duration=2)
    _run(project)
    events = TaskActivityEvent.objects.filter(event_type="cpm_recalculated")
    assert 0 < events.count() <= 2
    assert all(e.detail["recalc_moved_count"] == 5 for e in events)
    assert not events.filter(task=y).exists()
