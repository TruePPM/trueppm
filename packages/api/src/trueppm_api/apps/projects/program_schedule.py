"""Program-scoped CPM read surface (#1117 / ADR-0120 D3 read side, enables D6).

Computes the **program-true** critical path across a program's member projects
*on read*: every member project's tasks and every accepted cross-project edge are
merged into one engine graph and the deterministic CPM runs once, so an upstream
task gating another project's milestone reports ``is_critical`` and floats against
the whole program — the honest cross-project critical path. This is the
render-don't-derive (ADR-0115) source the #1118 ``ProgramSchedulePage`` consumes;
no client-side program math.

It deliberately does **not** persist. There is no write-back to per-project
tasks, no ``schedule_lock:program:{id}``, and no outbox coalescing — those belong
to the deferred D3 *dispatch* pass (ADR-0120). Until that lands, per-project
surfaces keep their per-project CPM and this endpoint is the only program-true
view. Computing on read avoids the lock/coalesce/fan-out machinery entirely; the
``MAX_PROGRAM_TASKS`` guard bounds one CPM pass, and :mod:`.program_schedule_cache`
shares that pass between the viewers of an unchanged program.

Visibility (ADR-0120 D5): a requester gated in by ``IsProgramMember`` sees full
schedule rows for member projects they belong to and the redacted
``ExternalTaskCard`` shape (title + CPM dates only, no description/assignee/
status) for member projects they cannot read — never a bare "blocked by
[redacted]".
"""

from __future__ import annotations

import re
from collections.abc import Callable, Collection, Iterable, Mapping
from dataclasses import dataclass, field
from datetime import date, timedelta
from time import perf_counter
from typing import TYPE_CHECKING, Any, NoReturn
from uuid import UUID

from django.db.models import Prefetch
from rest_framework.exceptions import APIException

if TYPE_CHECKING:
    from django.db.models import QuerySet

    from trueppm_api.apps.projects.models import Program, Project

# Engine ``SchedulerError`` messages embed the offending task as ``Task '<uuid>'``
# (e.g. the #1069 three-point-ordering check). Extract the id to attribute the
# failure back to its member project for the #1981 structured 422; unmatched
# messages fall back to a project-less "some task" response.
_TASK_ID_RE = re.compile(
    r"Task '([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-"
    r"[0-9a-fA-F]{4}-[0-9a-fA-F]{12})'"
)

# Soft upper bound on the merged leaf-task count for an on-read CPM. A
# compute-on-read pass is O(tasks + edges); for a pathologically large program
# the persisted D3 dispatch pass (with caching) is the right path, so we fail
# loud with a 422 rather than serving a slow request. Chosen far above any
# realistic single program so it only fires on degenerate input.
MAX_PROGRAM_TASKS = 5000


class ProgramScheduleTooLarge(APIException):
    """Raised when a program exceeds ``MAX_PROGRAM_TASKS`` for an on-read CPM."""

    status_code = 422
    default_detail = (
        "This program has too many tasks for an on-read schedule computation; "
        "the persisted program-schedule pass is required for programs this large."
    )
    default_code = "program_schedule_too_large"


class ProgramScheduleInvalidInput(APIException):
    """Raised when a member project's task data makes the merged CPM unschedulable.

    The program schedule is compute-on-read, so a single degenerate task in *any*
    member project (invalid three-point estimate #1069, unknown-task dependency,
    unresolvable calendar, cycle) would otherwise surface as an unhandled 500 that
    blanks the whole cross-project view for every member (#1981). We instead map
    the engine's ``SchedulerError`` to a structured, non-500 response that names
    the offending project (and task where identifiable), so the frontend can point
    the user at the project to fix rather than dead-ending on a retry that can
    never succeed. The body carries ``code`` so the client distinguishes this from
    the sibling 422 (``program_schedule_too_large``).
    """

    status_code = 422
    default_code = "program_schedule_invalid_input"

    def __init__(
        self,
        *,
        reason: str | None = None,
        project_id: str | None = None,
        project_name: str | None = None,
        task_id: str | None = None,
        task_name: str | None = None,
    ) -> None:
        if project_name:
            detail_msg = (
                f"A task in “{project_name}” has data the schedule engine "
                "cannot compute. Open that project's schedule to fix it."
            )
        else:
            detail_msg = (
                "A task in one of this program's projects has data the schedule "
                "engine cannot compute. Open the offending project's schedule to "
                "fix it."
            )
        # Only non-null keys are included: DRF coerces every scalar leaf of an
        # APIException detail into an ``ErrorDetail`` string, so a literal ``None``
        # would serialize as the string ``"None"`` rather than JSON ``null``.
        # Omitting the key instead gives the client a clean "absent" (undefined).
        body: dict[str, Any] = {"code": self.default_code, "detail": detail_msg}
        if reason is not None:
            # Carries the offending task's estimate values; present only for an
            # accessible offending project (ADR-0120 D5 — see the raise site).
            body["reason"] = reason
        if project_id:
            body["project"] = {"id": project_id, "name": project_name}
        if task_id:
            body["task"] = {"id": task_id, "name": task_name}
        super().__init__(body)


