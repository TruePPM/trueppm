"""Tests for the persisted program-scoped CPM dispatch pass (#1117 / ADR-0120 D3).

When a program holds ≥1 accepted cross-project edge, a member project's CPM
recompute escalates to ``recalculate_program_schedule``, which merges every member
project's tasks + accepted cross edges, runs CPM once, and writes program-true dates
back to *every* member project. Coverage: the escalation predicate, the self-delegation
guard in ``_run_schedule`` (no stale single-project write), program-true write-back,
outbox coalescing, ``recalculated_at`` stamping, and per-member broadcast fan-out.
"""

from __future__ import annotations

from datetime import date
from unittest.mock import patch

import pytest
from django.utils import timezone

from trueppm_api.apps.projects.models import Calendar, Dependency, Program, Project, Task
from trueppm_api.apps.projects.program_schedule import program_has_accepted_cross_edges
from trueppm_api.apps.scheduling.models import ScheduleRequest, ScheduleRequestStatus
from trueppm_api.apps.scheduling.tasks import _run_program_schedule, _run_schedule

START = date(2026, 3, 2)  # a Monday


@pytest.fixture
def calendar(db: object) -> Calendar:
    return Calendar.objects.create(name="Standard")


def _program(calendar: Calendar, *, accepted: bool) -> tuple[Program, Project, Project, Task, Task]:
    """One program, projects A→B, a cross-project FS edge A1(5d)→B1(2d)."""
    program = Program.objects.create(name="GA Launch")
    proj_a = Project.objects.create(
        name="Security", start_date=START, calendar=calendar, program=program
    )
    proj_b = Project.objects.create(
        name="Marketing", start_date=START, calendar=calendar, program=program
    )
    a1 = Task.objects.create(project=proj_a, name="Sign-off", duration=5)
    b1 = Task.objects.create(project=proj_b, name="Go-live", duration=2)
    Dependency.objects.create(
        predecessor=a1,
        successor=b1,
        dep_type="FS",
        lag=0,
        pending_acceptance=not accepted,
        accepted_at=timezone.now() if accepted else None,
    )
    return program, proj_a, proj_b, a1, b1


@pytest.mark.django_db
def test_escalation_predicate_accepted_vs_pending(calendar: Calendar) -> None:
    program, _a, _proj_b, _a1, _b1 = _program(calendar, accepted=True)
    assert program_has_accepted_cross_edges(program.pk) is True

    pending_program, _pa, _pb, _pa1, _pb1 = _program(calendar, accepted=False)
    assert program_has_accepted_cross_edges(pending_program.pk) is False


@pytest.mark.django_db
def test_run_schedule_self_delegates_without_writing(calendar: Calendar) -> None:
    """A single-project recompute on an escalating program dispatches the program
    pass and writes *no* single-project dates — closing the torn-write window."""
    program, _a, proj_b, _a1, b1 = _program(calendar, accepted=True)

    with patch("trueppm_api.apps.scheduling.tasks.recalculate_program_schedule") as prog_task:
        _run_schedule(str(proj_b.pk))

    prog_task.delay.assert_called_once_with(str(program.pk))
    b1.refresh_from_db()
    # No program-FALSE single-project dates were persisted.
    assert b1.early_start is None
    assert b1.early_finish is None


@pytest.mark.django_db
def test_program_pass_writes_program_true_dates(calendar: Calendar) -> None:
    """The program pass pushes the downstream successor past the upstream finish and
    marks the cross-project chain critical in *both* projects' stored rows."""
    program, _a, _b, a1, b1 = _program(calendar, accepted=True)

    _run_program_schedule(str(program.pk))

    a1.refresh_from_db()
    b1.refresh_from_db()
    # B1 can't start until A1 finishes — program-true across the boundary.
    assert b1.early_start is not None and a1.early_finish is not None
    assert b1.early_start > a1.early_finish
    assert a1.is_critical is True
    assert b1.is_critical is True


