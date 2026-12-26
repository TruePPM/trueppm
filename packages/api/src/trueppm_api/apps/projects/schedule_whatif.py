"""Schedule what-if verdict (ADR-1485 D2, D10.1): what a proposed move would cause.

The canvas previews a drag locally (the ADR-0599 carve-out) and asks the server only
for the facts it cannot compute itself. Two modes:

- ``evaluate``: no CPM. The client's proposed dates for the tasks its preview moved
  are taken as given, and the server answers people load, sprint commitment and the
  Start-no-earlier-than constraints the commit would add.
- ``recompute``: CPM through ``trueppm_scheduler`` (principle 5: never reimplemented
  here) on the current network and on the network with the moves applied, for API
  and MCP clients that have no local engine. Adds the tasks CPM moves, the
  working-day finish shift and the critical-path joins and leaves.

Nothing here writes. The moves are applied to the scheduler's in-memory dataclasses
and to a span override on the people-load engine; Django rows are only read.

``commit_mode`` and ``review_reasons`` are the server's commit classification
(D10.1), so the canvas chip, D9's hybrid commit routing and an agent all read one
answer from one call, with no client-side threshold logic.
"""

from __future__ import annotations

import dataclasses
import hashlib
import json
from collections.abc import Sequence
from datetime import date
from typing import TYPE_CHECKING, Any, cast

from django.conf import settings
from django.db import connection

if TYPE_CHECKING:
    from trueppm_api.apps.resources.capacity import BaselineAccess

#: Most proposed task dates one call may carry (ADR-1485 D2).
MAX_MOVES = 500
#: Longest people-load horizon, in weeks; the same ceiling ``/me/people-load/`` has.
PEOPLE_LOAD_MAX_WEEKS = 26
#: Result cache lifetime, in seconds (ADR-1485 D2).
CACHE_TTL_SECONDS = 60
CEILING_REASON = "project_above_live_preview_ceiling"
#: The two verdict modes: no CPM, or CPM through the engine.
MODES = ["evaluate", "recompute"]
#: ``people_load.visibility`` values: per-person rows, or an over-allocation count only.
PEOPLE_LOAD_VISIBILITY = ["full", "count_only"]

CRITICAL_PATH_CHANGE = "critical_path_change"
OVER_ALLOCATION = "over_allocation"
COMMITMENT_SLIP = "commitment_slip"
PEOPLE_LOAD_UNCHECKED = "people_load_unchecked"
REVIEW_REASONS = (CRITICAL_PATH_CHANGE, OVER_ALLOCATION, COMMITMENT_SLIP, PEOPLE_LOAD_UNCHECKED)


@dataclasses.dataclass(frozen=True)
class Move:
    """One task's proposed span, as the client's preview placed it."""

    task_id: str
    start: date
    finish: date


class WhatIfInputError(ValueError):
    """A move names a task the verdict cannot be computed for; the view answers 400."""


def _monday(day: date) -> date:
    return date.fromordinal(day.toordinal() - day.weekday())


def _sunday_after(day: date) -> date:
    return date.fromordinal(_monday(day).toordinal() + 6)


def load_moved_tasks(project: Any, moves: Sequence[Move]) -> dict[str, Any]:
    """The moved tasks, which must be committed, live tasks of ``project``.

    A backlog card has no place on the schedule, and a task of another project or
    an unknown id is refused the same way, so the error never says which it was.
    """
    from .models import Task

    ids = [m.task_id for m in moves]
    tasks = {
        str(t.pk): t
        for t in Task.committed.filter(project=project, pk__in=ids)
        .select_related("sprint", "project")
        .order_by()
    }
    missing = sorted(set(ids) - set(tasks))
    if missing:
        raise WhatIfInputError(
            "These task ids are not committed tasks in this project: " + ", ".join(missing)
        )
    return tasks


def _proposed_duration(task: Any, move: Move, count: Any) -> int | None:
    """The working-day duration the move implies, or ``None`` when it is unchanged.

    A milestone has no duration to change. The count is the composed calendar's own
    (``_layered_working_days``), the answer CPM gives for the same window.
    """
    if task.is_milestone:
        return None
    proposed = int(count(move.start, move.finish))
    return None if proposed == int(task.duration or 0) else proposed


