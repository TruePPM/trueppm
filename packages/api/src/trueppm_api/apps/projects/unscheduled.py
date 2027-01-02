"""Unscheduled work, split by what it is waiting for (#2986).

An undated row is undated for one of two unrelated reasons. Either it follows work the
engine can date, so the engine already has a real start to accept, or nothing links it to
the plan, so its computed start is only the project start. The two need different acts, so
the server names which is which and every client renders the same split.

Buckets, over rows with no ``planned_start`` that are not summaries:

- ``placeable``: To do, no sprint, with a live predecessor the engine schedules.
- ``unlinked``: To do, no sprint, everything else. A row whose only predecessors are ones
  the engine leaves out (a Backlog item, an epic, a recurring task) belongs here, because
  its computed start is still just the project start.
- ``backlog``: Backlog status, no sprint. Unscheduled by design.
- ``targeted``: Backlog status with a target sprint, which dates it.

A To do row in a sprint is in none of them: the sprint window already dates it (ADR-0168).
"""

from __future__ import annotations

import dataclasses
from collections import defaultdict
from collections.abc import Sequence
from datetime import date
from typing import Any

from django.db.models import Q
from rest_framework import status as http_status
from rest_framework.exceptions import APIException

#: Most rows one accept or dry run may name; the bulk endpoint's own cap.
MAX_TASK_IDS = 500


class StaleSchedule(APIException):
    """The engine dates the caller saw are not the ones stored now; nothing was written."""

    status_code = http_status.HTTP_409_CONFLICT
    default_detail = "The schedule changed since these dates were read. Reload and try again."
    default_code = "stale_schedule"


class DryRunInputError(ValueError):
    """The proposed links name work the engine does not schedule; the view answers 400."""


@dataclasses.dataclass
class UnscheduledSplit:
    """One project's unscheduled rows, by bucket, in outline order."""

    placeable: list[dict[str, Any]]
    unlinked_ids: list[str]
    successor_only_ids: list[str]
    unlinked_with_resources: int
    backlog: int
    targeted: dict[str, list[str]]


def _incoming_links(task_ids: Sequence[Any]) -> dict[str, list[Any]]:
    """Live links into each task from a predecessor the engine schedules."""
    from .models import Dependency, TaskStatus, TaskType

    incoming: dict[str, list[Any]] = defaultdict(list)
    links = (
        Dependency.live.filter(
            successor_id__in=task_ids,
            pending_acceptance=False,
            predecessor__is_deleted=False,
            predecessor__is_recurring=False,
        )
        .exclude(predecessor__status=TaskStatus.BACKLOG)
        .exclude(predecessor__type=TaskType.EPIC)
        .only(
            "id",
            "predecessor_id",
            "successor_id",
            "dep_type",
            "lag",
            "is_driving",
            "predecessor__early_finish",
        )
        .select_related("predecessor")
    )
    for link in links:
        incoming[str(link.successor_id)].append(link)
    return incoming


def _shown_link(links: list[Any]) -> Any:
    """The link that explains the date: a driving one, else the latest predecessor."""
    return max(
        links,
        key=lambda d: (d.is_driving, d.predecessor.early_finish or date.min, str(d.pk)),
    )