@dataclass
class ProgramScheduleGraph:
    """The merged program graph plus its program-true CPM result (ADR-0120 D3).

    The single output of :func:`gather_program_schedule`, shared by the on-read
    endpoint (:func:`compute_program_schedule_core`) and the persisted dispatch pass
    (``scheduling.tasks.recalculate_program_schedule``) so the gather + merged CPM
    runs through one code path and the two surfaces can never drift (the #1185
    failure class). ``result``/``result_map`` are ``None``/empty when the program
    has no schedulable work.

    ``result_map`` holds the *leaf* CPM rows only (summary tasks are excluded from
    the pass, exactly as the single-project engine does); the persisted write-back
    rolls summary dates up separately via ``apply_summary_rollups``.
    """

    member_projects: list[Any]
    project_by_id: dict[Any, Any]
    db_task_by_id: dict[str, Any]
    children_map: dict[str, list[str]]
    db_deps: list[Any]
    # The expanded *leaf-level* dependency edges the CPM actually ran on (summary
    # edges resolved to their leaves). The D4 firewall walks this adjacency to
    # attribute downstream slips to a cross-project edge. Empty on the no-work path.
    expanded_deps: list[Any]
    start_date: Any
    result: Any | None
    result_map: dict[str, Any]
    leaf_ids: set[str]
    # Composed engine calendar per member project, keyed by ``str(project.id)`` —
    # the same map the merged ``SchedProject`` runs on (ADR-0120 D3). The persisted
    # write-back needs it to express each summary's rolled-up span in that
    # project's own working days (#3530); the on-read endpoint ignores it.
    calendars: dict[str, Any] = field(default_factory=dict)
    # The merged engine input and the wall-clock time of its CPM pass, kept for the
    # persisted pass's invariant self-check (#4689). ``None`` / 0.0 when nothing
    # was scheduled.
    engine_project: Any | None = None
    cpm_seconds: float = 0.0
    # Each member project's resolved data date, keyed by project id (#5178): the
    # floor ``_apply_member_floors`` applied to that member's open work, echoed on
    # its ``cpm_complete`` so a consumer knows which "today" produced its dates.
    # Members with no schedulable work are absent; empty on the no-work path.
    data_dates: dict[Any, Any] = field(default_factory=dict)

    @property
    def summary_ids(self) -> set[str]:
        """Task ids that have ≥1 child in the merged WBS — the summary nodes."""
        return set(self.children_map.keys())


def _schedulable_tasks(project: Any) -> list[Any]:
    """The member project's committed tasks, replicating the single-project filter.

    Drops recurring templates, EPIC grouping nodes, BACKLOG cards, and soft-deleted
    tombstones — matching ``CommittedTaskManager`` (#1772). Anything else would put
    work in the merged CPM that the single-project pass never schedules, and the two
    surfaces would drift (the #1185 failure class).
    """
    from trueppm_api.apps.projects.models import TaskStatus, TaskType

    return [
        t
        for t in project.tasks.all()
        if not t.is_recurring
        and t.type != TaskType.EPIC
        and t.status != TaskStatus.BACKLOG
        and not t.is_deleted
    ]


def _project_sched_tasks(project: Any, db_tasks: list[Any], *, suggest_approve: bool) -> list[Any]:
    """Convert one member project's tasks to engine tasks, tagged with its calendar.

    The ``calendar_id`` tag is the ADR-0120 D3 engine substrate: the merged pass
    holds one calendar per member project rather than a single program-wide one, so
    each task's working-day math matches its own project's composed calendar. The
    engine refuses an id missing from the registry with ``InvalidScheduleInput``
    (#4516), so the caller must register ``calendars[str(project.id)]`` for every
    project whose tasks it tags — the merged-pass loop does both in one iteration.
    """
    from trueppm_api.apps.scheduling.services import build_sched_tasks

    sched_tasks = build_sched_tasks(db_tasks, suggest_approve=suggest_approve)
    for st in sched_tasks:
        st.calendar_id = str(project.id)
    return sched_tasks


def _apply_member_floors(
    leaf_tasks: list[Any],
    expanded_deps: list[Any],
    project_by_task_id: dict[str, Any],
) -> dict[Any, Any]:
    """Floor each member's tasks at its own project start and data date (#5178).

    The merged engine project carries a single ``start_date`` (the earliest member's)
    and no ``status_date``, because the engine holds one project-start and one
    data-date floor per run. Left at that, a task in a later-starting member was
    placed at the earliest member's start and unstarted work could sit in the past —
    and since this graph is the persisted writer for every member once a cross
    link is accepted, accepting one link moved tasks it does not drive.

    So each member's two floors ride on its own tasks as an SNET
    (``planned_start``), the engine input that already carries the sprint floor
    (ADR-0168), raised to whichever is later of the task's own SNET and the floor.
    The floors are the single-project pass's (``_run_schedule``), not new math:

    - Open work (not started or in progress) takes the later of the project start
      and the resolved data date (``resolve_cpm_status_date``, ADR-0752 §4). The
      engine snaps an SNET to the task's own calendar exactly as it snaps the two
      project-level floors, and an in-progress task's remaining work is laid from
      its ES floors, so this lands where the single pass does.
    - A completed task takes only the project start: the engine pins it, with no
      actuals, at the project start raised to its SNET, never at the data date.
    - A task with an incoming SF link takes no project-start floor in the engine
      (#4218), only the data date when that is after the project start, so only
      that is applied. The SF test reads the expanded leaf edges the engine
      schedules.

    Mutates ``leaf_tasks`` in place. Engine input only: ``planned_start`` is never
    read back from the result, so the stored row keeps its own value. Returns each
    member's resolved data date, keyed by project id.
    """
    from trueppm_scheduler.models import DependencyType

    from trueppm_api.apps.scheduling.services import resolve_cpm_status_date

    sf_linked = {d.successor_id for d in expanded_deps if d.dep_type == DependencyType.SF}
    data_dates: dict[Any, Any] = {}
    for st in leaf_tasks:
        project = project_by_task_id[st.id]
        if project.id not in data_dates:
            data_dates[project.id] = resolve_cpm_status_date(project)
        data_date = data_dates[project.id]
        if st.actual_finish is not None or (st.percent_complete or 0) >= 100:
            floor = project.start_date
        elif st.id in sf_linked:
            floor = data_date if data_date > project.start_date else None
        else:
            floor = max(project.start_date, data_date)
        if floor is not None and (st.planned_start is None or st.planned_start < floor):
            st.planned_start = floor
    return data_dates


