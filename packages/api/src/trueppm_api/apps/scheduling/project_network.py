"""One project's scheduler network, held by its accepted cross-project predecessors.

Once a program holds an accepted cross-project link, the stored dates of every member
come from one merged pass (``projects.program_schedule.gather_program_schedule``). The
readers that rebuild a single project on demand (the Monte Carlo run and what-if, the
schedule what-if, the derivation and the driving chain) cannot see the other project,
so on their own they answer for a network the stored schedule does not describe: a task
that waits eight weeks on another project starts on day one.

:func:`build_project_network` is the one builder those readers share. It adds the
other projects back as **dates**: each open task with an accepted external predecessor
is held at the start that link imposes, read from the predecessor's stored dates. The
hold is a start-no-earlier-than floor, which the engine already accepts, so it is an
input and never a pin: work can still move later, and earlier down to the hold.

What this does not do is model the other project's uncertainty. Its dates are taken as
fixed, so a forecast here is conditional on them; :attr:`ProjectNetwork.external_inputs`
is the fact every response carries to say so. A program-scoped simulation is the full
answer.

The imposed start is the engine's own, not arithmetic done here: the external links and
nothing else are scheduled as a small network (:meth:`ExternalLinks.impose`). Reading
the held task's *stored* start instead would be simpler and wrong for a what-if, because
that start may be set by a task in this project, and pulling that task in would then
appear to change nothing.

Known limits, all of which place work later than the merged pass or shift it by a lag:

- A finish-to-finish or start-to-finish link constrains the finish. It is turned into a
  start for the planned duration, so a simulated run that samples a longer duration
  finishes later than the link alone requires. The what-ifs re-derive the hold for the
  changed duration, so their deterministic dates are exact.
- A task held only by a start-to-finish link is still floored at this project's start.
- Calendar-day lag from a held milestone counts from the hold, not from the
  predecessor's finish.
"""

from __future__ import annotations

import dataclasses
from collections.abc import Collection, Iterable
from datetime import date, timedelta
from typing import Any

from trueppm_api.apps.projects.models import Dependency, EstimationMode, Project, Task

from .services import SchedGraph, build_children_map, build_sched_graph, build_sched_tasks

#: The refusal shown when the external links cannot be scheduled. Fixed text: the
#: engine's own message can quote another project's task and its estimate values.
EXTERNAL_LINKS_REFUSED_DETAIL = (
    "An accepted dependency from another project in this program cannot be scheduled. "
    "Open the program schedule to find it."
)


def to_sched_dependency(dep: Any) -> Any:
    """Convert a Django ``Dependency`` row to the engine's ``Dependency``."""
    from trueppm_scheduler.models import Dependency as SchedDependency
    from trueppm_scheduler.models import DependencyType

    return SchedDependency(
        predecessor_id=str(dep.predecessor_id),
        successor_id=str(dep.successor_id),
        dep_type=DependencyType(dep.dep_type),
        lag=timedelta(days=dep.lag),
    )


def build_sched_deps(project_pk: str, included_ids: set[str]) -> list[Any]:
    """Convert a project's own dependencies to scheduler ``Dependency`` inputs.

    Drops any edge whose predecessor or successor is absent from ``included_ids``:
    cross-project dependencies and edges to non-committed (BACKLOG) tasks both dangle
    and would make the engine reject the network as referencing an unknown task.
    Mirrors the CPM guard in scheduling.tasks (ADR-0090). An accepted link *into* this
    project is not lost: :func:`build_project_network` applies it as a hold.

    Reads through ``Dependency.live``: a soft-deleted edge is a constraint the
    user removed, and forecasting against it reports a finish the plan no longer
    implies (#3532).
    """
    db_deps = Dependency.live.filter(predecessor__project_id=project_pk).only(
        "id", "predecessor_id", "successor_id", "dep_type", "lag"
    )
    return [
        to_sched_dependency(d)
        for d in db_deps
        if str(d.predecessor_id) in included_ids and str(d.successor_id) in included_ids
    ]