def _load_scope(request: Any, project: Any) -> tuple[str, list[str], bool]:
    """``(visibility, project_ids, agent_narrowed)`` for the people-load figure.

    ``full``: the caller holds Scheduler or above on this project and its team shares
    the ADR-0104 ``capacity`` signal with them, so the scope is every project they may
    read per-person load on (the ``/me/people-load/`` scope). ``count_only``: anyone
    else gets an over-allocation count over this project's bookings alone, and no
    per-person rows.

    For an agent token the scope also leaves out every project closed to agent reads
    (ADR-0678): the view's own guard sees only the project in the URL, and this scope
    spans all of the caller's projects. Such a project is dropped, not counted and
    withheld as the allocation check does. ``agent_narrowed`` says that at least one
    of the caller's own schedulable projects was dropped that way, so ``classify``
    can report the load as not fully checked. It is not set merely because some
    project the caller has no part in is closed.
    """
    from django.db.models import BooleanField, ExpressionWrapper, Q

    from trueppm_api.apps.access.models import ProjectMembership, Role

    from .lifecycle import exclude_draft_projects
    from .mcp_settings import mcp_visible_project_ids
    from .signal_privacy_services import can_read_signal_for_projects

    memberships = ProjectMembership.objects.filter(
        user_id=cast("int", request.user.pk),
        is_deleted=False,
        project__is_deleted=False,
        role__gte=Role.SCHEDULER,
    )
    own = exclude_draft_projects(memberships)
    agent_readable = mcp_visible_project_ids(request)
    agent_narrowed = False
    if agent_readable is None:
        schedulable = [str(p) for p in own.values_list("project_id", flat=True)]
    else:
        # Tells the audit row this read was narrowed (ADR-0678 T8).
        request._mcp_scope_filtered = True
        # One query gives both the set before the filter and the set after it.
        rows = list(
            own.annotate(
                agent_open=ExpressionWrapper(
                    Q(project_id__in=agent_readable), output_field=BooleanField()
                )
            ).values_list("project_id", "agent_open")
        )
        schedulable = [str(p) for p, is_open in rows if is_open]
        agent_narrowed = len(schedulable) < len(rows)
    readable = can_read_signal_for_projects(request, schedulable, "capacity")
    scoped = sorted(p for p in schedulable if readable.get(p))
    if str(project.pk) in scoped:
        return "full", scoped, agent_narrowed
    return "count_only", [str(project.pk)], agent_narrowed


def _accept_authority(request: Any, project: Any) -> bool:
    """Whether a slip this caller commits applies directly (with a reason).

    The guard's own gate (:func:`services.assert_scope_gate_for_project`): Admin and
    above, or the Scrum Master or Product Owner facet on the project's default team.
    Never for an API token, which only ever files a pending request.
    """
    from .services import ScopeAcceptForbidden, _is_token_request, assert_scope_gate_for_project

    if _is_token_request(request):
        return False
    try:
        assert_scope_gate_for_project(project.pk, request.user)
    except ScopeAcceptForbidden:
        return False
    return True


@dataclasses.dataclass(frozen=True)
class CallerAccess:
    """What the verdict reveals to, and decides for, this caller.

    Resolved once per request: the view keys the cache on it and the verdict is
    computed from the same value, so a hit costs no second resolution and a key can
    never describe access the computed verdict did not use.
    """

    visibility: str
    scope: tuple[str, ...]
    accept_authority: bool
    #: Whose availability baselines may shape the load the verdict is judged on
    #: (ADR-1686 decision 11). ``over_allocated_count``, ``review_reasons`` and
    #: ``commit_mode`` all follow from it, and any project role may ask.
    baselines: BaselineAccess
    #: An agent token had one of the caller's own schedulable projects left out of
    #: ``scope``; ``review_reasons`` and ``commit_mode`` follow from it.
    agent_narrowed: bool

    def digest(self) -> str:
        granted = self.baselines.project_ids
        raw = json.dumps(
            [
                self.visibility,
                self.scope,
                self.accept_authority,
                None if granted is None else sorted(granted),
                str(self.baselines.user_id),
                self.agent_narrowed,
            ]
        )
        return hashlib.sha256(raw.encode()).hexdigest()[:16]