def _raise_invalid_input(
    exc: Exception,
    *,
    db_task_by_id: dict[str, Any],
    project_by_id: dict[Any, Any],
    can_access_project: Callable[[Any], bool] | None,
) -> NoReturn:
    """Map a merged-CPM ``SchedulerError`` to the structured 422 (#1981).

    Compute-on-read means a single degenerate task in any member project would
    otherwise become an unhandled 500 that blanks the whole program view. Best-effort
    attribution: a cycle carries its task ids directly; other invalid inputs embed the
    offending id in the message.

    The raw ``reason`` embeds the offending task's estimate day-values, which ADR-0120
    D5 withholds for member projects the requester cannot fully read. It is included
    only when the offending project is both attributable AND accessible; otherwise the
    client still gets the project/task identity (already public via lane metadata and
    the redacted ExternalTaskCard) but not the withheld estimate values.
    """
    from trueppm_scheduler.engine import CyclicDependencyError

    if isinstance(exc, CyclicDependencyError):
        offending_ids = [tid for tid in exc.cycle if tid in db_task_by_id]
    else:
        offending_ids = [tid for tid in _TASK_ID_RE.findall(str(exc)) if tid in db_task_by_id]
    db_task = db_task_by_id.get(offending_ids[0]) if offending_ids else None
    project = project_by_id.get(db_task.project_id) if db_task is not None else None
    reason_visible = (
        project is not None and can_access_project is not None and can_access_project(project.id)
    )
    raise ProgramScheduleInvalidInput(
        reason=str(exc) if reason_visible else None,
        project_id=str(project.id) if project is not None else None,
        project_name=project.name if project is not None else None,
        task_id=str(db_task.id) if db_task is not None else None,
        task_name=db_task.name if db_task is not None else None,
    ) from exc


def member_projects_queryset(
    program: Program, exclude_project_ids: Collection[Any] | None = None
) -> QuerySet[Project]:
    """The projects a merged pass covers, in lane order, with their calendars loaded.

    Shared by the pass and by its cache key, so the two can never disagree on which
    projects a computed schedule is about.
    """
    from trueppm_api.apps.projects.lifecycle import visible_projects
    from trueppm_api.apps.projects.models import Project

    # Drafts are excluded (#2962/#3128), and this one is not obvious enough to
    # leave implicit. It is tempting to argue a draft is harmless here because CPM
    # on disjoint components is independent, so a draft with no accepted
    # cross-project edge cannot reach a committed project. That argument is WRONG.
    # `engine.schedule()` anchors the backward pass on a single
    # `project_finish = max(t.early_finish for t in tasks)` across the WHOLE merged
    # set, and `start_date` on `min(p.start_date ...)` above. So a draft that
    # simply runs later than everything else raises `project_finish`, which
    # inflates `total_float` for every committed task in the program and can flip
    # `is_critical` off across the board — with no dependency between them at all.
    # This is the rollup case in its sharpest form: a plan nobody agreed to
    # silently rewriting the critical path a PM is managing to.
    member_qs = visible_projects(Project.objects.filter(program=program, is_deleted=False))
    if exclude_project_ids is not None:
        # ADR-0678 (#2482): a project that opted out of agent reads is DROPPED from
        # the merged graph, not redacted. The ExternalTaskCard redaction that
        # ``can_access_project`` drives still leaks task titles and program-true CPM
        # dates — acceptable for a project the caller merely lacks membership on,
        # and NOT acceptable for one that explicitly withheld consent.
        member_qs = member_qs.exclude(pk__in=exclude_project_ids)
    return (
        member_qs.select_related("calendar", "program__calendar")
        # calendar__exceptions + calendar_layers__calendar__exceptions:
        # compose_project_calendar reads each member project's base calendar
        # exceptions (#1491) AND its applied overlays (#906); prefetch both to
        # avoid an N+1 across the whole program (the callers iterate every member).
        # program__calendar__exceptions: a member project that sets no calendar of
        # its own inherits the program calendar (ADR-0441), whose exceptions the
        # resolver reads — prefetch to keep the whole-program pass N+1-free.
        .prefetch_related(
            "calendar__exceptions",
            "calendar_layers__calendar__exceptions",
            "program__calendar__exceptions",
        )
        # ``id`` last: member order is the order of the merged task list (#5329).
        .order_by("start_date", "name", "id")
    )