@pytest.mark.django_db
def test_program_pass_coalesces_member_outbox_rows(calendar: Calendar) -> None:
    """Every member project's DISPATCHED outbox row is marked DONE by the one run."""
    program, proj_a, proj_b, _a1, _b1 = _program(calendar, accepted=True)
    row_a = ScheduleRequest.objects.create(project=proj_a, status=ScheduleRequestStatus.DISPATCHED)
    row_b = ScheduleRequest.objects.create(project=proj_b, status=ScheduleRequestStatus.DISPATCHED)

    _run_program_schedule(str(program.pk))

    row_a.refresh_from_db()
    row_b.refresh_from_db()
    assert row_a.status == ScheduleRequestStatus.DONE
    assert row_b.status == ScheduleRequestStatus.DONE


@pytest.mark.django_db
def test_program_pass_does_not_swallow_rows_dispatched_after_claim(calendar: Calendar) -> None:
    """A row created PENDING (after the claim snapshot) survives the pass — only the
    rows claimed up front are marked done, so a concurrent edit is never lost."""
    program, proj_a, _b, _a1, _b1 = _program(calendar, accepted=True)
    # A fresh PENDING row is not in the claimed (DISPATCHED) set.
    pending = ScheduleRequest.objects.create(project=proj_a, status=ScheduleRequestStatus.PENDING)

    _run_program_schedule(str(program.pk))

    pending.refresh_from_db()
    assert pending.status == ScheduleRequestStatus.PENDING


@pytest.mark.django_db
def test_program_pass_stamps_recalculated_at_on_every_member(calendar: Calendar) -> None:
    program, proj_a, proj_b, _a1, _b1 = _program(calendar, accepted=True)
    assert proj_a.recalculated_at is None and proj_b.recalculated_at is None

    _run_program_schedule(str(program.pk))

    proj_a.refresh_from_db()
    proj_b.refresh_from_db()
    assert proj_a.recalculated_at is not None
    assert proj_b.recalculated_at is not None


@pytest.mark.django_db
def test_program_pass_empty_program_still_coalesces_and_stamps(calendar: Calendar) -> None:
    """A program whose member projects have no schedulable tasks takes the empty
    path without crashing — it still marks the claimed outbox row done and stamps
    recalculated_at."""
    program = Program.objects.create(name="Shell only")
    proj = Project.objects.create(
        name="Shell", start_date=START, calendar=calendar, program=program
    )
    row = ScheduleRequest.objects.create(project=proj, status=ScheduleRequestStatus.DISPATCHED)

    _run_program_schedule(str(program.pk))

    row.refresh_from_db()
    proj.refresh_from_db()
    assert row.status == ScheduleRequestStatus.DONE
    assert proj.recalculated_at is not None


@pytest.mark.django_db
def test_program_pass_broadcasts_cpm_complete_per_member(
    calendar: Calendar, django_capture_on_commit_callbacks: object
) -> None:
    program, proj_a, proj_b, _a1, _b1 = _program(calendar, accepted=True)

    with (
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as bcast,
        django_capture_on_commit_callbacks(execute=True),  # type: ignore[operator]
    ):
        _run_program_schedule(str(program.pk))

    broadcast_projects = {
        call.kwargs.get("project_id") or call.args[0]
        for call in bcast.call_args_list
        if (call.kwargs.get("event_type") or (call.args[1] if len(call.args) > 1 else None))
        == "cpm_complete"
    }
    assert str(proj_a.pk) in broadcast_projects
    assert str(proj_b.pk) in broadcast_projects


@pytest.mark.django_db
def test_program_pass_excludes_backlog_and_soft_deleted(calendar: Calendar) -> None:
    """The program-scoped CPM feed must apply the same committed-task filter as the
    single-project pass: BACKLOG cards and soft-deleted tombstones in a member
    project are never admitted to the merged network, so the program pass cannot
    stamp early/late dates on them (#1772)."""
    from trueppm_api.apps.projects.models import TaskStatus

    program, _a, proj_b, a1, _b1 = _program(calendar, accepted=True)
    backlog = Task.objects.create(
        project=proj_b, name="Backlog idea", duration=3, status=TaskStatus.BACKLOG
    )
    deleted = Task.objects.create(project=proj_b, name="Deleted", duration=3)
    deleted.soft_delete()

    _run_program_schedule(str(program.pk))

    a1.refresh_from_db()
    backlog.refresh_from_db()
    deleted.refresh_from_db()
    # Committed cross-project task is scheduled; excluded rows get no dates.
    assert a1.early_start is not None
    assert backlog.early_start is None and backlog.early_finish is None
    assert deleted.early_start is None and deleted.early_finish is None