def caller_access(request: Any, project: Any) -> CallerAccess:
    """The caller's people-load visibility and scope, accept authority and baselines."""
    from trueppm_api.apps.resources.capacity import baseline_access

    visibility, scope, agent_narrowed = _load_scope(request, project)
    return CallerAccess(
        visibility,
        tuple(scope),
        _accept_authority(request, project),
        baseline_access(request, scope),
        agent_narrowed,
    )


def people_load(
    project: Any, tasks: dict[str, Any], moves: Sequence[Move], access: CallerAccess
) -> dict[str, Any]:
    """Weekly load of the moved tasks' resources with the moves applied.

    Computed by :func:`utilization.compute_people_load`, which sums
    ``TaskResource.units`` plus a full-time estimate for a bare ``Task.assignee``
    linked to a resource (#4936), over the weeks the moved tasks covered before or
    after the move. The people checked are the moved tasks' resources, including the
    resource a moved task's estimate lands on. ``over_allocated_count`` is the number
    of those people over 100% in at least one of those weeks, against the capacity this
    caller may know: below Scheduler a colleague's availability baseline is left out.
    """
    from trueppm_api.apps.resources.models import TaskResource

    from .utilization import bare_assignee_resource_ids, compute_people_load

    visibility, scope = access.visibility, list(access.scope)
    resource_ids = {
        str(r)
        for r in TaskResource.objects.active()
        .filter(task_id__in=list(tasks))
        .values_list("resource_id", flat=True)
    } | bare_assignee_resource_ids(list(tasks))
    # ``_people_checked`` feeds ``classify`` and is dropped by the serializer: with
    # nobody booked on the moved tasks there is no one whose load went unchecked.
    empty = {
        "visibility": visibility,
        "over_allocated_count": 0,
        "items": [],
        "_people_checked": bool(resource_ids),
        "_horizon_truncated": False,
        "_agent_narrowed": access.agent_narrowed,
    }
    if not resource_ids:
        return empty
    days: list[date] = []
    for move in moves:
        task = tasks[move.task_id]
        days += [move.start, move.finish]
        current_start = task.scheduled_start or task.early_start
        if current_start is not None and task.early_finish is not None:
            days += [current_start, task.early_finish]
    first = _monday(min(days))
    last = _sunday_after(max(days))
    span_weeks = (last.toordinal() - first.toordinal() + 1) // 7
    weeks = min(span_weeks, PEOPLE_LOAD_MAX_WEEKS)
    payload = compute_people_load(
        scope,
        first,
        weeks,
        access=access.baselines,
        span_overrides={m.task_id: (m.start, m.finish) for m in moves},
        resource_ids=resource_ids,
    )
    people = payload["people"]
    over = sum(1 for p in people if p["overallocated"])
    # Weeks past the horizon were not read, so a move reaching them is checked only
    # in part; ``classify`` says so rather than letting ``apply`` imply a full check.
    empty = {**empty, "_horizon_truncated": span_weeks > PEOPLE_LOAD_MAX_WEEKS}
    if visibility != "full":
        return {**empty, "over_allocated_count": over}
    items = [
        {
            "resource": p["resource_id"],
            "resource_name": p["name"],
            "week": cell["week_start"],
            "load_pct": cell["load_pct"],
        }
        for p in sorted(people, key=lambda p: (p["name"], p["resource_id"]))
        for cell in p["cells"]
    ]
    return {**empty, "over_allocated_count": over, "items": items}


def sprint_commitment(
    tasks: dict[str, Any],
    moves: Sequence[Move],
    calendar: Any,
    durations: dict[str, int | None],
    access: CallerAccess,
) -> dict[str, Any]:
    """Committed tasks the moves would finish past their active sprint's end (D1's test).

    The slip test is :func:`services.detect_commitment_slip`, the one the write path's
    guard runs, so the verdict and the commit cannot disagree on what a slip is.
    ``accept_authority`` says whether the commit would apply directly (with a reason)
    or become a pending request: never for an API token, as the guard decides.
    """
    from .models import format_qualified_task_ref
    from .services import detect_commitment_slip

    slips = []
    for move in moves:
        task = tasks[move.task_id]
        proposal = detect_commitment_slip(
            task,
            new_start=move.start,
            new_duration=durations[move.task_id],
            calendar_factory=lambda: calendar,
        )
        if proposal is None:
            continue
        slips.append(
            {
                "task_id": move.task_id,
                "qualified_id": format_qualified_task_ref(task),
                "sprint_id": str(proposal["sprint"].pk),
                "sprint_finish": proposal["sprint"].finish_date,
                "current_finish": proposal["current_finish"],
                "proposed_finish": proposal["proposed_finish"],
            }
        )
    return {"slips": slips, "accept_authority": bool(slips) and access.accept_authority}