def gather_program_schedule(
    program: Program,
    *,
    enforce_max: bool = True,
    can_access_project: Callable[[Any], bool] | None = None,
    exclude_project_ids: Collection[Any] | None = None,
) -> ProgramScheduleGraph:
    """Merge every member project's tasks + accepted cross edges and run CPM once.

    The shared substrate of ADR-0120 D3: every member project's committed tasks
    and every ACCEPTED cross-project dependency (both endpoints in member projects)
    are merged into one engine ``Project`` — each task tagged with its own
    project's calendar (the per-task-calendar substrate) — and the deterministic
    CPM runs a single time, so floats and criticality are program-true across the
    boundary.

    Args:
        program: The program whose member projects are merged.
        enforce_max: When True (the on-read path), raise ``ProgramScheduleTooLarge``
            above ``MAX_PROGRAM_TASKS`` rather than serving a slow request. The
            persisted background pass passes False — it is allowed to be slow and a
            422 has no caller there.
        can_access_project: Optional ``project_id -> bool`` predicate used only when
            attributing a ``ProgramScheduleInvalidInput`` (#1981). The raw engine
            ``reason`` string embeds the offending task's estimate day-values, which
            ADR-0120 D5 withholds for member projects the requester cannot read; the
            ``reason`` is therefore included only when the offending project is
            accessible. Absent (the background path never raises the 422), the
            reason is omitted.

    Raises:
        ProgramScheduleTooLarge: When ``enforce_max`` and the merged leaf-task
            count exceeds ``MAX_PROGRAM_TASKS``.
        ProgramScheduleInvalidInput: When ``enforce_max`` and a member project's
            task data makes the merged CPM unschedulable.
    """
    from trueppm_scheduler.engine import (
        SchedulerError,
        expand_summary_dependencies,
        schedule,
    )
    from trueppm_scheduler.models import Calendar as SchedCalendar
    from trueppm_scheduler.models import Dependency as SchedDependency
    from trueppm_scheduler.models import DependencyType
    from trueppm_scheduler.models import Project as SchedProject

    from trueppm_api.apps.projects.models import Dependency, EstimationMode, Task
    from trueppm_api.apps.scheduling.calendars import compose_project_calendar
    from trueppm_api.apps.scheduling.services import build_children_map, recalc_tasks_prefetch

    member_projects = list(
        # Narrowed task load, as in the single-project pass (#3831).
        member_projects_queryset(program, exclude_project_ids).prefetch_related(
            recalc_tasks_prefetch(), "tasks__sprint"
        )
    )
    project_by_id = {p.id: p for p in member_projects}

    # --- Per-project conversion, replicating the single-project _run_schedule
    # filter (drop recurring, EPIC grouping nodes, BACKLOG cards, and soft-deleted
    # tombstones — matching CommittedTaskManager, #1772) and tagging each task with
    # its own project's calendar so the merged pass uses per-task calendars
    # (ADR-0120 D3 engine substrate). Task ids are globally-unique UUIDs, so
    # merging the per-project task lists needs no namespacing.
    all_sched_tasks: list[Any] = []
    all_children_map: dict[str, list[str]] = {}
    calendars: dict[str, SchedCalendar] = {}
    db_task_by_id: dict[str, Any] = {}
    total_tasks = 0

    for p in member_projects:
        db_tasks = _schedulable_tasks(p)
        if not db_tasks:
            continue
        total_tasks += len(db_tasks)
        if enforce_max and total_tasks > MAX_PROGRAM_TASKS:
            raise ProgramScheduleTooLarge

        # Shared composer (#906/#1491): overlays each member project's base +
        # applied calendars into one non-working mask, including every
        # CalendarException holiday/shutdown range — so the merged program-scoped
        # CPM pass honors the same composed calendar as the single-project pass.
        calendars[str(p.id)] = compose_project_calendar(p)
        all_sched_tasks.extend(
            _project_sched_tasks(
                p,
                db_tasks,
                suggest_approve=p.estimation_mode == EstimationMode.SUGGEST_APPROVE,
            )
        )
        db_task_by_id.update({str(t.id): t for t in db_tasks})
        # Per project: WBS paths are unique only within one, so a merged-set index
        # would let project B's "1.1" adopt project A's "1". Task ids are globally
        # unique, so the per-project maps merge without namespacing.
        for parent_id, child_ids in build_children_map(db_tasks).items():
            all_children_map.setdefault(parent_id, []).extend(child_ids)

    # --- Dependencies: every within-project edge plus every ACCEPTED cross-project
    # edge whose endpoints both sit in member projects. Pending (unaccepted) cross
    # edges are excluded — an unconsented edge is not yet a modeled constraint
    # (ADR-0120 D2). Within-project edges are never pending, so the single
    # ``exclude(pending_acceptance=True)`` keeps them all. Computed even on the
    # empty path so the (cheap) query result is uniform; the empty graph carries it.
    member_ids = list(project_by_id.keys())
    db_deps = list(
        Dependency.live.filter(
            predecessor__project_id__in=member_ids,
            successor__project_id__in=member_ids,
        )
        .exclude(pending_acceptance=True)
        .select_related("predecessor", "successor")
        # Join the two Task rows only for ``project_id`` (slip_conflict and the
        # links payload compare endpoint projects); every other column read from
        # a dependency is on the edge itself. A field outside this list would
        # silently cost one query per edge.
        .only(
            "id",
            "predecessor_id",
            "successor_id",
            "dep_type",
            "lag",
            "is_driving",
            "pending_acceptance",
            "predecessor__project_id",
            "successor__project_id",
        )
        .order_by("id")
    )

    if not all_sched_tasks:
        return ProgramScheduleGraph(
            member_projects=member_projects,
            project_by_id=project_by_id,
            db_task_by_id=db_task_by_id,
            children_map=all_children_map,
            db_deps=db_deps,
            expanded_deps=[],
            start_date=None,
            result=None,
            result_map={},
            leaf_ids=set(),
            calendars=calendars,
        )

    included_ids = set(db_task_by_id.keys())
    sched_deps = [
        SchedDependency(
            predecessor_id=str(d.predecessor_id),
            successor_id=str(d.successor_id),
            dep_type=DependencyType(d.dep_type),
            lag=timedelta(days=d.lag),
        )
        for d in db_deps
        if str(d.predecessor_id) in included_ids and str(d.successor_id) in included_ids
    ]

    start_date = min(p.start_date for p in member_projects)

    try:
        # Expansion sits inside the try with the CPM pass: it raises
        # ``InvalidScheduleInput`` on ordinary member-project data (SS/SF from a
        # summary, the cross-product bound, two links of different types resolving
        # to one leaf pair — #4434), and outside this block that reached the client
        # as an unhandled 500 instead of the structured 422 below.
        leaf_tasks, expanded_deps = expand_summary_dependencies(
            all_sched_tasks, sched_deps, all_children_map
        )
        data_dates = _apply_member_floors(
            leaf_tasks,
            expanded_deps,
            {tid: project_by_id[t.project_id] for tid, t in db_task_by_id.items()},
        )
        merged = SchedProject(
            id=str(program.pk),
            name=program.name,
            start_date=start_date,
            tasks=leaf_tasks,
            dependencies=expanded_deps,
            # Per-task calendar_id drives each task's working-day math; this default
            # is only a fallback for tasks with no calendar_id (none here).
            calendar=SchedCalendar(),
            calendars=calendars,
            # No merged data date: member status_dates differ, and the engine holds
            # one. Each member's own data date and project start are applied per
            # task by _apply_member_floors above (#5178), so no member is floored
            # at another member's dates.
            status_date=None,
        )
        cpm_started = perf_counter()
        result = schedule(merged)
        cpm_seconds = perf_counter() - cpm_started
    except SchedulerError as exc:
        # Only the on-read HTTP path (``enforce_max``) converts a degenerate-data
        # failure into a structured response. The persisted background pass
        # (``enforce_max=False``) must let the original ``SchedulerError``
        # propagate: a DRF ``APIException`` has no meaning in a Celery context. The
        # pass catches it (``_end_refused_program_run``), records a failed run per
        # member project and retires the rows it claimed.
        if not enforce_max:
            raise
        _raise_invalid_input(
            exc,
            db_task_by_id=db_task_by_id,
            project_by_id=project_by_id,
            can_access_project=can_access_project,
        )
    result_map = {st.id: st for st in result.tasks}
    leaf_ids = set(result_map.keys())

    return ProgramScheduleGraph(
        member_projects=member_projects,
        project_by_id=project_by_id,
        db_task_by_id=db_task_by_id,
        children_map=all_children_map,
        db_deps=db_deps,
        expanded_deps=expanded_deps,
        start_date=start_date,
        result=result,
        result_map=result_map,
        leaf_ids=leaf_ids,
        calendars=calendars,
        engine_project=merged,
        cpm_seconds=cpm_seconds,
        data_dates=data_dates,
    )