@pytest.mark.django_db
def test_program_delta_ships_only_moved_tasks_per_member(
    calendar: Calendar, django_capture_on_commit_callbacks: object
) -> None:
    """The program pass must fan out the *moved* subset per member project (#2573).

    The program write-back is deliberately coarse — it re-assigns every member
    project's tasks on every pass — so building each member's ADR-0091 delta from
    the write-back set meant a program of P projects sent every subscriber a
    full-project payload on every pass, and tripped the truncated full-refetch
    branch on any member above the cap. A second, no-op pass moves nothing, so
    no ``task_dates_updated`` frame is sent (#2599) while ``cpm_complete`` still fires.
    """

    def _deltas(bcast: object) -> dict[str, dict[str, object]]:
        return {
            call.kwargs["project_id"]: call.kwargs["payload"]
            for call in bcast.call_args_list  # type: ignore[attr-defined]
            if call.kwargs.get("event_type") == "task_dates_updated"
        }

    program, proj_a, proj_b, _a1, _b1 = _program(calendar, accepted=True)

    # Warm pass: dates go from unset to computed, so both tasks legitimately move.
    with (
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as first,
        django_capture_on_commit_callbacks(execute=True),  # type: ignore[operator]
    ):
        _run_program_schedule(str(program.pk))
    warm = _deltas(first)
    assert warm[str(proj_a.pk)]["count"] == 1
    assert warm[str(proj_b.pk)]["count"] == 1

    # No-op re-run: nothing changed, so nothing moved.
    with (
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as second,
        django_capture_on_commit_callbacks(execute=True),  # type: ignore[operator]
    ):
        _run_program_schedule(str(program.pk))
    repeat = _deltas(second)

    # #2599: a member whose delta is empty gets no frame at all.
    assert repeat == {}, f"no-op pass broadcast task_dates_updated: {repeat}"


@pytest.mark.django_db
def test_cpm_complete_payload_shape_matches_between_single_and_program_pass(
    calendar: Calendar, django_capture_on_commit_callbacks: object
) -> None:
    """The single-project and program-scoped ``cpm_complete`` broadcasts must
    carry the identical key set (#3776).

    Before this fix, ``_run_schedule`` (single-project) and
    ``_register_program_broadcasts`` (program-scoped) each built the
    ``cpm_complete`` payload as an independent dict *variable*, and only the
    single-project one carried ``status_date`` — a divergence the static
    ``test_broadcast_payload_shape.py`` gate could not see because a
    dict-variable payload falls into its unscannable bucket. Both call sites
    now route through the shared ``scheduling.tasks._broadcast_cpm_complete``,
    so this pins the key-set invariant directly rather than relying on the
    static gate alone to keep them from drifting apart again.
    """
    program, proj_a, _proj_b, _a1, _b1 = _program(calendar, accepted=True)

    with (
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as program_bcast,
        django_capture_on_commit_callbacks(execute=True),  # type: ignore[operator]
    ):
        _run_program_schedule(str(program.pk))

    program_payload = next(
        call.kwargs["payload"]
        for call in program_bcast.call_args_list
        if call.kwargs.get("event_type") == "cpm_complete"
        and call.kwargs.get("project_id") == str(proj_a.pk)
    )

    standalone = Project.objects.create(name="Solo", start_date=START, calendar=calendar)
    Task.objects.create(project=standalone, name="Only task", duration=3)

    with (
        patch("trueppm_api.apps.sync.broadcast.broadcast_board_event") as single_bcast,
        patch("trueppm_api.apps.webhooks.dispatch.dispatch_webhooks"),
        django_capture_on_commit_callbacks(execute=True),  # type: ignore[operator]
    ):
        _run_schedule(str(standalone.pk))

    single_payload = next(
        call.kwargs["payload"]
        for call in single_bcast.call_args_list
        if call.kwargs.get("event_type") == "cpm_complete"
    )

    expected_keys = {"project_finish", "critical_count", "status_date"}
    assert set(program_payload.keys()) == expected_keys
    assert set(single_payload.keys()) == expected_keys

    # Both passes echo the data date they floored the project's open work at.
    # The program pass floors each member at its own (#5178): proj_a sets none,
    # so it resolves to today, exactly as the single-project pass resolves it.
    assert program_payload["status_date"] == timezone.localdate().isoformat()
    assert single_payload["status_date"] == timezone.localdate().isoformat()


