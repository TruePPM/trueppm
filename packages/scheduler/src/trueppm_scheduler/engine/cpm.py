"""Public API: :func:`schedule`, the deterministic CPM entry point."""

from __future__ import annotations

import copy
import weakref
from datetime import (
    date,
)

from trueppm_scheduler.engine.backward import (
    _backward_pass,
    _compute_floats,
)
from trueppm_scheduler.engine.calendar_math import (
    _WorkingDayCounter,
)
from trueppm_scheduler.engine.deadline import (
    _apply_deadlines,
    _deadline_ceilings,
    _deadline_windows,
)
from trueppm_scheduler.engine.digraph import (
    _GraphHasCycle,
    _topological_order,
)
from trueppm_scheduler.engine.errors import (
    InvalidScheduleInput,
)
from trueppm_scheduler.engine.forward import (
    _forward_pass,
)
from trueppm_scheduler.engine.graph import (
    _build_graph,
    _raise_cycle_error,
    _resolve_task_calendars,
)
from trueppm_scheduler.engine.milestones import (
    _finish_instant,
    _float_late_instant,
    _Inheritors,
    _Instant,
)
from trueppm_scheduler.engine.replay import (
    _MilestoneReplay,
)
from trueppm_scheduler.engine.results import (
    _MILESTONE_REPLAY_ATTR,
    _SCHEDULED_PROJECT_ATTR,
    ScheduleResult,
)
from trueppm_scheduler.engine.summary import (
    _leaf_project,
)
from trueppm_scheduler.engine.validate import (
    _validate_project,
)
from trueppm_scheduler.models import (
    Calendar,
    Project,
)

# ---------------------------------------------------------------------------
# Public API: schedule()
# ---------------------------------------------------------------------------


def _require_project(project: object) -> None:
    """Refuse a non-:class:`Project` argument at a public entry point (#4518).

    ``schedule(None)`` and friends otherwise reach ``project.tasks`` and leak a bare
    ``AttributeError`` past the :class:`SchedulerError` contract.
    """
    if not isinstance(project, Project):
        raise InvalidScheduleInput(f"project must be a Project (got {type(project).__name__}).")