def _lane_working_day_durations(graph: ProgramScheduleGraph) -> dict[str, int]:
    """Working-day span of each member project's lane box (#3597).

    A lane box is the synthetic per-project rollup the #1118 program-schedule
    view draws under each project — the client's ``laneSummaryTask`` spans it
    over ``[min(early_start), max(early_finish)]`` across every task in that
    project. Before #3597 that box's *displayed* duration was a raw inclusive
    calendar-day count derived client-side (the same unit mistake #3530 fixed
    for summary rows): correct here means the same working-day count, against
    that project's own composed calendar, that ``summary_working_day_durations``
    (#3530) already computes for a single project's WBS summary rows — a lane
    is the same rollup shape, one level up, over the *whole* project rather
    than one WBS subtree.

    Spans every task in the lane (full or ADR-0120 D5 externally-redacted) —
    the rollup box is drawn regardless of the caller's own per-project
    visibility, matching the pre-#3597 client computation exactly.

    Args:
        graph: The merged program graph from :func:`gather_program_schedule`.
            ``result_map``/``calendars`` are empty on the no-schedulable-work
            path, so this returns ``{}`` and every lane falls back to 0.

    Returns:
        ``{project_id: working_day_duration}``, omitting any project with no
        scheduled leaf task or no composed calendar.
    """
    from trueppm_scheduler.engine import _WorkingDayCounter

    from trueppm_api.apps.scheduling.finish_reading import task_finish_at_day_start

    ranges: dict[str, tuple[Any, Any]] = {}
    # Whether every task finishing on the lane's last day does so at its start: a lane
    # closed by a start-of-day milestone holds no work that day (#5442).
    ends_at_start: dict[str, bool] = {}
    for tid, sched in graph.result_map.items():
        db_task = graph.db_task_by_id.get(tid)
        if db_task is None or sched.early_start is None or sched.early_finish is None:
            continue
        project_key = str(db_task.project_id)
        lo, hi = ranges.get(project_key, (sched.early_start, sched.early_finish))
        at_start = task_finish_at_day_start(sched)
        if sched.early_finish > hi or project_key not in ends_at_start:
            ends_at_start[project_key] = at_start
        elif sched.early_finish == hi:
            ends_at_start[project_key] = ends_at_start[project_key] and at_start
        ranges[project_key] = (min(lo, sched.early_start), max(hi, sched.early_finish))

    durations: dict[str, int] = {}
    for project_key, (lo, hi) in ranges.items():
        cal = graph.calendars.get(project_key)
        if cal is None:
            continue
        counter = _WorkingDayCounter.build(lo, hi, cal)
        # Same half-open-plus-conditional-finish correction as
        # `summary_working_day_durations` (#3530): `between` counts
        # `[lo, hi)`, and the finish day is added back only when it is itself
        # a working day the lane does not merely reach the start of.
        working = counter.between(lo, hi)
        if cal.is_working_day(hi) and not ends_at_start[project_key]:
            working += 1
        durations[project_key] = max(1, working)
    return durations


#: Most edges a refusal lists; ``count`` in the body is always the full total.
_MAX_LISTED_EDGES = 50


class CrossProjectDependenciesWouldSplit(APIException):
    """A move or split would leave a dependency spanning two programs (#4492).

    ``409``: the request is well-formed, the current dependencies are what stop
    it. The body lists ids only, because the caller administers the projects
    being moved and need not be a member of the project on the other end.
    """

    status_code = 409
    default_code = "cross_project_dependencies"

    def __init__(self, edges: list[dict[str, str]], count: int, in_trash: bool = False) -> None:
        super().__init__()
        noun = "dependency" if count == 1 else "dependencies"
        detail = (
            f"{count} cross-project {noun} would end up spanning two programs "
            "and would stop constraining the schedule. Remove them first, or keep "
            "both projects in the same program."
        )
        if in_trash:
            detail += " Some involve items in Trash; restore those to remove the dependencies."
        # Assigned directly: passed to ``__init__`` DRF would stringify ``count``.
        body: dict[str, Any] = {
            "code": self.default_code,
            "detail": detail,
            "count": count,
            "dependencies": edges,
        }
        self.detail = body


def refuse_splitting_cross_project_edges(
    program_id: Any, destinations: Mapping[str, object]
) -> None:
    """Refuse a reassignment that would separate the two ends of a dependency.

    Cross-project dependencies are same-program only (ADR-0120 D1). Moving the
    ``Project.program`` FK leaves the edge in place, and both the program pass and
    the per-project pass then ignore it, so the successor silently loses its
    constraint. Pending edges count too: accepting one later would create a
    cross-program edge. So do edges with an end in Trash (project or task): the
    delete cascade tombstoned them, and restoring that end revives them.

    Args:
        program_id: The program the projects are leaving.
        destinations: Project id to where it is going, for the projects that move.
            Any other member of ``program_id`` stays. Two projects stay linked
            only if their destinations are equal.

    Raises:
        CrossProjectDependenciesWouldSplit: at least one edge would be separated.
    """
    from trueppm_api.apps.projects.models import linked_or_restorable_cross_edges

    rows = linked_or_restorable_cross_edges(program_id).values_list(*_EDGE_ROW_FIELDS)
    _raise_if_separated(
        (
            row,
            destinations.get(str(row[3]), program_id) != destinations.get(str(row[4]), program_id),
        )
        for row in rows
    )