def accepted_external_links(project: Project) -> list[Dependency]:
    """The live, accepted links into ``project`` that the program pass would schedule.

    The same membership rule as ``gather_program_schedule``: both ends in one program,
    neither project deleted nor a draft, and never a link still pending acceptance. A
    draft successor schedules itself (``_escalate_to_program``), so it has none.
    """
    from trueppm_api.apps.projects.lifecycle import visible_projects

    if project.program_id is None:
        return []
    members = visible_projects(
        Project.objects.filter(program_id=project.program_id, is_deleted=False)
    )
    return list(
        Dependency.live.filter(
            successor__project_id=project.pk,
            successor__project__in=members,
            predecessor__project__in=members,
            pending_acceptance=False,
        )
        .exclude(predecessor__project_id=project.pk)
        .select_related("predecessor__project")
        .order_by("id")
    )


def projects_with_external_predecessors(project_ids: Collection[Any]) -> set[str]:
    """Which of ``project_ids`` have an accepted predecessor in another member project.

    The batched, existence-only form of :func:`accepted_external_links`, for a rollup
    over many projects. One query.
    """
    from django.db.models import F

    from trueppm_api.apps.projects.lifecycle import exclude_draft_projects

    rows = (
        exclude_draft_projects(
            exclude_draft_projects(Dependency.live.all(), "predecessor__project"),
            "successor__project",
        )
        .filter(
            successor__project_id__in=list(project_ids),
            predecessor__project__program_id=F("successor__project__program_id"),
            predecessor__project__is_deleted=False,
            predecessor__is_deleted=False,
            pending_acceptance=False,
        )
        .exclude(predecessor__project_id=F("successor__project_id"))
    )
    return {str(pk) for pk in rows.values_list("successor__project_id", flat=True).distinct()}


def _is_complete(task: Any) -> bool:
    """The engine's completion rule: no predecessor moves a finished task."""
    return task.actual_finish is not None or (task.percent_complete or 0) >= 100


def _day_after(day: date) -> date:
    return date.fromordinal(day.toordinal() + 1)


def _leaves_under(task_id: str, children_map: dict[str, list[str]]) -> set[str]:
    """``task_id`` itself, or every leaf beneath it when it is a summary."""
    leaves: set[str] = set()
    stack, seen = [task_id], {task_id}
    while stack:
        node = stack.pop()
        children = children_map.get(node)
        if not children:
            leaves.add(node)
            continue
        fresh = [c for c in children if c not in seen]
        seen.update(fresh)
        stack.extend(fresh)
    return leaves


def _stand_ins(row: Task, sched: Any, calendar_id: str) -> tuple[list[Any], list[Any]]:
    """An external predecessor pinned at its stored dates: ``(tasks, links between them)``.

    Unfinished work is started at its stored early start, from where the engine lays the
    same remaining duration to the same stored finish. A finished task keeps its
    actuals. A milestone is one instant, and which edge of its day it sits on decides
    whether a successor starts that day or the next (#4079), so the stored edge is
    reproduced: at the end of the day by a one-day task that finishes on it, at the
    start of it as a signed-off milestone that hands back its stored link day (#5089).
    """
    from trueppm_scheduler.models import Dependency as SchedDependency
    from trueppm_scheduler.models import Task as SchedTask

    start = row.early_start
    if _is_complete(sched):
        pin = None if sched.actual_finish is not None else start
        return [dataclasses.replace(sched, calendar_id=calendar_id, planned_start=pin)], []
    if sched.duration:
        return [dataclasses.replace(sched, calendar_id=calendar_id, planned_start=start)], []
    if row.milestone_at_day_end:
        feeder = SchedTask(
            id=f"{sched.id}:day-end",
            name="",
            # engine-boundary-ok: the length of a stand-in task, not a date offset.
            duration=timedelta(days=1),
            calendar_id=_EVERY_DAY,
            planned_start=start,
        )
        return (
            [dataclasses.replace(sched, calendar_id=calendar_id, planned_start=None), feeder],
            [SchedDependency(predecessor_id=feeder.id, successor_id=sched.id)],
        )
    return [
        dataclasses.replace(
            sched,
            calendar_id=calendar_id,
            planned_start=None,
            percent_complete=100.0,
            actual_start=start,
            actual_finish=start,
            live_day_end_on=None,
            live_link_on=row.milestone_link_on,
        )
    ], []