def constraints_added(tasks: dict[str, Any], moves: Sequence[Move]) -> list[dict[str, Any]]:
    """The Start-no-earlier-than each moved task would receive on commit.

    A canvas reschedule writes ``planned_start``, the engine's SNET floor; a move that
    leaves it where it is adds nothing.
    """
    from .models import format_qualified_task_ref

    added = []
    for move in moves:
        previous = tasks[move.task_id].planned_start
        if previous != move.start:
            added.append(
                {
                    "task_id": move.task_id,
                    "qualified_id": format_qualified_task_ref(tasks[move.task_id]),
                    "type": "start_no_earlier_than",
                    "date": move.start,
                    "previous_date": previous,
                }
            )
    return added


def _evaluate_critical_path_change(
    tasks: dict[str, Any], moves: Sequence[Move], count: Any
) -> bool:
    """Whether a move may change the critical path, from the last recalculation.

    Conservative, because ``evaluate`` runs no CPM: moving a critical task always
    counts, and so does starting a task later by more working days than its stored
    total float. ``recompute`` answers exactly, with joins and leaves.
    """
    for move in moves:
        task = tasks[move.task_id]
        if task.is_critical:
            return True
        current = task.scheduled_start or task.early_start
        if current is None or task.total_float is None or move.start <= current:
            continue
        # Working days strictly after the current start, up to the proposed one.
        shift = int(count(current, move.start)) - 1
        if shift > int(task.total_float):
            return True
    return False


def recompute(
    project: Any, tasks: dict[str, Any], moves: Sequence[Move], durations: dict[str, int | None]
) -> dict[str, Any] | None:
    """CPM on the current network and on the moved one, compared.

    Both passes run on the whole committed network, not a downstream subgraph:
    critical-path membership depends on the project finish, which any branch can
    set, so a subgraph pass could not say which tasks join or leave it. The ceiling
    (``WHATIF_RECOMPUTE_MAX_TASKS``) bounds the cost instead. Returns ``None`` above it.
    """
    from trueppm_api.apps.scheduling.cpm_admission import CpmBusy, cpm_slot
    from trueppm_api.apps.scheduling.services import ENGINE_TASK_ORDER

    from .models import Task

    db_tasks = list(
        Task.committed.filter(project=project).select_related("sprint").order_by(*ENGINE_TASK_ORDER)
    )
    if len(db_tasks) > settings.WHATIF_RECOMPUTE_MAX_TASKS:
        return None
    with cpm_slot() as admitted:
        if not admitted:
            raise CpmBusy
        return _compare_passes(project, tasks, moves, durations, db_tasks)