def separated_edge_rows(destinations: Mapping[str, Any]) -> list[tuple[Any, ...]]:
    """Live or restorable edges a reassignment would leave outside one program.

    Project-scoped, unlike :func:`refuse_splitting_cross_project_edges`: it reads
    every cross-project edge touching a project in ``destinations``, whatever
    program either end is in now, so it also covers a project that is in no
    program (a program delete detaches its projects and keeps their edges).

    Args:
        destinations: Project id (``str``) to the program id it is going to
            (``None`` for standalone). A project not listed keeps its program.

    Returns:
        One tuple of :data:`_EDGE_ROW_FIELDS` per separated edge row, live rows
        first.
    """
    from trueppm_api.apps.projects.models import linked_or_restorable_edges_touching

    rows = linked_or_restorable_edges_touching(destinations).values_list(
        *_EDGE_ROW_FIELDS, "predecessor__project__program_id", "successor__project__program_id"
    )
    out: list[tuple[Any, ...]] = []
    for *row, pred_program, succ_program in rows:
        pred_side = destinations.get(str(row[3]), pred_program)
        succ_side = destinations.get(str(row[4]), succ_program)
        # Two standalone ends stay together, as a program delete leaves them; the
        # restore path (``revive_dependency_tombstones``) applies the same rule.
        if pred_side != succ_side:
            out.append(tuple(row))
    return out


def refuse_separating_project_edges(destinations: Mapping[str, Any]) -> None:
    """Refuse a reassignment that would leave an edge spanning two programs (#4492).

    Args:
        destinations: as for :func:`separated_edge_rows`.

    Raises:
        CrossProjectDependenciesWouldSplit: at least one edge would be separated.
    """
    _raise_if_separated((row, True) for row in separated_edge_rows(destinations))


_EDGE_ROW_FIELDS = (
    "pk",
    "predecessor_id",
    "successor_id",
    "predecessor__project_id",
    "successor__project_id",
    "pending_acceptance",
    "dep_type",
    "predecessor__is_deleted",
    "successor__is_deleted",
    "predecessor__project__is_deleted",
    "successor__project__is_deleted",
)


def _raise_if_separated(rows: Iterable[tuple[tuple[Any, ...], bool]]) -> None:
    """Raise when any ``(row, separated)`` pair is separated.

    ``rows`` comes live rows first, so a live row names an edge key that also has
    tombstones; a restore revives at most one row per key, so each key counts once.
    """
    broken: list[dict[str, str]] = []
    seen: set[tuple[Any, Any, str]] = set()
    in_trash = False
    for row, separated in rows:
        pk, pred, succ, pred_project, succ_project, pending, dep_type, *trashed = row
        if not separated or (pred, succ, dep_type) in seen:
            continue
        seen.add((pred, succ, dep_type))
        in_trash = in_trash or any(trashed)
        if len(broken) < _MAX_LISTED_EDGES:
            broken.append(
                {
                    "id": str(pk),
                    "predecessor": str(pred),
                    "successor": str(succ),
                    "predecessor_project": str(pred_project),
                    "successor_project": str(succ_project),
                    "status": "pending" if pending else "accepted",
                }
            )
    if seen:
        raise CrossProjectDependenciesWouldSplit(broken, len(seen), in_trash)


def program_has_accepted_cross_edges(program_id: Any) -> bool:
    """Whether ``program_id`` has ≥1 accepted cross-project dependency (ADR-0120 D3).

    The escalation predicate: a project's CPM recompute escalates to a merged,
    program-scoped pass only when this is True. Cheap and index-friendly — an
    EXISTS over the program's accepted (non-pending, non-deleted) edges whose two
    endpoints sit in two *different* member projects. Cross-PROGRAM edges can't
    match (both endpoints are required to share this ``program_id``), so the
    ADR-0070 boundary is preserved here too.
    """
    from django.db.models import F

    from trueppm_api.apps.projects.models import Dependency

    return (
        Dependency.live.filter(
            pending_acceptance=False,
            predecessor__project__program_id=program_id,
            successor__project__program_id=program_id,
        )
        .exclude(predecessor__project_id=F("successor__project_id"))
        .exists()
    )


def capture_escalation(*program_ids: Any) -> dict[str, bool]:
    """Record whether each program is scheduled as one merged set right now.

    Call it before a write that takes a project out of a program, inside the write's
    transaction, and hand the result to :func:`enqueue_merged_set_recompute` after
    the write. ``None`` (a standalone project) is skipped.
    """
    return {
        str(pid): program_has_accepted_cross_edges(pid) for pid in program_ids if pid is not None
    }


def members_to_recompute(
    program_id: Any, *, was_escalated: bool, queued: Collection[str] = ()
) -> list[str]:
    """Which members must recompute now that the program's merged set has changed.

    The one statement of the trigger rule. While a program is escalated, every
    member's float and criticality are measured against the merged finish, so a
    member that nobody edited goes stale when the set or its links change, and only
    a request on a *member* can start the pass that refreshes it.

    - **Still escalated (or newly so): one member.** Its request escalates to the
      program pass, which writes every member. None when ``queued`` already names one.
    - **No longer escalated: every member** not already in ``queued``. Each now
      schedules itself, so no single request reaches the others.
    - **Not escalated before or after: none.** Members never depended on each other.

    Drafts are never returned: they are outside the merged set and schedule
    themselves (ADR-0120 D3). Reads the state after the write, so call it inside the
    write's transaction and after it.

    Args:
        program_id: The program whose merged set changed.
        was_escalated: Whether it was escalated before the write. Removing an
            accepted cross-project link proves that it was.
        queued: Project ids that already have a request in this transaction.

    Returns:
        Project ids in ``recalc_lock_order``. The lowest id stands in for a whole
        escalated program, so repeated changes coalesce onto one pending request.
    """
    from trueppm_api.apps.projects.lifecycle import visible_projects
    from trueppm_api.apps.projects.models import Project
    from trueppm_api.apps.scheduling.services import recalc_lock_order

    escalated = program_has_accepted_cross_edges(program_id)
    if not escalated and not was_escalated:
        return []
    members = recalc_lock_order(
        visible_projects(
            Project.objects.filter(program_id=program_id, is_deleted=False)
        ).values_list("pk", flat=True)
    )
    already = set(queued)
    if not escalated:
        return [pid for pid in members if pid not in already]
    return [] if already.intersection(members) else members[:1]