def split_unscheduled(project: Any) -> UnscheduledSplit:
    """Split ``project``'s unscheduled rows into the buckets the module docstring names."""
    from trueppm_api.apps.resources.models import TaskResource

    from .models import Dependency, Task, TaskStatus, TaskType
    from .program_rollup import task_is_summary_expr

    rows = list(
        Task.objects.filter(project=project, is_deleted=False, planned_start__isnull=True)
        .filter(Q(status=TaskStatus.BACKLOG) | Q(status=TaskStatus.NOT_STARTED, sprint=None))
        .annotate(_is_summary=task_is_summary_expr())
        .filter(_is_summary=False)
        .order_by("wbs_path", "pk")
        .values("pk", "status", "sprint_id", "type", "is_recurring", "early_start", "early_finish")
    )
    todo = [r for r in rows if r["status"] == TaskStatus.NOT_STARTED]
    incoming = _incoming_links([r["pk"] for r in todo])

    placeable: list[dict[str, Any]] = []
    unlinked: list[str] = []
    for row in todo:
        tid = str(row["pk"])
        in_network = row["type"] != TaskType.EPIC and not row["is_recurring"]
        links = incoming.get(tid)
        if not (in_network and links):
            unlinked.append(tid)
            continue
        shown = _shown_link(links)
        placeable.append(
            {
                "id": tid,
                "predecessor_id": str(shown.predecessor_id),
                "dep_type": shown.dep_type,
                "lag": shown.lag,
                "predecessor_count": len(links),
                "start": row["early_start"],
                "finish": row["early_finish"],
            }
        )

    targeted: dict[str, list[str]] = defaultdict(list)
    backlog = 0
    for row in rows:
        if row["status"] != TaskStatus.BACKLOG:
            continue
        if row["sprint_id"] is None:
            backlog += 1
        else:
            targeted[str(row["sprint_id"])].append(str(row["pk"]))

    ends = Dependency.live.filter(Q(predecessor_id__in=unlinked) | Q(successor_id__in=unlinked))
    has_successor: set[str] = set()
    has_predecessor: set[str] = set()
    for pred, succ in ends.values_list("predecessor_id", "successor_id"):
        has_successor.add(str(pred))
        has_predecessor.add(str(succ))
    return UnscheduledSplit(
        placeable=placeable,
        unlinked_ids=unlinked,
        successor_only_ids=[t for t in unlinked if t in has_successor and t not in has_predecessor],
        unlinked_with_resources=(
            TaskResource.objects.active()
            .filter(task_id__in=unlinked, units__gt=0)
            .values("task_id")
            .distinct()
            .count()
        ),
        backlog=backlog,
        targeted=dict(targeted),
    )


def _stored_cycle(project: Any) -> list[str] | None:
    """The task ids of the loop that stops the recalculation, or ``None`` if none does.

    The guard every link write runs, over the stored rows, so a phase's links are followed
    to its children as the recalculation follows them.
    """
    from trueppm_api.apps.scheduling.graph_guard import InfeasibleGraphError, validate_task_graph
    from trueppm_api.apps.scheduling.project_network import build_sched_deps
    from trueppm_api.apps.scheduling.services import build_children_map

    from .models import Task

    tasks = list(Task.committed.filter(project=project).only("id", "wbs_path"))
    deps = build_sched_deps(str(project.pk), {str(t.pk) for t in tasks})
    try:
        validate_task_graph(
            [(d.predecessor_id, d.successor_id) for d in deps],
            children_map=build_children_map(tasks),
        )
    except InfeasibleGraphError as exc:
        return [str(node) for node in exc.offending]
    return None


def unscheduled_answer(project: Any) -> dict[str, Any]:
    """The ``GET /projects/{id}/unscheduled/`` body.

    Counts, rows and provenance come from one snapshot of ``project``, so the
    ``(plan_version, computed_at)`` a client sends back to accept describes these rows.
    """
    from trueppm_api.apps.scheduling.answer_stamp import _engine_version
    from trueppm_api.apps.scheduling.services import schedule_is_stale

    from .models import qualified_task_refs

    split = split_unscheduled(project)
    computable = project.schedule_failed_at is None
    return {
        "counts": {
            "placeable": len(split.placeable),
            "unlinked": len(split.unlinked_ids),
            "unlinked_with_resources": split.unlinked_with_resources,
            "backlog": split.backlog,
            "targeted": sum(len(ids) for ids in split.targeted.values()),
        },
        "placeable": split.placeable,
        "unlinked_ids": split.unlinked_ids,
        "successor_only_ids": split.successor_only_ids,
        "targeted": split.targeted,
        # One lookup for every id listed above. A predecessor in another project is
        # left out: this map is scoped to ``project``'s own tasks (ADR-0120 D5).
        "qualified_ids": qualified_task_refs(
            project,
            [
                *(row["id"] for row in split.placeable),
                *(row["predecessor_id"] for row in split.placeable),
                *split.unlinked_ids,
                *split.successor_only_ids,
                *(tid for ids in split.targeted.values() for tid in ids),
            ],
        ),
        "cycle": None if computable else _stored_cycle(project),
        "_provenance": {
            "engine_version": _engine_version(),
            "plan_version": project.last_sync_version,
            "computed_at": project.recalculated_at,
            "stale": schedule_is_stale(project),
            "computable": computable,
        },
    }


def assert_dates_current(project: Any, plan_version: int, computed_at: Any) -> None:
    """Raise :class:`StaleSchedule` unless ``project`` still holds the dates the caller saw."""
    from trueppm_api.apps.scheduling.services import schedule_is_stale

    if (
        project.last_sync_version != plan_version
        or project.recalculated_at != computed_at
        or project.schedule_failed_at is not None
        or schedule_is_stale(project)
    ):
        raise StaleSchedule