def schedule(project: Project) -> ScheduleResult:
    """Run CPM on a project and return a ScheduleResult.

    The dates this returns are **deterministic and optimistic**: the forward pass
    computes the *earliest feasible* schedule, i.e. what happens if every task
    takes exactly its estimated ``duration`` and nothing slips. The project finish
    is therefore a single point on a distribution, not a confidence-weighted
    commitment date — on a network of FS/SS links it is the earliest any
    :func:`monte_carlo` run can finish (samples are clamped up to ``duration``),
    so the odds of hitting it are low and fall as more tasks carry an estimate. Callers
    presenting a CPM date to a human should say which of the two it is; see
    :func:`monte_carlo` for the probabilistic counterpart.

    The original project is not mutated; a deep copy is made for computation.

    Every task in ``project.tasks`` is placed in the network and scheduled. The
    engine has no concept of a recurring or template task: recurrence is a domain
    concern that callers must resolve before invoking the engine. Callers must
    therefore exclude any task that should not occupy the schedule (e.g. a
    recurring-task template) *before* calling — passing one in is not an error,
    it is simply scheduled like any other task. Keeping this boundary explicit
    stops a future contributor from "helpfully" teaching the engine about
    recurrence and breaking the separation.

    Args:
        project: The project to schedule. Must have at least one task.

    Returns:
        ScheduleResult with ES/EF/LS/LF/float computed for every task
        and the critical path identified. The result contains one entry per input
        task, except that when ``Project.children_map`` is set the summary rows are
        left out and only the leaf tasks come back (three tasks in, two out for one
        summary over two leaves).

        Note: ``free_float``, ``total_float``, and ``is_critical`` are all
        dependency-type complete — each accounts for FS/SS/FF/SF links per the
        standard free-/total-float definitions.

        Note: the order of ``ScheduleResult.tasks`` is **unspecified** and differs
        between the Python and Rust/WASM engines (#1862) — retrieve a task by its
        ``id``, never by list position.

    Note:
        Concurrency: this function does not mutate ``project`` and keeps no
        module-level mutable state, so concurrent calls are safe. A shared
        :class:`Calendar` is not synchronized; mutating one while another
        thread schedules against it is unsupported.

    Raises:
        CyclicDependencyError: If the dependency graph contains a cycle.
        InvalidScheduleInput: If the calendar has no working day, or a duration
            or lag is negative/out of range.
        InvalidScheduleInput: Also if ``project`` is not a :class:`Project`.
        InvalidScheduleInput: Also if a dependency references an unknown task ID.
    """
    _require_project(project)
    # The WBS carried on the project is applied before anything else reads it
    # (#4171): every pass below runs on the leaf network.
    given = project
    project = _leaf_project(project)
    if not project.tasks:
        raise InvalidScheduleInput("Project must have at least one task.")
    _validate_project(project)

    g = _build_graph(project)

    # Detect cycles via the topological sort itself: it raises _GraphHasCycle,
    # so the happy path never pays for a separate cycle search (#1526). The SCC and BFS
    # in _canonical_cycle run only on the error path, inside _raise_cycle_error.
    try:
        topo_order = _topological_order(g)
    except _GraphHasCycle:
        _raise_cycle_error(g)

    # Isolate the caller's input (schedule() must not mutate project.tasks) with
    # a shallow copy: every Task field is an immutable scalar (str/date/timedelta/
    # float/enum/None) and each CPM pass *reassigns* the computed attributes
    # rather than mutating a shared container, so copy.copy is semantically
    # identical to the prior copy.deepcopy at ~10x the speed — deepcopy spent
    # ~113ms recursing over 5K tasks for no benefit (#1526). If a mutable field
    # is ever added to Task, this shallow copy must be revisited.
    tasks = [copy.copy(t) for t in project.tasks]
    task_map = {t.id: t for t in tasks}

    # Per-task calendars (ADR-0120 D3): resolved once and threaded through every
    # pass. ``None`` when the project declares no ``calendars`` registry — the
    # single-calendar fast path, identical to the pre-ADR-0120 behavior.
    task_calendars = _resolve_task_calendars(project)

    link_instants: dict[str, _Instant] = {}
    instants = _forward_pass(
        task_map,
        topo_order,
        g,
        project.start_date,
        project.calendar,
        project.status_date,
        task_calendars,
        link_instants,
    )

    # Project finish = latest early_finish across all tasks.
    # Forward pass guarantees every task has early_finish set.
    project_finish: date = max(t.early_finish for t in tasks if t.early_finish is not None)

    inherited: dict[str, _Inheritors] = {}
    late_instants = _backward_pass(
        task_map,
        topo_order,
        g,
        project_finish,
        project.calendar,
        task_calendars,
        instants,
        link_instants,
        inherited,
    )
    # A milestone's own float stops where its reading would show it past the
    # finish (#4183) — on its own calendar and on every milestone that takes its
    # reading at zero lag (#4526); its predecessors already read the uncapped instant.
    float_lates = {
        tid: _float_late_instant(
            late,
            instants[tid],
            project.calendar
            if task_calendars is None
            else task_calendars.get(tid, project.calendar),
            project_finish,
            inherited.get(tid),
        )
        for tid, late in late_instants.items()
    }
    # Precompute a working-day index over the schedule's span so float
    # computation is O(log E) per span instead of O(span) (#822, ADR-0142). Every
    # date _compute_floats measures lies within [earliest early start,
    # project_finish]; the earliest early start is start_date or earlier, since an
    # SF-linked task can be placed before the project start (#4218). The counter is
    # built over the default calendar; per-task-calendar spans fall back to the
    # direct count inside _compute_floats.
    counter_lo = min(
        [project.start_date, *(t.early_start for t in task_map.values() if t.early_start)]
    )
    wd_counter = _WorkingDayCounter.build(counter_lo, project_finish, project.calendar)
    # A no-remaining-work task is placed as an instant too (ADR-1474).
    has_milestone = any(t.duration.days == 0 or t.zero_remaining for t in project.tasks)
    free_instants: dict[str, date] | None = {} if has_milestone else None
    driving_edges = _compute_floats(
        task_map,
        topo_order,
        g,
        project.calendar,
        wd_counter,
        task_calendars,
        instants,
        float_lates,
        link_instants,
        free_instants,
    )

    # Committed finish dates (ADR-1763): a second sweep that only lowers late dates and
    # floats, and does not run at all on a project without a live deadline.
    ceilings = _deadline_ceilings(
        given.tasks, tasks, given.children_map, project.start_date, project_finish
    )
    if ceilings:

        def cal_for(tid: str) -> Calendar:
            if task_calendars is None:
                return project.calendar
            return task_calendars.get(tid, project.calendar)

        windows = _deadline_windows(task_map, topo_order, g, ceilings, instants, cal_for)
        _apply_deadlines(task_map, windows, instants, link_instants, project_finish, cal_for)

    # Order the critical path deterministically AND topologically. Filtering a
    # topological order keeps every predecessor ahead of its successor. A
    # *lexicographic* sort keyed by ``(early_start, id)`` is engine-agnostic (#909)
    # and, unlike sorting the filtered list by ``(early_start, id)`` directly, can
    # never place a successor before its predecessor when the two share an equal
    # early_start (e.g. an SS-lag-0 or FF-lag-0 critical pair, where a value-sort
    # would invert them). The Rust engine runs the identical lexicographic Kahn
    # ordering (lib.rs / incremental.rs).
    critical_path = [
        tid
        for tid in _topological_order(g, key=lambda tid: (task_map[tid].early_start, tid))
        if task_map[tid].is_critical
    ]

    # Use min(early_start) across all tasks — topo_order[0] is arbitrary when
    # multiple parallel roots exist and may not be the earliest-starting one.
    project_start_date = min(t.early_start for t in tasks if t.early_start is not None)

    result = ScheduleResult(
        project_id=project.id,
        project_start=project_start_date,
        project_finish=project_finish,
        tasks=tasks,
        critical_path=critical_path,
        driving_edges=driving_edges,
    )
    # derive_value(project, ..., result) trusts a result schedule() made from that
    # very project object as already validated (#4837).
    setattr(result, _SCHEDULED_PROJECT_ATTR, weakref.ref(project))
    if free_instants is not None:
        # Keep the pass state derive_value would otherwise replay (#4524). Nothing
        # after the backward pass writes to these maps, so they are exactly what
        # _milestone_instants / _project_free_instants would rebuild.
        setattr(
            result,
            _MILESTONE_REPLAY_ATTR,
            _MilestoneReplay(
                project=weakref.ref(project),
                instants=instants,
                late_instants=late_instants,
                finish_instant=_finish_instant(task_map, instants),
                link_instants=link_instants,
                free_instants=free_instants,
            ),
        )
    return result