def enqueue_merged_set_recompute(
    was_escalated: Mapping[str, bool], *, queued: Collection[str] = ()
) -> None:
    """Request the recomputes :func:`members_to_recompute` names, for each program.

    Args:
        was_escalated: Program id to its state before the write, as returned by
            :func:`capture_escalation`.
        queued: Project ids the caller has requested itself, on top of those an active
            ``collect_recalculates`` block holds.

    Call it inside the write's transaction, after the write. Wrap it and the caller's
    own enqueues in ``collect_recalculates``: the pending-row locks are then taken
    once, in one order, and a member the caller queued itself is not doubled.

    Two transactions that each remove one of a program's last two links do not see
    each other, so both leave it as escalated and the members that are an end of
    neither link keep their old float until the next edit. Serializing them would
    mean locking the program row after rows the program delete locks before it, and
    a deadlock there costs a user's write.
    """
    from trueppm_api.apps.scheduling.models import ScheduleRequestReason
    from trueppm_api.apps.scheduling.services import (
        collect_recalculates,
        enqueue_recalculate,
        held_recalculates,
    )

    with collect_recalculates():
        for program_id in sorted(was_escalated):
            for project_id in members_to_recompute(
                program_id,
                was_escalated=was_escalated[program_id],
                queued=held_recalculates().union(queued),
            ):
                enqueue_recalculate(
                    project_id, reason=ScheduleRequestReason.CROSS_PROJECT_DEPENDENCY
                )


def enqueue_after_cross_edge_change(
    project_ids: Iterable[Any], *, was_accepted: bool, queued: Collection[str] = ()
) -> None:
    """Request recomputes for the members a cross-project link change reaches.

    The caller enqueues the link's own ends; this adds the members that are neither
    (:func:`members_to_recompute`).

    Args:
        project_ids: Every project the link touches, before and after the change. A
            hard-deleted one is ignored; the other end still names the program.
        was_accepted: Whether an accepted link was removed, sent back to pending or
            pointed elsewhere, which proves the program was escalated.
        queued: As for :func:`enqueue_merged_set_recompute`.
    """
    from trueppm_api.apps.projects.models import Project

    program_ids = (
        Project.objects.filter(pk__in=set(project_ids), program__isnull=False)
        .values_list("program_id", flat=True)
        .distinct()
        .order_by()
    )
    enqueue_merged_set_recompute({str(pid): was_accepted for pid in program_ids}, queued=queued)


def compute_program_schedule_core(
    program: Program,
    *,
    can_access_project: Callable[[Any], bool] | None = None,
    exclude_project_ids: Collection[Any] | None = None,
) -> dict[str, Any]:
    """Run the merged CPM and build the schedule *before* any per-viewer rule.

    The result holds every member project's rows in full, so it must never reach a
    response as is: :func:`render_program_schedule` applies the viewer's access
    (ADR-0120 D5 redaction, the lane flags) and is the only reader. Keeping the two
    apart is what lets one compute be cached and shared by viewers whose access
    differs (:mod:`.program_schedule_cache`).

    Dates are ISO strings, so a payload read back from the cache is identical to a
    freshly computed one.

    Args:
        program: The program whose member projects are merged into one CPM graph.
        can_access_project: Used only to attribute a refusal
            (:class:`ProgramScheduleInvalidInput`); it never changes the returned
            value.
        exclude_project_ids: Projects dropped from the merged graph (ADR-0678).

    Raises:
        ProgramScheduleTooLarge: When the merged leaf-task count exceeds the guard.
        ProgramScheduleInvalidInput: When a member project's task data makes the
            merged CPM unschedulable (#1981); the engine ``reason`` is included only
            for an accessible offending project (ADR-0120 D5).
    """
    graph = gather_program_schedule(
        program,
        enforce_max=True,
        can_access_project=can_access_project,
        exclude_project_ids=exclude_project_ids,
    )

    # Lane metadata is independent of whether the program has any schedulable
    # work, so build it from the member set and return it even on the empty path.
    # Project has no accent color (only Program/Task do), so lane colors are
    # assigned client-side by the #1118 Gantt; the lane metadata carries identity
    # and the lane's own rolled-up duration.
    lane_durations = _lane_working_day_durations(graph)
    lanes = [
        {
            "id": str(p.id),
            "name": p.name,
            # Working days across the lane's own rolled-up span (#3597) — 0 for a
            # project with no scheduled task, matching the pre-fix client fallback.
            "duration": lane_durations.get(str(p.id), 0),
        }
        for p in graph.member_projects
    ]

    if graph.result is None:
        return {
            "program_id": str(program.pk),
            "start_date": None,
            "finish_date": None,
            "projects": lanes,
            "tasks": [],
            "links": [],
            "critical_path": [],
            "cross_project_edge_count": 0,
        }

    result = graph.result
    leaf_ids = graph.leaf_ids

    tasks_core = [
        _task_core(tid, st, graph.db_task_by_id[tid])
        for tid, st in graph.result_map.items()
        if tid in graph.db_task_by_id
    ]

    links_payload = []
    cross_count = 0
    for d in graph.db_deps:
        pid = str(d.predecessor_id)
        sid = str(d.successor_id)
        if pid not in leaf_ids or sid not in leaf_ids:
            # Edge touches a summary task (expanded away) or an excluded task —
            # not a renderable leaf-level link.
            continue
        is_cross = d.predecessor.project_id != d.successor.project_id
        if is_cross:
            cross_count += 1
        links_payload.append(
            {
                "predecessor_id": pid,
                "successor_id": sid,
                "dep_type": d.dep_type,
                "lag_days": d.lag,
                "is_cross_project": is_cross,
            }
        )

    return {
        "program_id": str(program.pk),
        "start_date": _iso(result.project_start),
        "finish_date": _iso(result.project_finish),
        "projects": lanes,
        "tasks": tasks_core,
        "links": links_payload,
        "critical_path": list(result.critical_path),
        "cross_project_edge_count": cross_count,
    }