#: The quantities a predecessor can hold. The late dates and the floats come from the
#: backward pass, which reads this project's own finish and successors.
_FORWARD_QUANTITIES = frozenset({"early_start", "early_finish", "scheduled_start"})

#: Calendar key of the seven-day calendar the milestone feeder runs on, so a milestone
#: shown on a non-working day keeps that day.
_EVERY_DAY = "every-day"


@dataclasses.dataclass(frozen=True)
class _Imposed:
    """What the external links alone impose: the engine's pass and the start floors."""

    project: Any
    result: Any
    #: Leaf task id to the start-no-earlier-than date its external links impose.
    floors: dict[str, date]


@dataclasses.dataclass(frozen=True)
class ExternalLinks:
    """The accepted links into one project, ready to be scheduled on their own."""

    #: The stored links, as linked: an end may be a summary.
    links: list[Dependency]
    #: Links with no hold because the predecessor has no computed dates yet.
    undated: list[Dependency]
    #: Leaf-level links from the stand-ins to this project's leaf tasks.
    leaf_deps: list[Any]
    stand_ins: list[Any]
    stand_in_deps: list[Any]
    calendars: dict[str, Any]
    own_calendar_id: str
    project_start: date
    #: Predecessor leaf id to the stored links it stands for.
    links_by_leaf: dict[tuple[str, str, str], list[Dependency]]

    def impose(self, tasks: Iterable[Any]) -> _Imposed | None:
        """Schedule only the external links into ``tasks`` and read what they impose.

        ``tasks`` are this project's leaf tasks; their durations matter (a finish-side
        link holds the start by the planned duration), their other constraints do not.
        A finished task is left out, because no predecessor moves it.
        """
        from trueppm_scheduler.engine import InvalidScheduleInput, schedule
        from trueppm_scheduler.models import Project as SchedProject

        wanted = {d.successor_id for d in self.leaf_deps}
        held = [
            dataclasses.replace(t, calendar_id=self.own_calendar_id, planned_start=None)
            for t in tasks
            if t.id in wanted and not _is_complete(t)
        ]
        if not held:
            return None
        held_ids = {t.id for t in held}
        starts = [d for t in self.stand_ins for d in (t.planned_start, t.actual_start) if d]
        network = SchedProject(
            id="external-links",
            name="",
            # Early enough to bind nothing: only the links may place a held task.
            start_date=min([self.project_start, *starts]),
            tasks=[*self.stand_ins, *held],
            dependencies=[
                *self.stand_in_deps,
                *(d for d in self.leaf_deps if d.successor_id in held_ids),
            ],
            calendar=self.calendars[self.own_calendar_id],
            calendars=self.calendars,
        )
        try:
            result = schedule(network)
        except (ValueError, OverflowError) as exc:
            raise InvalidScheduleInput(EXTERNAL_LINKS_REFUSED_DETAIL) from exc
        floors: dict[str, date] = {}
        for t in result.tasks:
            if t.id in held_ids and t.early_start and t.early_start > network.start_date:
                # A milestone at the end of a day is the same instant as the start of the
                # next working day, which is the only edge a start floor can express.
                floors[t.id] = (
                    _day_after(t.early_start) if t.milestone_at_day_end else t.early_start
                )
        return _Imposed(network, result, floors)