def _compare_passes(
    project: Any,
    tasks: dict[str, Any],
    moves: Sequence[Move],
    durations: dict[str, int | None],
    db_tasks: list[Any],
) -> dict[str, Any]:
    """The two passes of :func:`recompute`, run while it holds a CPM slot."""
    from trueppm_scheduler.engine import perturb_task_duration, schedule
    from trueppm_scheduler.models import Project as SchedProject

    from trueppm_api.apps.scheduling.calendars import compose_project_calendar
    from trueppm_api.apps.scheduling.finish_reading import schedule_result_finish
    from trueppm_api.apps.scheduling.project_network import build_project_network
    from trueppm_api.apps.scheduling.services import resolve_cpm_status_date

    from .baseline_variance import _finish_delta, _memoized_count
    from .models import format_qualified_ref, format_short_id_display

    sched_calendar = compose_project_calendar(project)
    network = build_project_network(project, db_tasks, sched_calendar)
    graph = network.graph
    summaries = sorted(m.task_id for m in moves if m.task_id in graph.summary_ids)
    if summaries:
        raise WhatIfInputError(
            "A summary task's span is rolled up from its children and cannot be moved: "
            + ", ".join(summaries)
        )
    status_date = resolve_cpm_status_date(project)

    def make(task_list: list[Any]) -> Any:
        return SchedProject(
            id=str(project.pk),
            name=project.name,
            start_date=project.start_date,
            tasks=task_list,
            dependencies=graph.dependencies,
            calendar=sched_calendar,
            calendars=network.calendars,
            status_date=status_date,
        )

    starts = {m.task_id: m.start for m in moves}
    moved_project = make(
        [
            dataclasses.replace(t, planned_start=starts[t.id]) if t.id in starts else t
            for t in network.own_tasks
        ]
    )
    # The engine owns the duration change (#3533), as on the Monte Carlo what-if.
    for task_id, new_duration in durations.items():
        if new_duration is not None:
            delta = new_duration - int(tasks[task_id].duration or 0)
            moved_project = perturb_task_duration(moved_project, task_id, delta)
    # Last, so a move sets the task's own constraint and never lifts the hold an
    # accepted link from another project puts on it.
    moved_project = make(network.hold(moved_project.tasks))

    current_result = schedule(make(graph.tasks))
    moved_result = schedule(moved_project)

    before = {t.id: (t.early_start, t.early_finish) for t in current_result.tasks}
    changed = sorted(
        tid
        for tid, t in ((t.id, t) for t in moved_result.tasks)
        if before.get(tid) != (t.early_start, t.early_finish)
    )
    current_finish = schedule_result_finish(current_result)
    moved_finish = schedule_result_finish(moved_result)
    delta_days = None
    if current_finish is not None and moved_finish is not None:
        delta_days = _finish_delta(
            current_finish,
            (moved_finish[0], bool(moved_finish[1])),
            sched_calendar,
            _memoized_count(sched_calendar),
        )
    current_cp = set(network.own_ids(current_result.critical_path))
    moved_cp = set(network.own_ids(moved_result.critical_path))
    refs = {
        str(t.pk): format_qualified_ref(project.code, format_short_id_display(t.short_id, "T"))
        for t in db_tasks
    }
    joins, leaves = sorted(moved_cp - current_cp), sorted(current_cp - moved_cp)
    return {
        "tasks_moved": len(changed),
        "moved_task_ids": changed,
        "moved_task_qualified_ids": [refs.get(t, "") for t in changed],
        "finish": {
            "current": current_finish[0] if current_finish else None,
            "whatif": moved_finish[0] if moved_finish else None,
            "delta_working_days": delta_days,
        },
        "critical_path": {
            "joins": joins,
            "joins_qualified_ids": [refs.get(t, "") for t in joins],
            "leaves": leaves,
            "leaves_qualified_ids": [refs.get(t, "") for t in leaves],
        },
        "external_inputs": network.external_inputs,
        "_engine_inputs": moved_project.to_dict(),
    }


def classify(
    *,
    critical_path_change: bool,
    load: dict[str, Any],
    commitment: dict[str, Any],
) -> tuple[str, list[str]]:
    """``(commit_mode, review_reasons)`` (ADR-1485 D9/D10.1).

    A drop applies on release only when nothing below holds. An added
    Start-no-earlier-than alone never forces review (D9).
    """
    reasons = []
    if critical_path_change:
        reasons.append(CRITICAL_PATH_CHANGE)
    if load["over_allocated_count"] > 0:
        reasons.append(OVER_ALLOCATION)
    if commitment["slips"]:
        reasons.append(COMMITMENT_SLIP)
    if load["_people_checked"] and (
        load["visibility"] != "full"
        or load.get("_horizon_truncated")
        or load.get("_agent_narrowed")
    ):
        # Count-only covers this project's bookings alone, so a person's load
        # elsewhere was not checked; weeks past the 26-week horizon were not read
        # at all; and an agent token does not read projects closed to agents.
        reasons.append(PEOPLE_LOAD_UNCHECKED)
    return ("review" if reasons else "apply"), reasons