@pytest.mark.django_db
@pytest.mark.parametrize("n", [60, 1000])
def test_recalc_ships_a_critical_count_not_the_id_list_on_the_live_channel(
    n: int, calendar: Calendar, django_capture_on_commit_callbacks: object
) -> None:
    """``cpm_complete`` and ``TaskRun.result_summary`` carry ``critical_count`` (#4656).

    A serial chain is all-critical, the worst case for the old uncapped list. The
    ``schedule.recalculated`` webhook is where integrators read the ids, so it must
    keep the full list. The 1,000-task case asserts on the PERSISTED replay-buffer
    row, which is what the uncapped list used to bloat (~39 KB per 1,000 ids).
    """
    import json
    from itertools import pairwise
    from unittest.mock import Mock

    from trueppm_api.apps.sync.models import BoardEvent

    project = Project.objects.create(name="Chain", start_date=START, calendar=calendar)
    tasks = Task.objects.bulk_create(  # safe-bulk-create: test fixture
        [Task(project=project, name=f"T{i}", duration=1, short_id=f"{i:08X}") for i in range(n)]
    )
    Dependency.objects.bulk_create(
        [Dependency(predecessor=a, successor=b, dep_type="FS") for a, b in pairwise(tasks)]
    )
    tracker = Mock()

    with (
        patch("trueppm_api.apps.webhooks.dispatch.dispatch_webhooks") as webhook,
        django_capture_on_commit_callbacks(execute=True),  # type: ignore[operator]
    ):
        _run_schedule(str(project.pk), tracker)

    event = BoardEvent.objects.get(project=project, event_type="cpm_complete")
    payload = event.payload
    assert payload["critical_count"] == n
    assert "critical_path" not in payload
    assert len(json.dumps(payload)) < 1024

    summary = tracker.set_result.call_args.args[0]
    assert summary["critical_count"] == n
    assert "critical_path" not in summary

    assert len(webhook.call_args.kwargs["payload"]["critical_path"]) == n


@pytest.mark.django_db
def test_schedule_recalculated_webhook_payload_has_one_key_set_in_both_passes(
    calendar: Calendar,
) -> None:
    """A subscriber gets the same keys whether or not the program holds a link (#5438).

    The program pass used to send ``project`` and ``project_finish`` only, so accepting
    one cross-project link silently removed ``critical_path`` and ``status_date``, the
    fields the docs send integrators to this webhook for.
    """
    program, proj_a, proj_b, a1, b1 = _program(calendar, accepted=True)

    with patch("trueppm_api.apps.webhooks.dispatch.dispatch_webhooks") as program_hook:
        _run_program_schedule(str(program.pk))
    by_project = {
        call.kwargs["project_id"]: call.kwargs["payload"]
        for call in program_hook.call_args_list
        if call.kwargs["event_type"] == "schedule.recalculated"
    }
    assert set(by_project) == {str(proj_a.pk), str(proj_b.pk)}

    standalone = Project.objects.create(name="Solo", start_date=START, calendar=calendar)
    Task.objects.create(project=standalone, name="Only task", duration=3)
    with patch("trueppm_api.apps.webhooks.dispatch.dispatch_webhooks") as single_hook:
        _run_schedule(str(standalone.pk))
    single = next(
        c.kwargs["payload"]
        for c in single_hook.call_args_list
        if c.kwargs["event_type"] == "schedule.recalculated"
    )

    keys = {"project", "project_finish", "critical_path", "status_date"}
    assert set(single) == keys
    for payload in by_project.values():
        assert set(payload) == keys
    # Each member gets its own slice of the program-true path: the A1 -> B1 chain
    # is critical across the boundary, so A lists A1 and B lists B1, never the other.
    assert by_project[str(proj_a.pk)]["critical_path"] == [str(a1.pk)]
    assert by_project[str(proj_b.pk)]["critical_path"] == [str(b1.pk)]
    assert by_project[str(proj_a.pk)]["status_date"] == timezone.localdate().isoformat()