@dataclasses.dataclass(frozen=True)
class ProjectNetwork:
    """One project's engine input, with its accepted external predecessors held.

    ``graph`` is what to schedule. ``own_tasks`` are the same leaf tasks before the
    holds, which is what a what-if perturbs: it changes a task's own constraint, then
    calls :meth:`hold` to put the external one back.
    """

    db_tasks: list[Any]
    #: This project's stored links, before summary expansion.
    deps: list[Any]
    graph: SchedGraph
    own_tasks: list[Any]
    external: ExternalLinks | None
    imposed: _Imposed | None

    @property
    def external_inputs(self) -> dict[str, Any] | None:
        """How the other projects entered this network, or ``None`` when none did.

        ``uncertainty_modeled`` is always false: the predecessors' dates are fixed, so
        a forecast is conditional on them. It is spelled out rather than implied by the
        counts so a client or an agent quoting a percentile can say so.
        """
        if self.external is None:
            return None
        return {
            "links": len(self.external.links),
            "links_without_dates": len(self.external.undated),
            "uncertainty_modeled": False,
        }

    @property
    def external_tasks(self) -> dict[str, Task]:
        """The linked predecessors in other projects, by id."""
        if self.external is None:
            return {}
        return {str(d.predecessor_id): d.predecessor for d in self.external.links}

    def hold(self, tasks: list[Any]) -> list[Any]:
        """``tasks`` with every external hold applied, re-derived for their durations.

        The later of a task's own start-no-earlier-than and the hold wins, so a what-if
        that moves a held task earlier leaves it where the other project allows.
        """
        imposed = self.external.impose(tasks) if self.external is not None else None
        return _apply_floors(tasks, imposed)

    def derive(
        self, sched_project: Any, task_id: str, quantity: str, result: Any | None = None
    ) -> Any:
        """:func:`trueppm_scheduler.derive_value`, naming an external predecessor.

        To the engine a hold is a start-no-earlier-than, which would be reported as a
        constraint nobody set. This puts back the links behind it, as the engine derived
        them in the external-only pass, and reads the value there when the hold binds: a
        milestone held at the end of a day is stored on that day, not on the next.
        """
        from trueppm_scheduler import schedule
        from trueppm_scheduler.derive import derive_value

        if result is None:
            result = schedule(sched_project)
        derivation = derive_value(sched_project, task_id, quantity, result=result)
        floor = self.imposed.floors.get(task_id) if self.imposed is not None else None
        own = next((t.planned_start for t in self.own_tasks if t.id == task_id), None)
        if (
            self.imposed is None
            or floor is None
            or quantity not in _FORWARD_QUANTITIES
            or (own is not None and own >= floor)
        ):
            return derivation

        outside = derive_value(self.imposed.project, task_id, quantity, result=self.imposed.result)
        start = (
            derivation
            if quantity == "early_start"
            else derive_value(sched_project, task_id, "early_start", result=result)
        )
        hold = next((c for c in start.contributions if c.kind == "planned_start_snet"), None)
        if hold is not None and hold.imposed_date and hold.imposed_date.isoformat() == start.value:
            # The hold set the start, so the external-only pass explains the value.
            terms = [
                self._cite(c, task_id) if c.source_task_id else c
                for c in outside.contributions
                if c.source_task_id or c.is_binding
            ]
            others = [
                dataclasses.replace(c, is_binding=False)
                for c in derivation.contributions
                if c.kind != "planned_start_snet" and not c.is_binding
            ]
            return dataclasses.replace(
                derivation,
                value=outside.value,
                binding=next((c for c in terms if c.is_binding), None),
                contributions=[*others, *terms],
            )
        return dataclasses.replace(
            derivation,
            contributions=[
                *(c for c in derivation.contributions if c.kind != "planned_start_snet"),
                *(
                    dataclasses.replace(self._cite(c, task_id), is_binding=False)
                    for c in outside.contributions
                    if c.source_task_id
                ),
            ],
        )

    def _cite(self, contribution: Any, held_id: str) -> Any:
        """Name the task that was linked, not a leaf beneath it.

        The cross-project card (ADR-0120 D5) covers the linked task. A leaf under a
        linked summary is that project's internal detail.
        """
        assert self.external is not None  # only called with an imposed hold
        key = (contribution.source_task_id, held_id, str(contribution.dep_type))
        link = self.external.links_by_leaf[key][0]
        return dataclasses.replace(
            contribution,
            source_task_id=str(link.predecessor_id),
            source_task_name=link.predecessor.name,
        )

    def external_predecessors(
        self,
        task_ids: Collection[str],
        sched_project: Any,
        result: Any | None = None,
        *,
        hidden_project_ids: Collection[Any] = (),
    ) -> list[dict[str, Any]]:
        """The accepted external links into ``task_ids``, driving ones first.

        Each entry carries the predecessor as the ADR-0120 D5 card, which a member of
        either project may read on a dependency row. A project in ``hidden_project_ids``
        (one closed to agent reads, for an agent token) is not named: the entry stays,
        with a null card, so the caller still learns the task waits on something.
        """
        if self.external is None:
            return []
        from trueppm_api.apps.projects.models import format_qualified_task_ref
        from trueppm_api.apps.projects.serializers import ExternalTaskCardSerializer

        hidden = {str(p) for p in hidden_project_ids}
        held_by_link: dict[Any, tuple[Dependency, set[str]]] = {}
        for (_, held_id, _), links in self.external.links_by_leaf.items():
            if held_id in task_ids:
                for link in links:
                    held_by_link.setdefault(link.pk, (link, set()))[1].add(held_id)
        # The binding term of each held task's start, asked of the engine once per task.
        binding = {
            held_id: self.derive(sched_project, held_id, "early_start", result).binding
            for held_id in {h for _, held in held_by_link.values() for h in held}
        }
        entries = []
        for link, held in held_by_link.values():
            named = str(link.predecessor.project_id) not in hidden
            for held_id in held:
                term = binding[held_id]
                entries.append(
                    {
                        "task_id": held_id,
                        "predecessor": (
                            dict(ExternalTaskCardSerializer(link.predecessor).data)
                            if named
                            else None
                        ),
                        "predecessor_qualified_id": (
                            format_qualified_task_ref(link.predecessor) if named else None
                        ),
                        "dep_type": link.dep_type,
                        "lag": {"value": link.lag, "unit": "calendar_days"},
                        "is_driving": bool(
                            term is not None
                            and term.source_task_id == str(link.predecessor_id)
                            and str(term.dep_type) == link.dep_type
                        ),
                    }
                )
        return sorted(
            entries,
            key=lambda e: (not e["is_driving"], e["task_id"], e["predecessor_qualified_id"] or ""),
        )