def cache_version(project: Any) -> str:
    """Every stored input a verdict reads, as one comparable string, in ONE query.

    Covered: the project row itself (``server_version`` plus the scheduling fields
    read directly, so a queryset ``update()`` that skips the version bump still
    counts: start date, status date, estimation mode, base calendar, program); task,
    dependency and sprint high-water marks with row counts (a sprint date edit bumps
    its ``server_version``, a new or hard-deleted row moves the count); the links into
    this project from others, with the stored dates of the task at the other end, which
    hold this project's work; the earliest member's start, which decides how a held
    milestone is placed in a project that starts later; the program's
    version and calendar and the workspace calendar and override policy (the base
    calendar's inheritance chain, ADR-0441); this project's calendar layers; and every
    calendar and calendar exception in the install. Calendar rows are few and shared,
    so the whole table is marked: an edit to any calendar, including one an extension
    resolver applies, expires the key, at the cost of also expiring unrelated keys.
    ``TaskResource`` and ``CalendarException`` carry no version column, and a units
    or date change keeps the row count, so their rows are digested in SQL
    (``md5(string_agg(... ORDER BY id))``) rather than fetched. The people-load
    figure also reads every ``Resource`` row's capacity (``max_units``, deletion,
    calendar), this project's roster and the workspace members' availability baselines
    (#5113), so each is digested on exactly those columns: a capacity cut, a deactivated
    person, a calendar swap, a roster change or an edited baseline expires the
    key rather than serving a stale load figure and ``commit_mode``.
    Resources, like calendars, are marked install-wide, because the load scope reaches
    people booked on other projects.

    Not covered: bookings on the caller's other projects, which the people-load
    scope reads; the 60 s lifetime bounds those.
    """
    from trueppm_api.apps.resources.models import ProjectResource, Resource, TaskResource
    from trueppm_api.apps.workspace.models import Workspace, WorkspaceMembership

    from .models import (
        Calendar,
        CalendarException,
        Dependency,
        Program,
        Project,
        ProjectCalendarLayer,
        ProjectLifecycle,
        Sprint,
        Task,
    )

    t = {
        "project": Project._meta.db_table,
        "task": Task._meta.db_table,
        "dep": Dependency._meta.db_table,
        "sprint": Sprint._meta.db_table,
        "booking": TaskResource._meta.db_table,
        "layer": ProjectCalendarLayer._meta.db_table,
        "calendar": Calendar._meta.db_table,
        "exception": CalendarException._meta.db_table,
        "program": Program._meta.db_table,
        "workspace": Workspace._meta.db_table,
        "resource": Resource._meta.db_table,
        "roster": ProjectResource._meta.db_table,
        "member": WorkspaceMembership._meta.db_table,
    }
    mark = "concat_ws('.', coalesce(max({a}server_version), 0), count(*))"
    digest = "concat_ws('.', count(*), md5(coalesce(string_agg({row}, ',' ORDER BY {a}id), '')))"
    # Table names come from model metadata, never from the request; every value is
    # a bound parameter.
    sql = (
        "SELECT "  # nosec B608 - table names from model metadata, values bound
        f"(SELECT concat_ws('.', server_version, start_date, status_date, estimation_mode, "
        f"calendar_id, program_id) FROM {t['project']} WHERE id = %(p)s), "
        f"(SELECT {mark.format(a='')} FROM {t['task']} WHERE project_id = %(p)s), "
        f"(SELECT {mark.format(a='d.')} FROM {t['dep']} d JOIN {t['task']} x "
        "ON x.id = d.predecessor_id WHERE x.project_id = %(p)s), "
        f"(SELECT {mark.format(a='')} FROM {t['sprint']} WHERE project_id = %(p)s), "
        f"(SELECT {digest.format(row=_BOOKING_ROW, a='b.')} FROM {t['booking']} b "
        f"JOIN {t['task']} x ON x.id = b.task_id WHERE x.project_id = %(p)s), "
        f"(SELECT {mark.format(a='')} FROM {t['layer']} WHERE project_id = %(p)s), "
        f"(SELECT concat_ws('.', pr.server_version, pr.calendar_id) FROM {t['program']} pr "
        f"JOIN {t['project']} pj ON pj.program_id = pr.id WHERE pj.id = %(p)s), "
        f"(SELECT string_agg(concat_ws('.', calendar_id, calendar_override_policy), ',') "
        f"FROM {t['workspace']}), "
        f"(SELECT {mark.format(a='')} FROM {t['calendar']}), "
        f"(SELECT {digest.format(row=_EXCEPTION_ROW, a='')} FROM {t['exception']}), "
        f"(SELECT {digest.format(row=_RESOURCE_ROW, a='')} FROM {t['resource']}), "
        f"(SELECT {digest.format(row=_ROSTER_ROW, a='')} FROM {t['roster']} "
        "WHERE project_id = %(p)s), "
        f"(SELECT md5(coalesce(string_agg(({_EXTERNAL_LINK_ROW.format(**t)})::text, ',' "
        "ORDER BY d.id, m.id), '')) "
        f"FROM {t['dep']} d JOIN {t['task']} x ON x.id = d.successor_id "
        f"JOIN {t['task']} y ON y.id = d.predecessor_id "
        f"JOIN {t['project']} yp ON yp.id = y.project_id "
        # A link from a summary fans out to its leaves, so read the rows beneath it too.
        "CROSS JOIN LATERAL (SELECT y.id AS id UNION "
        f"SELECT c.id FROM {t['task']} c "
        "WHERE c.project_id = y.project_id AND c.wbs_path <@ y.wbs_path) beneath "
        f"JOIN {t['task']} m ON m.id = beneath.id "
        "WHERE x.project_id = %(p)s AND y.project_id <> %(p)s), "
        f"(SELECT min(m.start_date) FROM {t['project']} m JOIN {t['project']} pj "
        "ON pj.program_id = m.program_id "
        "WHERE pj.id = %(p)s AND NOT m.is_deleted AND m.lifecycle <> %(draft)s), "
        f"(SELECT {digest.format(row=_BASELINE_ROW, a='')} FROM {t['member']} "
        "WHERE availability_percent < 100)"
    )
    with connection.cursor() as cursor:
        cursor.execute(sql, {"p": project.pk, "draft": ProjectLifecycle.DRAFT})  # nosemgrep
        row = cursor.fetchone()
    return hashlib.sha256("|".join(str(v) for v in row).encode()).hexdigest()[:24]