def render_program_schedule(
    core: Mapping[str, Any],
    *,
    can_access_project: Callable[[Any], bool],
    can_subscribe_live: Callable[[Any], bool] | None = None,
) -> dict[str, Any]:
    """Project a computed schedule onto what one viewer may see.

    Runs on every read, cached or not, so a role change takes effect on the next
    request rather than after a cache lifetime.

    Args:
        core: The value :func:`compute_program_schedule_core` returned.
        can_access_project: Predicate ``project_id -> bool`` deciding whether the
            requester may read a member project's tasks in full. Tasks of projects
            for which this returns ``False`` are redacted to the ExternalTaskCard
            shape. Injected by the view so this service stays request-agnostic.
        can_subscribe_live: Optional predicate ``project_id -> bool`` — whether the
            requester's role on a member project clears the project WebSocket's
            floor (``role_can_subscribe_live``). Emitted per lane so the program
            page never dials a member project's socket that would refuse it with
            4003 (#4375). ``None`` reports ``False`` for every lane (fails closed;
            the client then simply does not subscribe).

    Returns:
        A JSON-serializable dict: ``program_id``, ``start_date``, ``finish_date``,
        ``projects`` (lane metadata with per-project ``accessible`` and the lane's
        rolled-up ``duration`` in working days, #3597), ``tasks`` (full — including
        each task's own working-day ``duration`` — or redacted, discriminated by
        ``is_external``), ``links`` (leaf-level edges with ``is_cross_project``),
        ``critical_path`` (program-true task-id order), and
        ``cross_project_edge_count``.
    """
    accessible: dict[str, bool] = {}
    names: dict[str, str] = {}
    lanes = []
    for lane in core["projects"]:
        project_id = UUID(lane["id"])
        accessible[lane["id"]] = bool(can_access_project(project_id))
        names[lane["id"]] = lane["name"]
        lanes.append(
            {
                "id": lane["id"],
                "name": lane["name"],
                "accessible": accessible[lane["id"]],
                "can_subscribe_live": bool(can_subscribe_live and can_subscribe_live(project_id)),
                "duration": lane["duration"],
            }
        )
    return {
        **core,
        "projects": lanes,
        "tasks": [
            # ``get(..., False)``: a row whose project is not a lane stays redacted.
            {**row, "is_external": False}
            if accessible.get(row["project_id"], False)
            else _redacted_row(row, names.get(row["project_id"], ""))
            for row in core["tasks"]
        ],
    }


def _iso(value: date | None) -> str | None:
    return value.isoformat() if value is not None else None


def _task_core(tid: str, sched_task: Any, db_task: Any) -> dict[str, Any]:
    """Build one full task row from the *merged* CPM result.

    ``duration`` (#3597) is read straight off the ``Task`` row, not derived from the
    merged dates: a leaf task's ``duration`` is its own working-day estimate, an
    *input* to CPM rather than an output of it, so it is identical whether the row
    was last scheduled by its own project's single-project pass or by this merged
    one — reading it here is the same value the project schedule shows for "the same
    task" (the #3597 acceptance bar), with nothing to recompute. Summary/WBS-parent
    tasks never reach this function — ``gather_program_schedule`` excludes them from
    the merged leaf set (docstring on ``ProgramScheduleGraph.result_map``) — so there
    is no working-day rollup to do here the way ``_apply_cpm_results`` does for a
    summary row.
    """
    return {
        "id": tid,
        "name": db_task.name,
        "hex_id": db_task.short_id,
        "project_id": str(db_task.project_id),
        "is_milestone": db_task.is_milestone,
        "wbs_path": str(db_task.wbs_path) if db_task.wbs_path else None,
        "early_start": _iso(sched_task.early_start),
        "early_finish": _iso(sched_task.early_finish),
        "late_start": _iso(sched_task.late_start),
        "late_finish": _iso(sched_task.late_finish),
        "total_float_days": sched_task.total_float.days,
        "is_critical": sched_task.is_critical,
        "duration": db_task.duration,
        # #4079: which edge of its shown day a milestone sits on, from the
        # same merged pass as the dates above.
        "milestone_at_day_end": bool(getattr(sched_task, "milestone_at_day_end", False)),
    }


def _redacted_row(row: Mapping[str, Any], project_name: str) -> dict[str, Any]:
    """The ADR-0120 D5 ExternalTaskCard shape for a project the viewer cannot read.

    An allowlist, so a field added to :func:`_task_core` is withheld until someone
    adds it here. The CPM values come from the merged result, so a redacted card
    still shows program-true early dates and criticality.

    Mirrors ExternalTaskCardSerializer's field set exactly so the two cross-project
    read surfaces stay in lockstep. The text key here is ``title`` (NOT ``name`` as
    in the full row) deliberately: that is the ExternalTaskCard contract D5 already
    ships. Do not "align" the two shapes to a single key — the client discriminates
    the redacted shape by it. ``duration`` is deliberately NOT here:
    ExternalTaskCardSerializer has no such field, and widening D5's disclosure is a
    redaction-policy decision; the redacted card keeps its client-derived
    approximation. ``milestone_at_day_end`` IS on the card (#4079): it says only
    which edge of the already-disclosed ``early_start`` day the diamond sits on.
    """
    return {
        "id": row["id"],
        "title": row["name"],
        "hex_id": row["hex_id"],
        "project_id": row["project_id"],
        "project_name": project_name,
        "is_milestone": row["is_milestone"],
        "is_external": True,
        "early_start": row["early_start"],
        "early_finish": row["early_finish"],
        "is_critical": row["is_critical"],
        "milestone_at_day_end": row["milestone_at_day_end"],
    }