def _apply_floors(tasks: list[Any], imposed: _Imposed | None) -> list[Any]:
    if imposed is None:
        return tasks
    floors = imposed.floors
    return [
        dataclasses.replace(t, planned_start=floors[t.id])
        if t.id in floors and (t.planned_start is None or t.planned_start < floors[t.id])
        else t
        for t in tasks
    ]


def _network_calendars(
    project: Project, calendar: Any, other_project_ids: Collection[Any]
) -> dict[str, Any]:
    """Each project's composed calendar by id, as the merged pass registers them."""
    from trueppm_scheduler.models import Calendar as SchedCalendar

    from .calendars import compose_project_calendar

    others = (
        Project.objects.filter(pk__in=other_project_ids)
        .select_related("calendar", "program__calendar")
        .prefetch_related(
            "calendar__exceptions",
            "calendar_layers__calendar__exceptions",
            "program__calendar__exceptions",
        )
    )
    return {
        str(project.pk): calendar,
        _EVERY_DAY: SchedCalendar(working_days=127),
        **{str(p.pk): compose_project_calendar(p) for p in others},
    }


def _load_external_links(
    project: Project, sched_tasks: list[Any], graph: SchedGraph, calendar: Any
) -> ExternalLinks | None:
    """Read the accepted external links and pin their predecessors at stored dates."""
    from django.db.models import Q
    from trueppm_scheduler.engine import (
        InvalidScheduleInput,
        SchedulerError,
        expand_summary_dependencies,
    )

    own_ids = {t.id for t in sched_tasks}
    links = [d for d in accepted_external_links(project) if str(d.successor_id) in own_ids]
    if not links:
        return None

    # The predecessors, plus everything beneath one that is a summary: its link fans
    # out to its leaves (ADR-0105). Through ``Task.committed``, the set the program pass
    # schedules, so a backlog or trashed predecessor holds nothing.
    match = Q(pk__in={d.predecessor_id for d in links})
    for pred in {d.predecessor_id: d.predecessor for d in links}.values():
        if pred.wbs_path:
            match |= Q(project_id=pred.project_id, wbs_path__descendant=str(pred.wbs_path))
    rows = {str(t.pk): t for t in Task.committed.filter(match).select_related("sprint")}
    links = [d for d in links if str(d.predecessor_id) in rows]
    if not links:
        return None

    by_project: dict[Any, list[Task]] = {}
    for row in rows.values():
        by_project.setdefault(row.project_id, []).append(row)
    children_map = dict(graph.children_map)
    for project_rows in by_project.values():
        children_map.update(build_children_map(project_rows))

    # Estimates do not matter here: only the deterministic pass reads this network.
    outside = {t.id: t for t in build_sched_tasks(list(rows.values()), suggest_approve=False)}
    try:
        leaves, leaf_deps = expand_summary_dependencies(
            [*outside.values(), *sched_tasks],
            [to_sched_dependency(d) for d in links],
            children_map,
        )
    except SchedulerError as exc:
        raise InvalidScheduleInput(EXTERNAL_LINKS_REFUSED_DETAIL) from exc

    def dated(task_id: str) -> bool:
        return rows[task_id].early_start is not None or outside[task_id].actual_finish is not None

    leaf_deps = [d for d in leaf_deps if dated(d.predecessor_id)]
    used = {d.predecessor_id for d in leaf_deps}

    links_by_leaf: dict[tuple[str, str, str], list[Dependency]] = {}
    undated = []
    for link in links:
        preds = _leaves_under(str(link.predecessor_id), children_map) & used
        if not preds:
            undated.append(link)
        for pred_id in preds:
            for held_id in _leaves_under(str(link.successor_id), children_map):
                links_by_leaf.setdefault((pred_id, held_id, link.dep_type), []).append(link)

    stand_ins: list[Any] = []
    stand_in_deps: list[Any] = []
    for leaf in leaves:
        if leaf.id in used:
            tasks, deps = _stand_ins(rows[leaf.id], leaf, str(rows[leaf.id].project_id))
            stand_ins += tasks
            stand_in_deps += deps

    return ExternalLinks(
        links=links,
        undated=undated,
        leaf_deps=leaf_deps,
        stand_ins=stand_ins,
        stand_in_deps=stand_in_deps,
        calendars=_network_calendars(project, calendar, {rows[tid].project_id for tid in used}),
        own_calendar_id=str(project.pk),
        project_start=project.start_date,
        links_by_leaf=links_by_leaf,
    )


def build_project_network(project: Project, db_tasks: list[Any], calendar: Any) -> ProjectNetwork:
    """Build the network every single-project reader schedules.

    Args:
        project: The project, with the calendar relations its caller prefetched.
        db_tasks: Its ``Task.committed`` rows, ``sprint`` selected.
        calendar: Its composed engine calendar (``compose_project_calendar``).

    Raises:
        InvalidScheduleInput: when the engine refuses the summary expansion or the
            accepted external links. A ``ValueError``: callers answer 400.
    """
    sched_tasks = build_sched_tasks(
        db_tasks, suggest_approve=project.estimation_mode == EstimationMode.SUGGEST_APPROVE
    )
    deps = build_sched_deps(str(project.pk), {t.id for t in sched_tasks})
    graph = build_sched_graph(db_tasks, sched_tasks, deps)
    external = _load_external_links(project, sched_tasks, graph, calendar)
    imposed = external.impose(graph.tasks) if external is not None else None
    return ProjectNetwork(
        db_tasks=db_tasks,
        deps=deps,
        graph=dataclasses.replace(graph, tasks=_apply_floors(graph.tasks, imposed)),
        own_tasks=graph.tasks,
        external=external,
        imposed=imposed,
    )