# Everything about a link from another project that decides what it imposes here: the
# link, the stored dates and progress of the predecessor and of every task beneath it
# (``m``), whether its project still counts, and the start-to-finish links into each: one
# that is scheduled takes a closed milestone off the project start (``project_network``).
# Those links are digested with what decides whether they are
# scheduled rather than filtered on it, so a change to that rule cannot leave the key stale.
_EXTERNAL_LINK_ROW = (
    "ROW(d.id, d.dep_type, d.lag, d.pending_acceptance, d.is_deleted, "
    "m.id, m.is_deleted, m.status, m.type, m.is_recurring, "
    "m.early_start, m.early_finish, m.scheduled_start, m.percent_complete, m.actual_start, "
    "m.actual_finish, m.milestone_at_day_end, m.milestone_link_on, "
    "m.milestone_link_at_day_end, yp.program_id, yp.is_deleted, yp.lifecycle, "
    "(SELECT string_agg(ROW(sf.id, sf.is_deleted, sf.pending_acceptance, z.status, z.type, "
    "z.is_recurring, z.is_deleted, zp.program_id, zp.is_deleted, zp.lifecycle)::text, ',' "
    "ORDER BY sf.id) FROM {dep} sf JOIN {task} z ON z.id = sf.predecessor_id "
    "JOIN {project} zp ON zp.id = z.project_id "
    "WHERE sf.successor_id = m.id AND sf.dep_type = 'SF'))"
)
_BOOKING_ROW = "b.id::text || ':' || b.resource_id::text || ':' || b.units::text"
# ``calendar_id`` is nullable; a NULL would null the whole concatenation and
# ``string_agg`` would skip the row, so a calendar cleared to the default would not move
# the digest.
_RESOURCE_ROW = (
    "id::text || ':' || max_units::text || ':' || is_deleted::text || ':' "
    "|| coalesce(calendar_id::text, '')"
)
_ROSTER_ROW = "id::text || ':' || resource_id::text || ':' || is_deleted::text"
# Only members below 100% state anything (``capacity.member_baselines``), so a role change
# or a login on a full-time member does not expire the key.
_BASELINE_ROW = (
    "id::text || ':' || user_id::text || ':' || is_deleted::text || ':' "
    "|| availability_percent::text || ':' "
    "|| coalesce(availability_effective_from::text, '') || ':' "
    "|| coalesce(availability_effective_to::text, '')"
)
_EXCEPTION_ROW = (
    "id::text || ':' || calendar_id::text || ':' || exc_start::text || ':' || exc_end::text"
)