def accept_operations(project: Any, task_ids: Sequence[str]) -> tuple[list[dict[str, Any]], Any]:
    """``(bulk update operations, refused ids)`` committing each row's engine start.

    ``status`` is sent unchanged so accepting a start that has arrived records a date and
    nothing else; without it the serializer would also move the task to In progress, which
    the one Undo could not put back.
    """
    from .models import TaskStatus

    starts = {
        row["id"]: row["start"]
        for row in split_unscheduled(project).placeable
        if row["start"] is not None
    }
    operations = [
        {
            "op": "update",
            "id": tid,
            "data": {
                "planned_start": starts[tid].isoformat(),
                "status": str(TaskStatus.NOT_STARTED),
            },
        }
        for tid in task_ids
        if tid in starts
    ]
    return operations, [tid for tid in task_ids if tid not in starts]


# --------------------------------------------------------------------------- dry run


def _load_moves(changed: dict[str, tuple[date, date]]) -> dict[str, tuple[date, date]]:
    return {tid: span for tid, span in changed.items() if span[0] and span[1]}


def _newly_over(
    successor_ids: Sequence[str],
    moved: dict[str, tuple[date, date]],
    access: Any,
) -> tuple[int, list[dict[str, Any]]]:
    """People the links would push over 100% in a week they are not over in today."""
    from trueppm_api.apps.resources.models import TaskResource

    from .schedule_whatif import PEOPLE_LOAD_MAX_WEEKS, _monday, _sunday_after
    from .utilization import bare_assignee_resource_ids, compute_people_load

    resource_ids = {
        str(r)
        for r in TaskResource.objects.active()
        .filter(task_id__in=list(moved))
        .values_list("resource_id", flat=True)
    } | bare_assignee_resource_ids(list(moved))
    placed = [moved[tid] for tid in successor_ids if tid in moved]
    if not resource_ids or not placed:
        return 0, []
    first = _monday(min(span[0] for span in placed))
    last = _sunday_after(max(span[1] for span in placed))
    weeks = min((last.toordinal() - first.toordinal() + 1) // 7, PEOPLE_LOAD_MAX_WEEKS)

    def over(spans: dict[str, tuple[date, date]] | None) -> dict[tuple[str, str], dict[str, Any]]:
        payload = compute_people_load(
            list(access.scope),
            first,
            weeks,
            access=access.baselines,
            span_overrides=spans,
            resource_ids=resource_ids,
        )
        return {
            (str(person["resource_id"]), str(cell["week_start"])): {
                "resource": str(person["resource_id"]),
                "resource_name": person["name"],
                "week": cell["week_start"],
                "load_pct": cell["load_pct"],
            }
            for person in payload["people"]
            for cell in person["cells"]
            if cell["overallocated"]
        }

    before = over(None)
    first_week: dict[str, dict[str, Any]] = {}
    for key, cell in sorted(over(moved).items(), key=lambda kv: (kv[0][1], kv[0][0])):
        if key not in before:
            first_week.setdefault(key[0], cell)
    named = sorted(first_week.values(), key=lambda c: (c["resource_name"], c["resource"]))
    return len(named), named if access.visibility == "full" else []


def dry_run_links(
    project: Any,
    predecessor_id: str,
    successor_ids: Sequence[str],
    dep_type: str,
    lag: int,
    access: Any,
) -> tuple[dict[str, Any], dict[str, Any]]:
    """``(answer, engine_inputs)`` for linking each successor after one predecessor.

    Two engine passes over the whole network, as the move what-if runs them, with the
    proposed links added to the second. Nothing is written.

    Raises:
        CpmBusy: no CPM slot came free.
        DryRunInputError: a named task is not one the engine schedules.
        ValueError: the engine refuses the proposed links (a cycle, say).
    """
    from trueppm_api.apps.scheduling.cpm_admission import CpmBusy, cpm_slot
    from trueppm_api.apps.scheduling.services import ENGINE_TASK_ORDER

    from .models import Task
    from .schedule_whatif import CEILING_REASON

    db_tasks = list(
        Task.committed.filter(project=project).select_related("sprint").order_by(*ENGINE_TASK_ORDER)
    )
    known = {str(t.pk) for t in db_tasks}
    missing = sorted({predecessor_id, *successor_ids} - known)
    if missing:
        raise DryRunInputError(
            "These task ids are not scheduled tasks in this project: " + ", ".join(missing)
        )
    from django.conf import settings

    if len(db_tasks) > settings.WHATIF_RECOMPUTE_MAX_TASKS:
        empty: dict[str, Any] = {
            "starts": [],
            "finish_change": None,
            "over_allocated": [],
            "over_allocated_count": 0,
            "reason": CEILING_REASON,
        }
        return empty, {"project_id": str(project.pk)}
    with cpm_slot() as admitted:
        if not admitted:
            raise CpmBusy
        before, after, finish, inputs = _linked_passes(
            project, db_tasks, predecessor_id, successor_ids, dep_type, lag
        )
    moved = _load_moves({tid: span for tid, span in after.items() if before.get(tid) != span})
    count, named = _newly_over(successor_ids, moved, access)
    return {
        "starts": [
            {
                "task_id": tid,
                "current_start": before[tid][0] if tid in before else None,
                "start": after[tid][0],
                "finish": after[tid][1],
            }
            for tid in successor_ids
            if tid in after
        ],
        "finish_change": finish,
        "over_allocated": named,
        "over_allocated_count": count,
        "reason": None,
    }, inputs


def _linked_passes(
    project: Any,
    db_tasks: list[Any],
    predecessor_id: str,
    successor_ids: Sequence[str],
    dep_type: str,
    lag: int,
) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any], dict[str, Any]]:
    """Schedule the network without and with the proposed links."""
    from trueppm_scheduler.engine import schedule
    from trueppm_scheduler.models import Project as SchedProject

    from trueppm_api.apps.scheduling.calendars import compose_project_calendar
    from trueppm_api.apps.scheduling.finish_reading import schedule_result_finish
    from trueppm_api.apps.scheduling.project_network import (
        build_project_network,
        to_sched_dependency,
    )
    from trueppm_api.apps.scheduling.services import (
        build_sched_graph,
        build_sched_tasks,
        resolve_cpm_status_date,
    )

    from .baseline_variance import finish_delta, memoized_count
    from .models import Dependency, EstimationMode

    calendar = compose_project_calendar(project)
    network = build_project_network(project, db_tasks, calendar)
    summaries = sorted(set(successor_ids) & network.graph.summary_ids)
    if summaries:
        raise DryRunInputError(
            "A summary task takes its dates from its children: " + ", ".join(summaries)
        )
    proposed = [
        to_sched_dependency(
            Dependency(predecessor_id=predecessor_id, successor_id=tid, dep_type=dep_type, lag=lag)
        )
        for tid in successor_ids
    ]
    # Rebuilt from the stored links plus the proposed ones, so a link after a phase fans
    # out to its children exactly as the recalculation would do it.
    linked = build_sched_graph(
        db_tasks,
        build_sched_tasks(
            db_tasks, suggest_approve=project.estimation_mode == EstimationMode.SUGGEST_APPROVE
        ),
        [*network.deps, *proposed],
    )
    anchors = network.anchor_ids
    anchor_links = [d for d in network.graph.dependencies if d.predecessor_id in anchors]
    status_date = resolve_cpm_status_date(project)

    def run(dependencies: list[Any]) -> tuple[Any, Any]:
        engine_project = SchedProject(
            id=str(project.pk),
            name=project.name,
            start_date=project.start_date,
            tasks=network.graph.tasks,
            dependencies=dependencies,
            calendar=calendar,
            calendars=network.calendars,
            status_date=status_date,
        )
        return engine_project, schedule(engine_project)

    _, now = run(network.graph.dependencies)
    linked_project, then = run([*linked.dependencies, *anchor_links])
    now_finish, then_finish = schedule_result_finish(now), schedule_result_finish(then)
    delta = None
    if now_finish is not None and then_finish is not None:
        delta = finish_delta(
            now_finish,
            (then_finish[0], bool(then_finish[1])),
            calendar,
            memoized_count(calendar),
        )
    finish = {
        "current": now_finish[0] if now_finish else None,
        "whatif": then_finish[0] if then_finish else None,
        "delta_working_days": delta,
    }

    def spans(result: Any) -> dict[str, Any]:
        return {t.id: (t.early_start, t.early_finish) for t in result.tasks if t.id not in anchors}

    return spans(now), spans(then), finish, linked_project.to_dict()