def cache_key(
    request: Any,
    project: Any,
    mode: str,
    moves: Sequence[Move],
    access: CallerAccess,
) -> str:
    """``(project inputs version, caller, caller's access, mode, sorted moves hash)``.

    Keyed per caller rather than per visibility class: the people-load scope is the
    caller's own project set and the accept authority is theirs, so two callers in
    one class can still differ. ``access`` (the resolved people-load visibility and
    scope, the accept authority, and the availability baselines the caller may see) is
    in the key too, so a demotion, a lost Scrum Master or Product Owner facet, or a
    revoked ``capacity`` signal takes effect on the next call rather than after the
    60 s lifetime: a caller who lost access is
    never served a cached ``full`` verdict, nor one judged on a baseline they may no
    longer see. The role ordinal itself is not keyed: it reaches the verdict only
    through those values.
    """
    from .services import _is_token_request

    body = json.dumps(sorted((m.task_id, m.start.isoformat(), m.finish.isoformat()) for m in moves))
    digest = hashlib.sha256(body.encode()).hexdigest()
    who = f"{request.user.pk}:{'t' if _is_token_request(request) else 's'}"
    version = cache_version(project)
    return f"schedule-whatif:v5:{project.pk}:{version}:{who}:{access.digest()}:{mode}:{digest}"


def compute_verdict(
    project: Any, mode: str, moves: Sequence[Move], access: CallerAccess
) -> tuple[dict[str, Any] | None, dict[str, Any]]:
    """``(verdict, engine_inputs)``; the verdict is ``None`` above the recompute ceiling.

    ``access`` is the value the cache key was built from (:func:`caller_access`).
    """
    from trueppm_api.apps.scheduling.calendars import compose_project_calendar

    from .baseline_variance import _memoized_count

    tasks = load_moved_tasks(project, moves)
    calendar = compose_project_calendar(project)
    count = _memoized_count(calendar)
    durations = {m.task_id: _proposed_duration(tasks[m.task_id], m, count) for m in moves}
    engine_inputs: dict[str, Any] = {
        "mode": mode,
        "project_id": str(project.pk),
        "moves": sorted((m.task_id, m.start.isoformat(), m.finish.isoformat()) for m in moves),
    }
    recomputed = None
    if mode == "recompute":
        completed = sorted(
            m.task_id
            for m in moves
            if tasks[m.task_id].actual_finish is not None
            or float(tasks[m.task_id].percent_complete or 0) >= 100
        )
        if completed:
            raise WhatIfInputError(
                "A completed task's dates are fixed by what actually happened, so a "
                "recompute cannot move or resize it: " + ", ".join(completed)
            )
        recomputed = recompute(project, tasks, moves, durations)
        if recomputed is None:
            return None, engine_inputs
        engine_inputs["project"] = recomputed.pop("_engine_inputs")
        cp_change = bool(
            recomputed["critical_path"]["joins"] or recomputed["critical_path"]["leaves"]
        )
    else:
        cp_change = _evaluate_critical_path_change(tasks, moves, count)
    load = people_load(project, tasks, moves, access)
    commitment = sprint_commitment(tasks, moves, calendar, durations, access)
    commit_mode, reasons = classify(
        critical_path_change=cp_change, load=load, commitment=commitment
    )
    verdict: dict[str, Any] = {
        "commit_mode": commit_mode,
        "review_reasons": reasons,
        "people_load": load,
        "sprint_commitment": commitment,
        "constraints_added": constraints_added(tasks, moves),
        "recompute": recomputed,
    }
    return verdict, engine_inputs
